import type { MessageType } from '../lib/messages';
import { getSettings } from '../lib/storage';
import { fetchRepository } from './github';

const requests = new Map<number, Map<string, AbortController>>();

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

chrome.runtime.onMessage.addListener((message: MessageType, _sender, sendResponse) => {
  if (message.type === 'CANCEL_REPOSITORY') {
    const { tabId, requestId } = message.payload;
    requests.get(tabId)?.get(requestId)?.abort();
    return;
  }

  if (message.type !== 'FETCH_REPOSITORY') return;
  const { context, scope, tabId, requestId } = message.payload;
  const controller = new AbortController();
  const tabRequests = requests.get(tabId) ?? new Map<string, AbortController>();
  tabRequests.set(requestId, controller);
  requests.set(tabId, tabRequests);

  const reply = (result: Awaited<ReturnType<typeof fetchRepository>>) => {
    sendResponse({ type: 'REPOSITORY_FETCH_RESPONSE', payload: { ...result, tabId, requestId } } satisfies MessageType);
  };

  getSettings().then(async ({ githubToken }) => {
    const result = await fetchRepository(context.owner, context.repo, githubToken, scope, (progress) => {
      if (controller.signal.aborted) return;
      const event: MessageType = { type: 'REPOSITORY_PROGRESS', payload: { ...progress, tabId, requestId } };
      chrome.runtime.sendMessage(event).catch(() => {});
    }, controller.signal);
    reply(result);
  }).catch(() => {
    reply({ error: 'network_error', message: 'Unable to load repository settings. Try again.' });
  }).finally(() => {
    tabRequests.delete(requestId);
    if (!tabRequests.size && requests.get(tabId) === tabRequests) requests.delete(tabId);
  });
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const request of requests.get(tabId)?.values() ?? []) request.abort();
  requests.delete(tabId);
});
