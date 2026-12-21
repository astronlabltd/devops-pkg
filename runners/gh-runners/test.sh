#!/usr/bin/env bash
# One supervisor cycle against stub curl/docker; no network, no token.
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
mkdir "$t/bin"; echo SECRET >"$t/acme.token"
cat >"$t/bin/curl" <<'S'
#!/usr/bin/env bash
cat >/dev/null; echo "curl $*" >>"$LOG"
echo '{"runner":{"id":7},"encoded_jit_config":"JIT"}'
S
cat >"$t/bin/docker" <<'S'
#!/usr/bin/env bash
echo "docker $* JIT=${JITCONFIG:-}" >>"$LOG"
[[ $* != *"du -sk"* ]] || printf "99999999\t/cache\n"
S
chmod +x "$t"/bin/*
LOG="$t/log" PATH="$t/bin:$PATH" RUNNER_OS_OVERRIDE=Linux TOKEN_DIR="$t" ONCE=1 "$dir/runner.sh" acme
grep -q 'orgs/acme/actions/runners/generate-jitconfig' "$t/log"
grep -q '^docker run --rm .*JIT=JIT' "$t/log"
grep -q 'DELETE .*runners/7' "$t/log"
grep -q '^docker volume rm gh-runner-acme-toolcache' "$t/log"
! grep -q SECRET "$t/log"
echo PASS
