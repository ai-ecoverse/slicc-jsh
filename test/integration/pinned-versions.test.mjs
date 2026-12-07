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
      ['axios', '1.21.1'],
      ['ws', '8.23.0'],
      ['got', '16.2.0'],
    ];
    assert.deepEqual(hardcoded("assert.equal(version('axios'), '1.21.1');", sample), ['axios@1.21.1']);
    assert.deepEqual(hardcoded("it('the real ws@8.23.0 loads', () => {});", sample), ['ws@8.23.0']);
    assert.deepEqual(hardcoded('// got 16.2.0 asks for br', sample), ['got@16.2.0']);
    assert.deepEqual(hardcoded("assertPinned('axios'); assertPinned('ws');", sample), []);
    assert.deepEqual(hardcoded("axios '1.21.10' '11.21.1' '1.21.1-rc.1'", sample), []);
    assert.deepEqual(hardcoded("'1.21.1'", sample), []);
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
