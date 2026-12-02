import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { fetchCommit, retried } from '../browser/fetch.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

describe('a test-time fetch from GitHub: retried on a transient failure, failing with the last error when it keeps failing', () => {
  let work;
  let url;
  let sha;

  before(() => {
    work = mkdtempSync(join(tmpdir(), 'jsh-fetch-retry-'));
    const origin = join(work, 'origin');
    execFileSync('git', ['init', '-q', origin]);
    writeFileSync(join(origin, 'SKILL.md'), 'a skill\n');
    git(origin, 'add', 'SKILL.md');
    git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'skill');
    sha = git(origin, 'rev-parse', 'HEAD');
    url = pathToFileURL(origin).href;
  });

  after(() => rmSync(work, { recursive: true, force: true }));

  const gateway = (failures) => {
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args[0]);
      if (args[0] === 'fetch' && calls.filter((c) => c === 'fetch').length <= failures) {
        throw new Error(`Command failed: git ${args.join(' ')}\nerror: RPC failed; HTTP 504 curl 22 The requested URL returned error: 504`);
      }
      return execFileSync('git', args, { cwd, stdio: 'pipe' });
    };
    return { calls, run };
  };

  it('checks the commit out after two 504s', async () => {
    const dir = mkdtempSync(join(work, 'checkout-'));
    const { calls, run } = gateway(2);
    await fetchCommit(dir, url, sha, { git: run, delay: 0 });
    assert.deepEqual(calls, ['init', 'fetch', 'fetch', 'fetch', 'checkout']);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), sha);
    assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), 'a skill\n');
  });

  it('fails after three 504s with the last attempt\'s error and checks nothing out', async () => {
    const dir = mkdtempSync(join(work, 'checkout-'));
    const { calls, run } = gateway(3);
    await assert.rejects(fetchCommit(dir, url, sha, { git: run, delay: 0 }), (err) => {
      assert.match(err.message, /^git fetch .+: 3 attempts failed; the last: Command failed: git fetch .+HTTP 504/s);
      assert.match(err.cause.message, /HTTP 504/);
      return true;
    });
    assert.deepEqual(calls, ['init', 'fetch', 'fetch', 'fetch']);
  });

  it('fails with git\'s own error for a commit the remote does not have', async () => {
    const dir = mkdtempSync(join(work, 'checkout-'));
    await assert.rejects(fetchCommit(dir, url, '0'.repeat(40), { delay: 0 }), (err) => {
      assert.match(err.message, /: 3 attempts failed; the last: Command failed: git fetch -q --depth 1 /);
      assert.match(String(err.cause.stderr), /0{40}/);
      return true;
    });
  });

  it('reports the error of the last attempt, not the first', async () => {
    let n = 0;
    await assert.rejects(
      retried('step', (attempt) => {
        n = attempt;
        throw new Error(`failure ${attempt}`);
      }, { attempts: 4, delay: 0 }),
      { message: 'step: 4 attempts failed; the last: failure 4' }
    );
    assert.equal(n, 4);
  });

  it('waits longer before each further attempt', async () => {
    const starts = [];
    const begin = performance.now();
    await retried('step', (attempt) => {
      starts.push(performance.now() - begin);
      if (attempt < 3) throw new Error('transient');
      return 'done';
    }, { delay: 20 }).then((v) => assert.equal(v, 'done'));
    assert.equal(starts.length, 3);
    assert.ok(starts[1] - starts[0] >= 19, `first wait ${starts[1] - starts[0]}`);
    assert.ok(starts[2] - starts[1] >= 39, `second wait ${starts[2] - starts[1]}`);
  });
});
