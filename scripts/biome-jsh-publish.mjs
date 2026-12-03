import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../biome-jsh/', import.meta.url));
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const { name } = pkg;
const dryRun = process.argv.includes('--dry-run');
const npm = process.env.BIOME_JSH_NPM ?? 'npm';

class Failure extends Error {}

function run(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', ...options });
}

function parts(version) {
  return version.split('.').map(Number);
}

function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  const at = x.findIndex((n, i) => n !== y[i]);
  return at !== -1 && x[at] > y[at];
}

function unpack(work, spec, into) {
  const dest = join(work, into);
  mkdirSync(dest);
  const packed = run(npm, ['pack', spec, '--pack-destination', dest], { stdio: ['ignore', 'ignore', 'pipe'] });
  const tgz = packed.status === 0 && readdirSync(dest).find((file) => file.endsWith('.tgz'));
  if (!tgz) throw new Failure(`npm pack ${spec} failed\n${packed.stderr}`);
  if (run('tar', ['-xzf', join(dest, tgz), '-C', dest]).status !== 0) throw new Failure(`can't unpack ${spec}`);
  return join(dest, 'package');
}

function contents(root) {
  const files = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const rel = relative(root, path);
    const data =
      rel === 'package.json'
        ? JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), version: undefined })
        : readFileSync(path, 'base64');
    files.push([rel, data]);
  }
  return JSON.stringify(files.sort(([a], [b]) => (a < b ? -1 : 1)));
}

function publish(work) {
  const view = run(npm, ['view', name, 'version']);
  const latest = view.stdout.trim();
  if (view.status !== 0 || !latest) throw new Failure(`npm view ${name} failed`);
  let target = dir;
  let version = pkg.version;
  if (!newer(version, latest)) {
    const shipped = unpack(work, dir, 'local');
    if (contents(shipped) === contents(unpack(work, `${name}@${latest}`, 'latest'))) {
      process.stdout.write(`${name}@${latest} already ships biome-jsh/\n`);
      return;
    }
    const [major, minor, patch] = parts(latest);
    version = `${major}.${minor}.${patch + 1}`;
    writeFileSync(join(shipped, 'package.json'), `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);
    target = shipped;
  }
  const args = ['publish', target, '--access', 'public', dryRun ? '--dry-run' : '--provenance'];
  if (run(npm, args, { stdio: 'inherit' }).status !== 0) throw new Failure(`npm publish ${name}@${version} failed`);
}

const work = mkdtempSync(join(tmpdir(), 'biome-jsh-publish-'));
try {
  publish(work);
} catch (err) {
  if (!(err instanceof Failure)) throw err;
  process.stderr.write(`biome-jsh-publish: ${err.message}\n`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
