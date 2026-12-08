import type { RepositoryFetchResult, RepositoryProgress } from '../core/types';

export type RepoContext = {
  owner: string;
  repo: string;
  path: string;
  href: string;
};

export type RepositoryScope = 'all' | 'src';
export type RepositoryRequest = { tabId: number; requestId: string };

export function sameRequest(a?: RepositoryRequest | null, b?: RepositoryRequest | null): boolean {
  return Boolean(a && b && a.tabId === b.tabId && a.requestId === b.requestId);
}

export type MessageType =
  | { type: 'REPO_CONTEXT'; payload: RepoContext | null }
  | { type: 'GET_REPO_CONTEXT' }
  | { type: 'REPO_CONTEXT_RESPONSE'; payload: RepoContext | null }
  | { type: 'FETCH_REPOSITORY'; payload: RepositoryRequest & { context: RepoContext; scope: RepositoryScope } }
  | { type: 'CANCEL_REPOSITORY'; payload: RepositoryRequest }
  | { type: 'REPOSITORY_FETCH_RESPONSE'; payload: RepositoryRequest & RepositoryFetchResult }
  | { type: 'REPOSITORY_PROGRESS'; payload: RepositoryRequest & RepositoryProgress };
