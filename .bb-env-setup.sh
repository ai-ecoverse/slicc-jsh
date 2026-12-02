#!/usr/bin/env bash
# Setup hook for bb worktrees: bb runs `env bash .bb-env-setup.sh` in each new
# worktree (see `bb guide environments`). CI, npm scripts and the package
# never use it.
#
# On macOS/APFS, if the main checkout already has a root node_modules installed
# from the same package-lock.json, clone it copy-on-write (`cp -c`, a few MB
# instead of ~500 MB) and let `npm install` reconcile it and run `prepare`
# (build + git hooks). Otherwise run a plain `npm ci`.
# Quiet, and it never fails: a setup problem must not block the environment.

set -u

log() { printf '.bb-env-setup.sh: %s\n' "$*" >&2; }

[ -n "${CI:-}" ] && exit 0
[ -f package-lock.json ] || exit 0
command -v npm >/dev/null 2>&1 || { log "npm not found, skipping install"; exit 0; }

out="$(mktemp -t bb-env-setup.XXXXXX 2>/dev/null || mktemp)" || out=/dev/null
trap 'rm -f "$out"' EXIT

# Run quietly; show the tail of the output only on failure.
run() {
  if "$@" >"$out" 2>&1; then return 0; fi
  log "'$*' failed:"; tail -n 20 "$out" >&2; return 1
}

# Only the root node_modules; the ones under test/ are tracked fixtures.
can_clone() {
  [ "$(uname -s)" = Darwin ] || return 1
  [ ! -e node_modules ] || return 1
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  main="$(dirname "$common")"
  [ "$main" != "$(pwd -P)" ] || return 1
  [ -d "$main/node_modules" ] || return 1
  cmp -s package-lock.json "$main/package-lock.json" || return 1
  # clonefile(2) needs APFS and both trees on the same volume.
  [ "$(stat -f %d .)" = "$(stat -f %d "$main")" ] || return 1
  mp="$(df -P . | awk 'NR==2 {print $NF}')"
  mount | grep -q " on $mp (apfs" || return 1
}

if can_clone; then
  if cp -c -R "$main/node_modules" node_modules 2>"$out"; then
    # The clone already matches the lockfile, so a failure here is almost
    # always `prepare` (the build); `npm ci` would wipe the clone and fail
    # the same way, so keep it.
    run npm install --prefer-offline --no-audit --no-fund ||
      log "kept the cloned node_modules; run 'npm install' by hand"
    # npm install must not rewrite the tracked lockfile.
    git diff --quiet -- package-lock.json || git checkout -q -- package-lock.json
    exit 0
  fi
  log "clone failed, falling back to npm ci"
  rm -rf node_modules
fi

run npm ci --no-audit --no-fund || log "npm ci failed; run it by hand"
exit 0
