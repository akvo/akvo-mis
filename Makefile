# Checks and tests run in one-off containers: Docker must run, the stack need not.
# make check|test [PART="backend frontend app"] [FILES="paths relative to the part"]
PART ?= backend frontend app
FILES ?=
UV_VERSION := 0.13.0
# bash for `set -o pipefail` in ratcheted recipes.
SHELL := bash
# The reviewdog rule below would otherwise be the default goal.
.DEFAULT_GOAL := check
REVIEWDOG_VERSION := 0.20.3
# Changed lines are measured against where this branch left main.
BASE ?= $(shell git merge-base origin/main HEAD)
REVIEWDOG := .bin/reviewdog
# Report only findings on lines this branch added; old code never fails.
RATCHET = $(REVIEWDOG) -reporter=local -filter-mode=added -fail-level=error -diff="git diff $(BASE)"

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
	check-backend check-frontend check-app test-backend test-frontend test-app

check: $(addprefix check-,$(PART))
test: $(addprefix test-,$(PART))

setup:
	pre-commit install

$(REVIEWDOG):
	mkdir -p .bin && curl -sSfL https://raw.githubusercontent.com/reviewdog/reviewdog/v$(REVIEWDOG_VERSION)/install.sh | sh -s -- -b .bin v$(REVIEWDOG_VERSION)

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
# eslint exits 1 on findings (reviewdog judges those) and 2 when it crashes;
# pipefail keeps a crash or a prettier failure from passing as "no findings".
check-frontend check-app: SHELL := bash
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

# Backend tests need the db, so no --no-deps.
test-backend: deps-backend
	docker compose run --rm $(AS_ME) $(VENV) backend sh -c './wait-for-it.sh -h db -p 5432 \
		&& coverage run --parallel-mode --concurrency=multiprocessing manage.py test --shuffle --parallel 4 \
		&& coverage combine && coverage report -m'
test-frontend: deps-frontend
	$(RUN) frontend yarn -s test:ci
test-app: deps-app
	$(RUN) app node_modules/.bin/jest --coverage
