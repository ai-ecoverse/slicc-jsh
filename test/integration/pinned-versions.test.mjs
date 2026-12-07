import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const pins = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([, v]) => /^\d+\.\d+\.\d+$/.test(v));

const hardcoded = (text, pinned) =>
  pinned
    .filter(([name, version]) => text.includes(name) && new RegExp(`(?<![\\w.-])${version.replaceAll('.', '\\.')}(?![\\w.-])`).test(text))
    .map(([name, version]) => `${name}@${version}`);

describe('pinned dependency versions', () => {
  it('a test file that names a pinned package and spells out its version is caught', () => {
    const sample = [
      ['pkg-a', '7.6.5'],
      ['pkg-b', '4.3.2'],
      ['pkg-c', '10.9.8'],
    ];
    assert.deepEqual(hardcoded("assert.equal(version('pkg-a'), '7.6.5');", sample), ['pkg-a@7.6.5']);
    assert.deepEqual(hardcoded("it('the real pkg-b@4.3.2 loads', () => {});", sample), ['pkg-b@4.3.2']);
    assert.deepEqual(hardcoded('// pkg-c 10.9.8 asks for br', sample), ['pkg-c@10.9.8']);
    assert.deepEqual(hardcoded("assertPinned('pkg-a'); assertPinned('pkg-b');", sample), []);
    assert.deepEqual(hardcoded("pkg-a '7.6.50' '17.6.5' '7.6.5-rc.1'", sample), []);
    assert.deepEqual(hardcoded("'7.6.5'", sample), []);
  });

  it("no committed test spells out a pinned dependency's version: it reads it from package.json through assertPinned", () => {
    const files = execFileSync('git', ['ls-files', '-z', 'test'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter((f) => /\.[cm]?js$/.test(f));
    assert.ok(files.length > 0);
    const found = files.flatMap((f) => hardcoded(readFileSync(join(root, f), 'utf8'), pins).map((pin) => `${f}: ${pin}`));
    assert.deepEqual(found, []);
  });
});
