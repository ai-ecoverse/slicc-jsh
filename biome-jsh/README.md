# biome-jsh — a jsh-aware Biome runner

Biome's CLI ignores `.jsh` / `.bsh` files, so linting them means renaming each
one to `.js` first. But SLICC shell scripts run as an **AsyncFunction body**: top-level `await`
**and** top-level `return` are both valid. A naive rename makes Biome parse the body as a module
and emit a bogus error:

```
× Illegal return statement outside of a function
```

`biome-jsh` fixes this. For every `.jsh` / `.bsh` file it:

1. wraps the body in `async function __slicc() { … }` (the same shape the
   runtime uses), so top-level `await`/`return` parse cleanly. A `#!` shebang
   on the very first line (e.g. `#!/usr/bin/env jsh`, which every jsh runtime
   accepts) stays above the wrapper, together with the blank lines right after
   it, because Biome only accepts a hashbang at the start of a file;
2. writes the wrapped content to a temp `.js` file and runs Biome on it in
   **file mode** with `--reporter=github`;
3. shifts every diagnostic back onto the real file — the wrapper prefix is one
   newline-terminated line at column 0, so only the line number moves (columns
   are already correct) — and rewrites the temp path to the real `.jsh` path.
   `format` strips the wrapper again and puts a hoisted shebang back.

`.js` / `.ts` / `.json` / … files pass straight through, unwrapped.

This is the single jsh-aware runner meant to replace the ad-hoc
"copy-to-`.js`, lint, rename back" hack in downstream CI (e.g.
ai-ecoverse/skills). The wrap/unwrap/span-shift logic in
[`jsh-biome-source.mjs`](./jsh-biome-source.mjs) is a byte-aligned mirror of
SLICC 6's in-app Biome command (the WASM path); this CLI is the binary path.

## Usage

```sh
biome-jsh check  [paths...]           # lint + format-check (github reporter)
biome-jsh lint   [paths...]           # lint only, no format-check
biome-jsh format [paths...]           # print formatted output to stdout
biome-jsh format --write [paths...]   # format files in place
```

Paths may be files or directories (walked recursively; `node_modules` and
`.git` skipped). `check` exits non-zero when any file has an error or is not
formatted; `lint` skips the format-check (useful for repos that don't enforce
formatting on legacy files). Both emit GitHub Actions annotations on stdout so
CI surfaces them inline.

```sh
biome-jsh check skills/
```

## Relationship to the in-app `biome` command

`biome-jsh` and the in-app wrapper share byte-aligned `.jsh`/`.bsh`
wrap/unwrap/span-shift helpers, but they are intentionally different frontends:

- `biome-jsh` runs the native `@biomejs/biome` binary and uses its normal upward
  config discovery. The in-app command loads the WASM API and implements VFS
  discovery plus an explicit `--config-path`.
- `biome-jsh check` and `lint` always request GitHub Actions annotations. The
  in-app command converts the WASM API's HTML diagnostics to plain text.
- `biome-jsh` supports `check`, `lint`, `format`, and `format --write`; it does
  not implement the in-app `format --check`, `--config-path`, or
  `--stdin-file-path` flags. Use `biome-jsh check` for a format gate.
- `biome-jsh` exits `1` for errors, missing files, or unformatted files; warning
  annotations alone do not fail it. The in-app command exits `1` for warnings too.

## Biome binary

`@biomejs/biome` is a declared dependency but the binary is **resolved at
runtime**, not bundled: `biome-jsh` looks for `node_modules/.bin/biome` walking
up from the current directory and from its own location, or uses `$BIOME_BIN`.
Any already-installed Biome is reused, so no fresh install is required.

## Published package

Published to npm as **`@ai-ecoverse/biome-jsh`** (public, with provenance)
from [slicc-jsh](https://github.com/ai-ecoverse/slicc-jsh)'s `ci.yml`: after
each slicc-jsh release, its `after-release` step packs this directory and
publishes it when what it ships differs from npm's latest version, as that
version's next patch unless its `package.json` names a newer one, so a change,
a Renovate update included, ships without a version bump, and an unchanged
package is never republished. Versions up to 6.260.23 came from
SLICC 6's release in ai-ecoverse/slicc and carry SLICC release numbers;
this line continues from there, with 6.260.24 the first version from slicc-jsh. Downstream repos consume it as a dev dependency:

```sh
npm i -D @ai-ecoverse/biome-jsh
```

then run `npx biome-jsh check <paths>` in CI — it reuses the repo's own
already-installed `@biomejs/biome`, so there's nothing to rename and no false
`return`/`await` parse errors.

## Layout

| File                   | Role                                                            |
| ---------------------- | --------------------------------------------------------------- |
| `biome-jsh.mjs`        | CLI entry (I/O: file walking, temp files, spawning Biome).      |
| `lib.mjs`              | Pure logic: github-annotation parse / shift / rewrite.          |
| `jsh-biome-source.mjs` | Pure wrap / unwrap / span-shift helpers (mirror of SLICC 6).    |

slicc-jsh's `test/integration/biome-jsh.test.mjs` runs the CLI against the
real Biome binary.
