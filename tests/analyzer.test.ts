import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { buildDependencyGraph, createModuleResolver, extendedConfigPaths, parseImportSpecifiers } from '../src/core/analyzer';

test('extracts literal imports from syntax and skips comments and unrelated strings', () => {
  const content = [
    '// import "comment"',
    'const value = "require(\'fake\')";',
    'import {\n  first,\n  second,\n} from "./multiline";',
    'import type { Model } from "./types";',
    'import "./side-effect";',
    'export * from "./reexport";',
    'export { default as named } from "./named";',
    'import legacy = require("./legacy");',
    'const required = require("./commonjs");',
    'const lazy = import(`./lazy`);',
    'type Example = import("./type-query").Example;',
    'const unknown = import(target);',
    'const ignored = globalThis.require("./not-commonjs");',
    'const duplicate = import("./lazy");',
  ].join('\n');
  assert.deepEqual(parseImportSpecifiers(content), [
    './multiline', './types', './side-effect', './reexport', './named', './legacy',
    './commonjs', './lazy', './type-query',
  ]);
});

test('resolves relative imports, directory indexes, generated modules present in the tree, and JS substitutions', () => {
  const resolve = createModuleResolver([
    'src/main.ts', 'src/module.ts', 'src/ui/index.tsx', 'src/generated/result.ts', 'src/runtime.mts',
  ]);
  assert.equal(resolve('src/main.ts', './module.js'), 'src/module.ts');
  assert.equal(resolve('src/main.ts', './ui'), 'src/ui/index.tsx');
  assert.equal(resolve('src/main.ts', './generated/result'), 'src/generated/result.ts');
  assert.equal(resolve('src/main.ts', './runtime.mjs'), 'src/runtime.mts');
  assert.equal(resolve('src/main.ts', './generated/missing'), null);
  assert.equal(resolve('src/main.ts', 'react'), null);
});

test('inherits config options and resolves exact and multi-target aliases from their config directory', () => {
  const base = {
    path: 'config/base.json',
    content: '{ // base\n "compilerOptions": { "paths": {"@app/*": ["../missing/*", "../packages/app/src/*"], "@fixed": ["../shared.ts"],}, }, }',
  };
  const project = { path: 'packages/app/tsconfig.json', content: '{"extends":"../../config/base"}' };
  assert.ok(extendedConfigPaths(project).includes(base.path));
  const resolve = createModuleResolver(['packages/app/src/entry.ts', 'packages/app/src/helper.ts', 'shared.ts'], [base, project]);
  assert.equal(resolve('packages/app/src/entry.ts', '@app/helper'), 'packages/app/src/helper.ts');
  assert.equal(resolve('packages/app/src/entry.ts', '@fixed'), 'shared.ts');
  assert.equal(resolve('packages/app/src/entry.ts', '@fixed-extra'), null);
});

test('uses local package exports and the import/require conditions', () => {
  const resolve = createModuleResolver([
    'apps/ui/src/main.ts', 'packages/ui/src/index.ts', 'packages/ui/src/legacy.cts', 'packages/ui/src/private.ts',
  ], [{
    path: 'packages/ui/package.json',
    content: JSON.stringify({
      name: '@workspace/ui',
      exports: { '.': './src/index.ts', './entry': { import: './src/index.ts', require: './src/legacy.cts' } },
    }),
  }]);
  assert.equal(resolve('apps/ui/src/main.ts', '@workspace/ui'), 'packages/ui/src/index.ts');
  assert.equal(resolve('apps/ui/src/main.ts', '@workspace/ui/entry', ts.ModuleKind.CommonJS), 'packages/ui/src/legacy.cts');
  assert.equal(resolve('apps/ui/src/main.ts', '@workspace/ui/src/private'), null);
});

test('graphs contain deduplicated imports and their reverse relationships', () => {
  const graph = buildDependencyGraph([
    { path: 'main.ts', content: 'import "./a"; export * from "./a.js";' },
    { path: 'a.ts', content: 'export const value = 1;' },
  ]);
  assert.deepEqual(graph['main.ts'].imports, ['a.ts']);
  assert.deepEqual(graph['a.ts'].dependents, ['main.ts']);
  assert.deepEqual(graph['a.ts'].exports, ['value']);
});
