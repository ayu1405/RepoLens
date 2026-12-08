import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import api from '../api/impact';
import { MAX_IMPACT_BYTES, validateImpactResponse } from '../src/core/impactValidation';

const origin = 'chrome-extension://' + 'a'.repeat(32);
const files = [
  { path: 'src/a.ts', summary: 'Entry file', imports: ['src/a.test.ts'], dependents: [] },
  { path: 'src/a.test.ts', summary: 'Tests', imports: [], dependents: ['src/a.ts'] },
];
const paths = new Set(files.map(({ path }) => path));
const valid = {
  summary: 'Update the entry file',
  affectedFiles: [{ path: 'src/a.ts', impact: 'high', reason: 'Entry', recommendedChange: 'Add validation' }],
  dependencyPaths: [{ path: ['src/a.ts', 'src/a.test.ts'], reason: 'Local edge' }],
  testsToUpdate: ['src/a.test.ts'],
  risks: ['Input compatibility'],
  confidence: 0.75,
};

test('response validation ignores unknown fields and rejects malformed nested values', () => {
  assert.deepEqual(validateImpactResponse({ ...valid, unrelated: 'ignored' }, paths), { ...valid, source: 'ai' });
  assert.equal(validateImpactResponse({ ...valid, source: 'fallback' }, paths)?.source, 'fallback');
  for (const response of [
    { ...valid, affectedFiles: [{ ...valid.affectedFiles[0], impact: 'critical' }] },
    { ...valid, affectedFiles: [{ ...valid.affectedFiles[0], path: 'constructor' }] },
    { ...valid, affectedFiles: [{ ...valid.affectedFiles[0], reason: 1 }] },
    { ...valid, affectedFiles: [{ ...valid.affectedFiles[0], recommendedChange: {} }] },
    { ...valid, dependencyPaths: [{ path: ['src/a.ts', 7, 'src/a.test.ts'], reason: 'bad path' }] },
    { ...valid, dependencyPaths: [{ path: ['src/a.ts'], reason: 'too short' }] },
    { ...valid, dependencyPaths: [{ path: valid.dependencyPaths[0].path, reason: null }] },
    { ...valid, testsToUpdate: ['hallucinated.test.ts'] },
    { ...valid, risks: [null] },
    { ...valid, confidence: Infinity },
    { ...valid, confidence: -1 },
    { ...valid, confidence: 1.1 },
  ]) assert.equal(validateImpactResponse(response, paths), null);
});

const envNames = [
  'NODE_ENV', 'VERCEL', 'VERCEL_ENV', 'ALLOWED_ORIGIN', 'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN', 'GEMMA_API_URL', 'GEMMA_API_KEY',
];
const originalEnv = Object.fromEntries(envNames.map((key) => [key, process.env[key]]));
beforeEach(() => {
  envNames.forEach((key) => delete process.env[key]);
  process.env.NODE_ENV = 'production';
});
afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const payload = JSON.stringify({ changeRequest: 'Add validation', files });
function request(body = payload, headers: Record<string, string> = {}): Request {
  return new Request('https://repolens.example/api/impact', {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body,
  });
}

function configure(): void {
  process.env.ALLOWED_ORIGIN = origin;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only';
  process.env.GEMMA_API_URL = 'https://provider.example/impact';
  process.env.GEMMA_API_KEY = 'test-only';
}

function mockUpstreams(t: TestContext, result: unknown, aiReplies: unknown[] = [valid]): string[] {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === process.env.UPSTASH_REDIS_REST_URL) {
      const command = JSON.parse(init.body as string);
      assert.equal(command[0], 'EVAL');
      assert.equal(command[2], 2);
      assert.match(command[3], /:global$/);
      assert.match(command[4], /:client:[a-f0-9]{64}$/);
      return Response.json({ result });
    }
    assert.equal(url, process.env.GEMMA_API_URL);
    return Response.json({ choices: [{ message: { content: JSON.stringify(aiReplies.shift()) } }] });
  });
  return calls;
}

test('hosted proxy requires the exact configured origin and refuses missing durable limiter', async () => {
  assert.equal((await api.fetch(request())).status, 503);
  process.env.ALLOWED_ORIGIN = origin;
  assert.equal((await api.fetch(request(payload, { origin: 'chrome-extension://' + 'b'.repeat(32) }))).status, 403);
  assert.equal((await api.fetch(request(payload, { origin: '' }))).status, 403);
  const preflight = await api.fetch(new Request('https://repolens.example/api/impact', { method: 'OPTIONS', headers: { origin } }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal((await api.fetch(request())).status, 503);
});

test('rejects oversized actual bodies even without an accurate Content-Length', async () => {
  configure();
  assert.equal((await api.fetch(request(payload, { 'content-length': String(MAX_IMPACT_BYTES + 1) }))).status, 413);
  const oversized = JSON.stringify({ changeRequest: '界'.repeat(MAX_IMPACT_BYTES / 2), files });
  assert.equal((await api.fetch(request(oversized))).status, 413);
  assert.equal((await api.fetch(request(oversized, { 'content-length': '15' }))).status, 413);
  assert.equal((await api.fetch(request('{'))).status, 400);
  assert.equal((await api.fetch(request(JSON.stringify({ changeRequest: 'Add validation', files: [{ ...files[0], imports: [42] }] })))).status, 400);
});

test('the atomic limiter gates AI calls and fails closed on malformed Redis responses', async (t) => {
  configure();
  const calls = mockUpstreams(t, 0);
  const limited = await api.fetch(request());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.deepEqual(calls, ['https://redis.example']);
  t.mock.restoreAll();
  const invalid = mockUpstreams(t, null);
  assert.equal((await api.fetch(request())).status, 503);
  assert.deepEqual(invalid, ['https://redis.example']);
});

test('accepts validated model output, retries invalid output, and labels fallback', async (t) => {
  configure();
  mockUpstreams(t, 1, [{ ...valid, risks: [0] }, { ...valid, source: 'fallback', extra: 'strip' }]);
  const success = await api.fetch(request());
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { ...valid, source: 'ai' });
  t.mock.restoreAll();
  mockUpstreams(t, 1, [{}, {}]);
  const fallback = await api.fetch(request());
  assert.equal(fallback.status, 200);
  assert.equal((await fallback.json()).source, 'fallback');
});
