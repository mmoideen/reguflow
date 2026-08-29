#!/usr/bin/env bash
#
# build-package.sh - produce ReguFlow.zip, the Microsoft Teams app package.
#
# manifest.json in this directory is a TEMPLATE, not a shippable manifest. Every
# tenant-specific identifier in it is a deployment token, because this repository
# is public and a tenant id is the single most useful piece of reconnaissance an
# attacker can be handed about a real Microsoft 365 tenant. This script renders
# the template from the environment and REFUSES to build if any token is still
# unresolved, so an unsubstituted template can never reach a Teams upload.
#
#   TEAMS_ENV_ID          Power Platform environment GUID
#   TEAMS_APP_ID          Canvas app GUID
#   TEAMS_TENANT_ID       Entra tenant GUID
#   TEAMS_SSO_CLIENT_ID   Entra app registration (client) GUID used for tab SSO
#
# Teams rejects a package whose manifest.json is not at the archive root, so the
# zip is always created from a flat staging directory and never from the
# repository root.
#
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PACKAGE="ReguFlow.zip"
STAGE="build"
ICONS=(color.png outline.png)

# The nil UUID stands in for TEAMS_SSO_CLIENT_ID. It cannot be written as a
# ${...} token because the Teams schema constrains webApplicationInfo.id to the
# GUID pattern, and the committed template has to stay schema-valid so CI can
# validate it. It is treated here exactly like an unresolved token.
NIL_GUID="00000000-0000-0000-0000-000000000000"
GUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

if [[ ! -f manifest.json ]]; then
  echo "error: manifest.json is missing from $SCRIPT_DIR" >&2
  exit 1
fi
for f in "${ICONS[@]}"; do
  if [[ ! -f "$f" ]]; then
    echo "error: required file '$f' is missing from $SCRIPT_DIR" >&2
    exit 1
  fi
done

MANIFEST_TEXT="$(cat manifest.json)"

# --------------------------------------------------------------- substitution
substitute() {
  local name="$1"
  local value="$2"
  local token='${'"$name"'}'
  [[ -z "$value" ]] && return 0
  if [[ ! "$value" =~ $GUID_RE ]]; then
    echo "error: $name is set but is not a GUID: '$value'" >&2
    exit 1
  fi
  if [[ "$value" == "$NIL_GUID" ]]; then
    echo "error: $name is the nil UUID, which is the unset sentinel, not a real identifier." >&2
    exit 1
  fi
  MANIFEST_TEXT="${MANIFEST_TEXT//$token/$value}"
}

substitute TEAMS_ENV_ID "${TEAMS_ENV_ID:-}"
substitute TEAMS_APP_ID "${TEAMS_APP_ID:-}"
substitute TEAMS_TENANT_ID "${TEAMS_TENANT_ID:-}"

SSO_CLIENT_ID="${TEAMS_SSO_CLIENT_ID:-}"
if [[ -n "$SSO_CLIENT_ID" ]]; then
  if [[ ! "$SSO_CLIENT_ID" =~ $GUID_RE ]] || [[ "$SSO_CLIENT_ID" == "$NIL_GUID" ]]; then
    echo "error: TEAMS_SSO_CLIENT_ID is set but is not a real GUID: '$SSO_CLIENT_ID'" >&2
    exit 1
  fi
  MANIFEST_TEXT="${MANIFEST_TEXT//$NIL_GUID/$SSO_CLIENT_ID}"
fi

# ------------------------------------------------------- unresolved-token gate
unresolved=""
for name in TEAMS_ENV_ID TEAMS_APP_ID TEAMS_TENANT_ID; do
  token='${'"$name"'}'
  case "$MANIFEST_TEXT" in
    *"$token"*) unresolved="$unresolved $name" ;;
  esac
done
case "$MANIFEST_TEXT" in
  *"$NIL_GUID"*) unresolved="$unresolved TEAMS_SSO_CLIENT_ID" ;;
esac

# Catch-all for any token added to the template later without updating this list.
leftover="$(printf '%s' "$MANIFEST_TEXT" | grep -o '\${[A-Za-z_][A-Za-z0-9_]*}' | sort -u | tr '\n' ' ' || true)"

if [[ -n "$unresolved" || -n "$leftover" ]]; then
  echo "error: manifest.json still contains unresolved deployment tokens." >&2
  echo "       unresolved:$unresolved" >&2
  [[ -n "$leftover" ]] && echo "       tokens still in the rendered text: $leftover" >&2
  echo "       Set every variable listed at the top of this script and re-run, e.g." >&2
  echo "         TEAMS_ENV_ID=... TEAMS_APP_ID=... TEAMS_TENANT_ID=... TEAMS_SSO_CLIENT_ID=... ./src/teams/build-package.sh" >&2
  echo "       See src/teams/README.md section 2 for where each value comes from." >&2
  exit 1
fi

# ------------------------------------------------------------------- staging
rm -rf "$STAGE"
mkdir -p "$STAGE"
printf '%s\n' "$MANIFEST_TEXT" > "$STAGE/manifest.json"
cp "${ICONS[@]}" "$STAGE/"

# Fail early on a malformed manifest rather than shipping a package Teams rejects.
if command -v python3 >/dev/null 2>&1; then
  python3 -c "import json,sys; json.load(open('$STAGE/manifest.json'))" \
    || { echo "error: the rendered manifest.json is not valid JSON" >&2; exit 1; }
elif command -v node >/dev/null 2>&1; then
  node -e "JSON.parse(require('fs').readFileSync('$STAGE/manifest.json','utf8'))" \
    || { echo "error: the rendered manifest.json is not valid JSON" >&2; exit 1; }
else
  echo "warning: neither python3 nor node found; skipping manifest JSON check" >&2
fi

rm -f "$PACKAGE"

# -X drops extra file attributes. The zip is created from inside the staging
# directory so every entry is stored as a bare filename at the archive root.
( cd "$STAGE" && zip -q -X "../$PACKAGE" manifest.json "${ICONS[@]}" )

echo "built $SCRIPT_DIR/$PACKAGE"
unzip -l "$PACKAGE"

# Guard: every entry must be a bare filename at the archive root.
if unzip -Z1 "$PACKAGE" | grep -q '/'; then
  echo "error: package contains a nested folder; Teams will reject it" >&2
  exit 1
fi

echo "package layout verified: manifest.json is at the archive root"
