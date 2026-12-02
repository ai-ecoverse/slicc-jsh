import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { root } from './run-script.mjs';

const script = join(root, '.bb-env-setup.sh');
const lock = '{"name":"x","lockfileVersion":3,"packages":{}}\n';
const fixture = 'test/fixtures/pkg/node_modules/dep/index.js';

const stubs = {
  mktemp: '[ -z "${STUB_MKTEMP_FAIL:-}" ] || exit 1; exec /usr/bin/mktemp "$@"',
  rm: 'echo "rm $*" >>"$STUB_LOG"; exec /bin/rm "$@"',
  uname: 'echo "${STUB_UNAME:-Darwin}"',
  stat: 'case "$3" in */main) echo "${STUB_MAIN_DEV:-1}" ;; *) echo 1 ;; esac',
  df: 'echo "Filesystem 512-blocks Used Available Capacity Mounted on"; echo "/dev/disk1 1 1 1 1% /stubmp"',
  mount: 'echo "/dev/disk1 on /stubmp (${STUB_FS:-apfs}, local, journaled)"',
  cp: [
    'echo "cp $*" >>"$STUB_LOG"',
    'if [ -n "${STUB_CP_FAIL:-}" ]; then mkdir -p "$4"; touch "$4/partial"; echo "cp: clonefile failed" >&2; exit 1; fi',
    'exec /bin/cp -R "$3" "$4"',
  ].join('\n'),
  npm: [
    'echo "npm $*" >>"$STUB_LOG"',
    'case "$1" in',
    '  install) echo "rewritten" >>package-lock.json; touch node_modules/.installed ;;',
    '  ci) mkdir -p node_modules; touch node_modules/.from-ci ;;',
    'esac',
    'case " ${STUB_NPM_FAIL:-} " in *" $1 "*) echo "npm error lifecycle script failed"; exit 1 ;; esac',
  ].join('\n'),
};

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv(),
  });
}

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'CI' || key === 'NODE_ENV' || key.startsWith('BB_') || key.startsWith('GIT_') || key.startsWith('STUB_')) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function setup(t, { mainModules = true, wtLock = lock } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bb-env-setup-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, 'main');
  const wt = join(dir, 'wt');
  const bin = join(dir, 'bin');
  mkdirSync(join(main, 'test/fixtures/pkg/node_modules/dep'), { recursive: true });
  writeFileSync(join(main, 'package-lock.json'), lock);
  writeFileSync(join(main, fixture), 'module.exports = 1;\n');
  git(main, 'init', '-q');
  git(main, 'add', 'package-lock.json', fixture);
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', wt);
  if (mainModules) {
    mkdirSync(join(main, 'node_modules/dep'), { recursive: true });
    writeFileSync(join(main, 'node_modules/dep/index.js'), 'main\n');
  }
  if (wtLock !== lock) writeFileSync(join(wt, 'package-lock.json'), wtLock);
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const run = (extra = {}) => {
    const r = spawnSync('bash', [script], {
      cwd: wt,
      encoding: 'utf8',
      env: cleanEnv({ PATH: `${bin}${delimiter}${process.env.PATH}`, STUB_LOG: log, ...extra }),
    });
    const lines = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    return { ...r, calls: lines.filter((c) => !c.startsWith('rm ')), rms: lines.filter((c) => c.startsWith('rm ')) };
  };
  return { main, wt, run };
}

const fixtureUntouched = (wt) => {
  assert.equal(readFileSync(join(wt, fixture), 'utf8'), 'module.exports = 1;\n');
  assert.equal(git(wt, 'status', '--porcelain', '--', 'test'), '');
};

test('.bb-env-setup.sh clones the main checkout node_modules on APFS and keeps the tracked lockfile and fixtures', (t) => {
  const { main, wt, run } = setup(t);
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, [
    `cp -c -R ${main}/node_modules node_modules`,
    'npm install --prefer-offline --no-audit --no-fund',
  ]);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
  assert.ok(existsSync(join(wt, 'node_modules/.installed')));
  assert.equal(readFileSync(join(wt, 'package-lock.json'), 'utf8'), lock);
  assert.equal(git(wt, 'status', '--porcelain', '--', 'package-lock.json'), '');
  fixtureUntouched(wt);
});

for (const [what, opts, env] of [
  ['off macOS', {}, { STUB_UNAME: 'Linux' }],
  ['on a volume that is not APFS', {}, { STUB_FS: 'hfs' }],
  ['when the main checkout is on another volume', {}, { STUB_MAIN_DEV: '2' }],
  ['when the lockfiles differ', { wtLock: `${lock} ` }, {}],
  ['when the main checkout has no node_modules', { mainModules: false }, {}],
]) {
  test(`.bb-env-setup.sh runs npm ci and does not clone ${what}`, (t) => {
    const { wt, run } = setup(t, opts);
    const r = run(env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.deepEqual(r.calls, ['npm ci --no-audit --no-fund']);
    assert.ok(existsSync(join(wt, 'node_modules/.from-ci')));
    fixtureUntouched(wt);
  });
}

test('.bb-env-setup.sh leaves an existing node_modules to npm ci', (t) => {
  const { wt, run } = setup(t);
  mkdirSync(join(wt, 'node_modules'));
  writeFileSync(join(wt, 'node_modules/own'), '');
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, ['npm ci --no-audit --no-fund']);
  assert.ok(existsSync(join(wt, 'node_modules/own')));
});

test('.bb-env-setup.sh removes a failed clone and falls back to npm ci', (t) => {
  const { wt, run } = setup(t);
  const r = run({ STUB_CP_FAIL: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /clone failed, falling back to npm ci/);
  assert.equal(r.calls.length, 2);
  assert.match(r.calls[0], /^cp -c -R /);
  assert.equal(r.calls[1], 'npm ci --no-audit --no-fund');
  assert.ok(!existsSync(join(wt, 'node_modules/partial')));
  assert.ok(existsSync(join(wt, 'node_modules/.from-ci')));
});

test('.bb-env-setup.sh keeps the clone and exits 0 when npm install fails after it', (t) => {
  const { wt, run } = setup(t);
  const r = run({ STUB_NPM_FAIL: 'install' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /'npm install --prefer-offline --no-audit --no-fund' failed:\nnpm error lifecycle script failed\n/);
  assert.match(r.stderr, /kept the cloned node_modules; run 'npm install' by hand/);
  assert.equal(r.calls.filter((c) => c.startsWith('npm ci')).length, 0);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
  assert.equal(readFileSync(join(wt, 'package-lock.json'), 'utf8'), lock);
  fixtureUntouched(wt);
});

test('.bb-env-setup.sh exits 0 when npm ci fails', (t) => {
  const { run } = setup(t, { mainModules: false });
  const r = run({ STUB_NPM_FAIL: 'ci' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /'npm ci --no-audit --no-fund' failed:\nnpm error lifecycle script failed\n/);
  assert.match(r.stderr, /npm ci failed; run it by hand/);
});

test('.bb-env-setup.sh still installs, and removes no file it did not create, when mktemp fails', (t) => {
  const { wt, run } = setup(t);
  const r = run({ STUB_MKTEMP_FAIL: '1', STUB_NPM_FAIL: 'install' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /'npm install --prefer-offline --no-audit --no-fund' failed:\n/);
  assert.deepEqual(r.rms, []);
  assert.ok(existsSync(join(wt, 'node_modules/.installed')));
});

test('.bb-env-setup.sh installs nothing under CI', (t) => {
  const { wt, run } = setup(t);
  const r = run({ CI: 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, []);
  assert.ok(!existsSync(join(wt, 'node_modules')));
});

test('.bb-env-setup.sh is not shipped in the package', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(!pkg.files.some((f) => f.includes('bb-env')));
  assert.ok(!Object.values(pkg.scripts).some((s) => s.includes('bb-env')));
});
