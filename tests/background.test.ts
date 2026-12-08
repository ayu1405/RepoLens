import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageType } from '../src/lib/messages';

test('the worker isolates concurrent tab requests and their cancellation', async (t) => {
  let receive: (message: MessageType, sender: object, reply: (message: MessageType) => void) => void =
    () => { throw new Error('Background listener was not registered'); };
  const events: MessageType[] = [];
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      sidePanel: { setPanelBehavior: async () => {} },
      runtime: {
        onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
        sendMessage: async (message: MessageType) => events.push(message),
      },
      tabs: { onRemoved: { addListener: () => {} } },
      storage: { local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      } },
    },
  });
  await import('../src/background/index');
  let markOldStarted: () => void = () => {};
  const oldStarted = new Promise<void>((resolve) => { markOldStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: string, { signal }: RequestInit) => {
    if (url.endsWith('/team/old')) {
      markOldStarted();
      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    }
    if (url.includes('/commits/')) return Response.json({ sha: 'head' });
    if (url.includes('/git/trees/')) return Response.json({ tree: [{ path: 'src/a.ts', type: 'blob' }] });
    if (url.startsWith('https://raw.githubusercontent.com/')) return new Response('export const a = 1;');
    return Response.json({ default_branch: 'main', private: false });
  });

  const start = (tabId: number, requestId: string, repo: string) => new Promise<MessageType>((resolve) => {
    receive({
      type: 'FETCH_REPOSITORY',
      payload: {
        tabId, requestId, scope: 'all',
        context: { owner: 'team', repo, path: '', href: `https://github.com/team/${repo}` },
      },
    }, {}, resolve);
  });

  const old = start(1, 'old-request', 'old');
  await oldStarted;
  const anotherTab = start(2, 'other-request', 'other');
  receive({ type: 'CANCEL_REPOSITORY', payload: { tabId: 1, requestId: 'old-request' } }, {}, () => {});
  const next = start(1, 'new-request', 'new');
  const responses = await Promise.all([old, anotherTab, next]);
  assert.deepEqual(responses.map((response) => {
    assert.equal(response.type, 'REPOSITORY_FETCH_RESPONSE');
    const { tabId, requestId, error, snapshot } = response.payload;
    return [tabId, requestId, error ?? snapshot?.meta.repo];
  }), [[1, 'old-request', 'cancelled'], [2, 'other-request', 'other'], [1, 'new-request', 'new']]);
  const progress = events.filter((event) => event.type === 'REPOSITORY_PROGRESS');
  assert.equal(progress.filter((event) => event.payload.requestId === 'old-request').length, 1);
  assert.ok(progress.some((event) => event.payload.tabId === 2 && event.payload.requestId === 'other-request'));
  assert.ok(progress.some((event) => event.payload.tabId === 1 && event.payload.requestId === 'new-request'));
});
