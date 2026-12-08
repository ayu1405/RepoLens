import { detectRepository } from '../lib/githubUrl';
import type { MessageType } from '../lib/messages';

const currentContext = () => detectRepository(window.location.href, document);
let lastSent: string | undefined;

function detectAndSend(): void {
  const context = currentContext();
  const signature = context?.href ?? '';
  if (signature === lastSent) return;
  lastSent = signature;
  const message: MessageType = { type: 'REPO_CONTEXT', payload: context };
  chrome.runtime.sendMessage(message).catch(() => {});
}

document.addEventListener('turbo:load', detectAndSend);
document.addEventListener('turbo:render', detectAndSend);
window.addEventListener('popstate', detectAndSend);
new MutationObserver(detectAndSend).observe(document.head, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['content'],
});

chrome.runtime.onMessage.addListener((message: MessageType, _sender, sendResponse) => {
  if (message.type === 'GET_REPO_CONTEXT') {
    sendResponse({ type: 'REPO_CONTEXT_RESPONSE', payload: currentContext() } satisfies MessageType);
  }
});

detectAndSend();
