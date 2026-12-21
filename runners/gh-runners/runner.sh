#!/usr/bin/env bash
# Keep one ephemeral runner online for an org: register, run one job, destroy, repeat.
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
source "$dir/config.env"
org="${1:?usage: runner.sh <org>}"
os="${RUNNER_OS_OVERRIDE:-$(uname -s)}"
image="gh-runner:$RUNNER_VERSION"
host="$(uname -n | cut -d. -f1)"

token() {
  if [[ $os == Darwin ]]; then security find-generic-password -s gh-runners -a "$org" -w
  else cat "${TOKEN_DIR:-$HOME/.config/gh-runners}/$org.token"; fi
}
# The token goes to curl on stdin so it never shows in the process list.
api() { # method path [body]
  printf 'header = "Authorization: Bearer %s"\n' "$(token)" |
    curl -fsS -K - -X "$1" -H 'Accept: application/vnd.github+json' \
      ${3:+-d "$3"} "https://api.github.com/orgs/$org/actions/$2"
}
json() { # filter; NixOS host has no jq, so borrow the image's
  if command -v jq >/dev/null; then jq -er "$1"; else docker run --rm -i "$image" jq -er "$1"; fi
}

# Job files die with the container or VM. Only the Linux caches persist, so
# empty them once they outgrow the cap. A volume still in use is left alone.
trim_caches() {
  local v="gh-runner-$org" kb
  kb="$(docker run --rm -v "$v-toolcache:/cache/tools" -v "$v-android:/cache/android" \
    -v "$v-gradle:/cache/gradle" -v "$v-pub:/cache/pub" "$image" du -sk /cache 2>/dev/null | cut -f1)" || return 0
  if (( ${kb:-0} > CACHE_MAX_GB * 1024 * 1024 )); then
    docker volume rm "$v-toolcache" "$v-android" "$v-gradle" "$v-pub" >/dev/null 2>&1 || true
  fi
}

name="" id=""
cleanup() {
  if [[ -n $name ]]; then
    if [[ $os == Darwin ]]; then tart stop "$name" >/dev/null 2>&1 || true; tart delete "$name" >/dev/null 2>&1 || true
    else docker rm -f "$name" >/dev/null 2>&1 || true; fi
  fi
  # A runner that finished its job is already gone; ignore that.
  [[ -z $id ]] || api DELETE "runners/$id" >/dev/null 2>&1 || true
  name="" id=""
}
trap cleanup EXIT
trap 'exit 0' INT TERM

register() { # os-label arch-label -> sets id and jit
  local reply
  reply="$(api POST runners/generate-jitconfig \
    "{\"name\":\"$name\",\"runner_group_id\":1,\"work_folder\":\"_work\",\"labels\":[\"self-hosted\",\"$1\",\"$2\",\"$LABEL\"]}")"
  id="$(json .runner.id <<<"$reply")"
  jit="$(json .encoded_jit_config <<<"$reply")"
}

run_linux() {
  register Linux X64
  local v="gh-runner-$org"
  # JITCONFIG is passed by name, so its value stays out of the process list.
  JITCONFIG="$jit" docker run --rm --name "$name" --init \
    --cpus "$JOB_CPUS" --memory "$JOB_MEMORY" -e JITCONFIG \
    -v "$v-toolcache:/cache/tools" -v "$v-android:/cache/android" \
    -v "$v-gradle:/cache/gradle" -v "$v-pub:/cache/pub" \
    "$image" bash -c 'exec ./run.sh --jitconfig "$JITCONFIG"' &
  wait $!
}

run_darwin() {
  register macOS ARM64
  tart clone "$MAC_GOLDEN" "$name"
  tart run --no-graphics "$name" &
  local vm=$! i
  for i in $(seq 60); do
    tart exec "$name" true >/dev/null 2>&1 && break
    (( i < 60 )) || { echo "VM $name did not boot" >&2; return 1; }
    sleep 5
  done
  printf '%s' "$jit" | tart exec -i "$name" bash -lc 'cd ~/actions-runner && ./run.sh --jitconfig "$(cat)"' &
  wait $!
  tart stop "$name" || true
  wait "$vm" || true
}

while :; do
  name="$host-$org-$(date +%s)"
  if [[ $os == Darwin ]]; then run_darwin; else run_linux; fi
  cleanup
  [[ $os == Darwin ]] || trim_caches
  [[ -z ${ONCE:-} ]] || break
done
