import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('./tls-sealed-postgres.test.mjs', import.meta.url));
const skip = process.getuid?.() === 0 && 'PostgreSQL refuses to run as root';

/** tls-sealed-postgres.test.mjs in a node of its own: its status, its TAP and its summary counts. */
function run(env, execArgv = []) {
  const { NODE_TEST_CONTEXT, ...parent } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...execArgv, '--test-reporter=tap', '--test-timeout=300000', FILE], { env: { ...parent, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (status) => {
      const count = (name) => Number(out.match(new RegExp(`^# ${name} (\\d+)$`, 'm'))?.[1]);
      resolve({ status, out, tests: count('tests'), pass: count('pass'), fail: count('fail') });
    });
  });
}

describe('tls-sealed-postgres.test.mjs reports its tests wherever TMPDIR is (#1410)', { skip }, () => {
  it('a TMPDIR too deep for a Unix-domain socket path: PostgreSQL starts and every test passes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jsh-postgres-tmpdir-'));
    const deep = join(root, 'd'.repeat(64));
    mkdirSync(deep);
    try {
      const r = await run({ TMPDIR: deep });
      assert.equal(r.status, 0, r.out);
      assert.ok(r.tests > 0, r.out);
      assert.equal(r.pass, r.tests, r.out);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a PostgreSQL that doesn't start: the file fails, naming why, rather than ending with status 0 and no tests", async () => {
    const root = mkdtempSync(join(tmpdir(), 'jsh-postgres-nostart-'));
    const inject = join(root, 'no-start.mjs');
    writeFileSync(
      inject,
      `const { default: EmbeddedPostgres } = await import(${JSON.stringify(import.meta.resolve('embedded-postgres'))});
const start = EmbeddedPostgres.prototype.start;
EmbeddedPostgres.prototype.start = function () {
  this.options.postgresFlags = [...this.options.postgresFlags, '-c', 'shared_buffers=none'];
  return start.call(this);
};
`,
    );
    try {
      const r = await run({}, ['--import', inject]);
      assert.notEqual(r.status, 0, r.out);
      assert.ok(r.tests > 0, r.out);
      assert.equal(r.pass, 0, r.out);
      assert.match(r.out, /PostgreSQL didn't start/);
      assert.match(r.out, /shared_buffers/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
