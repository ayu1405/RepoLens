import type { RepoContext } from './messages';

const reserved = new Set([
  'about', 'account', 'apps', 'codespaces', 'collections', 'contact', 'copilot', 'dashboard',
  'enterprise', 'events', 'explore', 'features', 'gists', 'issues', 'join', 'login', 'logout',
  'marketplace', 'new', 'notifications', 'orgs', 'organizations', 'pricing', 'pulls', 'search',
  'security', 'sessions', 'settings', 'site', 'sponsors', 'stars', 'topics', 'trending', 'users',
]);

export function repositoryFromUrl(href: string): RepoContext | null {
  try {
    const url = new URL(href);
    if (url.origin !== 'https://github.com') return null;
    const [, owner, repo, ...rest] = url.pathname.split('/');
    if (!owner || !repo || reserved.has(owner.toLowerCase())) return null;
    if (!/^[\w-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
    return { owner, repo, path: rest.join('/'), href };
  } catch {
    return null;
  }
}

export function repositoryIdentity(context: RepoContext | null): string | undefined {
  return context ? `${context.owner}/${context.repo}`.toLowerCase() : undefined;
}

export function detectRepository(href: string, page: Pick<Document, 'querySelector'>): RepoContext | null {
  const context = repositoryFromUrl(href);
  const metadata = page.querySelector('meta[name="octolytics-dimension-repository_nwo"]')?.getAttribute('content');
  return context && metadata?.toLowerCase() === repositoryIdentity(context) ? context : null;
}

export function encodeGitHubPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function githubFileUrl(owner: string, repo: string, ref: string, path: string): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(ref)}/${encodeGitHubPath(path)}`;
}
