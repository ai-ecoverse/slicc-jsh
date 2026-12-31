import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { devPackageFiles, withJshAndSh } from './helpers.mjs';

const PRELUDE = `const fs = require('fs');
const { O_RDONLY, O_WRONLY, O_RDWR, O_NONBLOCK, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
const say = (...values) => console.log(...values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))));
const code = (run) => { try { return run(); } catch (err) { return err.syscall + ' ' + err.code; } };
const take = (fd, max) => { const b = Buffer.alloc(max); return b.toString('utf8', 0, fs.readSync(fd, b)); };
const log = [];
const timer = () => setTimeout(() => { log.push('timer'); fs.writeFileSync('go', ''); }, 20);
const over = (what) => (err) => { log.push(what, err?.code ?? 'ok'); say(log.join()); };
`;
const GO = 'i=0; until [ -e go ] || [ $((i += 1)) -gt 60 ]; do sleep 0.05; done;';
const WRITER = 'printf "one two three" > p';
const READER = 'cat p >&2';
const LATE_WRITER = `${GO} printf late > p`;
const LATE_READER = `${GO} cat p >&2`;

const programs = {
  'readFileSync(fd) reads all of it': [WRITER, "say(fs.readFileSync(fs.openSync('p'), 'utf8'));", 'one two three\n'],
  'readFileSync(fd) reads more than the limit for a device': ['head -c 68000000 /dev/zero > p', "say(fs.readFileSync(fs.openSync('p')).length);", '68000000\n'],
  "openSync 'w', then writes": [
    READER,
    "const fd = fs.openSync('p', 'w'); fs.writeSync(fd, 'a '); fs.writeSync(fd, Buffer.from('b ')); fs.writeFileSync(fd, 'c '); fs.appendFileSync(fd, 'd'); fs.closeSync(fd);",
    '',
    'a b c d',
  ],
  "promises.open 'w', then writes": [
    READER,
    "fs.promises.open('p', 'w').then(async (h) => { say((await h.write('a ')).bytesWritten, (await h.writev([Buffer.from('b '), Buffer.from('c ')])).bytesWritten); await h.appendFile('d '); await h.writeFile('e'); await h.close(); });",
    '2 4\n',
    'a b c d e',
  ],
  'openSync, then several readSync': [
    WRITER,
    "const fd = fs.openSync('p'); const got = []; for (let s; (s = take(fd, 4)); ) got.push(s); say(got);",
    '["one ","two ","thre","e"]\n',
  ],
  'readvSync and readv': [
    WRITER,
    "const fd = fs.openSync('p'); const b = [Buffer.alloc(4), Buffer.alloc(3)]; say(fs.readvSync(fd, b), String(b[0]), String(b[1])); fs.readv(fd, b, (err, n) => say(err, n, String(b[0])));",
    '7 one  two\nnull 6  thr\n',
  ],
  createReadStream: [
    WRITER,
    "const got = []; fs.createReadStream('p', { highWaterMark: 4, encoding: 'utf8' }).on('data', (s) => got.push(s)).on('close', () => say(got));",
    '["one ","two ","thre","e"]\n',
  ],
  'createReadStream with end': [WRITER, "fs.createReadStream('p', { end: 4 }).on('data', (b) => say(String(b)));", 'one t\n'],
  'promises.open, then read': [
    WRITER,
    "fs.promises.open('p').then(async (h) => { const got = []; for (;;) { const { bytesRead, buffer } = await h.read(Buffer.alloc(4)); if (!bytesRead) break; got.push(buffer.toString('utf8', 0, bytesRead)); } say(got); await h.close(); });",
    '["one ","two ","thre","e"]\n',
  ],
  "openSync 'r+', write, then read": [
    ':',
    "const fd = fs.openSync('p', 'r+'); fs.writeSync(fd, 'self '); fs.writeSync(fd, 'again'); say(take(fd, 5), take(fd, 20));",
    'self  again\n',
  ],
  createWriteStream: [
    READER,
    "const w = fs.createWriteStream('p'); w.write('a '); w.write('b '); w.end('c').on('close', () => say('closed', w.bytesWritten));",
    'closed 5\n',
    'a b c',
  ],
  'a write stream that ends without data': [
    READER,
    "const w = fs.createWriteStream('p').end(); for (const e of ['open', 'finish', 'close']) w.on(e, () => say(e));",
    'open\nfinish\nclose\n',
  ],
  'O_NONBLOCK alone on the FIFO': [
    ':',
    `say(code(() => fs.openSync('p', O_WRONLY | O_NONBLOCK)));
    const r = fs.openSync('p', O_RDONLY | O_NONBLOCK); say('no writer', take(r, 8));
    const w = fs.openSync('p', O_WRONLY | O_NONBLOCK); say(code(() => take(r, 8)));
    fs.writeSync(w, 'xyz'); say(take(r, 2), take(r, 8));
    say(code(() => { for (;;) fs.writeSync(w, Buffer.alloc(100000)); }));`,
    'open ENXIO\nno writer \nread EAGAIN\nxy z\nwrite EAGAIN\n',
  ],
  'O_NONBLOCK, callbacks and promises': [
    ':',
    `(async () => {
      say(await fs.promises.open('p', O_WRONLY | O_NONBLOCK).catch((err) => err.code));
      const r = await fs.promises.open('p', O_RDONLY | O_NONBLOCK); const w = await fs.promises.open('p', 'w');
      say(await r.read(Buffer.alloc(8)).catch((err) => err.code)); await w.write('xyz'); say((await r.read(Buffer.alloc(8))).bytesRead);
      fs.read(r.fd, Buffer.alloc(8), (err) => say(err.code));
    })();`,
    'ENXIO\nEAGAIN\n3\nEAGAIN\n',
  ],
  'createReadStream waits for a writer': [LATE_WRITER, "timer(); fs.createReadStream('p').on('open', () => log.push('open')).on('data', (b) => log.push(String(b))).on('close', over('close'));", 'timer,open,late,close,ok\n'],
  'createWriteStream waits for a reader': [LATE_READER, "timer(); fs.createWriteStream('p').on('open', () => log.push('open')).on('close', over('close')).end('late');", 'timer,open,close,ok\n', 'late'],
  'fs.open waits for a writer': [LATE_WRITER, "timer(); fs.open('p', (err, fd) => { log.push(fs.readFileSync(fd, 'utf8')); over('open')(err); });", 'timer,late,open,ok\n'],
  'promises.open waits for a reader': [LATE_READER, "timer(); fs.promises.open('p', 'w').then((h) => h.write('late').then(() => h.close())).then(over('written'));", 'timer,written,ok\n', 'late'],
  'fs.readFile waits for a writer': [LATE_WRITER, "timer(); fs.readFile('p', 'utf8', (err, s) => over(s)(err));", 'timer,late,ok\n'],
  'fs.writeFile waits for a reader': [LATE_READER, "timer(); fs.writeFile('p', 'late', over('written'));", 'timer,written,ok\n', 'late'],
  'fs.appendFile waits for a reader': [LATE_READER, "timer(); fs.appendFile('p', 'late', over('written'));", 'timer,written,ok\n', 'late'],
  'promises.writeFile waits for a reader': [LATE_READER, "timer(); fs.promises.writeFile('p', 'late').then(over('written'));", 'timer,written,ok\n', 'late'],
  'promises.appendFile waits for a reader': [LATE_READER, "timer(); fs.promises.appendFile('p', 'late').then(over('written'));", 'timer,written,ok\n', 'late'],
  'fs.read waits for data': [`{ ${GO} printf late; } > p`, "const fd = fs.openSync('p'); timer(); fs.read(fd, Buffer.alloc(9), (err, n) => over(n)(err));", 'timer,4,ok\n'],
  'fs.write waits for room': [`{ ${GO} wc -c | tr -d ' ' >&2; } < p`, "const fd = fs.openSync('p', 'w'); timer(); fs.write(fd, Buffer.alloc(300000), (err, n) => over(n)(err));", 'timer,300000,ok\n', '300000\n'],
  'fs.writev waits for room': [`{ ${GO} wc -c | tr -d ' ' >&2; } < p`, "const fd = fs.openSync('p', 'w'); timer(); fs.writev(fd, [Buffer.alloc(200000), Buffer.alloc(100000)], (err, n) => over(n)(err));", 'timer,300000,ok\n', '300000\n'],
  'both ends in one process': [
    ':',
    "let n = 0; fs.createReadStream('p').on('data', (b) => { n += b.length; }).on('close', () => say(n)); const w = fs.createWriteStream('p'); w.write(Buffer.alloc(200000)); w.end(Buffer.alloc(100000));",
    '300000\n',
  ],
  'a stream destroyed while its open waits closes once it is open': [
    LATE_WRITER,
    "const r = fs.createReadStream('p').on('open', () => say('open')).on('data', () => say('data')).on('close', () => say('close', r.fd)); setTimeout(() => { r.destroy(); say('destroyed'); fs.writeFileSync('go', ''); }, 20);",
    'destroyed\nopen\nclose null\n',
  ],
  'a position is ESPIPE': [
    ':',
    `const fd = fs.openSync('p', 'r+'); fs.writeSync(fd, 'abc'); const b = Buffer.from('x');
    say(code(() => fs.readSync(fd, b, 0, 1, 0)), code(() => fs.readSync(fd, b, 0, 1, 1)), code(() => fs.writeSync(fd, b, 0, 1, 0)));
    fs.read(fd, b, 0, 1, 2, (err) => { say(err.code); fs.write(fd, b, 0, 1, 2, (err) => { say(err.code); fs.readv(fd, [b], 1, (err) => { say(err.code); fs.readv(fd, [b], -1, (err, n) => say(err, n)); }); }); });`,
    'read ESPIPE read ESPIPE write ESPIPE\nESPIPE\nESPIPE\nESPIPE\nnull 1\n',
  ],
  'createReadStream with start is ESPIPE': [WRITER, "fs.createReadStream('p', { start: 2 }).on('error', (err) => say(err.syscall, err.code)).resume();", 'read ESPIPE\n'],
  'fstat, also once it is unlinked': [
    ':',
    "const fd = fs.openSync('p', 'r+'); const st = fs.fstatSync(fd); say(st.isFIFO(), st.isFile(), st.size); fs.unlinkSync('p'); say(fs.fstatSync(fd).isFIFO(), fs.fstatSync(fd).nlink);",
    'true false 0\ntrue 0\n',
  ],
  'flags and links': [
    ':',
    `fs.symlinkSync('p', 'l');
    say(code(() => fs.openSync('p', 'wx')), code(() => fs.openSync('p', O_RDONLY | O_DIRECTORY)), code(() => fs.openSync('l', O_RDWR | O_NOFOLLOW)));
    const fd = fs.openSync('l', 'r+'); fs.writeSync(fd, 'x'); fs.writeSync(fd, 'y'); say(take(fd, 8)); fs.unlinkSync('l');`,
    'open EEXIST open ENOTDIR open ELOOP\nxy\n',
  ],
  'a write without a reader is EPIPE': ['head -c 1 p > /dev/null', "const fd = fs.openSync('p', 'w'); say(code(() => { for (;;) fs.writeSync(fd, Buffer.alloc(65536)); }));", 'write EPIPE\n'],
  'a stream without a reader is EPIPE': [
    'head -c 1 p > /dev/null',
    "const w = fs.createWriteStream('p').on('error', (err) => say(err.syscall, err.code)); const more = (err) => { if (!err) w.write(Buffer.alloc(65536), more); }; more();",
    'write EPIPE\n',
  ],
  "a child's stdin": [WRITER, "say(String(require('child_process').spawnSync('cat', { stdio: [fs.openSync('p'), 'pipe', 'inherit'] }).stdout));", 'one two three\n'],
  "a child's stdout": [
    READER,
    "const fd = fs.openSync('p', 'w'); fs.writeSync(fd, 'parent '); require('child_process').spawnSync('printf', ['child '], { stdio: ['ignore', fd, 'inherit'] }); fs.writeSync(fd, 'end');",
    '',
    'parent child end',
  ],
};

describe('a FIFO, with another program at its other end', () => {
  let jsh;
  before(async () => {
    jsh = await withJshAndSh();
    for (const [path, data] of devPackageFiles('@ai-ecoverse/wasm-coreutils')) await jsh.kernel.writeFile(path, data);
  });
  after(() => jsh?.close());

  const run = async (other, program) => {
    await jsh.kernel.writeFile('/os/other.sh', other);
    await jsh.kernel.writeFile('/os/program.cjs', PRELUDE + program);
    return jsh.run(['bash', '-c', 'rm -f p go; mkfifo p; timeout 30 bash other.sh & timeout 30 node program.cjs; status=$?; wait; exit $status']);
  };

  for (const [name, [other, program, stdout, stderr = '']] of Object.entries(programs)) {
    it(name, async () => {
      const r = await run(other, program);
      assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, { status: 0, stdout, stderr });
    });
  }

  it('truncating it is EINVAL, as on Linux', async () => {
    const r = await run(':', "say(code(() => fs.ftruncateSync(fs.openSync('p', 'r+'), 0)), code(() => fs.truncateSync('p', 0)));");
    assert.equal(r.stdout, 'ftruncate EINVAL ftruncate EINVAL\n', r.stderr);
  });
});
