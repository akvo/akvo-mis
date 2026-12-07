#!/usr/bin/env bash

COMPOSE_HTTP_TIMEOUT=180 docker compose \
    -f docker-compose.yml \
    -f docker-compose.dev.yml \
    -f docker-compose.mobile.yml \
    --profile mobile "$@"
