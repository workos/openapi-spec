#!/usr/bin/env bash
set -euo pipefail

SPEC="spec/open-api-spec.yaml"
LANG=""
OUTPUT=""
NAMESPACE=""
SERVICES=""
BASELINE_REF=""
BASELINE_MODE="overlay"
PUBLIC_CLIENT=""
EXTRA_ARGS=()
TMP_SURFACE=""
TMP_SDK=""
TMP_HEAD_SURFACE=""
TMP_HEAD_SDK=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lang)      LANG="$2";      shift 2 ;;
    --output)    OUTPUT="$2";    shift 2 ;;
    --namespace) NAMESPACE="$2"; shift 2 ;;
    --services)  SERVICES="$2";  shift 2 ;;
    --baseline-ref) BASELINE_REF="$2"; shift 2 ;;
    --baseline-mode) BASELINE_MODE="$2"; shift 2 ;;
    --public-client) PUBLIC_CLIENT="1"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ "$LANG" == "node" ]]; then
  EXTRA_ARGS+=(--config oagen.node.config.ts)
fi

# Scoped generation: forward --services to `oagen generate`. Absent (or empty)
# means full generation — no flag is appended, preserving the default behavior
# every existing caller relies on. An unknown service makes oagen exit non-zero
# with the valid-name list, which `set -euo pipefail` propagates as a job failure.
#
# First canonicalize the list to post-mount names: callers (the dashboard,
# manual dispatches) sometimes pass a raw pre-mount spec tag like
# `UserManagementRedirectUris` (mounts onto `UserManagement`), which oagen
# rejects outright. canonicalize-services folds those onto their post-mount
# target using the same resolution oagen generate applies; genuine typos still
# pass through and fail loudly. Its own failures degrade to the raw list.
#
# canonicalize-services prints an EMPTY list when the selection covers every
# service (the dashboard's "Stage all"). Fall through to full generation then:
# a scoped run disables oagen's pruner, so a resource a mount rule folded away
# would leave its orphaned resource + test files on disk, still calling a client
# accessor the regenerated client no longer has.
#
# A public-client run validates the selection against the public-client
# surface, which holds fewer services than the full spec. canonicalize-services
# gets --public-client and removes the services that the surface does not hold.
# Exit status 3 (EXIT_NO_SURFACE_SERVICE) means that no selected service is on
# the surface. The SDK then has nothing to generate, and the script stops after
# the argument checks below. Full generation is not correct there: it writes
# services that the batch did not select.
NOTHING_IN_SCOPE=""
if [[ -n "$SERVICES" ]]; then
  CANONICALIZE_ARGS=(--spec "$SPEC" --services "$SERVICES")
  if [[ -n "$PUBLIC_CLIENT" ]]; then
    CANONICALIZE_ARGS+=(--public-client)
  fi
  CANONICALIZE_STATUS=0
  SERVICES="$(node "$(dirname "$0")/canonicalize-services.mjs" "${CANONICALIZE_ARGS[@]}")" || CANONICALIZE_STATUS=$?
  if [[ "$CANONICALIZE_STATUS" -eq 3 ]]; then
    NOTHING_IN_SCOPE="1"
  elif [[ "$CANONICALIZE_STATUS" -ne 0 ]]; then
    exit "$CANONICALIZE_STATUS"
  elif [[ -n "$SERVICES" ]]; then
    EXTRA_ARGS+=(--services "$SERVICES")
  fi
fi

# Public-client generation: forward --public-client to `oagen generate`. The
# SDK then holds only the operations the spec marks `x-public-client: true`,
# without the request fields `publicClientOmitFields` names in oagen.config.ts
# (`client_secret`). The mobile SDKs (android, ios) are generated this way and
# their manifests record the mode: a full-mode run refuses to write over them,
# so every caller that targets one of those checkouts must pass the flag.
# sdk-matrix.json carries it as `public_client: true`, and the workflows
# forward it from there.
if [[ -n "$PUBLIC_CLIENT" ]]; then
  EXTRA_ARGS+=(--public-client)
fi

if [[ -z "$LANG" ]]; then
  echo "Usage: sdk-generate.sh --lang <language> --output <path> [--namespace <ns>] [--services <list>] [--baseline-ref <git-ref>] [--baseline-mode overlay|restore] [--public-client]" >&2
  exit 1
fi

if [[ -z "$OUTPUT" ]]; then
  echo "error: required option '--output <dir>' not specified" >&2
  exit 1
fi

if [[ -n "$NOTHING_IN_SCOPE" ]]; then
  echo "sdk-generate.sh: no selected service is on the public-client surface; nothing to generate for $LANG"
  exit 0
fi

# Default namespace: WorkOS for languages whose namespace is a cased type/module
# name (php namespace, Swift module, Kotlin client class), workos for everything
# else. oagen copies --namespace into `namespacePascal` verbatim, so a language
# that renders the namespace as a type name needs the cased form here; the
# android emitter lowercases it independently for Kotlin package segments.
if [[ -z "$NAMESPACE" ]]; then
  if [[ "$LANG" == "php" || "$LANG" == "ios" || "$LANG" == "android" ]]; then
    NAMESPACE="WorkOS"
  else
    NAMESPACE="workos"
  fi
fi

cleanup() {
  local worktree
  for worktree in "$TMP_SDK" "$TMP_HEAD_SDK"; do
    if [[ -n "$worktree" ]]; then
      if git -C "$OUTPUT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        git -C "$OUTPUT" worktree remove --force "$worktree" >/dev/null 2>&1 || true
      fi
      rm -rf "$worktree"
    fi
  done
  local surface
  for surface in "$TMP_SURFACE" "$TMP_HEAD_SURFACE"; do
    if [[ -n "$surface" && -f "$surface" ]]; then
      rm -f "$surface"
    fi
  done
}
trap cleanup EXIT

# Languages whose shipped SDK `oagen extract` can read into an API surface. Keep
# in step with oagen's extractor registry (src/compat/extractor-registry.ts).
EXTRACTABLE_LANGS=" node php python ruby go rust kotlin dotnet "

# A live SDK checkout is the baseline: the surface extracted from it lets the
# emitter keep the names and positions callers already depend on. A scratch
# output directory has no history worth preserving and gets no surface — and a
# scratch directory inside this repository (`.oagen/<lang>/sdk`) is still
# scratch: only the root of its own checkout counts as a live SDK.
is_checkout_root() {
  local top
  top="$(git -C "$1" rev-parse --show-toplevel 2>/dev/null)" || return 1
  [[ "$top" == "$(cd "$1" && pwd -P)" ]]
}
is_live_sdk() {
  [[ "$EXTRACTABLE_LANGS" == *" $LANG "* ]] || return 1
  if [[ "$LANG" == "node" ]]; then
    [[ -f "$1/package.json" && -d "$1/src" ]]
  else
    is_checkout_root "$1"
  fi
}

# Make `--baseline-ref` resolvable in a shallow checkout: a tag that is not
# present locally is fetched on demand. Anything else must already exist.
ensure_ref() {
  git -C "$1" rev-parse --verify --quiet "$2^{commit}" >/dev/null && return 0
  git -C "$1" fetch --quiet --depth 1 origin "refs/tags/$2:refs/tags/$2" >/dev/null 2>&1 || true
  git -C "$1" rev-parse --verify --quiet "$2^{commit}" >/dev/null \
    || { echo "sdk-generate.sh: baseline ref '$2' not found in $1" >&2; exit 1; }
}

# The baseline is the SDK as shipped — HEAD — because that is what callers
# compile against today. `--baseline-ref` names an older tag whose signatures
# must be honored where HEAD's cannot be (a repair release after a broken one).
# How far the tag reaches is `--baseline-mode`:
#
#   overlay (default): the tag's signature wins only where HEAD regressed from
#     it, a parameter the tag had that HEAD lost (`merge-api-surfaces.mjs`).
#     Everything HEAD only added or reordered keeps HEAD's positions. That is
#     the repair for a release whose later signatures callers already compile
#     against: restoring every tag signature would move every parameter
#     shipped since it after the options argument, which is how workos-php#460
#     moved `SSO::getProfileAndToken`'s `$codeVerifier` behind `$options` while
#     v9.4.0 repaired the Pipes upserts (oagen-emitters#292).
#   restore: the tag's signature wins for every method the tag has, reordered
#     or regressed. Every parameter shipped since the tag moves after the
#     options argument, so a positional call written against the tag keeps its
#     meaning everywhere, at the cost of positional calls written against the
#     releases in between. Methods the tag lacks keep HEAD's positions. That is
#     the repair for a release whose own positional order was the break
#     (workos-kotlin v7.5.0 inserted parameters ahead of v7.4.0's,
#     oagen-emitters#297), and a one-release setting: once the repair ships,
#     its HEAD is the surface to preserve and the ref comes back out.
#
# An explicit ref that could not be honored is an error, never a silent no-op —
# `--baseline-ref HEAD` included, since it asks for a surface just as firmly.
case "$BASELINE_MODE" in
  overlay|restore) ;;
  *) echo "sdk-generate.sh: --baseline-mode must be overlay or restore, got '$BASELINE_MODE'" >&2; exit 1 ;;
esac
if [[ "$BASELINE_MODE" == "restore" && -z "$BASELINE_REF" ]]; then
  echo "sdk-generate.sh: --baseline-mode restore needs --baseline-ref" >&2
  exit 1
fi
if [[ -n "$BASELINE_REF" ]]; then
  if [[ "$EXTRACTABLE_LANGS" != *" $LANG "* ]]; then
    echo "sdk-generate.sh: --baseline-ref has no effect for $LANG: oagen has no extractor for it" >&2
    exit 1
  fi
  if ! is_checkout_root "$OUTPUT"; then
    echo "sdk-generate.sh: --baseline-ref needs --output to be the root of an SDK checkout" >&2
    exit 1
  fi
fi
if is_live_sdk "$OUTPUT"; then
  TMP_SURFACE="$(mktemp "${TMPDIR:-/tmp}/oagen-${LANG}-surface.XXXXXX")"
  EXTRACT_SDK="$OUTPUT"
  if is_checkout_root "$OUTPUT"; then
    ensure_ref "$OUTPUT" "${BASELINE_REF:-HEAD}"
    TMP_SDK="$(mktemp -d "${TMPDIR:-/tmp}/oagen-${LANG}-sdk.XXXXXX")"
    git -C "$OUTPUT" worktree add --detach "$TMP_SDK" "${BASELINE_REF:-HEAD}" >/dev/null 2>&1
    EXTRACT_SDK="$TMP_SDK"

    if [[ "$LANG" == "node" && -f "$OUTPUT/.oagen-manifest.json" ]]; then
      RECOVERY_COUNT="$(python3 - <<'PY' "$OUTPUT" "$TMP_SDK"
import json
import pathlib
import shutil
import subprocess
import sys

output = pathlib.Path(sys.argv[1])
head = pathlib.Path(sys.argv[2])
manifest_path = output / '.oagen-manifest.json'
manifest = json.loads(manifest_path.read_text()).get('files', [])
tracked = set(subprocess.check_output(['git', '-C', str(output), 'ls-files', 'src'], text=True).split())
manifest_src = [path for path in manifest if path.startswith('src/')]
has_untracked_manifest_paths = any(path not in tracked for path in manifest_src)

if not has_untracked_manifest_paths:
    print(0)
    raise SystemExit(0)

restored = 0
for rel in manifest_src:
    if rel not in tracked:
        continue
    src = head / rel
    dst = output / rel
    # A scoped run leaves new manifest files untracked. Never replace
    # existing files containing local edits or preserved SDK regions.
    if not src.is_file() or dst.exists() or dst.is_symlink():
        continue
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
    restored += 1

print(restored)
PY
)"
      if [[ "$RECOVERY_COUNT" != "0" ]]; then
        echo "Node SDK recovery: restored $RECOVERY_COUNT tracked manifest files from HEAD"
      fi
    fi
  fi
  npx oagen extract --sdk-path "$EXTRACT_SDK" --lang "$LANG" --output "$TMP_SURFACE" >/dev/null
  # A repair ref that is not HEAD itself is merged onto HEAD's surface rather
  # than replacing it: extract HEAD from its own clean worktree too, then keep
  # the tag's signature for the methods HEAD regressed on (overlay) or for
  # every method the tag has (restore). The merge prints the methods it took
  # from the tag, so the generation log says which signatures the repair ref
  # still governs.
  if [[ -n "$BASELINE_REF" ]] \
    && [[ "$(git -C "$OUTPUT" rev-parse "$BASELINE_REF^{commit}")" != "$(git -C "$OUTPUT" rev-parse "HEAD^{commit}")" ]]; then
    TMP_HEAD_SDK="$(mktemp -d "${TMPDIR:-/tmp}/oagen-${LANG}-head-sdk.XXXXXX")"
    git -C "$OUTPUT" worktree add --detach "$TMP_HEAD_SDK" HEAD >/dev/null 2>&1
    TMP_HEAD_SURFACE="$(mktemp "${TMPDIR:-/tmp}/oagen-${LANG}-head-surface.XXXXXX")"
    npx oagen extract --sdk-path "$TMP_HEAD_SDK" --lang "$LANG" --output "$TMP_HEAD_SURFACE" >/dev/null
    node "$(dirname "$0")/merge-api-surfaces.mjs" \
      --head "$TMP_HEAD_SURFACE" --repair "$TMP_SURFACE" --repair-label "$BASELINE_REF" --output "$TMP_SURFACE" \
      --mode "$BASELINE_MODE"
  fi
  EXTRA_ARGS+=(--api-surface "$TMP_SURFACE")
fi

# `${EXTRA_ARGS[@]+…}` guard: macOS runners still ship bash 3.2, where expanding
# an empty array under `set -u` is a fatal "unbound variable" error. A language
# without an extractor (ios, android, elixir) reaches the exec with EXTRA_ARGS
# still empty unless `--services` was given, which is why the ios job alone was
# affected: it reported success while generating nothing, then ran CI against
# the unmodified checkout.
#
# Not fixable at the trap: with any EXIT trap installed, bash 3.2 hands the
# handler `$?` == 0 for this particular fatal, so even `cleanup() { local s=$?;
# …; exit $s; }` still exits 0. Ordinary command failures are unaffected — they
# propagate through the trap correctly. Avoiding the error is the only fix.
#
# Not `exec`: replacing the shell would skip the EXIT trap, and the baseline
# worktrees and surface files above would outlive every successful run. Under
# `set -e` a failing generate still exits the script with its own status, and
# the trap runs either way.
npx oagen generate --lang "$LANG" --spec "$SPEC" --namespace "$NAMESPACE" --output "$OUTPUT" "${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}"
