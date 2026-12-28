#!/usr/bin/env bash
#shellcheck disable=SC2039

set -euo pipefail

# The production build outgrew Node's default ~2GB heap and failed now and
# then with "Ineffective mark-compacts near heap limit". Same value as in
# start.sh. Overridable from the environment.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}"

yarn install --no-progress --frozen-lock
yarn eslint --config .eslintrc.prod.json src --ext .js,.jsx
yarn prettier --check src/
#yarn test:ci
yarn build
