import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const installer = join(here, '../../install.ps1');
const PREV = '0.16.0';
const PACKAGE = '@ai-ecoverse/slicc-jsh';
const system = join(process.env.SystemRoot, 'System32');
const windowsPowerShell = join(system, 'WindowsPowerShell/v1.0/powershell.exe');
const basePath = [system, process.env.SystemRoot, dirname(windowsPowerShell)].join(';');
const withNode = `${dirname(process.execPath)};${basePath}`;
const squeeze = (text) => text.replace(/\s+/g, '');
const quote = (text) => `'${text.replaceAll("'", "''")}'`;

const cleanEnv = (extra) => {
  const own = new Set(['path', 'psmodulepath', 'psexecutionpolicypreference', ...Object.keys(extra).map((key) => key.toLowerCase())]);
  const kept = Object.entries(process.env).filter(([key]) => !own.has(key.toLowerCase()) && !/^jsh_/i.test(key));
  return { ...Object.fromEntries(kept), Path: withNode, ...extra };
};
const run = (exe, args, extra = {}, options = {}) => {
  const { status, stdout, stderr, error } = spawnSync(exe, args, { env: cleanEnv(extra), encoding: 'utf8', input: '', timeout: 600_000, ...options });
  if (error) throw error;
  return { status, stdout, out: stdout + stderr };
};
const powershell = (command, extra) => {
  const { status, out, stdout } = run(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command', command], extra);
  assert.equal(status, 0, out);
  return stdout.trim();
};
const metadata = async (version) => {
  const response = await fetch(`https://registry.npmjs.org/${PACKAGE}/${version}`);
  assert.equal(response.status, 200);
  return response.json();
};

const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'jsh-install-')));
const readPath = "$k = Get-Item HKCU:\\Environment; if ($k.GetValueNames() -contains 'Path') { [string]$k.GetValueKind('Path') + '|' + $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames') }";
const writePath = (saved) => {
  const at = saved.indexOf('|');
  powershell(
    saved
      ? `Set-ItemProperty HKCU:\\Environment -Name Path -Type ${saved.slice(0, at)} -Value ${quote(saved.slice(at + 1))}`
      : 'Remove-ItemProperty HKCU:\\Environment -Name Path -ErrorAction SilentlyContinue',
  );
};
const setPolicy = (policy) => powershell(`Set-ExecutionPolicy -Scope CurrentUser -Force ${policy}; exit 0`);

let latest;
let latestSri;
let prevSri;
let userPath;
let userPolicy;
before(async () => {
  const [now, old] = await Promise.all([metadata('latest'), metadata(PREV)]);
  latest = now.version;
  latestSri = now.dist.integrity;
  prevSri = old.dist.integrity;
  userPath = powershell(readPath);
  userPolicy = powershell('Get-ExecutionPolicy -Scope CurrentUser');
  setPolicy('RemoteSigned');
});
after(() => {
  writePath(userPath);
  setPolicy(userPolicy);
  rmSync(work, { recursive: true, force: true, maxRetries: 10 });
});

for (const [name, shell] of [
  ['Windows PowerShell 5.1', windowsPowerShell],
  ['PowerShell 7', 'pwsh.exe'],
]) {
  describe(`install.ps1 in ${name}`, () => {
    const exe = shell === windowsPowerShell ? shell : run('where.exe', [shell], { Path: process.env.Path }).stdout.split(/\r?\n/)[0];
    let count = 0;
    const fresh = () => {
      const dir = join(work, `${shell === windowsPowerShell ? 'five' : 'seven'} ${count++} d\u00e9j\u00e0 & 100% it's`);
      mkdirSync(dir);
      return dir;
    };
    const flags = ['-NoProfile', '-ExecutionPolicy', 'Bypass'];
    const file = (args, extra) => run(exe, [...flags, '-File', installer, ...args], extra);
    const command = (text, extra) => run(exe, [...flags, '-Command', text], extra);
    const piped = (extra) => command(`Get-Content -Raw -LiteralPath ${quote(installer)} | Invoke-Expression`, extra);
    const answer = (steps, extra) =>
      run(exe, [...flags, '-File', join(here, 'answer-console.ps1')], {
        ANSWER_COMMAND: `"${exe}" ${flags.join(' ')} -File "${installer}"`,
        ANSWER_STEPS: JSON.stringify(steps),
        ...extra,
      });
    const ok = (result) => {
      assert.equal(result.status, 0, result.out);
      return result.out;
    };
    const refused = (result, ...wants) => {
      assert.equal(result.status, 1, result.out);
      for (const want of wants) assert.ok(squeeze(result.out).includes(squeeze(want)), `no "${want}" in:\n${result.out}`);
    };
    const jsh = (bin, args, extra = {}, options = {}) =>
      run(join(system, 'cmd.exe'), ['/d', '/c', 'jsh', ...args], { Path: `${bin};${basePath}`, ...extra }, options);
    const installed = (bin, version, extra) => {
      const { status, stdout, out } = jsh(bin, ['--version'], extra);
      assert.equal(status, 0, out);
      assert.equal(stdout.trim(), version, out);
    };

    it('installs an older version piped to iex, keeps it when an upgrade fails, and upgrades to the latest', () => {
      const local = fresh();
      const home = join(local, 'jsh');
      const bin = join(home, 'bin');
      const before = powershell(readPath);
      const out = ok(piped({ LOCALAPPDATA: local, JSH_VERSION: PREV }));
      assert.match(out, /using Node v\d+/);
      assert.ok(squeeze(out).includes(squeeze(`to use jsh, add this directory to PATH: ${bin}`)), out);
      assert.equal(powershell(readPath), before);
      installed(bin, PREV);

      const smoke = join(local, 'smoke.jsh');
      writeFileSync(smoke, 'console.log(require("sliccy:fmt").col("ok", 4) + "|", process.argv.slice(2).join(","));\nprocess.exitCode = 7;\n');
      const viaCmd = jsh(bin, ['smoke.jsh', 'a', 'b c'], {}, { cwd: local });
      assert.equal(viaCmd.stdout.trim(), 'ok  | a,b c', viaCmd.out);
      assert.equal(viaCmd.status, 7);
      const viaPs1 = command(`jsh ${quote(smoke)} a 'b c'; exit $LASTEXITCODE`, { Path: `${bin};${basePath}` });
      assert.equal(viaPs1.stdout.trim(), 'ok  | a,b c', viaPs1.out);
      assert.equal(viaPs1.status, 7);
      writeFileSync(join(local, 'stdin.jsh'), 'let text = "";\nfor await (const chunk of process.stdin) text += chunk;\nconsole.log(text.trim().toUpperCase());\n');
      const stdin = command(`(Get-Command jsh).Source; 'typed' | jsh ${quote(join(local, 'stdin.jsh'))}`, { Path: `${bin};${basePath}` });
      assert.deepEqual(stdin.stdout.trim().split(/\r?\n/), [join(bin, 'jsh.ps1'), 'TYPED'], stdin.out);

      refused(file(['-Version', '0.0.0-does-not-exist'], { LOCALAPPDATA: local }), 'is 0.0.0-does-not-exist a published version');
      installed(bin, PREV);

      ok(file(['-Version', `v${latest}`], { LOCALAPPDATA: local, JSH_VERSION: PREV }));
      installed(bin, latest);
      assert.deepEqual(readdirSync(join(home, 'lib/node_modules/@ai-ecoverse')), ['slicc-jsh']);
      assert.deepEqual(readdirSync(home).sort(), ['.installed-by', 'bin', 'lib']);
      assert.deepEqual(readdirSync(bin).sort(), ['jsh.cmd', 'jsh.ps1']);
    });

    it('takes JSH_HOME and JSH_BIN_DIR, and its shims find a non-ASCII home on any console code page', () => {
      const dir = fresh();
      for (const bin of [join(dir, 'other bin'), join(work, `apart ${shell === windowsPowerShell ? 5 : 7}`)]) {
        const out = ok(file([], { JSH_HOME: join(dir, 'home'), JSH_BIN_DIR: bin, JSH_VERSION: latest, Path: `${bin};${withNode}` }));
        assert.doesNotMatch(out, /add this directory to PATH/);
        for (const page of [437, 65001]) {
          const viaCmd = run(join(system, 'cmd.exe'), ['/d', '/s', '/c', `"chcp ${page} >nul & jsh --version & chcp"`], { Path: `${bin};${basePath}` }, { windowsVerbatimArguments: true });
          const [version, after] = viaCmd.stdout.trim().split(/\r?\n/);
          assert.equal(version, latest, viaCmd.out);
          assert.match(after, new RegExp(`\\b${page}\\b`));
        }
        const viaPs1 = command('jsh --version', { Path: `${bin};${basePath}` });
        assert.equal(viaPs1.stdout.trim(), latest, viaPs1.out);
      }
    });

    it('leaves jsh.ps1 out where the execution policy refuses scripts, so PowerShell runs jsh.cmd', () => {
      const local = fresh();
      const bin = join(local, 'jsh/bin');
      ok(file([], { LOCALAPPDATA: local, JSH_VERSION: latest }));
      assert.ok(existsSync(join(bin, 'jsh.ps1')));
      setPolicy('Restricted');
      try {
        const out = ok(file([], { LOCALAPPDATA: local, JSH_VERSION: latest }));
        assert.match(out, /no jsh\.ps1: the execution policy here \(Restricted\) refuses scripts/);
        assert.deepEqual(readdirSync(bin), ['jsh.cmd']);
        assert.equal(powershell('jsh --version', { Path: `${bin};${basePath}` }), latest);
      } finally {
        setPolicy('RemoteSigned');
      }
    });

    it('stops with the instructions when Node is missing or too old and there is no terminal', () => {
      const local = fresh();
      const wants = ['https://nodejs.org', 'winget install OpenJS.NodeJS.LTS', 'fnm install 22', 'nvm install 22', 'no terminal to ask on'];
      refused(file([], { LOCALAPPDATA: local, Path: basePath }), 'Node.js is not on PATH', ...wants);
      const old = join(local, 'old');
      mkdirSync(old);
      writeFileSync(join(old, 'node.cmd'), '@echo v18.20.0\r\n');
      refused(piped({ LOCALAPPDATA: local, Path: `${old};${basePath}` }), 'is too old; jsh needs Node 22', ...wants);
      assert.deepEqual(readdirSync(local).filter((entry) => entry === 'jsh'), []);
    });

    it('asks on a console: no stops, yes installs Node 22 and the PATH entry, and -Uninstall removes it all', () => {
      const local = fresh();
      const home = join(local, 'jsh');
      const before = powershell(readPath);
      const ask = 'Download Node 22.*\\[y/N\\]';
      const env = { LOCALAPPDATA: local, JSH_VERSION: latest, Path: basePath };
      refused(answer([{ expect: ask, send: 'n\r' }], env), 'Node was not installed');
      assert.equal(existsSync(home), false);

      mkdirSync(home);
      const plain = { ...env, JSH_BIN_DIR: join(work, `bin-${shell === windowsPowerShell ? 5 : 7}`) };
      const out = ok(answer([{ expect: ask, send: 'y\r' }, { expect: 'Add it to your user PATH\\?.*\\[y/N\\]', send: 'y\r' }], plain));
      assert.match(out, /verified node-v22\.\S+ against SHASUMS256\.txt/);
      const node = join(home, 'node/node.exe');
      assert.match(run(node, ['--version']).stdout, /^v22\./);
      installed(plain.JSH_BIN_DIR, latest);
      const [kind, value] = before ? [before.slice(0, before.indexOf('|')), before.slice(before.indexOf('|') + 1)] : ['ExpandString', ''];
      assert.equal(powershell(readPath), `${kind}|${plain.JSH_BIN_DIR}${value ? `;${value}` : ''}`);

      const again = ok(file([], plain));
      assert.match(again, /Node v22\S+ is up to date in/);
      assert.match(again, /your user PATH already has/);

      ok(file(['-Uninstall'], plain));
      assert.equal(existsSync(home), false);
      assert.deepEqual(readdirSync(plain.JSH_BIN_DIR), []);
      assert.equal(powershell(readPath), before || 'ExpandString|');
    });

    it('-Uninstall leaves what it did not write, and an install does not overwrite it', () => {
      const local = fresh();
      const home = join(local, 'jsh');
      const bin = join(local, 'bin');
      const env = { LOCALAPPDATA: local, JSH_BIN_DIR: bin, JSH_VERSION: latest };
      ok(file([], env));
      writeFileSync(join(bin, 'jsh.cmd'), '@echo mine\r\n');
      refused(file([], env), 'was not written by this installer');
      ok(command(`& ([scriptblock]::Create((Get-Content -Raw -LiteralPath ${quote(installer)}))) -Uninstall`, env));
      assert.equal(existsSync(home), false);
      assert.deepEqual(readdirSync(bin), ['jsh.cmd']);

      mkdirSync(home);
      writeFileSync(join(home, 'keep'), '');
      const other = { ...env, JSH_BIN_DIR: '' };
      refused(file(['-Uninstall'], other), 'was not created by this installer');
      refused(file([], other), 'was not created by this installer');
      writeFileSync(join(home, '.installed-by'), 'something else\n');
      refused(file(['-Uninstall'], other), 'was not created by this installer');
      assert.ok(existsSync(join(home, 'keep')));
      refused(file(['-Uninstall'], { ...other, JSH_HOME: local }), 'JSH_HOME must be a directory of its own');
    });

    it('-Integrity and JSH_INTEGRITY pin the tarball, and a wrong or malformed value is refused', () => {
      const local = fresh();
      const home = join(local, 'jsh');
      const env = { LOCALAPPDATA: local };
      for (const bad of [prevSri.slice(0, -5), `${prevSri}x`, `${prevSri} sha1-AAAA`, prevSri.slice(7), 'sha512-', ''])
        refused(command(`& ${quote(installer)} -Integrity ${quote(bad)}`, env), '-Integrity is not a sha512 SRI');
      refused(piped({ ...env, JSH_INTEGRITY: `sha256-${'A'.repeat(43)}=` }), '-Integrity takes a sha512- value, not sha256-');
      assert.equal(existsSync(home), false);

      const out = ok(file(['-Version', PREV, '-Integrity', prevSri], env));
      assert.match(out, /verified the tarball against -Integrity/);
      const wrong = file(['-Version', PREV, '-Integrity', latestSri], env);
      refused(wrong, `integrity for ${PACKAGE}@${PREV} is ${prevSri}, -Integrity says ${latestSri}`);
      assert.doesNotMatch(wrong.out, /downloading @ai-ecoverse/);
      refused(piped({ ...env, JSH_VERSION: latest, JSH_INTEGRITY: prevSri }), `-Integrity says ${prevSri}`);
      installed(join(home, 'bin'), PREV);
      ok(piped({ ...env, JSH_VERSION: latest, JSH_INTEGRITY: latestSri }));
      installed(join(home, 'bin'), latest);
    });

    it('refuses a tarball or a Node download that does not match its hash, and keeps the old install', () => {
      const local = fresh();
      const home = join(local, 'jsh');
      const env = { LOCALAPPDATA: local, JSH_VERSION: PREV };
      ok(file([], env));
      const tampered = (suffix) =>
        command(
          `function Invoke-WebRequest { param([switch]$UseBasicParsing, $Uri, $OutFile)
            Microsoft.PowerShell.Utility\\Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile
            if ("$Uri".EndsWith('${suffix}')) { [IO.File]::AppendAllText($OutFile, 'x') } }
          & ${quote(installer)}`,
          { ...env, JSH_VERSION: latest },
        );
      refused(tampered('.tgz'), `tarball's integrity is sha512-`, `the registry says ${latestSri}`);
      installed(join(home, 'bin'), PREV);

      mkdirSync(join(home, 'node'));
      writeFileSync(join(home, 'node/node.exe'), 'old');
      refused(tampered('.zip'), '.zip: sha256 is ', 'SHASUMS256.txt says ');
      assert.equal(readFileSync(join(home, 'node/node.exe'), 'utf8'), 'old');
      installed(join(home, 'bin'), PREV);
    });
  });
}
