#!/usr/bin/env bash
set -euo pipefail
mkdir -p .devops dist
cp tests/fixtures/caller/.devops/deploy.json .devops/deploy.json
printf 'built\n' > dist/result.txt
