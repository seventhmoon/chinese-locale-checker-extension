import {
  SUPPORTED_PROFILES,
  RULE_CATEGORIES,
  loadSettings,
  saveSettings,
  resolveEngineMode,
  usesNanoEngine
} from '../core/settings.js';
import { GeminiNanoManager, getPromptApiProvider } from '../core/nano-client.js';
import {
  UI_LANGUAGE_OPTIONS,
  resolveUiLanguage,
  getHtmlLangTag,
  getDict,
  fmt,
  getStandardHint
} from '../core/i18n.js';
import { buildGeneralIssueUrl, openIssueUrl } from '../core/issue-report.js';

const nanoLocal = new GeminiNanoManager(globalThis);

const elUiLang = document.getElementById('select-ui-lang');
const elEnabled = document.getElementById('toggle-enabled');
const elSiteNormalRow = document.getElementById('site-normal-row');
const elSiteRestrictedRow = document.getElementById('site-restricted-row');
const elSiteStatusPill = document.getElementById('site-status-pill');
const elSiteHost = document.getElementById('site-host');
const btnToggleSite = document.getElementById('btn-toggle-site');
const elProfile = document.getElementById('select-profile');
const elStdHint = document.getElementById('std-hint-text');
const elRegister = document.getElementById('select-register');
const elNanoOnlyWarn = document.getElementById('nano-only-warn');
const elNanoBadge = document.getElementById('nano-status-badge');
const elNanoDetail = document.getElementById('nano-detail');
const elNanoProgressWrap = document.getElementById('nano-progress-wrap');
const elNanoProgressFill = document.getElementById('nano-progress-fill');
const elNanoProgressText = document.getElementById('nano-progress-text');
const btnPrepareNano = document.getElementById('btn-prepare-nano');
const btnRecheckNano = document.getElementById('btn-recheck-nano');
const elNanoModeGroup = document.getElementById('nano-mode-group');
const elUnderlines = document.getElementById('toggle-underlines');
const elAdvisories = document.getElementById('toggle-advisories');
const elCatsBadge = document.getElementById('cats-active-badge');
const btnEnableAllCats = document.getElementById('btn-enable-all-cats');
const elCategoriesList = document.getElementById('categories-list');
const btnOpenFullGuide = document.getElementById('btn-open-full-guide');
const btnOpenWorkbench = document.getElementById('btn-open-workbench');
const btnOpenGuideBtn = document.getElementById('btn-open-guide-btn');
const btnReportIssue = document.getElementById('btn-report-issue');

let currentSettings = null;
let activeTabHost = '';
let activeTabRestricted = false;
let activeTab = null;
let lastNanoInfo = null;

function currentDict() {
  return getDict(currentSettings?.uiLanguage || 'auto');
}

function populateUiLangSelector(dict) {
  elUiLang.innerHTML = '';
  for (const opt of UI_LANGUAGE_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.id === 'auto' ? dict.langAutoLabel : opt.label;
    elUiLang.appendChild(o);
  }
  elUiLang.value = currentSettings?.uiLanguage || 'auto';
}

function populateProfiles(dict) {
  elProfile.innerHTML = '';
  for (const p of SUPPORTED_PROFILES) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = dict.profiles?.[p.id] || p.label;
    elProfile.appendChild(opt);
  }
  if (currentSettings?.profile) {
    elProfile.value = currentSettings.profile;
  }
}

function renderCategories(dict) {
  elCategoriesList.innerHTML = '';
  const disabled = new Set(currentSettings.disabledCategories || []);
  const activeCount = RULE_CATEGORIES.length - disabled.size;
  elCatsBadge.textContent = fmt(dict.catsActiveFmt, {
    active: activeCount,
    total: RULE_CATEGORIES.length
  });
  btnEnableAllCats.hidden = disabled.size === 0;

  for (const cat of RULE_CATEGORIES) {
    const label = document.createElement('label');
    label.className = 'cat-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !disabled.has(cat.id);
    cb.addEventListener('change', async () => {
      const nextDisabled = new Set(currentSettings.disabledCategories || []);
      if (cb.checked) nextDisabled.delete(cat.id);
      else nextDisabled.add(cat.id);
      currentSettings = await saveSettings({ disabledCategories: [...nextDisabled] });
      renderCategories(currentDict());
    });
    const span = document.createElement('span');
    span.textContent = dict.categories?.[cat.id] || cat.label;
    label.append(cb, span);
    elCategoriesList.appendChild(label);
  }
}

function applyLocalizationToStaticDOM(dict) {
  const resolved = resolveUiLanguage(currentSettings?.uiLanguage || 'auto');
  document.documentElement.lang = getHtmlLangTag(resolved);

  elUiLang.setAttribute('aria-label', dict.uiLangAria);
  elEnabled.setAttribute('aria-label', dict.enableGlobalLabel);
  document.getElementById('i18n-local-badge').textContent = dict.localBadge;
  document.getElementById('i18n-brand-sub').textContent = dict.brandSubtitle;
  document.getElementById('i18n-current-site').textContent = dict.currentSite;
  document.getElementById('i18n-restricted-title').textContent = dict.restrictedSiteTitle;
  document.getElementById('i18n-restricted-hint').textContent = dict.restrictedSiteHint;
  document.getElementById('i18n-sec-locale').textContent = dict.sectionLocaleStd;
  document.getElementById('i18n-lbl-profile').textContent = dict.labelProfile;
  document.getElementById('i18n-lbl-standard').textContent = dict.labelStandard;
  document.getElementById('btn-std-ui').textContent = dict.stdUi;
  document.getElementById('btn-std-official').textContent = dict.stdOfficial;
  document.getElementById('i18n-lbl-register').textContent = dict.labelRegister;
  document.getElementById('opt-reg-auto').textContent = dict.regAuto;
  document.getElementById('opt-reg-formal').textContent = dict.regFormal;
  document.getElementById('opt-reg-yue').textContent = dict.regCantonese;
  document.getElementById('i18n-sec-nano').textContent = dict.sectionNano;
  document.getElementById('i18n-lbl-engine-mode').textContent = dict.labelEngineMode;
  document.getElementById('btn-engine-nano-only').textContent = dict.engineNanoOnly;
  document.getElementById('btn-engine-hybrid').textContent = dict.engineHybrid;
  document.getElementById('btn-engine-rules').textContent = dict.engineRules;
  document.getElementById('i18n-use-nano-sub').textContent = dict.useLocalNanoSub;
  elNanoOnlyWarn.textContent = dict.nanoOnlyUnavailableWarn;
  btnPrepareNano.textContent = dict.btnPrepareNano;
  btnRecheckNano.textContent = dict.btnRecheckNano;
  document.getElementById('i18n-lbl-nano-trigger').textContent = dict.labelNanoTrigger;
  document.getElementById('btn-nano-auto').textContent = dict.nanoModeAuto;
  document.getElementById('btn-nano-manual').textContent = dict.nanoModeManual;
  document.getElementById('i18n-sec-cats').textContent = dict.sectionDisplayCats;
  btnEnableAllCats.textContent = dict.btnEnableAllCats;
  document.getElementById('i18n-show-ul').textContent = dict.showUnderlines;
  document.getElementById('i18n-show-adv').textContent = dict.showAdvisories;
  document.getElementById('i18n-quick-guide-title').textContent = dict.quickGuideSummary;
  document.getElementById('i18n-quick-step1').textContent = dict.quickStep1;
  document.getElementById('i18n-quick-step2').textContent = dict.quickStep2;
  document.getElementById('i18n-quick-step3').textContent = dict.quickStep3;
  btnOpenFullGuide.textContent = dict.btnOpenFullGuide;
  btnOpenWorkbench.textContent = dict.btnOpenWorkbench;
  btnOpenGuideBtn.textContent = dict.btnHowToUse;
  btnReportIssue.textContent = dict.btnReportIssue;
  btnReportIssue.title = dict.btnReportL10nTitle;
  document.getElementById('i18n-privacy-foot').textContent = dict.privacyFoot;
}

function renderSettingsUI() {
  const dict = currentDict();
  populateUiLangSelector(dict);
  populateProfiles(dict);
  applyLocalizationToStaticDOM(dict);

  elEnabled.checked = currentSettings.enabled;
  elProfile.value = currentSettings.profile;
  elRegister.value = currentSettings.register;
  elUnderlines.checked = currentSettings.showInlineUnderlines;
  elAdvisories.checked = currentSettings.showAdvisories;

  const engineMode = resolveEngineMode(currentSettings);
  document.querySelectorAll('[data-engine-mode]').forEach((btn) => {
    const isAct = btn.dataset.engineMode === engineMode;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-pressed', String(isAct));
  });

  document.querySelectorAll('[data-standard]').forEach((btn) => {
    const isAct = btn.dataset.standard === currentSettings.standard;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-pressed', String(isAct));
  });

  elStdHint.textContent = getStandardHint(dict, currentSettings.profile, currentSettings.standard);

  document.querySelectorAll('[data-nano-mode]').forEach((btn) => {
    const isAct = btn.dataset.nanoMode === currentSettings.nanoTriggerMode;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-pressed', String(isAct));
  });
  elNanoModeGroup.style.opacity = usesNanoEngine(currentSettings) ? '1' : '0.5';

  const siteCard = document.getElementById('site-card');
  if (activeTabHost) {
    siteCard.hidden = false;
    elSiteNormalRow.hidden = false;
    elSiteRestrictedRow.hidden = true;
    elSiteHost.textContent = activeTabHost;
    const isPaused = !currentSettings.enabled || currentSettings.disabledHosts.includes(activeTabHost);
    elSiteStatusPill.textContent = isPaused ? dict.sitePausedDot : dict.siteActiveDot;
    elSiteStatusPill.classList.toggle('paused', isPaused);
    btnToggleSite.textContent = currentSettings.disabledHosts.includes(activeTabHost)
      ? dict.resumeOnSite
      : dict.pauseOnSite;
  } else if (activeTabRestricted) {
    siteCard.hidden = false;
    elSiteNormalRow.hidden = true;
    elSiteRestrictedRow.hidden = false;
  } else {
    siteCard.hidden = true;
  }

  renderCategories(dict);
  if (lastNanoInfo) {
    renderNanoStatus(lastNanoInfo);
  }
}

function renderNanoStatus(info) {
  lastNanoInfo = info;
  const dict = currentDict();
  const status = info?.status || 'unavailable';
  elNanoBadge.className = `status-badge status-${status}`;
  const labels = {
    available: dict.nanoReady,
    downloadable: dict.nanoDownloadable,
    downloading: dict.nanoDownloading,
    unavailable: dict.nanoUnavailable
  };
  const details = {
    available: dict.nanoDetailReady,
    downloadable: dict.nanoDetailDownloadable,
    downloading: dict.nanoDetailDownloading,
    unavailable: dict.nanoDetailUnavailable
  };
  elNanoBadge.textContent = labels[status] || dict.nanoUnavailable;
  elNanoDetail.textContent = details[status] || info?.detail || '';

  btnPrepareNano.hidden = !(status === 'downloadable' || status === 'downloading');
  elNanoOnlyWarn.hidden = !(
    resolveEngineMode(currentSettings) === 'nano_only' && status !== 'available'
  );
}

async function refreshNanoStatus() {
  const dict = currentDict();
  elNanoBadge.textContent = dict.nanoChecking;
  const provider = getPromptApiProvider(globalThis);
  if (provider.kind !== 'none') {
    const status = await nanoLocal.checkAvailability();
    renderNanoStatus(status);
    return status;
  }
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'NANO_STATUS' });
    renderNanoStatus(resp);
    return resp;
  } catch {
    const fallback = { status: 'unavailable' };
    renderNanoStatus(fallback);
    return fallback;
  }
}

async function openWorkbenchAtTab(tabName = 'checker') {
  try {
    // Invoke sidePanel.open synchronously BEFORE awaiting storage so Chrome's transient user gesture is preserved
    const openPromise =
      chrome.sidePanel?.open && activeTab?.windowId
        ? chrome.sidePanel.open({ windowId: activeTab.windowId })
        : chrome.runtime.sendMessage({
            type: 'OPEN_SIDEPANEL',
            tabId: activeTab?.id,
            windowId: activeTab?.windowId,
            pendingTab: tabName
          });
    const storagePromise = chrome.storage.local.set({
      correctorAiPendingSelection: {
        text: '',
        tab: tabName,
        timestamp: Date.now()
      }
    });
    await Promise.all([storagePromise, openPromise]);
    window.close();
  } catch {
    chrome.tabs.create({ url: chrome.runtime.getURL(`sidepanel/sidepanel.html#${tabName}`) });
  }
}

async function init() {
  currentSettings = await loadSettings();

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;
    if (activeTab?.url) {
      if (/^https?:/.test(activeTab.url)) {
        const parsed = new URL(activeTab.url);
        if (
          parsed.hostname === 'chromewebstore.google.com' ||
          parsed.hostname === 'chrome.google.com'
        ) {
          activeTabRestricted = true;
        } else {
          activeTabHost = parsed.hostname;
        }
      } else if (/^(chrome|edge|brave|about|view-source):/.test(activeTab.url)) {
        activeTabRestricted = true;
      }
    }
  } catch {
    activeTabHost = '';
  }

  renderSettingsUI();

  elUiLang.addEventListener('change', async () => {
    currentSettings = await saveSettings({ uiLanguage: elUiLang.value });
    renderSettingsUI();
  });

  elEnabled.addEventListener('change', async () => {
    currentSettings = await saveSettings({ enabled: elEnabled.checked });
    renderSettingsUI();
  });

  btnToggleSite.addEventListener('click', async () => {
    if (!activeTabHost) return;
    const set = new Set(currentSettings.disabledHosts);
    if (set.has(activeTabHost)) set.delete(activeTabHost);
    else set.add(activeTabHost);
    currentSettings = await saveSettings({ disabledHosts: [...set] });
    renderSettingsUI();
  });

  elProfile.addEventListener('change', async () => {
    currentSettings = await saveSettings({ profile: elProfile.value });
    renderSettingsUI();
  });

  elRegister.addEventListener('change', async () => {
    currentSettings = await saveSettings({ register: elRegister.value });
  });

  document.querySelectorAll('[data-standard]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentSettings = await saveSettings({ standard: btn.dataset.standard });
      renderSettingsUI();
    });
  });

  document.querySelectorAll('[data-engine-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentSettings = await saveSettings({ engineMode: btn.dataset.engineMode });
      renderSettingsUI();
    });
  });

  document.querySelectorAll('[data-nano-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentSettings = await saveSettings({ nanoTriggerMode: btn.dataset.nanoMode });
      renderSettingsUI();
    });
  });

  elUnderlines.addEventListener('change', async () => {
    currentSettings = await saveSettings({ showInlineUnderlines: elUnderlines.checked });
  });

  elAdvisories.addEventListener('change', async () => {
    currentSettings = await saveSettings({ showAdvisories: elAdvisories.checked });
  });

  btnEnableAllCats.addEventListener('click', async () => {
    currentSettings = await saveSettings({ disabledCategories: [] });
    renderCategories(currentDict());
  });

  btnRecheckNano.addEventListener('click', () => refreshNanoStatus());

  btnPrepareNano.addEventListener('click', async () => {
    const dict = currentDict();
    btnPrepareNano.disabled = true;
    elNanoProgressWrap.classList.add('visible');
    elNanoProgressFill.style.width = '0%';
    elNanoProgressText.textContent = dict.nanoStartDownload;

    try {
      const provider = getPromptApiProvider(globalThis);
      const res =
        provider.kind !== 'none'
          ? await nanoLocal.prepareModel((pct) => {
              elNanoProgressFill.style.width = `${pct}%`;
              elNanoProgressText.textContent = fmt(dict.nanoProgressFmt, { pct });
            })
          : await chrome.runtime.sendMessage({ type: 'NANO_PREPARE' });
      renderNanoStatus(res);
      if (res.ok) {
        elNanoProgressFill.style.width = '100%';
        elNanoProgressText.textContent = dict.nanoReadyDone;
      } else {
        elNanoProgressText.textContent = res.detail || dict.nanoDetailUnavailable;
      }
    } catch (err) {
      elNanoProgressText.textContent = err?.message || dict.nanoDetailUnavailable;
    } finally {
      btnPrepareNano.disabled = false;
    }
  });

  btnOpenWorkbench.addEventListener('click', () => openWorkbenchAtTab('checker'));
  btnOpenGuideBtn.addEventListener('click', () => openWorkbenchAtTab('guide'));
  btnOpenFullGuide.addEventListener('click', () => openWorkbenchAtTab('guide'));
  btnReportIssue.addEventListener('click', () => {
    const url = buildGeneralIssueUrl({
      type: 'l10n',
      profile: currentSettings?.profile,
      standard: currentSettings?.standard,
      register: currentSettings?.register,
      engineMode: resolveEngineMode(currentSettings),
      uiLanguage: currentSettings?.uiLanguage
    });
    openIssueUrl(url);
  });

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.correctorAiSettings?.newValue) {
      currentSettings = changes.correctorAiSettings.newValue;
      renderSettingsUI();
    }
  });

  await refreshNanoStatus();
}

init().catch(() => {});
