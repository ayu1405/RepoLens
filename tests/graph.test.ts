import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDependencyGraph } from '../src/core/analyzer';
import { computeIndirectImpact, findCircularGroups, findOrphans, findPath, generateImpactMarkdown } from '../src/core/graphUtils';
import { createLocalImpact, rankRelevantFiles } from '../src/core/relevance';

test('SCCs exclude chains and tails, include single-node loops and disconnected cycles', () => {
  const graph = buildDependencyGraph([
    { path: 'a.ts', content: 'import "./b";' },
    { path: 'b.ts', content: 'import "./c";' },
    { path: 'c.ts', content: '' },
  ]);
  assert.deepEqual(findCircularGroups(graph), []);

  graph['c.ts'].imports.push('b.ts', 'missing.ts');
  graph['self.ts'] = { path: 'self.ts', imports: ['self.ts'], dependents: ['self.ts'], summary: '', exports: [] };
  assert.deepEqual(findCircularGroups(graph).map((group) => group.sort()), [['b.ts', 'c.ts'], ['self.ts']]);
});

test('traversal returns shortest paths, bounded reverse impact, and non-entry orphans', () => {
  const graph = buildDependencyGraph([
    { path: 'main.ts', content: 'import "./route";' },
    { path: 'route.ts', content: 'import "./auth"; import "./rules";' },
    { path: 'auth.ts', content: 'import "./rules";' },
    { path: 'rules.ts', content: '' },
    { path: 'unused.ts', content: '' },
  ]);
  assert.deepEqual(findPath('main.ts', 'rules.ts', graph), ['main.ts', 'route.ts', 'rules.ts']);
  assert.equal(findPath('rules.ts', 'main.ts', graph), null);
  assert.deepEqual([...computeIndirectImpact(['auth.ts'], graph, 1)], ['route.ts']);
  assert.deepEqual([...computeIndirectImpact(['auth.ts'], graph, 2)], ['route.ts', 'main.ts']);
  assert.deepEqual(findOrphans(graph), ['unused.ts']);
});

test('relevance ranks name and synonym matches, follows neighbors, and limits results', () => {
  const graph = buildDependencyGraph([
    { path: 'entry.ts', content: 'import "./auth";' },
    { path: 'auth.ts', content: 'export const login = 0;' },
    { path: 'random.ts', content: '' },
    { path: 'auth.test.ts', content: 'import "./auth";' },
  ]);
  const ranked = rankRelevantFiles('Improve authentication', graph, 3);
  assert.equal(ranked[0].path, 'auth.ts');
  assert.ok(ranked[0].reasons.some((reason) => reason.includes('export matches')));
  assert.ok(ranked.some(({ path }) => path === 'entry.ts'));
  assert.ok(ranked.every(({ path }) => path !== 'random.ts'));
  assert.equal(rankRelevantFiles('xyzzy', graph, 1)[0].path, 'auth.ts');

  const report = createLocalImpact('Improve authentication', graph);
  assert.deepEqual(report.testsToUpdate, ['auth.test.ts']);
  assert.equal(report.source, 'local');
  assert.match(generateImpactMarkdown('Improve authentication', report, { owner: 'team', repo: 'app' }), /team\/app[\s\S]*auth\.ts/);
});
