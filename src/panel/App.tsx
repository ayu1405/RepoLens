import { useEffect, useLayoutEffect, useState, useRef } from 'react';
import {
  GitBranch,
  Layers,
  Network,
  Settings,
  Sparkles,
  RefreshCw,
} from 'lucide-react';
import clsx from 'clsx';
import { sameRequest, type MessageType, type RepoContext, type RepositoryRequest, type RepositoryScope } from '../lib/messages';
import { repositoryFromUrl, repositoryIdentity } from '../lib/githubUrl';
import type { DependencyGraph, ImpactResponse, RepoMeta } from '../core/types';
import type { RepositoryFetchResult, RepositoryProgress, RepositorySnapshot } from '../core/types';
import { MOCK_GRAPH, MOCK_REPO } from '../demo/mockGraph';
import { DEMO_CHANGE_REQUEST } from '../demo/mockImpact';
import ImpactTab, { analysisSourceLabel } from './tabs/ImpactTab';
import DependencyMapTab from './tabs/DependencyMapTab';

type TabId = 'impact' | 'deps';

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('impact');
  const [demoMode, setDemoMode] = useState<boolean | null>(null);
  const [target, setTarget] = useState<{ tabId: number; context: RepoContext | null } | null>(null);

  useEffect(() => {
    let disposed = false;
    let windowId: number | undefined;
    let activeId: number | undefined;
    let revision = 0;
    let expectedUrl: string | undefined;

    async function readContext(tabId: number): Promise<void> {
      const request = ++revision;
      let context: RepoContext | null = null;
      try {
        const response: MessageType | undefined = await chrome.tabs.sendMessage(tabId, { type: 'GET_REPO_CONTEXT' });
        if (response?.type === 'REPO_CONTEXT_RESPONSE') context = response.payload;
      } catch {
        // Non-GitHub pages and tabs still loading have no content script.
      }
      if (!disposed && request === revision && activeId === tabId) {
        const expectedRepo = expectedUrl && repositoryIdentity(repositoryFromUrl(expectedUrl));
        const currentRepo = repositoryIdentity(context);
        setTarget({ tabId, context: !expectedUrl || currentRepo === expectedRepo ? context : null });
      }
    }

    function select(tabId: number | undefined, url?: string): void {
      if (activeId === tabId) return;
      activeId = tabId;
      expectedUrl = url;
      revision++;
      setTarget(null);
      if (tabId !== undefined) void readContext(tabId);
    }

    const onActivated = (event: { tabId: number; windowId: number }) => {
      if (event.windowId === windowId) select(event.tabId);
    };
    const onUpdated = (tabId: number, change: { url?: string; status?: string }) => {
      if (tabId !== activeId) return;
      if (change.url) {
        expectedUrl = change.url;
        const identity = repositoryIdentity(repositoryFromUrl(change.url));
        setTarget((previous) => repositoryIdentity(previous?.context ?? null) === identity
          ? previous : { tabId, context: null });
      }
      if (change.url || change.status === 'complete') void readContext(tabId);
    };
    const onRemoved = (tabId: number) => {
      if (tabId === activeId) select(undefined);
    };
    const onMessage = (message: MessageType, sender: chrome.runtime.MessageSender) => {
      if (message.type === 'REPO_CONTEXT' && sender.tab?.id !== undefined && sender.tab.id === activeId) {
        void readContext(activeId);
      }
    };
    const onSettings = (changes: { [key: string]: chrome.storage.StorageChange }, area: string) => {
      if (area === 'local' && changes.demoMode) setDemoMode(changes.demoMode.newValue === true);
    };

    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onSettings);
    void chrome.storage.local.get('demoMode').then((settings) => {
      if (!disposed) setDemoMode((current) => current ?? (settings.demoMode === true));
    }).catch(() => {
      if (!disposed) setDemoMode((current) => current ?? false);
    });
    void chrome.windows.getCurrent().then(async (window) => {
      if (disposed || window.id == null) return;
      windowId = window.id;
      const beforeQuery = revision;
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      if (!disposed && beforeQuery === revision) select(tab?.id, tab?.url);
    }).catch(() => {});

    return () => {
      disposed = true;
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onSettings);
    };
  }, []);

  const context = target?.context ?? null;
  return (
    <RepositoryPanel
      key={JSON.stringify([target?.tabId, repositoryIdentity(context), demoMode])}
      activeTab={activeTab}
      setActiveTab={setActiveTab}
      repoContext={context}
      tabId={target?.tabId}
      isDemoMode={demoMode === true}
      settingsReady={demoMode !== null}
    />
  );
}

function RepositoryPanel({
  activeTab, setActiveTab, repoContext, tabId, isDemoMode, settingsReady,
}: {
  activeTab: TabId;
  setActiveTab: (tab: TabId) => void;
  repoContext: RepoContext | null;
  tabId?: number;
  isDemoMode: boolean;
  settingsReady: boolean;
}) {
  const [changeRequest, setChangeRequest] = useState(isDemoMode ? DEMO_CHANGE_REQUEST : '');
  const [impactResult, setImpactResult] = useState<ImpactResponse | null>(null);
  const [snapshot, setSnapshot] = useState<RepositorySnapshot | null>(null);
  const [progress, setProgress] = useState<RepositoryProgress | null>(null);
  const [fetchError, setFetchError] = useState<RepositoryFetchResult | null>(null);
  const request = useRef<RepositoryRequest | null>(null);
  const scope = useRef<RepositoryScope>('all');
  const contextRef = useRef(repoContext);
  contextRef.current = repoContext;

  function stopRequest(): void {
    if (!request.current) return;
    const payload = request.current;
    request.current = null;
    chrome.runtime.sendMessage({ type: 'CANCEL_REPOSITORY', payload } satisfies MessageType).catch(() => {});
  }

  async function loadRepository(nextScope = scope.current): Promise<void> {
    if (tabId == null || !contextRef.current || isDemoMode || !settingsReady) return;
    stopRequest();
    scope.current = nextScope;
    const id = { tabId, requestId: crypto.randomUUID() };
    request.current = id;
    setFetchError(null);
    setProgress({ stage: 'discovering', completed: 0, total: 1, message: 'Connecting to GitHub…' });
    try {
      const response: MessageType | undefined = await chrome.runtime.sendMessage({
        type: 'FETCH_REPOSITORY',
        payload: { ...id, context: contextRef.current, scope: nextScope },
      } satisfies MessageType);
      if (!sameRequest(request.current, id)) return;
      if (response?.type !== 'REPOSITORY_FETCH_RESPONSE' || !sameRequest(id, response.payload)) {
        throw new Error('Unexpected repository response');
      }
      const result = response.payload;
      if (result.snapshot) {
        setSnapshot(result.snapshot);
        const total = result.snapshot.sourceFiles.length;
        setProgress({ stage: 'complete', completed: total, total, message: result.cached ? `${total} cached files` : `${total} files ready` });
      } else {
        setFetchError(result);
        setProgress(null);
      }
    } catch {
      if (!sameRequest(request.current, id)) return;
      setFetchError({ error: 'network_error', message: 'Unable to communicate with RepoLens.' });
      setProgress(null);
    } finally {
      if (sameRequest(request.current, id)) request.current = null;
    }
  }

  useLayoutEffect(() => {
    const listener = (message: MessageType) => {
      if (message.type === 'REPOSITORY_PROGRESS' && sameRequest(request.current, message.payload)) {
        setProgress(message.payload);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    void loadRepository();
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      stopRequest();
    };
    // This panel remounts when the tab, repository, or demo mode changes.
  }, []);

  const cancelFetch = () => {
    stopRequest();
    setProgress(null);
    setFetchError({ error: 'cancelled', message: 'Fetch canceled.' });
  };

  const currentRepo: RepoMeta = isDemoMode ? MOCK_REPO : snapshot?.meta ?? {
    owner: repoContext?.owner ?? '', repo: repoContext?.repo ?? '', branch: '', sha: '',
  };
  const activeGraph: DependencyGraph = isDemoMode ? MOCK_GRAPH : snapshot?.graph ?? {};
  const toggleDemoMode = () => {
    chrome.storage.local.set({ demoMode: !isDemoMode }).catch(() => {});
  };

  return (
    <div className="flex flex-col h-screen bg-[#0d1117] text-[#e6edf3] overflow-hidden select-none">
      {/* ── Header ── */}
      <header className="flex-shrink-0 border-b border-[#30363d] px-3 py-2 bg-[#0d1117]">
        <div className="flex items-center justify-between mb-1.5">
          <div className="flex items-center gap-1.5">
            <Network className="w-4 h-4 text-[#58a6ff]" />
            <span className="text-sm font-semibold text-[#58a6ff]">RepoLens</span>
            <span className="text-[10px] bg-[#30363d] text-[#8b949e] px-1.5 py-0.2 rounded font-mono">
              MVP
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleDemoMode}
              className={clsx(
                'flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium transition-colors border',
                isDemoMode
                  ? 'bg-[#58a6ff]/15 border-[#58a6ff]/40 text-[#58a6ff]'
                  : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#e6edf3]',
              )}
              title="Toggle Demo Mode with mock data"
            >
              <Sparkles className="w-3 h-3" />
              <span>Demo</span>
            </button>

            <a
              href="/src/options/index.html"
              target="_blank"
              rel="noreferrer"
              className="text-[#8b949e] hover:text-[#e6edf3] transition-colors p-0.5"
              title="Settings & Options"
            >
              <Settings className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>

        {/* Repo Context Pill */}
        <div className="flex items-center justify-between bg-[#161b22] border border-[#30363d] rounded px-2 py-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <GitBranch className="w-3 h-3 text-[#58a6ff] flex-shrink-0" />
            <span className="text-xs font-mono font-medium text-[#e6edf3] truncate">
              {currentRepo.repo ? `${currentRepo.owner}/${currentRepo.repo}` : 'No repository detected'}
            </span>
            {currentRepo.branch && (
              <span className="text-[10px] font-mono text-[#8b949e] bg-[#0d1117] px-1 rounded border border-[#30363d]">
                {currentRepo.branch}
              </span>
            )}
          </div>

          {impactResult ? (
            <span className="text-[10px] text-[#3fb950] font-medium flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-[#3fb950]" />
              {analysisSourceLabel(impactResult.source)}
            </span>
          ) : progress ? (
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-[#d29922] flex items-center gap-1" role="status">
                {progress.stage !== 'complete' && <RefreshCw className="w-2.5 h-2.5 animate-spin" />}
                {progress.message}
              </span>
              {progress.stage !== 'complete' && (
                <button type="button" onClick={cancelFetch} className="text-[11px] text-[#58a6ff] hover:underline">Cancel</button>
              )}
            </div>
          ) : (
            <span className="text-[10px] text-[#8b949e] flex items-center gap-1">
              <RefreshCw className="w-2.5 h-2.5" />
              {fetchError ? (fetchError.error === 'cancelled' ? 'Canceled' : 'Unavailable') : 'Ready'}
            </span>
          )}
        </div>
      </header>

      {/* ── Tab navigation ── */}
      <nav className="flex-shrink-0 flex border-b border-[#30363d] bg-[#0d1117]">
        <TabButton
          active={activeTab === 'impact'}
          onClick={() => setActiveTab('impact')}
          icon={<Layers className="w-3.5 h-3.5" />}
          label="Impact Analysis"
          badge={impactResult ? `${impactResult.affectedFiles.length}` : undefined}
        />
        <TabButton
          active={activeTab === 'deps'}
          onClick={() => setActiveTab('deps')}
          icon={<Network className="w-3.5 h-3.5" />}
          label="Dependency Map"
          badge={`${Object.keys(activeGraph).length}`}
        />
      </nav>

      {/* ── Tab Views ── */}
      <main className="flex-1 overflow-hidden relative">
        {fetchError && !isDemoMode && (
          <div className="absolute inset-x-3 top-3 z-20 bg-[#161b22] border border-[#f85149]/40 rounded-lg p-3 shadow-xl">
            <p role="status" className="text-xs font-semibold text-[#f85149]">
              {fetchError.error === 'cancelled' ? 'Fetch canceled' : 'Repository unavailable'}
            </p>
            {fetchError.error !== 'cancelled' && <p className="mt-1 text-xs text-[#8b949e] leading-relaxed">{fetchError.message}</p>}
            <div className="mt-2 flex gap-2">
              {fetchError.canScopeToSrc && <button type="button" onClick={() => void loadRepository('src')} className="text-xs text-[#58a6ff] hover:text-[#79c0ff]">Analyze /src instead</button>}
              <button type="button" onClick={() => void loadRepository()} className="text-xs text-[#58a6ff] hover:text-[#79c0ff]">Try again</button>
            </div>
          </div>
        )}
        {activeTab === 'impact' && (
          <ImpactTab
            repoContext={repoContext}
            graph={activeGraph}
            currentRepo={currentRepo}
            isDemoMode={isDemoMode}
            impactResult={impactResult}
            onImpactResult={setImpactResult}
            onClearResult={() => setImpactResult(null)}
            changeRequest={changeRequest}
            onChangeRequest={setChangeRequest}
            repositoryReady={Boolean(snapshot)}
          />
        )}
        {activeTab === 'deps' && (
          <DependencyMapTab
            graph={activeGraph}
            currentRepo={currentRepo}
            isDemoMode={isDemoMode}
            impactResult={impactResult}
          />
        )}
      </main>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  label,
  badge,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badge?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        'flex items-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors border-b-2 -mb-px flex-1 justify-center',
        active
          ? 'text-[#58a6ff] border-[#58a6ff] bg-[#161b22]/50'
          : 'text-[#8b949e] border-transparent hover:text-[#e6edf3] hover:bg-[#161b22]/20',
      )}
    >
      {icon}
      <span>{label}</span>
      {badge && (
        <span
          className={clsx(
            'text-[9px] font-mono px-1.5 py-0.2 rounded-full border',
            active
              ? 'bg-[#58a6ff]/15 border-[#58a6ff]/30 text-[#58a6ff]'
              : 'bg-[#21262d] border-[#30363d] text-[#8b949e]',
          )}
        >
          {badge}
        </span>
      )}
    </button>
  );
}
