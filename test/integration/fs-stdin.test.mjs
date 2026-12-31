import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { devPackageFiles, withJshAndSh } from './helpers.mjs';

const PRELUDE = `const fs = require('fs');
const say = (...values) => console.log(...values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))));
const text = (b, n) => b.toString('utf8', 0, n);
const log = [];
const go = () => setTimeout(() => { log.push('timer'); fs.writeFileSync('go', ''); }, 20);
`;
const GO = 'i=0; until [ -e go ] || [ $((i += 1)) -gt 60 ]; do sleep 0.05; done;';
const LATE = `${GO} printf 'abc def'`;

const programs = {
  'fs.read, in parts': [
    LATE,
    "go(); const b = Buffer.alloc(3); const next = () => fs.read(0, b, (err, n) => { log.push(err?.code ?? text(b, n)); if (n) next(); else say(log.join('|')); }); next();",
    'timer|abc| de|f|\n',
  ],
  'fs.readv': [LATE, "go(); const b = [Buffer.alloc(2), Buffer.alloc(3)]; fs.readv(0, b, (err, n) => say(log, err, n, String(b[0]), String(b[1])));", '["timer"] null 5 ab c d\n'],
  'fs.readFile of the descriptor': [LATE, "go(); fs.readFile(0, 'utf8', (err, s) => say(log, err, s));", '["timer"] null abc def\n'],
  'fs.readFile of /dev/stdin': [LATE, "go(); fs.readFile('/dev/stdin', 'utf8', (err, s) => say(log, err, s));", '["timer"] null abc def\n'],
  'createReadStream of /dev/stdin, as the data comes': [
    `printf abc; ${GO} printf ' def'`,
    "fs.createReadStream('/dev/stdin').on('data', (b) => { log.push(String(b)); if (log.length === 1) go(); }).on('close', () => say(log.join('|')));",
    'abc|timer| def\n',
  ],
  'createReadStream of the descriptor': [LATE, "go(); fs.createReadStream(null, { fd: 0 }).on('data', (b) => log.push(String(b))).on('close', () => say(log.join('|')));", 'timer|abc def\n'],
  'promises.open of /dev/stdin': [
    LATE,
    "go(); fs.promises.open('/dev/stdin').then(async (h) => { const { bytesRead, buffer } = await h.read(Buffer.alloc(2)); say(log, text(buffer, bytesRead), await h.readFile('utf8')); await h.close(); });",
    '["timer"] ab c def\n',
  ],
  'readSync, in parts': ["printf 'abc def'", 'const b = Buffer.alloc(3); for (let n; (n = fs.readSync(0, b)); ) say(text(b, n));', 'abc\n de\nf\n'],
  'readSync gives a line before the input ends': [`printf 'line\\n'; ${GO} : > ended`, "const b = Buffer.alloc(9); const n = fs.readSync(0, b); say(fs.existsSync('ended'), text(b, n)); fs.writeFileSync('go', '');", 'false line\n\n'],
  'fs.read in a Worker': [
    "printf 'abc def'",
    `new (require('worker_threads').Worker)("const fs = require('fs'); const b = Buffer.alloc(3); fs.read(0, b, (err, n) => fs.read(0, Buffer.alloc(9), (err, m, rest) => require('worker_threads').parentPort.postMessage([n, String(b), rest.toString('utf8', 0, m)])));", { eval: true }).on('message', say);`,
    '[3,"abc"," def"]\n',
  ],
};

describe('fs and stdin', () => {
  let jsh;
  before(async () => {
    jsh = await withJshAndSh();
    for (const [path, data] of devPackageFiles('@ai-ecoverse/wasm-coreutils')) await jsh.kernel.writeFile(path, data);
  });
  after(() => jsh?.close());

  for (const [name, [input, program, stdout]] of Object.entries(programs)) {
    it(name, async () => {
      await jsh.kernel.writeFile('/os/input.sh', input);
      await jsh.kernel.writeFile('/os/program.cjs', PRELUDE + program);
      const r = await jsh.run(['bash', '-c', 'rm -f go ended; bash input.sh | timeout 30 node program.cjs']);
      assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, { status: 0, stdout, stderr: '' });
    });
  }
});
