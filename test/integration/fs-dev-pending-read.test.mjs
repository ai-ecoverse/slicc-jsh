import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withJsh } from './helpers.mjs';

const STUCK_MS = 20_000;

describe('a device that has no data or no room yet', () => {
  let jsh;
  let release;
  before(async () => {
    jsh = await withJsh({
      requests: {
        kinds: { ask: {}, upload: {}, answer: {} },
        async handle({ kind, body }) {
          if (kind === 'answer') {
            release('answered');
            return 'ok';
          }
          let bound;
          const outcome = await new Promise((resolve) => {
            release = resolve;
            bound = setTimeout(resolve, STUCK_MS, 'stuck');
          });
          clearTimeout(bound);
          if (kind === 'upload') for await (const _ of body);
          return outcome;
        },
      },
    });
  });
  after(() => jsh?.close());

  const run = (body, start = 'setTimeout(answer, 20);') =>
    jsh.run([
      'node',
      '-e',
      `const fs = require('fs');
      const log = [];
      const answer = () => { log.push('timer'); fs.writeFileSync('/dev/embedder', '{"kind":"answer"}\\n'); };
      (async () => {
        const h = await fs.promises.open('/dev/embedder', 'r+');
        await h.write('{"kind":"ask"}\\n');
        ${start}
        ${body}
        console.log(log.join());
      })();`,
    ]);

  const reads = {
    'FileHandle.read': "const b = Buffer.alloc(64); const { bytesRead, buffer } = await h.read(b, 2, 20); log.push(bytesRead, buffer === b, b.toString('utf8', 2, 2 + bytesRead));",
    'FileHandle.read with options': "const { bytesRead, buffer } = await h.read({ buffer: Buffer.alloc(8) }); log.push(bytesRead, true, String(buffer));",
    'FileHandle.readv': "const b = [Buffer.alloc(3), Buffer.alloc(5), Buffer.alloc(4)]; const { bytesRead } = await h.readv(b); log.push(bytesRead, b[2].every((x) => x === 0), String(b[0]) + b[1]);",
    'FileHandle.readFile': "const s = await h.readFile('utf8'); log.push(s.length, true, s);",
    'fs.read': "await new Promise((done) => fs.read(h.fd, Buffer.alloc(8), (err, n, b) => { log.push(n, err === null, String(b)); done(); }));",
    'fs.readv': "await new Promise((done) => fs.readv(h.fd, [Buffer.alloc(8)], (err, n, b) => { log.push(n, err === null, String(b[0])); done(); }));",
    'fs.readFile': "await new Promise((done) => fs.readFile(h.fd, 'utf8', (err, s) => { log.push(s.length, err === null, s); done(); }));",
    'fs.createReadStream': "let s = ''; for await (const c of fs.createReadStream(null, { fd: h.fd, autoClose: false })) s += c; log.push(s.length, true, s);",
  };
  for (const [name, body] of Object.entries(reads)) {
    it(`${name}: a timer fires while the read waits`, async () => {
      const r = await run(body);
      assert.equal(r.stdout, 'timer,8,true,answered\n', r.stderr);
      assert.equal(r.status, 0, r.stderr);
    });
  }

  const FULL = 'Buffer.alloc(3 << 20)';
  const writes = {
    'FileHandle.write': `log.push((await h.write(${FULL})).bytesWritten);`,
    'FileHandle.writev': `log.push((await h.writev([${FULL}, Buffer.alloc(1)])).bytesWritten - 1);`,
    'FileHandle.writeFile': `const b = ${FULL}; await h.writeFile(b); log.push(b.length);`,
    'fs.write': `await new Promise((done) => fs.write(h.fd, ${FULL}, (err, n) => { log.push(err ?? n); done(); }));`,
    'fs.writev': `await new Promise((done) => fs.writev(h.fd, [${FULL}], (err, n) => { log.push(err ?? n); done(); }));`,
    'fs.writeFile': `await new Promise((done) => fs.writeFile(h.fd, ${FULL}, (err) => { log.push(err ?? 3 << 20); done(); }));`,
    'fs.createWriteStream': `const w = fs.createWriteStream(null, { fd: h.fd, autoClose: false }); await new Promise((done) => w.end(${FULL}, done)); log.push(w.bytesWritten);`,
  };
  for (const [name, body] of Object.entries(writes)) {
    it(`${name}: a timer fires while the write waits`, async () => {
      const r = await jsh.run([
        'node',
        '-e',
        `const fs = require('fs');
        const log = [];
        (async () => {
          const h = await fs.promises.open('/dev/embedder', 'r+');
          await h.write('{"kind":"upload"}\\n');
          setTimeout(() => { log.push('timer'); fs.writeFileSync('/dev/embedder', '{"kind":"answer"}\\n'); }, 20);
          ${body}
          console.log(log.join(), await h.readFile('utf8'));
        })();`,
      ]);
      assert.equal(r.stdout, 'timer,3145728 answered\n', r.stderr);
      assert.equal(r.status, 0, r.stderr);
    });
  }

  it('FileHandle.close waits for the read, as in Node', async () => {
    const r = await run(
      "const read = h.read(Buffer.alloc(8)).then(({ bytesRead }) => log.push('read ' + bytesRead)); await Promise.all([read, h.close().then(() => log.push('closed'))]);"
    );
    assert.equal(r.stdout, 'timer,read 8,closed\n', r.stderr);
  });

  it('a destroyed stream closes once its read is done, as in Node', async () => {
    const r = await run(
      "const s = fs.createReadStream(null, { fd: h.fd }); s.on('data', () => log.push('data')); setTimeout(() => { s.destroy(); log.push('destroyed'); setTimeout(answer, 5); }, 5); await new Promise((done) => s.on('close', done)); log.push('close', s.bytesRead);",
      ''
    );
    assert.equal(r.stdout, 'destroyed,timer,close,0\n', r.stderr);
  });

  it('readFileSync of a descriptor reads what it has open', async () => {
    const r = await jsh.run([
      'node',
      '-e',
      "const fs = require('fs'); const fd = fs.openSync('/dev/embedder', 'r+'); fs.writeSync(fd, '{\"kind\":\"answer\"}\\n'); console.log(fs.readFileSync(fd, 'utf8'));",
    ]);
    assert.equal(r.stdout, 'ok\n', r.stderr);
  });
});
