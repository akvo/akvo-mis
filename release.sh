#!/bin/bash
# This script is used to generate new version for akvo-mis
set -euv

CURRENT_TAG=$(git describe --tags --abbrev=0)
CURRENT_BRANCH=$(git branch --show-current)

if [[ "${CURRENT_BRANCH}" != "main" ]]; then
    printf "Current Branch: %s\n" "${CURRENT_BRANCH}"
    printf "Please checkout to main branch\n"
    exit 0
else
    git pull
fi

VERSION="${CURRENT_TAG#v}"            # tolerate tags with or without a leading v

MAJOR=$(echo "${VERSION}" | awk -F. '{print $1}')
MINOR=$(echo "${VERSION}" | awk -F. '{print $2}')
PATCH=$(echo "${VERSION}" | awk -F. '{print $3}')

printf "Last Release: %s\n" "${CURRENT_TAG}"
read -r -p "Do you want to release new version? [y/N] " response
if [[ "$response" =~ ^([yY][eE][sS]|[yY])+$ ]]; then
    read -r -p "Please select release type [major/minor/patch] " response
    # GENERATE NEW VERSION
    if [[ "$response" == "major" ]]; then
        NEW_VERSION="v$((MAJOR + 1)).0.0"
    elif [[ "$response" == "minor" ]]; then
        NEW_VERSION="v${MAJOR}.$((MINOR + 1)).0"
    elif [[ "$response" == "patch" ]]; then
        NEW_VERSION="v${MAJOR}.${MINOR}.$((PATCH + 1))"
    else
        printf "Aborted\n"
        exit 0
    fi
    git tag -a "${NEW_VERSION}" -m "Release ${NEW_VERSION}"
    git push --tags
    gh release create "${NEW_VERSION}" -t "${NEW_VERSION}"
else
    printf "Aborted\n"
    exit 0
fi