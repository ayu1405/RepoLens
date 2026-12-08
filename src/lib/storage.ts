import type { RepoMeta, RepositorySnapshot } from '../core/types';
import type { RepositoryScope } from './messages';

/**
 * chrome.storage.local wrapper with typed helpers.
 * We store ONLY graph + summaries, never raw file contents.
 */

export interface StorageSchema {
  githubToken: string;
  demoMode: boolean;
  proxyUrl: string;
}

export async function getStorage<K extends keyof StorageSchema>(
  key: K,
): Promise<StorageSchema[K] | undefined> {
  const result = await chrome.storage.local.get(key);
  return result[key] as StorageSchema[K] | undefined;
}

export async function setStorage<K extends keyof StorageSchema>(
  key: K,
  value: StorageSchema[K],
): Promise<void> {
  await chrome.storage.local.set({ [key]: value });
}

export async function getSettings(): Promise<{
  githubToken: string;
  demoMode: boolean;
  proxyUrl: string;
}> {
  const result = await chrome.storage.local.get(['githubToken', 'demoMode', 'proxyUrl']);
  return {
    githubToken: (result.githubToken as string) || '',
    demoMode: (result.demoMode as boolean) || false,
    proxyUrl: (result.proxyUrl as string) || '',
  };
}

const CACHE_PREFIX = 'cache:v2:';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 12;
const MAX_BYTES = 4 * 1024 * 1024;
const encoder = new TextEncoder();
let pendingCacheWrite: Promise<unknown> = Promise.resolve();

function cacheKey(meta: RepoMeta, scope: RepositoryScope): string {
  return `${CACHE_PREFIX}${meta.owner.toLowerCase()}/${meta.repo.toLowerCase()}@${meta.sha}:${scope}`;
}

function currentSnapshot(value: unknown, now: number): value is RepositorySnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as RepositorySnapshot;
  const age = now - Date.parse(snapshot.fetchedAt);
  return age >= 0 && age < MAX_AGE_MS && Boolean(snapshot.graph && snapshot.meta && Array.isArray(snapshot.sourceFiles));
}

export async function getCachedSnapshot(meta: RepoMeta, scope: RepositoryScope): Promise<RepositorySnapshot | undefined> {
  const key = cacheKey(meta, scope);
  const snapshot: unknown = (await chrome.storage.local.get(key))[key];
  if (currentSnapshot(snapshot, Date.now())) return { ...snapshot, meta };
}

export function setCachedSnapshot(snapshot: RepositorySnapshot, scope: RepositoryScope): Promise<void> {
  const key = cacheKey(snapshot.meta, scope);
  const write = pendingCacheWrite.then(async () => {
    const now = Date.now();
    const stored = await chrome.storage.local.get(null);
    const sizeOf = (entryKey: string, value: unknown) => encoder.encode(entryKey + JSON.stringify(value)).byteLength;
    const entries = Object.entries(stored).filter(([entryKey]) => entryKey.startsWith('cache:'));
    const retained = entries.filter((entry): entry is [string, RepositorySnapshot] =>
      entry[0] !== key && entry[0].startsWith(CACHE_PREFIX) && currentSnapshot(entry[1], now),
    ).sort((a, b) => Date.parse(b[1].fetchedAt) - Date.parse(a[1].fetchedAt));

    const size = sizeOf(key, snapshot);
    const canStore = size <= MAX_BYTES;
    let remainingBytes = MAX_BYTES - (canStore ? size : 0);
    let remainingEntries = MAX_ENTRIES - Number(canStore);
    const keep = new Set<string>();
    for (const [entryKey, value] of retained) {
      const entrySize = sizeOf(entryKey, value);
      if (!remainingEntries || entrySize > remainingBytes) continue;
      keep.add(entryKey);
      remainingBytes -= entrySize;
      remainingEntries -= 1;
    }
    if (canStore) keep.add(key);
    const evicted = entries.map(([entryKey]) => entryKey).filter((entryKey) => !keep.has(entryKey));
    if (evicted.length) await chrome.storage.local.remove(evicted);
    if (canStore) await chrome.storage.local.set({ [key]: snapshot });
  });
  pendingCacheWrite = write.catch(() => {});
  return write;
}
