import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import {
  rewriteDynamicImports,
  shouldRunAsEsm,
  transformEsm,
} from '../../src/runtime/esm/transform.mjs';

describe('esm transform (acorn)', () => {
  it('detect-module: dynamic import() alone stays CJS; static import/TLA are ESM', () => {
    assert.equal(
      shouldRunAsEsm("const fs=require('fs'); import('x').then(()=>{});\n"),
      false
    );
    assert.equal(shouldRunAsEsm("import x from 'y';\nconsole.log(x);\n"), true);
    assert.equal(shouldRunAsEsm("export const a = 1;\n"), true);
    assert.equal(shouldRunAsEsm("await Promise.resolve(1);\n"), true);
    assert.equal(shouldRunAsEsm("const a = 1;\n"), false);
    // import/export-looking text inside a template must not force ESM
    assert.equal(shouldRunAsEsm('const s = `import x from "y"`;\n'), false);
  });

  it('rewrites import() for CJS eval without touching string literals', () => {
    const { code, changed, binding } = rewriteDynamicImports(
      "const fs=require('fs'); import('x').then(()=>{}); const s='import(y)';\n"
    );
    assert.equal(changed, true);
    assert.equal(binding, '__import');
    assert.match(code, /__import\('x'\)/);
    assert.match(code, /const s='import\(y\)'/);
    assert.equal(rewriteDynamicImports('const a = 1;\n').changed, false);
  });

  it('avoids colliding with an existing __import binding', () => {
    const { code, changed, binding } = rewriteDynamicImports(
      "const __import = 1; import('x').then(()=>{});\n"
    );
    assert.equal(changed, true);
    assert.equal(binding, '__import$1');
    assert.match(code, /__import\$1\('x'\)/);
    assert.match(code, /const __import = 1/);
  });

  it('handles multi-line import/export (prettier style)', () => {
    const src = `
import {
  a,
  b as c,
} from './mod.mjs';
export {
  c as d,
};
console.log(a, c);
`;
    const { code, staticSpecs } = transformEsm(src, '/os/main.mjs');
    assert.deepEqual(staticSpecs, ['./mod.mjs']);
    assert.match(code, /__importSync\("\.\/mod\.mjs"\)/);
    assert.match(code, /Object\.defineProperty\(__live, "a"/);
    assert.match(code, /Object\.defineProperty\(__live, "c"/);
    assert.match(code, /__live\["a"\]/);
    assert.match(code, /Object\.defineProperty\(__exports, "d"/);
    assert.doesNotMatch(code, /^\s*import\s/m);
  });

  it('handles export default function across lines', () => {
    const src = `
export default function greet(
  name
) {
  return 'hi ' + name;
}
`;
    const { code } = transformEsm(src, '/os/g.mjs');
    assert.match(code, /function greet/);
    assert.match(code, /Object\.defineProperty\(__exports, "default"/);
    assert.doesNotMatch(code, /export default/);
  });

  it('handles $ identifiers', () => {
    const src = `import $ from 'jquery';\nexport const $x = 1;\nconsole.log($, $x);\n`;
    const { code, staticSpecs } = transformEsm(src, '/os/main.mjs');
    assert.deepEqual(staticSpecs, ['jquery']);
    assert.match(code, /Object\.defineProperty\(__live, "\$"/);
    assert.match(code, /__live\["\$"\]/);
    assert.match(code, /Object\.defineProperty\(__exports, "\$x"/);
  });

  it('does not rewrite import( or import.meta inside strings/comments', () => {
    const src = `
import fs from 'fs';
// mention import( and import.meta here
const msg = "call import(fs) and import.meta.url";
console.log(msg, import.meta.url, typeof fs);
`;
    const { code } = transformEsm(src, '/os/main.mjs');
    assert.match(code, /"call import\(fs\) and import\.meta\.url"/);
    assert.match(code, /\/\/ mention import\( and import\.meta here/);
    assert.match(code, /__meta\s*\.url/);
  });

  it('hoists imports before body and registers export getters first', () => {
    const src = `
console.log('body');
import { x } from './dep.mjs';
export const y = 1;
`;
    const { code } = transformEsm(src, '/os/main.mjs');
    const getterAt = code.indexOf('Object.defineProperty(__exports, "y"');
    const importAt = code.indexOf('__importSync');
    const bodyAt = code.indexOf("console.log('body')");
    assert.ok(getterAt >= 0 && importAt >= 0 && bodyAt >= 0);
    assert.ok(getterAt < importAt, 'export getters before imports');
    assert.ok(importAt < bodyAt, 'imports before body');
  });

  it('expands object shorthand of imported live bindings (lodash-es)', () => {
    const short = transformEsm(
      `import x from './one.js';\nconst o = { x };\nconsole.log(o);\n`,
      '/os/short.js'
    );
    assert.match(short.bodyCode, /const o = \{ x: __live\["x"\] \}/);
    assert.doesNotMatch(short.bodyCode, /\{\s*__live/);

    const named = transformEsm(
      `import { x as y } from './one.js';\nconsole.log({ y });\n`,
      '/os/short3.js'
    );
    assert.match(named.bodyCode, /\{\s*y: __live\["y"\]\s*\}/);

    const def = transformEsm(
      `import x from './one.js';\nexport default { x };\n`,
      '/os/shortdef.js'
    );
    assert.match(def.code, /var __default_\d+ = \(\{ x: __live\["x"\] \}\)/);

    // Param names that collide with imports must stay bindings (lodash.default.js).
    const params = transformEsm(
      `import func from './f.js';\nimport object from './o.js';\nvar mixin = (function(func) {\n  return function(object, source) { return func(object, source); };\n})(func);\nexport default mixin;\n`,
      '/os/params.js'
    );
    assert.match(params.bodyCode, /function\(func\)/);
    assert.match(params.bodyCode, /function\(object, source\)/);
    assert.doesNotMatch(params.bodyCode, /function\(__live/);
  });
  describe('keeps the statement boundaries Node draws with ASI (ai-ecoverse/slicc-jsh#1585)', () => {
    const statementLines = (code, sourceType) => {
      const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType, allowAwaitOutsideFunction: true, locations: true });
      const lines = [];
      const visit = (node) => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node || typeof node.type !== 'string') return;
        if (/Statement$|Declaration$/.test(node.type) && !/^(Empty|Import|Export)/.test(node.type)) {
          lines.push(`${node.loc.start.line}:${node.type}`);
        }
        for (const [key, value] of Object.entries(node)) if (key !== 'loc') visit(value);
      };
      visit(ast);
      return lines;
    };
    const keeps = (src) => {
      const { bodyCode } = transformEsm(src, '/os/asi.mjs');
      assert.deepEqual(statementLines(bodyCode, 'script'), statementLines(src, 'module'), bodyCode);
      return bodyCode;
    };
    const imports = "import assert from 'node:assert';\nimport { timer, go, tag, list } from './u.mjs';\n";

    it('the two-file case: a call of an import after a member call with no semicolon', () => {
      keeps("import { timer, go } from './u.mjs';\ntimer.start('x')\n\ngo();\n");
    });

    it('a call of an import at the start of a line after an unterminated statement', () => {
      keeps(`${imports}const a = 1\ngo('a')\nconst s = 'x'\ngo()\nfoo()\ngo()\n`);
    });

    it('a member access of an import at the start of a line after an unterminated statement', () => {
      keeps(`${imports}const a = 1\ntimer.start('a')\nfoo()\ngo().name\nconst s = 'x'\ngo().start()\n`);
    });

    it('a template tag of an import at the start of a line after an unterminated statement', () => {
      keeps(`${imports}const s = 'x'\ntag\`t \${1}\`\nconst b = [s]\ntag\`u\`.length\n`);
    });

    it('a line starting with ( [ or a template after an import', () => {
      keeps(`${imports}const c = go\n('p')\nconst i = list\n[1]\nconst t = tag\n\`t\`\nfoo()\ngo\n('p')\nfoo()\nlist\n[0]\nfoo()\ntag\n\`t\`\n`);
    });

    it("emscripten's shapes: tools/compiler.mjs at the top level, src/modules.mjs in a method", () => {
      keeps(`${imports}timer.start('startup')\n\ngo();\nexport const LibraryManager = {\n  load() {\n    timer.start('load')\n\n    assert(!this.loaded);\n  },\n};\n`);
    });

    it('statement lists: blocks, a directive, switch cases, static blocks, arrow bodies', () => {
      keeps(`${imports}function f() {\n  'use strict'\n  go()\n}\n{\n  const a = 1\n  go()\n}\nswitch (1) {\n  case 1:\n    foo()\n    go()\n}\nclass K {\n  static {\n    const a = 1\n    go()\n  }\n}\nconst g = () => {\n  const a = 1\n  tag\`t\`\n}\n`);
    });

    it('a statement that is not in a list gets no empty statement before it', () => {
      const code = keeps(`${imports}if (false) go()\nelse go()\nfor (const i of []) go()\nwhile (false) go()\nlabel: go()\ndo go()\nwhile (false)\n`);
      assert.doesNotMatch(code, /;\(0, __live/);
    });

    it('a line after a removed import or export', () => {
      keeps("const x = [1]\nexport { x }\n[1, 2].forEach(f)\nfoo()\nimport { go } from './u.mjs'\n(bar)()\nexport * from './u.mjs'\n`t`.length\nexport { go as g } from './u.mjs'\n(bar)()\n");
    });

    it('a call at the start of a statement keeps its line, and its column maps back', () => {
      const { bodyCode, columnShifts } = transformEsm(`${imports}const a = 1\ngo()\n`, '/os/asi.mjs');
      assert.equal(bodyCode.split('\n')[3].trimEnd(), ';(0, __live["go"])()');
      assert.deepEqual(columnShifts[4], [[0, 2, 16, 1]]);
    });
  });
});
