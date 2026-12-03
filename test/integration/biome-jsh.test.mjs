import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(root, 'biome-jsh', 'biome-jsh.mjs');
const BIOME_BIN = join(root, 'node_modules', '.bin', 'biome');
const PUBLISH = join(root, 'scripts', 'biome-jsh-publish.mjs');
const SHEBANG = '#!/usr/bin/env jsh\n';
const LINT = 'const x = 1;\nif (x == 2) {\n\tawait Promise.resolve();\n}\nreturn x;\n';
const MESSY = 'const x=1\nawait Promise.resolve()\nif(x){return x}\n';
const TIDY = 'const x = 1;\nawait Promise.resolve();\nif (x) {\n\treturn x;\n}\n';

function annotations(stdout) {
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('::'))
    .map((line) => {
      const [, level, props, message] = /^::(\w+) (.*?)::(.*)$/.exec(line);
      return { level, fields: Object.fromEntries(props.split(',').map((p) => p.split('='))), message };
    });
}

describe('biome-jsh, the jsh-aware Biome runner published as @ai-ecoverse/biome-jsh', () => {
  let dir;
  const cli = (args, env = { BIOME_BIN }) => {
    const extra = { ...process.env, ...env };
    delete extra.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: extra });
  };
  const file = (name, content) => {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'biome-jsh-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('checks a .jsh with top-level await and return without a false parse error, and leaves no temp files', () => {
    file('tool.jsh', 'const value = await Promise.resolve(1);\nreturn value;\n');
    const res = cli(['check', 'tool.jsh']);
    assert.doesNotMatch(res.stdout + res.stderr, /Illegal return statement|outside of (a )?function/i);
    assert.match(res.stderr, /biome-jsh: 1 file\(s\), 0 error\(s\), 0 warning\(s\)/);
    assert.equal(res.status, 0);
    assert.deepEqual(readdirSync(dir), ['tool.jsh']);
  });

  it('Biome alone reports the false parse error that the wrapper avoids', () => {
    file('naive.js', 'const value = await Promise.resolve(1);\nreturn value;\n');
    const raw = spawnSync(BIOME_BIN, ['lint', '--reporter=github', 'naive.js'], { cwd: dir, encoding: 'utf8' });
    assert.match(raw.stdout + raw.stderr, /Illegal return statement outside of a function/i);
  });

  it('maps a lint finding back to the real file, line and column, under check and lint', () => {
    file('lint.jsh', LINT);
    for (const sub of ['check', 'lint']) {
      const res = cli([sub, 'lint.jsh']);
      const found = annotations(res.stdout).find((a) => a.fields.title.includes('noDoubleEquals'));
      assert.ok(found, res.stdout);
      assert.equal(found.level, 'error');
      assert.equal(found.fields.file, 'lint.jsh');
      assert.equal(found.fields.line, '2');
      assert.equal(found.fields.endLine, '2');
      assert.equal(found.fields.col, '7');
      assert.equal(res.status, 1);
    }
    assert.equal(readFileSync(join(dir, 'lint.jsh'), 'utf8'), LINT);
    assert.deepEqual(readdirSync(dir), ['lint.jsh']);
  });

  it('a finding on the first line of the body stays on line 1', () => {
    file('first.jsh', 'if (1 == 2) {\n}\n');
    const found = annotations(cli(['lint', 'first.jsh']).stdout).find((a) =>
      a.fields.title.includes('noDoubleEquals')
    );
    assert.equal(found.fields.line, '1');
  });

  it('check flags an unformatted .jsh, lint does not, and format --write fixes it at column 0', () => {
    file('messy.jsh', MESSY);
    const check = cli(['check', 'messy.jsh']);
    const [unformatted] = annotations(check.stdout);
    assert.deepEqual(unformatted, {
      level: 'error',
      fields: { title: 'format', file: 'messy.jsh', line: '1', endLine: '1', col: '1', endColumn: '1' },
      message: 'File is not formatted (run: biome-jsh format --write)',
    });
    assert.equal(check.status, 1);
    const lint = cli(['lint', 'messy.jsh']);
    assert.doesNotMatch(lint.stdout, /not formatted/);
    assert.equal(lint.status, 0);
    const printed = cli(['format', 'messy.jsh']);
    assert.equal(printed.stdout, TIDY);
    assert.equal(readFileSync(join(dir, 'messy.jsh'), 'utf8'), MESSY);
    const write = cli(['format', '--write', 'messy.jsh']);
    assert.equal(write.status, 0);
    assert.equal(readFileSync(join(dir, 'messy.jsh'), 'utf8'), TIDY);
    const recheck = cli(['check', 'messy.jsh']);
    assert.equal(recheck.stdout, '');
    assert.equal(recheck.status, 0);
    assert.equal(cli(['format', 'messy.jsh']).stdout, TIDY);
    assert.equal(cli(['format', '--write', 'messy.jsh']).status, 0);
  });

  it('a .bsh is wrapped like a .jsh', () => {
    file('helper.bsh', 'const el = await Promise.resolve(1);\nreturn el;\n');
    const res = cli(['check', 'helper.bsh']);
    assert.equal(res.stdout, '');
    assert.equal(res.status, 0);
  });

  it('keeps a first-line shebang above the wrapper for lint, check and format', () => {
    file('s.jsh', `${SHEBANG}const a = await Promise.resolve(1);\nconsole.log(a);\n`);
    for (const sub of ['lint', 'check']) {
      const res = cli([sub, 's.jsh']);
      assert.equal(res.stdout, '');
      assert.equal(res.status, 0);
    }
    file('lint.jsh', `${SHEBANG}\n${LINT}`);
    const found = annotations(cli(['lint', 'lint.jsh']).stdout);
    assert.equal(found.length, 1);
    assert.equal(found[0].fields.title, 'lint/suspicious/noDoubleEquals');
    assert.equal(found[0].fields.line, '4');
    assert.equal(found[0].fields.col, '7');
    file('messy.jsh', `${SHEBANG}\n${MESSY}`);
    assert.equal(cli(['format', 'messy.jsh']).stdout, `${SHEBANG}\n${TIDY}`);
    assert.equal(cli(['format', '--write', 'messy.jsh']).status, 0);
    assert.equal(readFileSync(join(dir, 'messy.jsh'), 'utf8'), `${SHEBANG}\n${TIDY}`);
    assert.equal(cli(['check', 'messy.jsh']).status, 0);
    file('only.jsh', '#!/usr/bin/env jsh');
    assert.equal(cli(['format', 'only.jsh']).stdout, `${SHEBANG}`);
  });

  it('keeps a template literal whose lines start with a tab instead of de-indenting it', () => {
    const source = 'const t = `a\n\tb`;\nreturn t;\n';
    file('tpl.jsh', source);
    assert.equal(cli(['format', '--write', 'tpl.jsh']).status, 0);
    assert.equal(readFileSync(join(dir, 'tpl.jsh'), 'utf8'), source);
  });

  it('passes other files straight to Biome, in place and to stdout', () => {
    file('ok.ts', 'export const answer = 42;\n');
    const ok = cli(['check', 'ok.ts']);
    assert.equal(ok.stdout, '');
    assert.equal(ok.status, 0);
    file('bad.js', 'let x = 1;\nif (x == 2) {}\n');
    const bad = cli(['lint', 'bad.js']);
    assert.equal(annotations(bad.stdout)[0].fields.file, 'bad.js');
    assert.equal(bad.status, 1);
    file('ugly.js', 'const a={b:1}\n');
    assert.equal(cli(['format', 'ugly.js']).stdout, 'const a = { b: 1 };\n');
    assert.equal(readFileSync(join(dir, 'ugly.js'), 'utf8'), 'const a={b:1}\n');
    assert.deepEqual(readdirSync(dir).sort(), ['bad.js', 'ok.ts', 'ugly.js']);
    assert.equal(cli(['format', '--write', 'ugly.js']).status, 0);
    assert.equal(readFileSync(join(dir, 'ugly.js'), 'utf8'), 'const a = { b: 1 };\n');
    file('ugly2.js', 'const a={b:1}\n');
    assert.equal(cli(['check', 'ugly2.js']).status, 1);
  });

  it('walks directories for lintable files, skipping node_modules and .git', () => {
    file('skills/a/tool.jsh', 'return 1;\n');
    file('skills/a/notes.txt', 'not code\n');
    file('skills/b/x.JSON', '{ "a": 1 }\n');
    file('skills/node_modules/dep/bad.js', 'if (a == b) {}\n');
    file('skills/.git/hooks/bad.js', 'if (a == b) {}\n');
    file('README', 'no extension\n');
    const res = cli(['check', 'skills', 'README']);
    assert.match(res.stderr, /biome-jsh: 2 file\(s\), 0 error\(s\), 0 warning\(s\)/);
    assert.equal(res.status, 0);
  });

  it('reports an unparseable .jsh as an error and leaves it unchanged', () => {
    const broken = 'const x = ;\nreturn x;\n';
    file('broken.jsh', broken);
    const check = cli(['check', 'broken.jsh']);
    assert.match(check.stdout, /Biome could not format this file/);
    assert.equal(check.status, 1);
    const write = cli(['format', '--write', 'broken.jsh']);
    assert.match(write.stderr, /biome-jsh: broken\.jsh: /);
    assert.equal(write.status, 1);
    assert.equal(readFileSync(join(dir, 'broken.jsh'), 'utf8'), broken);
    assert.equal(cli(['format', 'broken.jsh']).status, 1);
    file('broken.js', 'const x = ;\n');
    assert.equal(cli(['format', 'broken.js']).status, 1);
    assert.equal(cli(['format', '--write', 'broken.js']).status, 1);
    assert.equal(cli(['check', 'broken.js']).status, 1);
  });

  it('a Biome that fails without annotations is an error', () => {
    const fake = join(dir, 'fake-biome');
    writeFileSync(fake, '#!/bin/sh\necho "biome broke" >&2\nexit 3\n');
    chmodSync(fake, 0o755);
    file('a.jsh', 'return 1;\n');
    file('b.js', 'const b = 1;\n');
    for (const sub of ['lint', 'check']) {
      const res = cli([sub, 'a.jsh', 'b.js'], { BIOME_BIN: fake });
      assert.match(res.stdout, /biome broke/);
      assert.equal(res.status, 1);
    }
    const silent = join(dir, 'silent-biome');
    writeFileSync(silent, '#!/bin/sh\nexit 3\n');
    chmodSync(silent, 0o755);
    assert.match(cli(['lint', 'a.jsh'], { BIOME_BIN: silent }).stdout, /biome exited non-zero/);
  });

  it('missing paths are errors, and so is a missing Biome', () => {
    file('a.jsh', 'return 1;\n');
    const res = cli(['check', 'a.jsh', 'nope.jsh']);
    assert.match(res.stderr, /biome-jsh: nope\.jsh: no such file or directory/);
    assert.equal(res.status, 1);
    assert.equal(cli(['format', 'nope.jsh']).status, 1);
    const unset = cli(['check', 'a.jsh'], { BIOME_BIN: join(dir, 'none') });
    assert.match(unset.stderr, /BIOME_BIN is set to '.*none' but that file does not exist/);
    assert.equal(unset.status, 2);
  });

  it('finds Biome in node_modules/.bin above the working directory', () => {
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    const fake = join(dir, 'node_modules', '.bin', 'biome');
    writeFileSync(fake, '#!/bin/sh\necho "Version: found-it"\n');
    chmodSync(fake, 0o755);
    mkdirSync(join(dir, 'deep', 'er'), { recursive: true });
    const env = { ...process.env, BIOME_BIN: '' };
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, [CLI, '--version'], {
      cwd: join(dir, 'deep', 'er'),
      encoding: 'utf8',
      env,
    });
    assert.equal(res.stdout, 'Version: found-it\n');
    const copy = mkdtempSync(join(tmpdir(), 'biome-jsh-copy-'));
    after(() => rmSync(copy, { recursive: true, force: true }));
    for (const name of ['biome-jsh.mjs', 'lib.mjs', 'jsh-biome-source.mjs']) {
      writeFileSync(join(copy, name), readFileSync(join(root, 'biome-jsh', name)));
    }
    const none = spawnSync(process.execPath, [join(copy, 'biome-jsh.mjs'), 'check', '.'], {
      cwd: copy,
      encoding: 'utf8',
      env,
    });
    assert.match(none.stderr, /could not find the @biomejs\/biome binary/);
    assert.equal(none.status, 2);
  });

  it('prints help, its version and usage errors', () => {
    for (const args of [[], ['--help'], ['-h', 'check']]) {
      const res = cli(args);
      assert.match(res.stdout, /^biome-jsh - a jsh-aware Biome runner/);
      assert.equal(res.status, 0);
    }
    const biome = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).devDependencies['@biomejs/biome'];
    assert.equal(cli(['--version']).stdout.trim(), `Version: ${biome}`);
    assert.equal(cli(['-v']).stdout.trim(), `Version: ${biome}`);
    const unknown = cli(['check', '--nope']);
    assert.equal(unknown.stderr, 'biome-jsh: unknown option: --nope\n');
    assert.equal(unknown.status, 2);
    assert.equal(cli(['tool.jsh']).stderr, 'biome-jsh: missing subcommand (expected check, lint, or format)\n');
    assert.equal(cli(['check']).stderr, 'biome-jsh: no files or directories specified\n');
  });

  it('the package ships the CLI and its two modules, from slicc-jsh', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'biome-jsh', 'package.json'), 'utf8'));
    assert.equal(pkg.name, '@ai-ecoverse/biome-jsh');
    assert.deepEqual(pkg.bin, { 'biome-jsh': 'biome-jsh.mjs' });
    assert.equal(pkg.main, './lib.mjs');
    assert.deepEqual(pkg.files, ['biome-jsh.mjs', 'lib.mjs', 'jsh-biome-source.mjs', 'README.md']);
    assert.equal(pkg.repository.url, 'git+https://github.com/ai-ecoverse/slicc-jsh.git');
    assert.equal(pkg.repository.directory, 'biome-jsh');
    const [major, minor, patch] = pkg.version.split('.').map(Number);
    assert.ok(major > 6 || (major === 6 && (minor > 260 || (minor === 260 && patch > 23))));
    const root_ = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies['@biomejs/biome'], root_.devDependencies['@biomejs/biome']);
    assert.ok(existsSync(join(root, 'biome-jsh', 'README.md')));
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.match(ci, /\n {6}after-release: node scripts\/biome-jsh-publish\.mjs\n/);
  });

  it('publishes what biome-jsh/ ships when npm lacks it, as the next patch when its version is taken', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'biome-jsh', 'package.json'), 'utf8'));
    const registry = join(dir, 'registry');
    const state = join(dir, 'state.json');
    const log = join(dir, 'npm.log');
    const fake = join(dir, 'npm');
    writeFileSync(
      join(dir, 'npm.mjs'),
      `import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const state = JSON.parse(readFileSync(${JSON.stringify(state)}, 'utf8'));
const [cmd, target, , dest] = process.argv.slice(2);
const entry = { args: process.argv.slice(2) };
if (cmd === 'publish') entry.manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + '\\n');
if (cmd === 'view') {
  if (!state.latest) process.exit(1);
  process.stdout.write(state.latest + '\\n');
}
if (cmd === 'pack') {
  if (state.pack === 'fail') {
    process.stderr.write('npm error network\\n');
    process.exit(1);
  }
  if (state.pack === 'garbage') {
    writeFileSync(join(dest, 'x.tgz'), 'garbage');
    process.exit(0);
  }
  const from = target.startsWith('/') ? target : ${JSON.stringify(registry)};
  const tree = join(mkdtempSync(join(dest, 'tree-')), 'package');
  const { files } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
  for (const file of [...files, 'package.json']) cpSync(join(from, file), join(tree, file));
  spawnSync('tar', ['-czf', join(dest, 'x.tgz'), '-C', join(tree, '..'), 'package']);
}
if (cmd === 'publish' && state.publishFails) process.exit(1);
`
    );
    writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'npm.mjs')}" "$@"\n`);
    chmodSync(fake, 0o755);
    const npm = (settings, edit = (files) => files, args = []) => {
      rmSync(registry, { recursive: true, force: true });
      mkdirSync(registry);
      const files = { 'package.json': { ...pkg, version: settings.latest ?? pkg.version } };
      for (const name of pkg.files) files[name] = readFileSync(join(root, 'biome-jsh', name), 'utf8');
      for (const [name, content] of Object.entries(edit(files))) {
        writeFileSync(join(registry, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
      }
      writeFileSync(state, JSON.stringify(settings));
      rmSync(log, { force: true });
      const env = { ...process.env, BIOME_JSH_NPM: fake, TMPDIR: dir };
      delete env.NODE_TEST_CONTEXT;
      const res = spawnSync(process.execPath, [PUBLISH, ...args], { encoding: 'utf8', env });
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const published = calls.filter((call) => call.args[0] === 'publish');
      return { ...res, calls: calls.map((call) => call.args[0]), published };
    };
    const [major, minor, patch] = pkg.version.split('.').map(Number);
    const repo = `${join(root, 'biome-jsh')}/`;

    const renovate = npm({ latest: pkg.version }, (files) => ({
      ...files,
      'package.json': { ...files['package.json'], dependencies: { '@biomejs/biome': '2.6.7' } },
    }));
    assert.equal(renovate.status, 0);
    assert.equal(renovate.published.length, 1);
    const [, target, ...flags] = renovate.published[0].args;
    assert.notEqual(target, repo);
    assert.deepEqual(flags, ['--access', 'public', '--provenance']);
    assert.deepEqual(renovate.published[0].manifest, { ...pkg, version: `${major}.${minor}.${patch + 1}` });

    const same = npm({ latest: pkg.version });
    assert.equal(same.stdout, `@ai-ecoverse/biome-jsh@${pkg.version} already ships biome-jsh/\n`);
    assert.deepEqual(same.calls, ['view', 'pack', 'pack']);
    assert.equal(same.status, 0);
    const later = `${major}.${minor}.${patch + 6}`;
    assert.equal(npm({ latest: later }).published.length, 0);
    const code = npm({ latest: later }, (files) => ({ ...files, 'lib.mjs': `${files['lib.mjs']}\n` }));
    assert.equal(code.published[0].manifest.version, `${major}.${minor}.${patch + 7}`);
    const readme = npm({ latest: later }, (files) => ({ ...files, 'README.md': 'old\n' }));
    assert.equal(readme.published[0].manifest.version, `${major}.${minor}.${patch + 7}`);

    const raised = npm({ latest: `${major}.${minor - 1}.${patch + 9}` });
    assert.deepEqual(raised.calls, ['view', 'publish']);
    assert.deepEqual(raised.published[0].args, ['publish', repo, '--access', 'public', '--provenance']);
    assert.deepEqual(raised.published[0].manifest, pkg);

    const offline = npm({});
    assert.equal(offline.stderr, 'biome-jsh-publish: npm view @ai-ecoverse/biome-jsh failed\n');
    assert.deepEqual(offline.calls, ['view']);
    assert.equal(offline.status, 1);
    const unpackable = npm({ latest: pkg.version, pack: 'fail' });
    assert.match(unpackable.stderr, /^biome-jsh-publish: npm pack \/.* failed\nnpm error network\n/);
    assert.equal(unpackable.status, 1);
    const garbage = npm({ latest: pkg.version, pack: 'garbage' });
    assert.match(garbage.stderr, /biome-jsh-publish: can't unpack \/.*\n$/);
    assert.equal(garbage.status, 1);
    const emptied = (files) => ({ ...files, 'lib.mjs': '' });
    const failed = npm({ latest: pkg.version, publishFails: true }, emptied, ['--dry-run']);
    assert.deepEqual(failed.published[0].args.slice(2), ['--access', 'public', '--dry-run']);
    const next = `${major}.${minor}.${patch + 1}`;
    assert.equal(failed.stderr, `biome-jsh-publish: npm publish @ai-ecoverse/biome-jsh@${next} failed\n`);
    assert.equal(failed.status, 1);
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('biome-jsh-publish-')), []);
  });
});
