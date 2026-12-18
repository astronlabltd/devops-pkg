#!/usr/bin/env bash
set -euo pipefail
# Replace this smoke build with your checks and compilation.
mkdir -p dist
printf 'CI passed\n' > dist/result.txt
