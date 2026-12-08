import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { fetchRepository } from '../src/background/github';
import type { RepoMeta, RepositorySnapshot } from '../src/core/types';
import { detectRepository, encodeGitHubPath, githubFileUrl } from '../src/lib/githubUrl';
import { sameRequest } from '../src/lib/messages';
import { getCachedSnapshot, setCachedSnapshot } from '../src/lib/storage';

let stored: Record<string, unknown>;

beforeEach(() => {
  stored = { githubToken: 'keep-setting' };
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: { storage: { local: {
      get: async (key: string | null) => structuredClone(key === null ? stored : { [key]: stored[key] }),
      set: async (values: Record<string, unknown>) => Object.assign(stored, structuredClone(values)),
      remove: async (keys: string[]) => keys.forEach((key) => delete stored[key]),
    } } },
  });
});

const meta: RepoMeta = { owner: 'Team', repo: 'Repo', branch: 'main', sha: 'head' };
function snapshot(overrides: Partial<RepositorySnapshot> = {}): RepositorySnapshot {
  return { meta, graph: {}, sourceFiles: [], fetchedAt: new Date().toISOString(), ...overrides };
}

test('cache separates commit and scope, ignores expired snapshots, and preserves settings', async () => {
  const fresh = snapshot();
  await setCachedSnapshot(fresh, 'all');
  assert.deepEqual(await getCachedSnapshot(meta, 'all'), fresh);
  assert.deepEqual(await getCachedSnapshot({ ...meta, branch: 'renamed-main' }, 'all'), {
    ...fresh, meta: { ...meta, branch: 'renamed-main' },
  });
  assert.equal(await getCachedSnapshot(meta, 'src'), undefined);
  assert.equal(await getCachedSnapshot({ ...meta, sha: 'new' }, 'all'), undefined);

  for (const value of Object.values(stored)) {
    if (typeof value === 'object' && value) Object.assign(value, { fetchedAt: new Date(0).toISOString() });
  }
  assert.equal(await getCachedSnapshot(meta, 'all'), undefined);
  stored['cache:legacy'] = fresh;
  await setCachedSnapshot(fresh, 'src');
  assert.equal(stored['cache:legacy'], undefined);
  assert.equal(await getCachedSnapshot(meta, 'all'), undefined);
  assert.equal(stored.githubToken, 'keep-setting');
});

test('simultaneous cache writes respect count and UTF-8 byte caps', async () => {
  await Promise.all(Array.from({ length: 14 }, (_, index) => setCachedSnapshot(snapshot({
    meta: { ...meta, sha: String(index) },
    fetchedAt: new Date(Date.now() - (14 - index) * 1000).toISOString(),
  }), 'all')));
  assert.equal(Object.keys(stored).filter((key) => key.startsWith('cache:')).length, 12);
  assert.equal(await getCachedSnapshot({ ...meta, sha: '0' }, 'all'), undefined);

  const makeLarge = (sha: string) => snapshot({
    meta: { ...meta, sha },
    graph: { 'file.ts': { path: 'file.ts', summary: '界'.repeat(800_000), exports: [], imports: [], dependents: [] } },
  });
  await setCachedSnapshot(makeLarge('large1'), 'all');
  await setCachedSnapshot(makeLarge('large2'), 'all');
  assert.equal(await getCachedSnapshot({ ...meta, sha: 'large1' }, 'all'), undefined);
  assert.ok(await getCachedSnapshot({ ...meta, sha: 'large2' }, 'all'));
  await setCachedSnapshot(snapshot({ meta: { ...meta, sha: 'too-large' }, graph: {
    'file.ts': { path: 'file.ts', summary: '界'.repeat(1_500_000), exports: [], imports: [], dependents: [] },
  } }), 'all');
  assert.equal(await getCachedSnapshot({ ...meta, sha: 'too-large' }, 'all'), undefined);
  assert.ok(await getCachedSnapshot({ ...meta, sha: 'large2' }, 'all'));
});

test('normal fetch checks the SHA, uses scoped cache, and encodes each raw path segment', async (t) => {
  const urls: string[] = [];
  let sha = 'head';
  const path = 'src/café #?.ts';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    if (url.includes('/commits/')) return Response.json({ sha });
    if (url.includes('/git/trees/')) {
      return Response.json({ truncated: false, tree: [{ path, type: 'blob' }] });
    }
    if (url.startsWith('https://raw.githubusercontent.com/')) return new Response('export const ok = 1;');
    return Response.json({ default_branch: 'feature/main', private: false });
  });

  const run = (scope: 'all' | 'src') => fetchRepository('Team', 'Repo', '', scope, () => {}, new AbortController().signal);
  assert.ok((await run('all')).snapshot?.graph?.[path]);
  assert.ok(urls.includes('https://raw.githubusercontent.com/Team/Repo/head/src/caf%C3%A9%20%23%3F.ts'));
  assert.ok(urls.some((url) => url.endsWith('/commits/feature%2Fmain')));
  urls.length = 0;
  assert.equal((await run('all')).cached, true);
  assert.equal(urls.length, 2);
  assert.equal((await run('src')).cached, undefined);
  assert.equal((await run('src')).cached, true);
  sha = 'another';
  assert.equal((await run('all')).snapshot?.meta.sha, sha);
});

test('cancellation reaches an in-flight GitHub request', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  );
  const abort = new AbortController();
  const pending = fetchRepository('team', 'repo', '', 'all', () => {}, abort.signal);
  abort.abort();
  assert.equal((await pending).error, 'cancelled');
});

test('repository context requires current page metadata and rejects non-repository routes', () => {
  const documentWith = (content: string | null) => ({
    querySelector: () => content === null ? null : { getAttribute: () => content },
  }) as unknown as Pick<Document, 'querySelector'>;
  assert.equal(detectRepository('https://github.com/Team/Repo/blob/main/a.ts', documentWith('team/repo'))?.repo, 'Repo');
  assert.equal(detectRepository('https://github.com/orgs/Team/repositories', documentWith('orgs/Team')), null);
  assert.equal(detectRepository('https://github.com/Team/collections', documentWith(null)), null);
  assert.equal(detectRepository('https://github.com/Team/new-repo', documentWith('Team/Repo')), null);
  assert.equal(detectRepository('https://fakegithub.com/Team/Repo', documentWith('Team/Repo')), null);
  assert.equal(encodeGitHubPath('a/b %?.ts'), 'a/b%20%25%3F.ts');
  assert.equal(githubFileUrl('Team', 'Repo', 'feature/main', 'a/#.ts'), 'https://github.com/Team/Repo/blob/feature%2Fmain/a/%23.ts');
});

test('requests only match when both the tab and request ID match', () => {
  const current = { tabId: 10, requestId: 'current' };
  assert.equal(sameRequest(current, { ...current }), true);
  assert.equal(sameRequest(current, { ...current, tabId: 20 }), false);
  assert.equal(sameRequest(current, { ...current, requestId: 'previous' }), false);
  assert.equal(sameRequest(null, current), false);
});
