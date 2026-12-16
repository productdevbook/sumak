#!/bin/bash
cmd=$(jq -r '.tool_input.command // empty')

block() {
  echo "Blocked by agent-guard: $1" >&2
  exit 2
}

s='(^|[;&|({[:space:]])'
echo "$cmd" | grep -qE "${s}git[[:space:]]+push\b" && block "never push; the orchestrator pushes."
echo "$cmd" | grep -qE "${s}git[[:space:]]+add[[:space:]]+([^;&|]*[[:space:]])?(-A|--all|-u|--update|\.)([[:space:]]|$|[;&|])" \
  && block "stage explicit paths only (git commit -m \"...\" -- <paths>)."
echo "$cmd" | grep -qE "${s}git[[:space:]]+commit[[:space:]]+([^;&|]*[[:space:]])?(-a|-am|--all)([[:space:]]|$)" \
  && block "commit explicit paths only (git commit -m \"...\" -- <paths>)."
echo "$cmd" | grep -qE "${s}git[[:space:]]+clean\b|${s}git[[:space:]]+stash\b([[:space:]]+(push|pop|apply|drop|clear|save|-)|[[:space:]]*($|[;&|]))" && block "other agents share this working tree."
echo "$cmd" | grep -qE "${s}git[[:space:]]+reset[[:space:]]+([^;&|]*[[:space:]])?--hard\b" && block "other agents share this working tree."
echo "$cmd" | grep -qE "${s}git[[:space:]]+(checkout|restore)[[:space:]]+([^;&|]*[[:space:]])?(--[[:space:]]+)?\.([[:space:]]|$|[;&|])" \
  && block "restore only files you wrote, by path."
echo "$cmd" | grep -qE "${s}(pkill|killall)\b|kill[^;&|]*\\\$\([[:space:]]*pgrep" \
  && block "server1 is shared; stop only PIDs you started."
exit 0
