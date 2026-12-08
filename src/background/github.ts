import type { RepoMeta, RepositoryFetchResult, RepositoryProgress, RepositorySnapshot } from '../core/types';
import { buildDependencyGraph, extendedConfigPaths, type SourceFile } from '../core/analyzer';
import { encodeGitHubPath } from '../lib/githubUrl';
import type { RepositoryScope } from '../lib/messages';
import { getCachedSnapshot, setCachedSnapshot } from '../lib/storage';

const MAX_FILES = 150;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_METADATA_FILES = 80;
const MAX_METADATA_BYTES = 64 * 1024;
const SOURCE_FILE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const EXCLUDED_PATH = /(?:^|\/)(?:node_modules|dist|build|vendor)(?:\/|$)/i;
const EXCLUDED_FILE = /(?:\.d\.[cm]?ts$|\.min\.[^.]+$)/i;
const METADATA_FILE = /(?:^|\/)(?:[tj]sconfig\.json|package\.json)$/;

type TreeEntry = { path: string; type: string; size?: number };
type GitHubFailure = { kind: 'rate_limited' | 'not_found' | 'network_error'; message: string };

function supported(entry: TreeEntry): boolean {
  return entry.type === 'blob'
    && SOURCE_FILE.test(entry.path)
    && !EXCLUDED_PATH.test(entry.path)
    && !EXCLUDED_FILE.test(entry.path)
    && (entry.size ?? 0) <= MAX_FILE_BYTES;
}

async function api<T>(url: string, token: string, signal: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw { kind: 'network_error', message: 'Unable to reach GitHub. Check your connection and try again.' } satisfies GitHubFailure;
  }

  if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
    throw { kind: 'rate_limited', message: 'GitHub API rate limit reached. Add a token in Options or try again later.' } satisfies GitHubFailure;
  }
  if (response.status === 404) {
    throw { kind: 'not_found', message: 'Repository not found or it is private.' } satisfies GitHubFailure;
  }
  if (!response.ok) {
    throw { kind: 'network_error', message: `GitHub request failed (${response.status}). Please try again.` } satisfies GitHubFailure;
  }
  return response.json() as Promise<T>;
}

async function fetchFiles(
  baseUrl: string,
  paths: string[],
  signal: AbortSignal,
  onCompleted?: (completed: number) => void,
): Promise<SourceFile[]> {
  let completed = 0;
  let index = 0;
  const files: SourceFile[] = [];
  const workers = Array.from({ length: Math.min(6, paths.length) }, async () => {
    while (index < paths.length) {
      signal.throwIfAborted();
      const path = paths[index++];
      try {
        const response = await fetch(`${baseUrl}/${encodeGitHubPath(path)}`, { signal });
        if (response.ok) files.push({ path, content: await response.text() });
      } catch {
        signal.throwIfAborted();
      }
      onCompleted?.(++completed);
    }
  });
  await Promise.all(workers);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function fetchMetadata(
  baseUrl: string,
  entries: TreeEntry[],
  sources: string[],
  signal: AbortSignal,
): Promise<{ files: SourceFile[]; complete: boolean }> {
  const available = new Set(entries.filter((entry) =>
    entry.type === 'blob' && entry.path.endsWith('.json') && !EXCLUDED_PATH.test(entry.path) &&
    (entry.size ?? 0) <= MAX_METADATA_BYTES,
  ).map(({ path }) => path));
  const ancestors = new Set(['']);
  for (const source of sources) {
    for (let slash = source.lastIndexOf('/'); slash >= 0; slash = source.lastIndexOf('/', slash - 1)) {
      ancestors.add(source.slice(0, slash + 1));
      if (slash === 0) break;
    }
  }
  const pending = [...available].filter((path) =>
    METADATA_FILE.test(path) && ancestors.has(path.slice(0, path.lastIndexOf('/') + 1)),
  );
  const seen = new Set(pending);
  const files: SourceFile[] = [];
  let attempted = 0;
  while (pending.length && attempted < MAX_METADATA_FILES) {
    const batch = pending.splice(0, Math.min(6, MAX_METADATA_FILES - attempted));
    attempted += batch.length;
    const fetched = await fetchFiles(baseUrl, batch, signal);
    files.push(...fetched);
    for (const file of fetched) {
      if (file.path.endsWith('/package.json') || file.path === 'package.json') continue;
      for (const path of extendedConfigPaths(file)) {
        if (!available.has(path) || seen.has(path)) continue;
        seen.add(path);
        pending.push(path);
      }
    }
  }
  return { files, complete: files.length === attempted };
}

export async function fetchRepository(
  owner: string,
  repo: string,
  token: string,
  scope: RepositoryScope,
  onProgress: (progress: RepositoryProgress) => void,
  signal: AbortSignal,
): Promise<RepositoryFetchResult> {
  try {
    signal.throwIfAborted();
    const slug = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const repoUrl = `https://api.github.com/repos/${slug}`;
    onProgress({ stage: 'discovering', completed: 0, total: 1, message: 'Finding default branch…' });
    const repository = await api<{ default_branch: string; private: boolean }>(repoUrl, token, signal);
    if (repository.private) return { error: 'not_found', message: 'RepoLens supports public GitHub repositories.' };
    const branch = repository.default_branch;
    const { sha } = await api<{ sha: string }>(`${repoUrl}/commits/${encodeURIComponent(branch)}`, token, signal);
    const meta: RepoMeta = { owner, repo, branch, sha };

    const cached = await getCachedSnapshot(meta, scope).catch(() => undefined);
    signal.throwIfAborted();
    if (cached) return { snapshot: cached, cached: true };

    onProgress({ stage: 'discovering', completed: 1, total: 1, message: 'Reading repository tree…' });
    const tree = await api<{ truncated: boolean; tree: TreeEntry[] }>(
      `${repoUrl}/git/trees/${encodeURIComponent(sha)}?recursive=1`, token, signal,
    );
    if (tree.truncated) {
      return { error: 'too_large', message: 'GitHub returned a truncated tree. Choose a smaller repository.' };
    }

    const eligible = tree.tree.filter(supported);
    const srcFiles = eligible.filter((entry) => entry.path.startsWith('src/'));
    const candidates = scope === 'src' ? srcFiles : eligible;
    onProgress({ stage: 'filtering', completed: candidates.length, total: candidates.length, message: `Found ${candidates.length} supported files` });

    if (candidates.length === 0) {
      return { error: 'no_supported_files', message: 'No supported TypeScript or JavaScript files were found.' };
    }
    if (candidates.length > MAX_FILES) {
      return {
        error: 'too_large',
        message: `This repository has ${candidates.length} supported files. RepoLens analyzes up to ${MAX_FILES} at a time.`,
        canScopeToSrc: scope === 'all' && srcFiles.length > 0 && srcFiles.length <= MAX_FILES,
      };
    }

    const sourceFiles = candidates.map(({ path, size = 0 }) => ({ path, size }));
    const paths = sourceFiles.map((file) => file.path);
    const baseUrl = `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(sha)}`;
    const [contents, metadata] = await Promise.all([
      fetchFiles(baseUrl, paths, signal, (completed) => onProgress({
        stage: 'fetching', completed, total: paths.length, message: `Fetching ${completed}/${paths.length} files`,
      })),
      fetchMetadata(baseUrl, tree.tree, paths, signal),
    ]);
    signal.throwIfAborted();
    if (contents.length !== paths.length || !metadata.complete) {
      return { error: 'network_error', message: 'Some repository files could not be downloaded. Try again.' };
    }
    onProgress({ stage: 'fetching', completed: paths.length, total: paths.length, message: 'Resolving dependencies…' });
    const snapshot: RepositorySnapshot = {
      meta,
      sourceFiles,
      graph: buildDependencyGraph(contents, metadata.files),
      fetchedAt: new Date().toISOString(),
    };
    await setCachedSnapshot(snapshot, scope).catch(() => {});
    signal.throwIfAborted();
    return { snapshot };
  } catch (error) {
    if (signal.aborted) return { error: 'cancelled', message: 'Fetch canceled.' };
    const failure = error as GitHubFailure;
    return typeof failure?.kind === 'string'
      ? { error: failure.kind, message: failure.message }
      : { error: 'network_error', message: 'Unable to fetch this repository. Try again.' };
  }
}
