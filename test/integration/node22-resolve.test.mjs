import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runNode } from './run-script.mjs';

const fakeNpx = `#!/usr/bin/env node
const flagged = process.argv.includes('--allow-scripts=node');
const mode = process.env.FAKE_NPM;
if (mode === '11.19' && flagged) {
  process.stderr.write('npm error code EALLOWSCRIPTS\\n');
  process.exit(1);
}
if (mode === 'broken') {
  process.stderr.write(flagged ? 'flagged failed\\n' : 'unflagged failed\\n');
  process.exit(1);
}
const installed = require('node:path').join(__dirname, 'installed-without-scripts');
if (mode === '12' && !flagged) require('node:fs').writeFileSync(installed, '');
const stale = mode === '12' && require('node:fs').existsSync(installed);
process.stdout.write((stale ? process.execPath : process.env.FAKE_NODE22) + '\\n');
`;

function fakes(t) {
  const dir = mkdtempSync(join(tmpdir(), 'node22-resolve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'npx'), fakeNpx);
  chmodSync(join(dir, 'npx'), 0o755);
  const node22 = join(dir, 'fake-node22');
  writeFileSync(node22, '#!/bin/sh\necho v22.22.0\n');
  chmodSync(node22, 0o755);
  return { dir, node22 };
}

const resolve = (t, { dir, node22 }, mode) =>
  runNode(
    t,
    ['--input-type=module', '-e', "import { node22Bin } from './scripts/node22.mjs'; console.log('bin=' + node22Bin());"],
    { NODE22: '', FAKE_NPM: mode, FAKE_NODE22: node22, PATH: `${dir}:${process.env.PATH}` },
  );

for (const mode of ['11.19', '12']) {
  test(`a cold-cache npx of npm ${mode} resolves Node 22, whether it rejects --allow-scripts or needs it (#1415)`, async (t) => {
    const f = fakes(t);
    const r = await resolve(t, f, mode);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`^bin=${f.node22}$`, 'm'), r.out);
  });
}

test('when npx fails with and without --allow-scripts, the error names both attempts (#1415)', async (t) => {
  const r = await resolve(t, fakes(t), 'broken');
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /npx --allow-scripts=node node@22\.22\.0: flagged failed/, r.out);
  assert.match(r.out, /npx node@22\.22\.0: unflagged failed/, r.out);
});
