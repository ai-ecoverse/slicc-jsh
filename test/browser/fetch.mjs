import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export async function retried(label, attempt, { attempts = 3, delay = 5000 } = {}) {
  let last;
  for (let n = 1; n <= attempts; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      last = err;
      if (n < attempts) await sleep(delay * n);
    }
  }
  throw new Error(`${label}: ${attempts} attempts failed; the last: ${last?.message ?? last}`, { cause: last });
}

const runGit = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe' });

export async function fetchCommit(dir, url, ref, { git = runGit, ...options } = {}) {
  git(dir, ['init', '-q']);
  await retried(`git fetch ${url} ${ref}`, () => git(dir, ['fetch', '-q', '--depth', '1', url, ref]), options);
  git(dir, ['checkout', '-q', 'FETCH_HEAD']);
  return dir;
}
