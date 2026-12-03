/**
 * The Chromium harness for the browser suite (`test/integration/browser-*.test.mjs`):
 * slicc-shared-web's harness (as slicc-kernel's and slicc-bios's integration
 * suites use it) serves the kernel's browser build, the base packages and the
 * test page; `registry.npmjs.org` is answered from the harness's disk cache,
 * so pnpm in the page installs from the registry as seven does.
 *
 * The browser is Chrome for Testing at the version package.json pins in
 * `config.chrome`, which `npm run browser` installs with slicc-cdp's
 * `install-browser` (CI adds `--with-deps`); CHROME_PATH overrides it. It is
 * a throwaway either way: a fresh `slicc-harness-*` profile in $TMPDIR, never
 * the user's.
 */
import { readFileSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findBrowser } from '@ai-ecoverse/slicc-cdp';
import { launch as start } from '@ai-ecoverse/slicc-shared-web/harness';

const pinned = () =>
  process.env.npm_package_config_chrome ||
  JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).config.chrome;

/** The pinned Chrome for Testing (or $CHROME_PATH), never a system Chrome. */
export async function executable() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const version = pinned();
  const found = await findBrowser({ version });
  if (found) return found.executable;
  throw new Error(`no Chrome for Testing ${version}: run \`npm run browser\` (or set CHROME_PATH)`);
}

export const ACTIVE_PORT = 'DevToolsActivePort';
export const ACTIVE_PORT_WAIT = 30000;

export async function activePort(profile, ms = ACTIVE_PORT_WAIT) {
  const file = join(profile, ACTIVE_PORT);
  const watcher = watch(profile);
  let timer;
  try {
    const written = new Promise((resolve, reject) => {
      watcher.on('change', (_, name) => name === ACTIVE_PORT && resolve());
      watcher.on('error', reject);
      timer = setTimeout(reject, ms, new Error(`Chrome wrote no ${file} in ${ms} ms`));
    });
    written.catch(() => null);
    const text = await readFile(file, 'utf8').catch((error) =>
      error.code === 'ENOENT' ? written.then(() => readFile(file, 'utf8')) : Promise.reject(error)
    );
    const [port, path] = text.split('\n');
    return { port: Number(port), browser: `ws://127.0.0.1:${port}${path}` };
  } finally {
    clearTimeout(timer);
    watcher.close();
  }
}

/**
 * Launch the harness Chromium with a DevTools port (the browser the kernel's
 * CDP host relays to). Returns the harness handle plus `browser`, the
 * browser-level `webSocketDebuggerUrl`.
 */
export async function launch({ pack, args = [], ...overrides } = {}) {
  const chrome = await start({
    roots: [
      ['/kernel/', 'node_modules/@ai-ecoverse/slicc-kernel/dist/'],
      ['/node_modules/@ai-ecoverse/', 'node_modules/@ai-ecoverse/'],
      ...(pack ? [['/pack/', pack]] : []),
      ['/', 'test/browser/page/'],
    ],
    isolated: true,
    intercept: ['https://registry.npmjs.org/'],
    timeout: 300000,
    stallAfter: 120000,
    coverage: [],
    executable: await executable(),
    args,
    ...overrides,
  });
  try {
    const { port, browser } = await activePort(chrome.profile);
    return Object.assign(chrome, { browser, debugPort: port });
  } catch (error) {
    await chrome.close();
    throw error;
  }
}
