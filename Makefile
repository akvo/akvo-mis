# Checks and tests run in one-off containers: Docker must run, the stack need not.
# make check|test [PART="backend frontend app"] [FILES="paths relative to the part"]
PART ?= backend frontend app
FILES ?=
UV_VERSION := 0.13.0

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

# The backend install runs as root: it writes only to the /venv volume.
deps-backend:
	$(RUN) $(VENV) backend sh -c '[ -x /venv/bin/uv ] \
		|| { python -m venv /venv && pip -q --disable-pip-version-check install uv==$(UV_VERSION); }; \
		uv sync --locked --inexact -q'
# A new volume is root-owned, so hand it to the /app owner before installing as them.
deps-frontend deps-app: deps-%:
	$(RUN) --entrypoint sh $* -c 'chown "$$(stat -c %u:%g .)" node_modules \
		&& exec run-as-user.sh sh -c "$(YARN_INSTALL)"'

check-backend: deps-backend
	$(RUN) $(AS_ME) $(VENV) backend flake8 $(FILES)
check-frontend: deps-frontend
	$(RUN) frontend sh -c 'node_modules/.bin/eslint --ext .js,.jsx $(or $(FILES),src) \
		&& node_modules/.bin/prettier --check $(or $(FILES),src)'
check-app: deps-app
	$(RUN) app sh -c 'node_modules/.bin/eslint $(or $(FILES),src) \
		&& node_modules/.bin/prettier --check $(or $(FILES),.)'

# Backend tests need the db, so no --no-deps.
test-backend: deps-backend
	docker compose run --rm $(AS_ME) $(VENV) backend sh -c './wait-for-it.sh -h db -p 5432 \
		&& coverage run --parallel-mode --concurrency=multiprocessing manage.py test --shuffle --parallel 4 \
		&& coverage combine && coverage report -m'
test-frontend: deps-frontend
	$(RUN) frontend yarn -s test:ci
test-app: deps-app
	$(RUN) app node_modules/.bin/jest --coverage
