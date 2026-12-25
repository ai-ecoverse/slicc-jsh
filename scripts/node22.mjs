/**
 * The host Node 22.22.0 the baselines run on (goldens, jsh parity, cert,
 * compare). $NODE22 names it when it is installed already (CI: setup-node);
 * otherwise `npx -y --allow-scripts=node node@22.22.0` fetches it once (without
 * the flag when that fails, as on npm 11.19), and its binary is run directly
 * from then on. Resolving it is bounded, so a stalled fetch fails
 * the run with a message instead of hanging it.
 */
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

export const NODE22_VERSION = '22.22.0';
const RESOLVE_TIMEOUT_MS = 180_000;

let bin;

function versionError(path) {
  const v = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  if (v.status === 0 && v.stdout.trim() === `v${NODE22_VERSION}`) return null;
  return `${path} is not Node ${NODE22_VERSION}: ${v.error?.message ?? v.stdout.trim()}`;
}

export function node22Bin() {
  if (bin) return bin;
  const fromEnv = process.env.NODE22;
  if (fromEnv) {
    const e = versionError(fromEnv);
    if (e) throw new Error(`$NODE22: ${e}`);
    bin = fromEnv;
    return bin;
  }
  const failures = [];
  for (const flags of [['--allow-scripts=node'], []]) {
    const r = spawnSync('npx', ['-y', ...flags, `node@${NODE22_VERSION}`, '-p', 'process.execPath'], {
      encoding: 'utf8',
      env: { ...process.env, npm_config_yes: 'true' },
      timeout: RESOLVE_TIMEOUT_MS,
      // A stalled fetch can leave a grandchild holding the pipe: don't wait for it.
      killSignal: 'SIGKILL',
    });
    const label = `npx ${[...flags, `node@${NODE22_VERSION}`].join(' ')}`;
    if (r.error || r.status !== 0) {
      failures.push(`${label}: ${r.error?.message ?? r.stderr}`);
      if (r.error) break;
      continue;
    }
    const e = versionError(r.stdout.trim());
    if (!e) {
      bin = r.stdout.trim();
      return bin;
    }
    failures.push(`${label}: ${e}`);
  }
  throw new Error(`cannot get node@${NODE22_VERSION} with npx:\n${failures.join('\n')}`);
}

export function baselineEnv(env) {
  const { NO_COLOR, FORCE_COLOR, NODE_DISABLE_COLORS, NODE_OPTIONS, ...rest } = env;
  return rest;
}

/**
 * An environment for a baseline run: `env` with Node 22's directory first on
 * PATH, so a fixture that runs `node` (a child process) gets Node 22 too, as
 * under npx (which puts the fetched package's bin first).
 */
export function node22Env(env = baselineEnv(process.env)) {
  const dir = dirname(node22Bin());
  const sep = process.platform === 'win32' ? ';' : ':';
  return { ...env, PATH: [dir, env.PATH ?? ''].filter(Boolean).join(sep) };
}
