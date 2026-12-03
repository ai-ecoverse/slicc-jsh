import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../biome-jsh/', import.meta.url));
const { name, version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const dryRun = process.argv.includes('--dry-run');
const npm = process.env.BIOME_JSH_NPM ?? 'npm';

function run(args, options = {}) {
  return spawnSync(npm, args, { encoding: 'utf8', ...options });
}

const view = run(['view', `${name}@${version}`, 'version']);
if (view.status === 0 && view.stdout.trim() === version) {
  process.stdout.write(`${name}@${version} is already published\n`);
  process.exit(0);
}
const args = ['publish', dir, '--access', 'public', dryRun ? '--dry-run' : '--provenance'];
const res = run(args, { stdio: 'inherit' });
if (res.status !== 0) {
  process.stderr.write(`biome-jsh-publish: npm publish ${name}@${version} failed\n`);
  process.exit(1);
}
