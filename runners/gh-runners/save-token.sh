#!/usr/bin/env bash
# Paste an org's runner token once: it is saved to Bitwarden and to the Linux host.
set -euo pipefail
org="${1:?usage: save-token.sh <org> [ssh-host]}"; host="${2:-xoxo.host}"
item="Browser Auth - API Key - github - omar391-$org-runners"
# Take the token straight from the clipboard (then clear it); otherwise ask.
TOKEN="$(pbpaste 2>/dev/null || true)"
if [[ $TOKEN == github_pat_* ]]; then printf '' | pbcopy
else read -rsp "Token for $org: " TOKEN; echo; fi
[[ $TOKEN == github_pat_* ]] || { echo "That is not a fine-grained token" >&2; exit 1; }
export TOKEN
printf %s "$TOKEN" | ssh "$host" "umask 077; mkdir -p ~/.config/gh-runners; cat > ~/.config/gh-runners/$org.token"
echo "Saved to $host; now saving to Bitwarden (about a minute)"
# The token travels only by environment and stdin, never as an argument.
found="$(fastflow-bw list items --search "$item" | jq --arg n "$item" '[.[]|select(.name==$n)]')"
case "$(jq length <<<"$found")" in
  0) jq -n --arg n "$item" '{type:1,name:$n,login:{username:"omar391",password:env.TOKEN}}' |
       base64 | fastflow-bw create item >/dev/null ;;
  1) jq '.[0]|.login.password=env.TOKEN' <<<"$found" |
       base64 | fastflow-bw edit item "$(jq -r '.[0].id' <<<"$found")" >/dev/null ;;
  *) echo "More than one Bitwarden item named: $item" >&2; exit 1 ;;
esac
echo "Saved to Bitwarden"
