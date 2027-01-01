# Checks and tests run in one-off containers: Docker must run, the stack need not.
# make check|test [PART="backend frontend app docs"] [FILES="paths relative to the part"]
# (docs: Markdown anywhere, FILES relative to the repo root; it has no tests)
PART ?= backend frontend app docs
FILES ?=
UV_VERSION := 0.13.0
# bash for `set -o pipefail` in ratcheted recipes.
SHELL := bash
# The reviewdog rule below would otherwise be the default goal.
.DEFAULT_GOAL := check
REVIEWDOG_VERSION := 0.20.3
# Changed lines are measured against where this branch left main, or in CI
# the PR's base branch, so a stacked PR is judged on its own lines.
BASE ?= $(shell git merge-base origin/$(or $(GITHUB_BASE_REF),main) HEAD)
REVIEWDOG := .bin/reviewdog
# Report only findings on lines this branch added; old code never fails.
# CI sets github-pr-review (needs REVIEWDOG_GITHUB_API_TOKEN) to comment on the PR.
REVIEWDOG_REPORTER ?= local
RATCHET = $(REVIEWDOG) -reporter=$(REVIEWDOG_REPORTER) -filter-mode=added -fail-level=error -diff="git diff $(BASE)"

$(REVIEWDOG):
	mkdir -p .bin && curl -sSfL https://raw.githubusercontent.com/reviewdog/reviewdog/v$(REVIEWDOG_VERSION)/install.sh | sh -s -- -b .bin v$(REVIEWDOG_VERSION)

RUN := docker compose run --rm --no-deps
# Backend tools run as the host user so files they write (coverage, caches) stay
# yours. The node images' entrypoint already drops to the owner of /app.
AS_ME := --user $(shell id -u):$(shell id -g)
VENV := -e UV_PROJECT_ENVIRONMENT=/venv -e VIRTUAL_ENV=/venv \
	-e UV_PYTHON_DOWNLOADS=never -e UV_LINK_MODE=copy \
	-e PATH=/venv/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# Install when node_modules is empty or yarn.lock changed since the last install.
YARN_INSTALL := [ -d node_modules/.bin ] && [ node_modules/.make-installed -nt yarn.lock ] \
	|| { yarn install --frozen-lockfile --non-interactive && touch node_modules/.make-installed; }

.PHONY: check test setup deps-backend deps-frontend deps-app \
	check-backend check-frontend check-app test-backend test-frontend test-app \
	diff-cover-backend diff-cover-frontend diff-cover-app

check: $(addprefix check-,$(PART))
test: $(addprefix test-,$(filter-out docs,$(PART)))

setup:
	pre-commit install

# The backend install runs as root: it writes only to the /venv volume.
deps-backend:
	$(RUN) $(VENV) backend sh -c '[ -x /venv/bin/uv ] \
		|| { python -m venv /venv && pip -q --disable-pip-version-check install uv==$(UV_VERSION); }; \
		uv sync --locked --inexact -q'
# A new volume is root-owned, so hand it to the /app owner before installing as them.
deps-frontend deps-app: deps-%:
	$(RUN) --entrypoint sh $* -c 'chown "$$(stat -c %u:%g .)" node_modules \
		&& exec run-as-user.sh sh -c "$(YARN_INSTALL)"'

# Lint: --exit-zero hands findings to the ratchet; pipefail still fails on a ruff
# crash. Ruff marks every finding WARNING, which -fail-level=error would let pass.
check-backend: deps-backend $(REVIEWDOG)
	$(RUN) $(AS_ME) $(VENV) backend ruff format --check $(FILES)
	set -o pipefail; $(RUN) -T $(AS_ME) $(VENV) backend ruff check --exit-zero --output-format=rdjson $(FILES) \
		| sed -e "s#\"/app/#\"backend/#" -e "s/\"WARNING\"/\"ERROR\"/" | $(RATCHET) -f=rdjson -name=ruff
# Type check: pyrefly-baseline.json hides old errors and pyrefly fails on any new
# one, even on a line the PR did not touch, so tee prints them all; reviewdog only
# comments on added lines. Warnings (deprecations, missing stubs) never fail: left out.
# CI sets PYREFLY_FLAGS=--error-stale-baseline: a fixed error must leave the baseline.
# Skipped when FILES is set, as the pre-commit hook does;
# `make check` and CI still run it.
ifeq ($(strip $(FILES)),)
	set -o pipefail; $(RUN) -T $(AS_ME) $(VENV) backend pyrefly check --progress-bar=no \
		--min-severity=error --output-format=min-text $(PYREFLY_FLAGS) \
		| sed -E "s#^ *ERROR #ERROR backend/#" | tee /dev/stderr \
		| $(RATCHET) -name=pyrefly -efm="%tRROR %f:%l:%c-%*[0-9:]: %m"
endif
# eslint exits 1 on findings (reviewdog judges those) and 2 when it crashes;
# pipefail keeps a crash or a prettier failure from passing as "no findings".
check-frontend check-app: .SHELLFLAGS := -o pipefail -c
# The frontend limits live in .eslintrc.limits.json: the CI build lints all of
# src with .eslintrc.json and must not fail on old code.
check-frontend: deps-frontend $(REVIEWDOG)
	$(RUN) -T frontend sh -c 'node_modules/.bin/prettier --check $(or $(FILES),src) >&2 \
		&& { node_modules/.bin/eslint -c .eslintrc.limits.json -f compact --ext .js,.jsx \
		$(or $(FILES),src); [ $$? -lt 2 ]; }' \
		| sed 's#^/app/#frontend/#' | $(RATCHET) -f=eslint-compact -name=eslint
check-app: deps-app $(REVIEWDOG)
	$(RUN) -T app sh -c 'node_modules/.bin/prettier --check $(or $(FILES),.) >&2 \
		&& { node_modules/.bin/eslint -f compact $(or $(FILES),src); [ $$? -lt 2 ]; }' \
		| sed 's#^/app/#app/#' | $(RATCHET) -f=eslint-compact -name=eslint

# Backend tests run in their own compose project: the db they start is theirs to
# remove, never a dev stack's, and as a `run` container it holds no host port.
# Env as in CI's docker-compose.test.yml, not .env: tests need APK_UPLOAD_SECRET
# and SENTRY_DSN set, and two email tests fail on the port in WEBDOMAIN's default.
test-backend:
	export COMPOSE_PROJECT_NAME="$$(docker compose config 2>/dev/null | sed -n 's/^name: //p')-test"; \
	trap 'docker rm -f "$$COMPOSE_PROJECT_NAME-db" >/dev/null 2>&1; docker compose down 2>/dev/null' EXIT; \
	$(MAKE) -s deps-backend \
	&& docker compose run -d --rm --name "$$COMPOSE_PROJECT_NAME-db" db >/dev/null \
	&& $(RUN) $(AS_ME) $(VENV) -e DB_HOST="$$COMPOSE_PROJECT_NAME-db" \
		-e WEBDOMAIN=notset -e APK_UPLOAD_SECRET=ci-secret -e SENTRY_DSN= backend sh -c '\
		./wait-for-it.sh -h "$$DB_HOST" -p 5432 \
		&& coverage run --parallel-mode --concurrency=multiprocessing manage.py test --shuffle --parallel 4 \
		&& coverage combine && coverage report -m && coverage xml -q'
# Fails when under 80% of the part's changed lines ran in `make test PART=<part>`.
# The image has no git: the host supplies the diff, and a stub answers diff-cover's
# one remaining git call (rev-parse --show-toplevel) with /app. The JS parts reuse
# the backend's pinned diff-cover; jest writes lcov paths relative to the part
# (src/...), matching the --relative diff.
diff-cover-backend: COVERAGE_REPORT := coverage.xml
diff-cover-frontend diff-cover-app: COVERAGE_REPORT := coverage/lcov.info
diff-cover-backend diff-cover-frontend diff-cover-app: diff-cover-%: deps-backend
	git diff --no-color --src-prefix=a/ --dst-prefix=b/ --relative=$* $(BASE) \
		| $(RUN) -T $(AS_ME) $(VENV) -v "$(CURDIR)/$*:/part:ro" backend sh -c '\
		mkdir -p /tmp/bin && printf "#!/bin/sh\necho /app\n" >/tmp/bin/git && chmod +x /tmp/bin/git \
		&& PATH=/tmp/bin:$$PATH diff-cover /part/$(COVERAGE_REPORT) --diff-file=/dev/stdin --fail-under=80'
test-frontend: deps-frontend
	$(RUN) frontend yarn -s test:ci
test-app: deps-app
	$(RUN) app node_modules/.bin/jest --ci --coverage

# Prose lint with Vale's own image (no part container has it), on the given or
# changed Markdown files; as with code, only lines this branch added can fail.
VALE_IMAGE := jdkato/vale:v3.30.0
.PHONY: check-docs
check-docs: $(REVIEWDOG)
	files="$(or $(FILES),$$(git diff --name-only --diff-filter=d $(BASE) -- '*.md'))"; \
	[ -z "$$files" ] || { set -o pipefail; docker run --rm -v "$$PWD:/repo:ro" -w /repo $(VALE_IMAGE) \
		--no-exit --output=.vale/rdjsonl.tmpl $$files | $(RATCHET) -f=rdjsonl -name=vale; }
