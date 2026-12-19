/**
 * Corrector Ai — Manifest V3 Background Service Worker.
 *
 * Handles:
 * - Local settings persistence (chrome.storage.local)
 * - Context menu actions (inspect selection in Side Panel)
 * - Deterministic rule fallback execution
 * - Local Chrome Built-in AI (Gemini Nano) routing (direct in SW or via Offscreen document)
 *
 * Zero external network calls — all processing is strictly local.
 */

import { loadSettings, saveSettings } from '../core/settings.js';
import { auditText, localizeText, lookupTerms } from '../core/zh-audit-engine.js';
import { loadBundledShards } from '../core/shards-loader.js';
import { GeminiNanoManager, getPromptApiProvider } from '../core/nano-client.js';

const nano = new GeminiNanoManager(globalThis);
const OFFSCREEN_URL = 'offscreen/offscreen.html';
let offscreenCreating = null;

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
  return chrome.runtime.sendMessage({ ...payload, target: 'offscreen' });
}

async function getNanoStatus() {
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind !== 'none') {
    const res = await nano.checkAvailability();
    return { ok: true, ...res };
  }
  return queryOffscreen({ type: 'OFFSCREEN_NANO_STATUS' });
}

async function runNanoAudit(text, options, existingFindings) {
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind !== 'none') {
    const shards = await loadBundledShards();
    const res = await nano.auditText(text, options, existingFindings, shards);
    return { ok: true, ...res };
  }
  return queryOffscreen({
    type: 'OFFSCREEN_NANO_AUDIT',
    text,
    options,
    existingFindings
  });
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

// Register context menus on install / startup
function setupContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'corrector-ai-check-selection',
      title: 'Check Chinese / Cantonese with Corrector Ai',
      contexts: ['selection', 'editable']
    });
    chrome.contextMenus.create({
      id: 'corrector-ai-open-sidepanel',
      title: 'Open Corrector Ai Workbench (Localizer & Glossary)',
      contexts: ['page', 'selection', 'editable']
    });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings();
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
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
            : ['zh-Hant-HK', 'zh-Hant-TW', 'zh-Hans-CN', 'zh-Hans-SG', 'zh-Hans-MY'];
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
          const results = lookupTerms(query, 'official', shards);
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
        case 'NANO_AUDIT': {
          const settings = await loadSettings();
          // Content scripts cannot bypass user opt-in via message.force
          const allowForce = !isFromContentScript && Boolean(message.force);
          if (!settings.useGeminiNano && !allowForce) {
            sendResponse({ ok: true, findings: [], status: 'disabled' });
            return;
          }
          const options = {
            profile: typeof message.options?.profile === 'string' ? message.options.profile : settings.profile,
            register: typeof message.options?.register === 'string' ? message.options.register : settings.register,
            standard: 'official',
            ignoredTerms: settings.ignoredTerms
          };
          const res = await runNanoAudit(
            clipString(message.text, MAX_IPC_TEXT_LENGTH),
            options,
            sanitizeExistingFindings(message.existingFindings)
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
        case 'OPEN_SIDEPANEL': {
          if (isFromContentScript) {
            sendResponse({ ok: false, error: 'OPEN_SIDEPANEL is restricted to extension UI pages.' });
            return;
          }
          const tabId = Number.isInteger(message.tabId) ? message.tabId : undefined;
          const windowId = Number.isInteger(message.windowId) ? message.windowId : undefined;
          if (chrome.sidePanel?.open) {
            if (tabId) {
              await chrome.sidePanel.open({ tabId });
            } else if (windowId) {
              await chrome.sidePanel.open({ windowId });
            }
          }
          sendResponse({ ok: true });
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
