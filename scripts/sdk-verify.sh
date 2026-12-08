#!/usr/bin/env bash
set -euo pipefail

SPEC="spec/open-api-spec.yaml"
LANG=""
OUTPUT=""
PUBLIC_CLIENT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lang)   LANG="$2";   shift 2 ;;
    --output) OUTPUT="$2"; shift 2 ;;
    --public-client) PUBLIC_CLIENT="1"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$LANG" ]]; then
  echo "Usage: sdk-verify.sh --lang <language> [--output <path>] [--public-client]" >&2
  exit 1
fi

if [[ -z "$OUTPUT" ]]; then
  OUTPUT=".oagen/${LANG}/sdk"
fi

# A public-client SDK is verified against the same narrowed surface it was
# generated from; the retry inside `oagen verify` regenerates with the flag too.
if [[ -n "$PUBLIC_CLIENT" ]]; then
  exec npx oagen verify --lang "$LANG" --spec "$SPEC" --output "$OUTPUT" --public-client
fi
exec npx oagen verify --lang "$LANG" --spec "$SPEC" --output "$OUTPUT"
