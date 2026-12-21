/**
 * Corrector Ai — Manifest V3 Background Service Worker.
 *
 * Handles:
 * - Local settings persistence (chrome.storage.local)
 * - Localized context menu actions (inspect selection or open Workbench / Guide)
 * - Deterministic rule fallback execution
 * - Local Chrome Built-in AI (Gemini Nano) routing (direct in SW or via Offscreen document)
 *
 * Zero external network calls — all processing is strictly local.
 */

import { loadSettings, saveSettings, usesNanoEngine } from '../core/settings.js';
import { auditText, localizeText, lookupTerms } from '../core/zh-audit-engine.js';
import { loadBundledShards } from '../core/shards-loader.js';
import { GeminiNanoManager, getPromptApiProvider } from '../core/nano-client.js';
import { getDict } from '../core/i18n.js';

const nano = new GeminiNanoManager(globalThis);
const OFFSCREEN_URL = 'offscreen/offscreen.html';
const activeNanoAudits = new Map();
let offscreenCreating = null;
let menuQueue = Promise.resolve();

function getSenderAuditKey(sender) {
  if (sender?.tab?.id !== undefined) {
    return `tab:${sender.tab.id}:${sender.frameId || 0}`;
  }
  return 'workbench';
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen) return false;
  const existingContexts = await chrome.runtime.getContexts?.({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  if (existingContexts && existingContexts.length > 0) {
    return true;
  }

  if (offscreenCreating) {
    await offscreenCreating;
    return true;
  }

  offscreenCreating = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['DOM_SCRAPING'],
    justification: 'Run Chrome Built-in AI (Gemini Nano) locally in a document context when unavailable in service worker.'
  });
  try {
    await offscreenCreating;
    return true;
  } finally {
    offscreenCreating = null;
  }
}

async function queryOffscreen(payload) {
  const ready = await ensureOffscreenDocument();
  if (!ready) {
    return {
      ok: false,
      status: 'unavailable',
      api: 'none',
      detail: 'Chrome Built-in AI (LanguageModel) is not available in this Chrome version.'
    };
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const resp = await chrome.runtime.sendMessage({ ...payload, target: 'offscreen' });
      if (resp !== undefined) return resp;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
  }
  return {
    ok: false,
    status: 'unavailable',
    api: 'none',
    detail: lastErr?.message || 'Offscreen Built-in AI runner did not respond.'
  };
}

async function prepareNanoModel() {
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind !== 'none') {
    return nano.prepareModel();
  }
  return queryOffscreen({ type: 'OFFSCREEN_NANO_PREPARE' });
}

async function getNanoStatus() {
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind !== 'none') {
    const res = await nano.checkAvailability();
    return { ok: true, ...res };
  }
  return queryOffscreen({ type: 'OFFSCREEN_NANO_STATUS' });
}

async function runNanoAudit(text, options, existingFindings, senderKey = 'default') {
  const prev = activeNanoAudits.get(senderKey);
  if (prev) {
    prev.abort();
  }
  const controller = new AbortController();
  activeNanoAudits.set(senderKey, controller);

  try {
    const provider = getPromptApiProvider(globalThis);
    if (provider.kind !== 'none') {
      const shards = await loadBundledShards();
      const res = await nano.auditText(text, options, existingFindings, shards, controller.signal);
      return { ok: true, ...res };
    }
    return await queryOffscreen({
      type: 'OFFSCREEN_NANO_AUDIT',
      requestKey: senderKey,
      text,
      options,
      existingFindings
    });
  } finally {
    if (activeNanoAudits.get(senderKey) === controller) {
      activeNanoAudits.delete(senderKey);
    }
  }
}

async function abortNanoAudit(senderKey = 'default') {
  const prev = activeNanoAudits.get(senderKey);
  if (prev) {
    prev.abort();
    activeNanoAudits.delete(senderKey);
  }
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind === 'none') {
    const existingContexts = await chrome.runtime.getContexts?.({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    if (existingContexts && existingContexts.length > 0) {
      await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_NANO_ABORT',
        target: 'offscreen',
        requestKey: senderKey
      }).catch(() => {});
    }
  }
}

async function runNanoPolish(text, options) {
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind !== 'none') {
    const shards = await loadBundledShards();
    const res = await nano.polishText(text, options, shards);
    return { ok: true, ...res };
  }
  return queryOffscreen({
    type: 'OFFSCREEN_NANO_POLISH',
    text,
    options
  });
}

// Serialized context menu setup to prevent duplicate-ID runtime.lastError races and localize titles
function setupContextMenus(uiLanguage = 'auto') {
  if (!chrome.contextMenus) return Promise.resolve();
  const dict = getDict(uiLanguage);
  menuQueue = menuQueue
    .then(
      () =>
        new Promise((resolve) => {
          chrome.contextMenus.removeAll(() => {
            void chrome.runtime.lastError;
            chrome.contextMenus.create(
              {
                id: 'corrector-ai-check-selection',
                title: dict.ctxCheckSelection,
                contexts: ['selection', 'editable']
              },
              () => {
                void chrome.runtime.lastError;
                chrome.contextMenus.create(
                  {
                    id: 'corrector-ai-open-sidepanel',
                    title: dict.ctxOpenWorkbench,
                    contexts: ['page', 'selection', 'editable']
                  },
                  () => {
                    void chrome.runtime.lastError;
                    resolve();
                  }
                );
              }
            );
          });
        })
    )
    .catch(() => {});
  return menuQueue;
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await loadSettings();
  await setupContextMenus(settings.uiLanguage);
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await loadSettings();
  await setupContextMenus(settings.uiLanguage);
});

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes.correctorAiSettings?.newValue) {
    const prevLang = changes.correctorAiSettings.oldValue?.uiLanguage;
    const nextLang = changes.correctorAiSettings.newValue?.uiLanguage;
    if (prevLang !== nextLang) {
      void setupContextMenus(nextLang);
    }
  }
});

const MAX_IPC_TEXT_LENGTH = 50000;
const MAX_PENDING_SELECTION_LENGTH = 15000;
const MAX_QUERY_LENGTH = 256;
const MAX_IGNORED_TERM_LENGTH = 64;
const MAX_EXISTING_FINDINGS = 200;

function clipString(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.length > maxLen ? val.slice(0, maxLen) : val;
}

function sanitizeExistingFindings(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const start = Number.isInteger(item.start) ? item.start : -1;
    const end = Number.isInteger(item.end) ? item.end : -1;
    const found = typeof item.found === 'string' ? item.found.slice(0, 64) : '';
    if (start >= 0 && end > start && found) {
      out.push({ start, end, found });
      if (out.length >= MAX_EXISTING_FINDINGS) break;
    }
  }
  return out;
}

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  // Call sidePanel.open synchronously BEFORE any await to preserve Chrome's transient user gesture!
  const openSidePanelSync = () => {
    if (!chrome.sidePanel?.open) return Promise.resolve();
    if (tab?.id) {
      return chrome.sidePanel.open({ tabId: tab.id }).catch(() => {
        if (tab?.windowId) {
          return chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
        }
      });
    }
    if (tab?.windowId) {
      return chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
    return Promise.resolve();
  };

  if (info.menuItemId === 'corrector-ai-check-selection') {
    const openPromise = openSidePanelSync();
    if (typeof info.selectionText === 'string' && info.selectionText.trim()) {
      chrome.storage.local.set({
        correctorAiPendingSelection: {
          text: clipString(info.selectionText, MAX_PENDING_SELECTION_LENGTH),
          tab: 'checker',
          timestamp: Date.now()
        }
      });
    }
    void openPromise;
  } else if (info.menuItemId === 'corrector-ai-open-sidepanel') {
    void openSidePanelSync();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.target === 'offscreen') return false;
  if (sender?.id !== chrome.runtime.id) return false;

  // Distinguish web-renderer content scripts (sender.tab present) from privileged extension UI pages
  const isFromContentScript = Boolean(sender?.tab);

  // IMPORTANT: Preserve synchronous user gesture for OPEN_SIDEPANEL before any await!
  if (message.type === 'OPEN_SIDEPANEL') {
    const tabId = message.tabId || sender?.tab?.id;
    const windowId = message.windowId || sender?.tab?.windowId;
    const openPromise = chrome.sidePanel?.open
      ? tabId
        ? chrome.sidePanel.open({ tabId })
        : windowId
          ? chrome.sidePanel.open({ windowId })
          : Promise.resolve()
      : Promise.resolve();

    (async () => {
      try {
        if (message.pendingText || message.pendingTab) {
          await chrome.storage.local.set({
            correctorAiPendingSelection: {
              text: message.pendingText || '',
              tab: message.pendingTab || 'checker',
              timestamp: Date.now()
            }
          });
        }
        await openPromise;
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'GET_SETTINGS': {
          const settings = await loadSettings();
          sendResponse({ ok: true, settings });
          return;
        }
        case 'SAVE_SETTINGS': {
          const incoming = message.settings && typeof message.settings === 'object' ? message.settings : {};
          // Content scripts in web tabs may only switch the active locale profile, never global security/host settings
          const allowedPatch = isFromContentScript
            ? (typeof incoming.profile === 'string' ? { profile: incoming.profile } : {})
            : incoming;
          const settings = await saveSettings(allowedPatch);
          sendResponse({ ok: true, settings });
          return;
        }
        case 'ADD_IGNORED_TERM': {
          const term = typeof message.term === 'string' ? message.term.trim() : '';
          const current = await loadSettings();
          if (term && term.length <= MAX_IGNORED_TERM_LENGTH && !current.ignoredTerms.includes(term)) {
            const next = await saveSettings({
              ignoredTerms: [...current.ignoredTerms, term]
            });
            sendResponse({ ok: true, settings: next });
          } else {
            sendResponse({ ok: true, settings: current });
          }
          return;
        }
        case 'GET_SHARDS': {
          const shards = await loadBundledShards();
          sendResponse({ ok: true, shards });
          return;
        }
        case 'AUDIT_TEXT': {
          const shards = await loadBundledShards();
          const storedSettings = await loadSettings();
          const text = clipString(message.text, MAX_IPC_TEXT_LENGTH);
          const opts =
            !isFromContentScript && message.options && typeof message.options === 'object'
              ? { ...storedSettings, ...message.options }
              : storedSettings;
          const findings = auditText(text, opts, shards);
          sendResponse({ ok: true, findings });
          return;
        }
        case 'LOCALIZE_TEXT': {
          if (isFromContentScript) {
            sendResponse({ ok: false, error: 'LOCALIZE_TEXT is restricted to extension UI pages.' });
            return;
          }
          const shards = await loadBundledShards();
          const text = clipString(message.text, MAX_IPC_TEXT_LENGTH);
          const targetProfiles = Array.isArray(message.targetProfiles)
            ? message.targetProfiles.slice(0, 10)
            : [
                'zh-Hant-HK',
                'yue-Hant-HK',
                'zh-Hant-MO',
                'zh-Hant-TW',
                'zh-Hans-CN',
                'zh-Hans-SG',
                'zh-Hans-MY'
              ];
          const result = localizeText(text, targetProfiles, 'official', shards);
          sendResponse({ ok: true, result });
          return;
        }
        case 'LOOKUP_TERMS': {
          if (isFromContentScript) {
            sendResponse({ ok: false, error: 'LOOKUP_TERMS is restricted to extension UI pages.' });
            return;
          }
          const shards = await loadBundledShards();
          const query = clipString(message.query, MAX_QUERY_LENGTH);
          const results = lookupTerms(query, 'official', shards, {
            includeAllWhenEmpty: Boolean(message.includeAllWhenEmpty)
          });
          sendResponse({ ok: true, results });
          return;
        }
        case 'NANO_STATUS': {
          if (isFromContentScript) {
            sendResponse({ ok: false, error: 'NANO_STATUS is restricted to extension UI pages.' });
            return;
          }
          const status = await getNanoStatus();
          sendResponse(status);
          return;
        }
        case 'NANO_PREPARE': {
          const res = await prepareNanoModel();
          sendResponse(res);
          return;
        }
        case 'NANO_ABORT': {
          await abortNanoAudit(getSenderAuditKey(sender));
          sendResponse({ ok: true });
          return;
        }
        case 'NANO_AUDIT': {
          const settings = await loadSettings();
          // Content scripts cannot bypass user opt-in via message.force
          const allowForce = !isFromContentScript && Boolean(message.force);
          if (!usesNanoEngine(settings) && !allowForce) {
            sendResponse({ ok: true, findings: [], status: 'disabled' });
            return;
          }
          const options = {
            profile: typeof message.options?.profile === 'string' ? message.options.profile : settings.profile,
            register: typeof message.options?.register === 'string' ? message.options.register : settings.register,
            standard: 'official',
            uiLanguage: typeof message.options?.uiLanguage === 'string' ? message.options.uiLanguage : settings.uiLanguage,
            ignoredTerms: settings.ignoredTerms,
            disabledCategories: settings.disabledCategories
          };
          const res = await runNanoAudit(
            clipString(message.text, MAX_IPC_TEXT_LENGTH),
            options,
            sanitizeExistingFindings(message.existingFindings),
            getSenderAuditKey(sender)
          );
          sendResponse(res);
          return;
        }
        case 'NANO_POLISH': {
          if (isFromContentScript) {
            sendResponse({ ok: false, error: 'NANO_POLISH is restricted to extension UI pages.' });
            return;
          }
          const settings = await loadSettings();
          const options = {
            profile: typeof message.options?.profile === 'string' ? message.options.profile : settings.profile,
            register: typeof message.options?.register === 'string' ? message.options.register : settings.register,
            standard: 'official'
          };
          const res = await runNanoPolish(clipString(message.text, MAX_IPC_TEXT_LENGTH), options);
          sendResponse(res);
          return;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message type: ${String(message.type)}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
