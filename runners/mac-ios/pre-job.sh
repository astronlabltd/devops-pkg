#!/bin/bash
# Refuse the job when the Mac is low on space, so a build never fills the disk.
set -euo pipefail
min_gb=6
free_gb=$(df -g /System/Volumes/Data | awk 'NR==2 {print $4}')
if [ "$free_gb" -lt "$min_gb" ]; then
  echo "Only ${free_gb} GB free on the Mac (need ${min_gb}); refusing the job." >&2
  exit 1
fi
