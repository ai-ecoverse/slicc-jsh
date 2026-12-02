#!/usr/bin/env bash
set -u

log() { printf '.bb-env-setup.sh: %s\n' "$*" >&2; }

[ -n "${CI:-}" ] && exit 0
[ -f package-lock.json ] || exit 0
command -v npm >/dev/null 2>&1 || { log "npm not found, skipping install"; exit 0; }

out="$(mktemp -t bb-env-setup.XXXXXX 2>/dev/null || mktemp 2>/dev/null)" || out=
trap '[ -z "$out" ] || rm -f "$out"' EXIT

run() {
  if "$@" >"${out:-/dev/null}" 2>&1; then return 0; fi
  log "'$*' failed:"
  [ -z "$out" ] || tail -n 20 "$out" >&2
  return 1
}

can_clone() {
  [ "$(uname -s)" = Darwin ] || return 1
  [ ! -e node_modules ] || return 1
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  main="$(dirname "$common")"
  [ "$main" != "$(pwd -P)" ] || return 1
  [ -d "$main/node_modules" ] || return 1
  cmp -s package-lock.json "$main/package-lock.json" || return 1
  [ "$(stat -f %d .)" = "$(stat -f %d "$main")" ] || return 1
  mp="$(df -P . | awk 'NR==2 {print $NF}')"
  mount | grep -q " on $mp (apfs" || return 1
}

if can_clone; then
  if cp -c -R "$main/node_modules" node_modules 2>"${out:-/dev/null}"; then
    run npm install --prefer-offline --no-audit --no-fund ||
      log "kept the cloned node_modules; run 'npm install' by hand"
    git diff --quiet -- package-lock.json || git checkout -q -- package-lock.json
    exit 0
  fi
  log "clone failed, falling back to npm ci"
  rm -rf node_modules
fi

run npm ci --no-audit --no-fund || log "npm ci failed; run it by hand"
exit 0
