import {
  SUPPORTED_PROFILES,
  loadSettings,
  saveSettings,
  resolveEngineMode
} from '../core/settings.js';
import {
  auditText,
  localizeText,
  lookupTerms,
  applyFix,
  applyAllFixes,
  applySelectedFixes,
  adjustFindingsAfterEdit,
  getSuggestionOptions
} from '../core/zh-audit-engine.js';
import { loadBundledShards } from '../core/shards-loader.js';
import { GeminiNanoManager, getPromptApiProvider } from '../core/nano-client.js';
import {
  UI_LANGUAGE_OPTIONS,
  resolveUiLanguage,
  getHtmlLangTag,
  getDict,
  fmt
} from '../core/i18n.js';
import {
  buildFalsePositiveIssueUrl,
  buildL10nMistakeIssueUrl,
  buildGeneralIssueUrl,
  openIssueUrl
} from '../core/issue-report.js';

const nanoLocal = new GeminiNanoManager(globalThis);

const SAMPLE_PRESETS = {
  hk: {
    profile: 'zh-Hant-HK',
    standard: 'ui',
    text: '請在系統帳戶群組完成身份驗證，並確認注文確認及税込価格。截止今日必需完成注冊，請稍後！載入中……'
  },
  yue: {
    profile: 'yue-Hant-HK',
    standard: 'official',
    text: '我宜家番工好攰，今晚返黎想早抖訓覺，唔該曬俾啲意見我試吓咁樣寫啱唔啱！'
  },
  tw: {
    profile: 'zh-Hant-TW',
    standard: 'official',
    text: '請在系統賬戶完成身份驗證，並下載最新軟件更新年度計劃，徹底清理內存與緩存。'
  },
  cn: {
    profile: 'zh-Hans-CN',
    standard: 'ui',
    text: '欢迎您们立即登陆系统，查看私隐政策并确认注文確認与税込价格，截至日期前必需提交……'
  }
};

const ALL_TARGET_PROFILES = [
  'zh-Hant-HK',
  'yue-Hant-HK',
  'zh-Hant-MO',
  'zh-Hant-TW',
  'zh-Hans-CN',
  'zh-Hans-SG',
  'zh-Hans-MY'
];

let shards = null;
let settings = null;
let lastRuleFindings = [];
let lastNanoFindings = [];
let lastNanoCheckedInput = null;
let wbNanoAbort = null;
let wbNanoAutoTimer = null;
let dismissedCheckerKeys = new Set();
let selectedFindingIds = new Set();
let undoSnapshot = null;
let lastLocalizationResult = null;

// DOM refs
const spUiLang = document.getElementById('sp-ui-lang');
const tablistEl = document.getElementById('wb-tablist');
const chkProfile = document.getElementById('chk-profile');
const chkEngineMode = document.getElementById('chk-engine-mode');
const selectSamplePreset = document.getElementById('select-sample-preset');
const chkInput = document.getElementById('chk-input');
const btnFixSelected = document.getElementById('btn-fix-selected');
const btnFixAll = document.getElementById('btn-fix-all');
const btnNanoCheck = document.getElementById('btn-nano-check');
const btnNanoPolish = document.getElementById('btn-nano-polish');
const btnUndoChk = document.getElementById('btn-undo-chk');
const btnLoadSample = document.getElementById('btn-load-sample');
const btnCopyChk = document.getElementById('btn-copy-chk');
const btnClearChk = document.getElementById('btn-clear-chk');
const chkSummary = document.getElementById('chk-summary');
const chkNanoStatus = document.getElementById('chk-nano-status');
const chkResults = document.getElementById('chk-results');

const locInput = document.getElementById('loc-input');
const btnLocSample = document.getElementById('btn-loc-sample');
const btnRunLocalize = document.getElementById('btn-run-localize');
const btnCopyAllLoc = document.getElementById('btn-copy-all-loc');
const locCarveouts = document.getElementById('loc-carveouts');
const locOutputs = document.getElementById('loc-outputs');

const glossQuery = document.getElementById('gloss-query');
const glossSummary = document.getElementById('gloss-summary');
const glossResults = document.getElementById('gloss-results');

const dictInput = document.getElementById('dict-input');
const btnDictAdd = document.getElementById('btn-dict-add');
const btnDictClear = document.getElementById('btn-dict-clear');
const dictList = document.getElementById('dict-list');

const btnTryDemoNow = document.getElementById('btn-try-demo-now');
const btnGuideReportL10n = document.getElementById('btn-guide-report-l10n');
const btnGuideReportBug = document.getElementById('btn-guide-report-bug');

function currentDict() {
  return getDict(settings?.uiLanguage || 'auto');
}

async function copyTextSafely(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function makeDismissKey(f) {
  return `${f.rule_id}:${f.found}`;
}

function saveUndoSnapshot(text) {
  undoSnapshot = text;
  btnUndoChk.hidden = undoSnapshot === null;
}

function clearUndoSnapshot() {
  undoSnapshot = null;
  btnUndoChk.hidden = true;
}

function activateTab(tabName, { moveFocus = false } = {}) {
  const validTabs = new Set(['checker', 'localizer', 'glossary', 'dictionary', 'guide']);
  const target = validTabs.has(tabName) ? tabName : 'checker';
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const selected = btn.dataset.tab === target;
    btn.classList.toggle('active', selected);
    btn.setAttribute('aria-selected', String(selected));
    if (selected && moveFocus) {
      btn.focus();
      btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  });

  document.querySelectorAll('.tab-panel').forEach((panel) => {
    const active = panel.id === `tab-${target}`;
    panel.classList.toggle('active', active);
    if (active) {
      panel.removeAttribute('hidden');
    } else {
      panel.setAttribute('hidden', 'until-found');
    }
  });
}

function setupTabs() {
  const tabs = [...document.querySelectorAll('.tab-btn')];
  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      activateTab(btn.dataset.tab);
    });
  });

  // WAI-ARIA Tablist ArrowLeft / ArrowRight / Home / End keyboard navigation (selection follows focus)
  tablistEl.addEventListener('keydown', (e) => {
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx !== -1) {
      e.preventDefault();
      activateTab(tabs[nextIdx].dataset.tab, { moveFocus: true });
    }
  });

  // Sync tab selection when browser Find-in-Page reveals a hidden="until-found" panel
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.addEventListener('beforematch', () => {
      const tabName = panel.id.replace(/^tab-/, '');
      activateTab(tabName);
    });
  });
}

function populateUiLangSelector(dict) {
  spUiLang.replaceChildren();
  for (const opt of UI_LANGUAGE_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.id === 'auto' ? dict.langAutoLabel : opt.label;
    spUiLang.appendChild(o);
  }
  spUiLang.value = settings?.uiLanguage || 'auto';
}

function populateProfileSelector(dict) {
  const prev = chkProfile.value || settings?.profile || 'zh-Hant-HK';
  chkProfile.replaceChildren();
  for (const p of SUPPORTED_PROFILES) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = dict.profiles?.[p.id] || p.label;
    chkProfile.appendChild(opt);
  }
  chkProfile.value = prev;
}

function applyUiLocalization() {
  const dict = currentDict();
  const resolved = resolveUiLanguage(settings?.uiLanguage || 'auto');
  document.documentElement.lang = getHtmlLangTag(resolved);

  populateUiLangSelector(dict);
  populateProfileSelector(dict);

  spUiLang.setAttribute('aria-label', dict.uiLangAria);
  document.getElementById('i18n-wb-title').textContent = dict.workbenchTitle;
  document.getElementById('i18n-wb-badge').textContent = dict.localBadge;

  document.getElementById('tab-btn-checker').textContent = dict.tabChecker;
  document.getElementById('tab-btn-localizer').textContent = dict.tabLocalizer;
  document.getElementById('tab-btn-glossary').textContent = dict.tabGlossary;
  document.getElementById('tab-btn-dictionary').textContent = dict.tabDictionary;
  document.getElementById('tab-btn-guide').textContent = dict.tabGuide;

  chkEngineMode.setAttribute('aria-label', dict.labelEngineMode);
  document.getElementById('opt-chk-eng-nano').textContent = dict.engineNanoOnly;
  document.getElementById('opt-chk-eng-hybrid').textContent = dict.engineHybrid;
  document.getElementById('opt-chk-eng-rules').textContent = dict.engineRules;
  document.getElementById('opt-sample-hk').textContent = dict.sampleHk;
  document.getElementById('opt-sample-yue').textContent = dict.sampleYue;
  document.getElementById('opt-sample-tw').textContent = dict.sampleTw;
  document.getElementById('opt-sample-cn').textContent = dict.sampleCn;
  btnLoadSample.textContent = dict.btnSample;
  chkInput.placeholder = dict.chkPlaceholder;
  btnNanoCheck.textContent = dict.btnNanoCheck;
  btnNanoPolish.textContent = dict.btnNanoPolish;
  btnUndoChk.textContent = dict.btnUndo;
  btnCopyChk.textContent = dict.btnCopy;
  btnClearChk.textContent = dict.btnClear;

  btnLocSample.textContent = dict.btnLocSample;
  locInput.placeholder = dict.locPlaceholder;
  btnRunLocalize.textContent = dict.btnRunLocalize;
  btnCopyAllLoc.textContent = dict.btnCopyAllMd;

  glossQuery.placeholder = dict.glossPlaceholder;

  document.getElementById('i18n-dict-title').textContent = dict.dictTitle;
  document.getElementById('i18n-dict-sub').textContent = dict.dictSub;
  dictInput.placeholder = dict.dictPlaceholder;
  btnDictAdd.textContent = dict.btnAdd;
  btnDictClear.textContent = dict.btnClearAll;

  // Guide Tab
  document.getElementById('i18n-guide-hero-title').textContent = dict.guideHeroTitle;
  document.getElementById('i18n-guide-hero-sub').textContent = dict.guideHeroSub;
  btnTryDemoNow.textContent = dict.btnTryDemoNow;
  document.getElementById('i18n-guide-s1-title').textContent = dict.guideSec1Title;
  document.getElementById('i18n-guide-s1-b1').textContent = dict.guideSec1Body1;
  document.getElementById('i18n-legend-red').textContent = dict.guideLegendRed;
  document.getElementById('i18n-legend-amber').textContent = dict.guideLegendAmber;
  document.getElementById('i18n-legend-violet').textContent = dict.guideLegendViolet;
  document.getElementById('i18n-guide-s1-b2').textContent = dict.guideSec1Body2;
  document.getElementById('i18n-guide-s2-title').textContent = dict.guideSec2Title;
  document.getElementById('i18n-guide-s2-body').textContent = dict.guideSec2Body;
  document.getElementById('i18n-guide-s3-title').textContent = dict.guideSec3Title;
  document.getElementById('i18n-guide-s3-body').textContent = dict.guideSec3Body;
  document.getElementById('i18n-guide-s4-title').textContent = dict.guideSec4Title;
  document.getElementById('i18n-guide-s4-body').textContent = dict.guideSec4Body;
  document.getElementById('i18n-flag-s1').textContent = dict.guideFlagStep1;
  document.getElementById('i18n-flag-s2').textContent = dict.guideFlagStep2;
  document.getElementById('i18n-flag-s3').textContent = dict.guideFlagStep3;
  document.querySelectorAll('.code-copy-btn .copy-tag').forEach((el) => {
    el.textContent = dict.btnCopy;
  });
  document.getElementById('i18n-guide-s5-title').textContent = dict.guideSec5Title;
  document.getElementById('i18n-guide-s5-body').textContent = dict.guideSec5Body;
  document.getElementById('i18n-guide-s6-title').textContent = dict.guideSec6Title;
  document.getElementById('i18n-guide-s6-body').textContent = dict.guideSec6Body;
  btnGuideReportL10n.textContent = dict.btnReportL10nGeneral;
  btnGuideReportBug.textContent = dict.btnReportBugGeneral;
}

function updateSelectedButton(allFindings) {
  if (!btnFixSelected) return;
  const validIds = new Set(allFindings.map((f) => f.id));
  for (const id of selectedFindingIds) {
    if (!validIds.has(id)) selectedFindingIds.delete(id);
  }
  const count = selectedFindingIds.size;
  btnFixSelected.hidden = count === 0;
  btnFixSelected.disabled = count === 0;
  btnFixSelected.textContent = count > 0 ? `Fix Selected (${count})` : 'Fix Selected';
}

function runCheckerAudit({ preserveScroll = false } = {}) {
  const dict = currentDict();
  const savedScrollY = preserveScroll ? window.scrollY : 0;
  const text = chkInput.value;
  if (!text.trim()) {
    lastRuleFindings = [];
    lastNanoFindings = [];
    lastNanoCheckedInput = null;
    selectedFindingIds.clear();
    chkSummary.textContent = dict.chkEmptyPrompt;
    btnFixAll.disabled = true;
    btnFixAll.textContent = dict.btnFixAll;
    updateSelectedButton([]);
    chkResults.replaceChildren();
    return;
  }

  if (chkEngineMode.value === 'nano_only') {
    lastRuleFindings = [];
  } else {
    lastRuleFindings = auditText(
      text,
      {
        ...settings,
        profile: chkProfile.value,
        standard: 'official'
      },
      shards
    );
  }
  renderCheckerResults();
  if (preserveScroll) {
    window.scrollTo({ top: savedScrollY, behavior: 'instant' });
  }
}

function createEmptyState(message, strongText = '') {
  const div = document.createElement('div');
  div.className = 'empty-state';
  div.appendChild(document.createTextNode(message));
  if (strongText) {
    const strong = document.createElement('strong');
    strong.textContent = strongText;
    div.appendChild(strong);
    div.appendChild(document.createTextNode('.'));
  }
  return div;
}

async function copyTextWithFeedback(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied!';
  } catch {
    btn.textContent = 'Copy failed';
  }
  setTimeout(() => {
    btn.textContent = 'Copy';
  }, 1200);
}

function applySingleWorkbenchFix(finding, replacement) {
  const savedInputScroll = chkInput.scrollTop;
  const before = chkInput.value;
  let start = finding.start;
  let end = finding.end;
  if (before.slice(start, end) !== finding.found) {
    const nearby = before.indexOf(finding.found, Math.max(0, start - 16));
    if (nearby === -1) return;
    start = nearby;
    end = nearby + finding.found.length;
  }
  const nextText = applyFix(before, { ...finding, start, end }, replacement);
  if (nextText === before) return;

  chkInput.value = nextText;
  chkInput.scrollTop = savedInputScroll;
  selectedFindingIds.delete(finding.id);

  // Shift remaining Gemini Nano findings instead of wiping them & starting over
  lastNanoFindings = adjustFindingsAfterEdit(lastNanoFindings, start, end, replacement, nextText);
  runCheckerAudit({ preserveScroll: true });
}

function applySelectedWorkbenchFixes() {
  const all = [...lastRuleFindings, ...lastNanoFindings];
  const chosen = all.filter((f) => selectedFindingIds.has(f.id));
  if (chosen.length === 0) return;

  const savedInputScroll = chkInput.scrollTop;
  let workingText = chkInput.value;
  let nextNano = lastNanoFindings;
  const { text: updated, appliedEdits } = applySelectedFixes(workingText, chosen);
  for (const edit of appliedEdits) {
    const afterStep = workingText.slice(0, edit.start) + edit.replacement + workingText.slice(edit.end);
    nextNano = adjustFindingsAfterEdit(nextNano, edit.start, edit.end, edit.replacement, afterStep);
    workingText = afterStep;
  }

  chkInput.value = updated;
  chkInput.scrollTop = savedInputScroll;
  lastNanoFindings = nextNano;
  selectedFindingIds.clear();
  runCheckerAudit({ preserveScroll: true });
}

function renderCheckerResults() {
  const dict = currentDict();
  const ignoredSet = new Set(settings?.ignoredTerms || []);
  const all = [...lastRuleFindings, ...lastNanoFindings]
    .filter(
      (f) =>
        !ignoredSet.has(f.found) &&
        !dismissedCheckerKeys.has(f.id) &&
        !dismissedCheckerKeys.has(makeDismissKey(f))
    )
    .sort((a, b) => a.start - b.start);

  const certainCount = all.filter((f) => f.confidence === 'CERTAIN').length;
  const advisoryCount = all.length - certainCount;
  const charCount = Array.from(chkInput.value.trim()).length;

  btnFixAll.disabled = certainCount === 0;
  btnFixAll.textContent =
    certainCount > 0 ? fmt(dict.btnFixAllCount, { n: certainCount }) : dict.btnFixAll;
  updateSelectedButton(all);

  if (all.length === 0) {
    if (chkEngineMode.value === 'nano_only' && lastNanoCheckedInput !== chkInput.value) {
      chkSummary.textContent = dict.chkNanoOnlyPrompt;
      const box = document.createElement('div');
      box.className = 'empty-state';
      const msg = document.createElement('div');
      msg.style.marginBottom = '8px';
      msg.textContent = dict.chkNanoOnlyPrompt;
      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'btn';
      switchBtn.textContent = dict.btnSwitchToRules;
      switchBtn.addEventListener('click', async () => {
        chkEngineMode.value = 'hybrid';
        settings = await saveSettings({ engineMode: 'hybrid' });
        runCheckerAudit();
      });
      box.append(msg, switchBtn);
      chkResults.replaceChildren(box);
      return;
    }
    chkSummary.textContent = fmt(dict.chkCleanFmt, { profile: chkProfile.value, std: dict.stdOfficial });
    chkResults.replaceChildren(createEmptyState(fmt(dict.chkNoIssuesFmt, { profile: chkProfile.value })));
    return;
  }

  chkSummary.textContent = fmt(dict.chkSummaryFmt, {
    certain: certainCount,
    advisory: advisoryCount,
    chars: charCount
  });
  chkResults.replaceChildren();

  for (const f of all) {
    const card = document.createElement('div');
    card.className = 'card';

    const pillCls =
      f.source === 'gemini-nano'
        ? 'pill pill-nano'
        : f.confidence === 'CERTAIN'
          ? 'pill pill-certain'
          : 'pill pill-advisory';
    const pillText =
      f.source === 'gemini-nano'
        ? dict.badgeNano
        : f.confidence === 'CERTAIN'
          ? dict.badgeCertain
          : dict.badgeAdvisory;
    const catLabel = dict.categories?.[f.category] || f.rule_id;

    const head = document.createElement('div');
    head.className = 'issue-head';

    const headLeft = document.createElement('label');
    headLeft.style.cssText = 'display:inline-flex;align-items:center;gap:6px;cursor:pointer;';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedFindingIds.has(f.id);
    checkbox.setAttribute('aria-label', `Select fix for ${f.found}`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedFindingIds.add(f.id);
      else selectedFindingIds.delete(f.id);
      updateSelectedButton(all);
    });

    const locSpan = document.createElement('span');
    locSpan.className = 'issue-meta-text';
    locSpan.textContent = `L${f.line}:C${f.column} • ${catLabel}`;
    headLeft.append(checkbox, locSpan);

    const badgeSpan = document.createElement('span');
    badgeSpan.className = pillCls;
    badgeSpan.textContent = pillText;
    head.append(headLeft, badgeSpan);

    const diffLine = document.createElement('div');
    diffLine.className = 'diff-line';
    const foundSpan = document.createElement('span');
    foundSpan.className = 'found-text';
    foundSpan.textContent = f.found;
    const arrowSpan = document.createElement('span');
    arrowSpan.style.cssText = 'color:#94a3b8;font-weight:700;';
    arrowSpan.textContent = '→';
    const chips = document.createElement('span');
    chips.className = 'chips';

    for (const opt of getSuggestionOptions(f.suggestion)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = f.source === 'gemini-nano' ? 'sug-btn sug-btn-nano' : 'sug-btn';
      btn.textContent = opt;
      btn.addEventListener('click', () => {
        saveUndoSnapshot(chkInput.value);
        applySingleWorkbenchFix(f, opt);
      });
      chips.appendChild(btn);
    }
    diffLine.append(foundSpan, arrowSpan, chips);

    const rationaleP = document.createElement('p');
    rationaleP.className = 'rationale';
    rationaleP.textContent = f.rationale;

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const ignoreBtn = document.createElement('button');
    ignoreBtn.type = 'button';
    ignoreBtn.className = 'link-btn';
    ignoreBtn.textContent = fmt(dict.btnIgnoreWord, { word: f.found });
    ignoreBtn.addEventListener('click', async () => {
      if (!settings.ignoredTerms.includes(f.found)) {
        settings = await saveSettings({ ignoredTerms: [...settings.ignoredTerms, f.found] });
        renderDictionary();
        runCheckerAudit();
      }
    });

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'link-btn';
    dismissBtn.textContent = dict.btnDismiss;
    dismissBtn.addEventListener('click', () => {
      dismissedCheckerKeys.add(f.id);
      dismissedCheckerKeys.add(makeDismissKey(f));
      renderCheckerResults();
    });

    const reportBtn = document.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'link-btn link-btn-report';
    reportBtn.title = dict.btnReportFalsePositiveTitle;
    reportBtn.textContent = dict.btnReportFalsePositive;
    reportBtn.addEventListener('click', () => {
      const url = buildFalsePositiveIssueUrl({
        finding: f,
        text: chkInput.value,
        profile: chkProfile.value,
        standard: 'official',
        register: settings?.register || 'auto',
        engineMode: chkEngineMode.value
      });
      openIssueUrl(url);
    });

    actions.append(ignoreBtn, dismissBtn, reportBtn);
    card.append(head, diffLine, rationaleP, actions);
    chkResults.appendChild(card);
  }
}

function abortWorkbenchNano() {
  clearTimeout(wbNanoAutoTimer);
  if (wbNanoAbort) {
    wbNanoAbort.abort();
    wbNanoAbort = null;
  }
}

function scheduleWorkbenchNanoAutoCheck() {
  clearTimeout(wbNanoAutoTimer);
  if (chkEngineMode.value === 'rules' || settings?.nanoTriggerMode === 'manual') return;
  const text = chkInput.value;
  if (!text || text.trim().length < 4 || text === lastNanoCheckedInput) return;
  wbNanoAutoTimer = setTimeout(() => {
    void runNanoCheckInWorkbench({ quietIfUnavailable: true });
  }, 900);
}

async function runNanoCheckInWorkbench({ quietIfUnavailable = false } = {}) {
  const dict = currentDict();
  const text = chkInput.value;
  if (!text.trim()) return;

  abortWorkbenchNano();
  const controller = new AbortController();
  wbNanoAbort = controller;

  if (quietIfUnavailable && getPromptApiProvider(globalThis).kind !== 'none') {
    const avail = await nanoLocal.checkAvailability();
    if (avail.status !== 'available') return;
  }

  btnNanoCheck.disabled = true;
  chkNanoStatus.textContent = dict.nanoRunningCheck;

  try {
    const profileMeta = shards.profiles_and_code.profiles[chkProfile.value];
    const register = settings.register === 'auto' ? profileMeta.default_register : settings.register;
    const opts = {
      profile: chkProfile.value,
      register,
      standard: 'official',
      uiLanguage: settings.uiLanguage,
      ignoredTerms: settings.ignoredTerms,
      disabledCategories: settings.disabledCategories
    };

    let res;
    if (getPromptApiProvider(globalThis).kind !== 'none') {
      res = await nanoLocal.auditText(text, opts, lastRuleFindings, shards, controller.signal);
    } else {
      res = await chrome.runtime.sendMessage({
        type: 'NANO_AUDIT',
        force: !quietIfUnavailable,
        text,
        options: opts,
        existingFindings: lastRuleFindings
      });
    }

    if (controller.signal.aborted || res?.status === 'aborted') return;

    if (res?.status === 'ok') {
      lastNanoFindings = res.findings || [];
      lastNanoCheckedInput = text;
      chkNanoStatus.textContent =
        lastNanoFindings.length > 0
          ? fmt(dict.nanoAddedFmt, { n: lastNanoFindings.length })
          : dict.nanoLooksNatural;
      renderCheckerResults();
    } else if (!quietIfUnavailable) {
      chkNanoStatus.textContent = res?.detail || `Gemini Nano: ${res?.status || 'unavailable'}`;
    } else {
      chkNanoStatus.textContent = '';
    }
  } catch (err) {
    if (!controller.signal.aborted && !quietIfUnavailable) {
      chkNanoStatus.textContent = err?.message || 'Gemini Nano error';
    }
  } finally {
    if (wbNanoAbort === controller) {
      wbNanoAbort = null;
      btnNanoCheck.disabled = false;
    }
  }
}

async function runNanoPolishInWorkbench() {
  const dict = currentDict();
  const text = chkInput.value;
  if (!text.trim()) return;

  btnNanoPolish.disabled = true;
  chkNanoStatus.textContent = dict.nanoPolishing;

  try {
    const profileMeta = shards.profiles_and_code.profiles[chkProfile.value];
    const register = settings.register === 'auto' ? profileMeta.default_register : settings.register;
    const opts = {
      profile: chkProfile.value,
      register,
      standard: 'official'
    };

    let res;
    if (getPromptApiProvider(globalThis).kind !== 'none') {
      res = await nanoLocal.polishText(text, opts, shards);
    } else {
      res = await chrome.runtime.sendMessage({
        type: 'NANO_POLISH',
        text,
        options: opts
      });
    }

    if (res?.status === 'ok' && res.text) {
      saveUndoSnapshot(chkInput.value);
      chkInput.value = res.text;
      lastNanoFindings = [];
      chkNanoStatus.textContent = dict.nanoPolishedDone;
      runCheckerAudit();
    } else {
      chkNanoStatus.textContent = res?.detail || `Gemini Nano: ${res?.status || 'unavailable'}`;
    }
  } catch (err) {
    chkNanoStatus.textContent = err?.message || 'Gemini Nano error';
  } finally {
    btnNanoPolish.disabled = false;
  }
}

function runLocalizer() {
  const dict = currentDict();
  const src = locInput.value;
  if (!src.trim()) {
    lastLocalizationResult = null;
    btnCopyAllLoc.hidden = true;
    locCarveouts.replaceChildren();
    locOutputs.replaceChildren(createEmptyState(dict.locEmptyPrompt));
    return;
  }

  const res = localizeText(src, ALL_TARGET_PROFILES, 'official', shards);
  lastLocalizationResult = res;
  btnCopyAllLoc.hidden = false;

  if (res.preserved_carveouts.length > 0) {
    const box = document.createElement('div');
    box.className = 'carveout-box';
    const strong = document.createElement('strong');
    strong.textContent = `${dict.protectedCarveoutsLabel} `;
    const spansText = res.preserved_carveouts.map((c) => `「${c.span}」 (${c.type})`).join('、');
    box.append(strong, document.createTextNode(spansText));
    locCarveouts.replaceChildren(box);
  } else {
    locCarveouts.replaceChildren();
  }

  locOutputs.replaceChildren();
  for (const [pid, text] of Object.entries(res.localizations)) {
    const card = document.createElement('div');
    card.className = 'locale-card';
    const label = dict.profiles?.[pid] || pid;

    const head = document.createElement('div');
    head.className = 'locale-head';
    const tag = document.createElement('span');
    tag.className = 'locale-tag';
    tag.textContent = label;
    const headActions = document.createElement('span');
    headActions.className = 'locale-head-actions';

    const reportBtn = document.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'link-btn';
    reportBtn.title = dict.btnReportL10nTitle;
    reportBtn.textContent = dict.btnReportL10n;
    reportBtn.addEventListener('click', () => {
      const url = buildL10nMistakeIssueUrl({
        kind: 'localizer',
        profile: pid,
        standard: 'official',
        sourceText: src,
        localizedText: text,
        carveouts: res.preserved_carveouts
      });
      openIssueUrl(url);
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn';
    copyBtn.style.cssText = 'padding:2px 8px;font-size:11px;';
    copyBtn.textContent = dict.btnCopy;
    copyBtn.addEventListener('click', async () => {
      if (!(await copyTextSafely(text))) return;
      copyBtn.textContent = dict.btnCopied;
      setTimeout(() => {
        copyBtn.textContent = currentDict().btnCopy;
      }, 1200);
    });

    headActions.append(reportBtn, copyBtn);
    head.append(tag, headActions);

    const localeText = document.createElement('div');
    localeText.className = 'locale-text';
    localeText.setAttribute('lang', pid);
    localeText.textContent = text;

    card.append(head, localeText);
    locOutputs.appendChild(card);
  }
}

function runGlossarySearch() {
  const dict = currentDict();
  const q = glossQuery.value.trim();
  const matches = lookupTerms(q, 'official', shards, { includeAllWhenEmpty: true });

  if (matches.length === 0) {
    glossSummary.textContent = '';
    glossResults.replaceChildren(createEmptyState(fmt(dict.glossNoMatchFmt, { q })));
    return;
  }

  glossSummary.textContent = fmt(dict.glossShowingFmt, { n: matches.length });
  glossResults.replaceChildren();
  for (const item of matches) {
    const card = document.createElement('div');
    card.className = 'card';

    const head = document.createElement('div');
    head.className = 'issue-head';
    const titleEl = document.createElement('strong');
    titleEl.textContent = item.english;
    const catEl = document.createElement('span');
    catEl.className = 'pill pill-advisory';
    catEl.textContent = item.category;
    head.append(titleEl, catEl);

    const grid = document.createElement('div');
    grid.className = 'term-grid';
    for (const [pid, val] of Object.entries(item.translations)) {
      const profSpan = document.createElement('span');
      profSpan.className = 'term-prof';
      profSpan.textContent = dict.profileShort?.[pid] || pid;

      const valBtn = document.createElement('button');
      valBtn.type = 'button';
      valBtn.className = 'term-val-btn';
      valBtn.lang = pid;
      valBtn.textContent = val;
      valBtn.title = `${dict.btnCopy}: ${val}`;
      valBtn.addEventListener('click', async () => {
        if (!(await copyTextSafely(val))) return;
        valBtn.textContent = `${val} ✓`;
        setTimeout(() => {
          valBtn.textContent = val;
        }, 900);
      });

      grid.append(profSpan, valBtn);
    }

    card.append(head, grid);
    if (item.notes) {
      const notesP = document.createElement('p');
      notesP.className = 'rationale';
      notesP.style.marginTop = '6px';
      notesP.textContent = item.notes;
      card.appendChild(notesP);
    }

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    actions.style.marginTop = '6px';
    const reportBtn = document.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'link-btn link-btn-report';
    reportBtn.title = dict.btnReportL10nTitle;
    reportBtn.textContent = dict.btnReportL10n;
    reportBtn.addEventListener('click', () => {
      const url = buildL10nMistakeIssueUrl({
        kind: 'glossary',
        standard: 'official',
        glossaryItem: item
      });
      openIssueUrl(url);
    });
    actions.appendChild(reportBtn);
    card.appendChild(actions);

    glossResults.appendChild(card);
  }
}

function renderDictionary() {
  const dict = currentDict();
  const terms = settings.ignoredTerms || [];
  btnDictClear.hidden = terms.length === 0;

  if (terms.length === 0) {
    const empty = createEmptyState(dict.dictEmpty);
    empty.style.width = '100%';
    dictList.replaceChildren(empty);
    return;
  }
  dictList.replaceChildren();
  for (const term of terms) {
    const chip = document.createElement('span');
    chip.className = 'word-chip';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = term;
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.setAttribute('aria-label', `Remove ${term}`);
    rmBtn.textContent = '×';
    rmBtn.addEventListener('click', async () => {
      settings = await saveSettings({
        ignoredTerms: settings.ignoredTerms.filter((t) => t !== term)
      });
      renderDictionary();
      runCheckerAudit();
    });
    chip.append(labelSpan, rmBtn);
    dictList.appendChild(chip);
  }
}

async function consumePendingSelection() {
  if (!chrome.storage?.local) return;
  const data = await chrome.storage.local.get('correctorAiPendingSelection');
  const pending = data.correctorAiPendingSelection;
  if (pending && Date.now() - pending.timestamp < 30000) {
    await chrome.storage.local.remove('correctorAiPendingSelection');
    if (pending.tab) {
      activateTab(pending.tab);
    }
    if (pending.text) {
      activateTab('checker');
      chkInput.value = pending.text;
      chkInput.lang = chkProfile.value;
      abortWorkbenchNano();
      lastNanoFindings = [];
      lastNanoCheckedInput = null;
      dismissedCheckerKeys.clear();
      clearUndoSnapshot();
      runCheckerAudit();
      scheduleWorkbenchNanoAutoCheck();
    }
  }
}

async function addIgnoredWord() {
  const val = dictInput.value.trim();
  if (!val) return;
  if (!settings.ignoredTerms.includes(val)) {
    settings = await saveSettings({ ignoredTerms: [...settings.ignoredTerms, val] });
  }
  dictInput.value = '';
  renderDictionary();
  runCheckerAudit();
}

function loadCheckerPreset(presetKey = 'hk') {
  const preset = SAMPLE_PRESETS[presetKey] || SAMPLE_PRESETS.hk;
  chkProfile.value = preset.profile;
  chkInput.lang = preset.profile;
  chkInput.value = preset.text;
  abortWorkbenchNano();
  lastNanoFindings = [];
  lastNanoCheckedInput = null;
  dismissedCheckerKeys.clear();
  selectedFindingIds.clear();
  clearUndoSnapshot();
  runCheckerAudit();
  scheduleWorkbenchNanoAutoCheck();
}

async function init() {
  setupTabs();
  [shards, settings] = await Promise.all([loadBundledShards(), loadSettings()]);

  applyUiLocalization();
  chkProfile.value = settings.profile;
  chkEngineMode.value = resolveEngineMode(settings);
  chkInput.lang = settings.profile;

  // Support URL hash deep-link (e.g. sidepanel.html#guide)
  if (location.hash) {
    activateTab(location.hash.slice(1));
  }

  renderDictionary();
  runLocalizer();
  runGlossarySearch();
  runCheckerAudit();
  await consumePendingSelection();

  spUiLang.addEventListener('change', async () => {
    settings = await saveSettings({ uiLanguage: spUiLang.value });
    applyUiLocalization();
    renderDictionary();
    runLocalizer();
    runGlossarySearch();
    runCheckerAudit();
  });

  chkInput.addEventListener('input', () => {
    abortWorkbenchNano();
    lastNanoFindings = [];
    lastNanoCheckedInput = null;
    selectedFindingIds.clear();
    runCheckerAudit();
    scheduleWorkbenchNanoAutoCheck();
  });

  chkProfile.addEventListener('change', async () => {
    chkInput.lang = chkProfile.value;
    lastNanoFindings = [];
    lastNanoCheckedInput = null;
    dismissedCheckerKeys.clear();
    selectedFindingIds.clear();
    settings = await saveSettings({ profile: chkProfile.value });
    runCheckerAudit();
  });

  chkEngineMode.addEventListener('change', async () => {
    if (chkEngineMode.value === 'rules') {
      lastNanoFindings = [];
      lastNanoCheckedInput = null;
      chkNanoStatus.textContent = '';
    }
    selectedFindingIds.clear();
    settings = await saveSettings({ engineMode: chkEngineMode.value });
    runCheckerAudit();
  });

  if (btnFixSelected) {
    btnFixSelected.addEventListener('click', applySelectedWorkbenchFixes);
  }

  btnFixAll.addEventListener('click', () => {
    const savedInputScroll = chkInput.scrollTop;
    const eligible = lastRuleFindings.filter(
      (f) =>
        f.confidence === 'CERTAIN' &&
        !dismissedCheckerKeys.has(f.id) &&
        !dismissedCheckerKeys.has(makeDismissKey(f))
    );
    let workingText = chkInput.value;
    let nextNano = lastNanoFindings;
    const { text: updated, appliedCount, appliedEdits } = applySelectedFixes(workingText, eligible);
    if (appliedCount > 0) {
      saveUndoSnapshot(workingText);
      for (const edit of appliedEdits) {
        const afterStep = workingText.slice(0, edit.start) + edit.replacement + workingText.slice(edit.end);
        nextNano = adjustFindingsAfterEdit(nextNano, edit.start, edit.end, edit.replacement, afterStep);
        workingText = afterStep;
      }
      chkInput.value = updated;
      chkInput.scrollTop = savedInputScroll;
      lastNanoFindings = nextNano;
      selectedFindingIds.clear();
      runCheckerAudit({ preserveScroll: true });
    }
  });

  btnUndoChk.addEventListener('click', () => {
    if (undoSnapshot !== null) {
      chkInput.value = undoSnapshot;
      clearUndoSnapshot();
      lastNanoFindings = [];
      runCheckerAudit();
    }
  });

  btnNanoCheck.addEventListener('click', () => runNanoCheckInWorkbench());
  btnNanoPolish.addEventListener('click', runNanoPolishInWorkbench);

  btnLoadSample.addEventListener('click', () => {
    loadCheckerPreset(selectSamplePreset.value || 'hk');
  });

  selectSamplePreset.addEventListener('change', () => {
    loadCheckerPreset(selectSamplePreset.value);
  });

  btnCopyChk.addEventListener('click', async () => {
    if (!chkInput.value) return;
    if (!(await copyTextSafely(chkInput.value))) return;
    btnCopyChk.textContent = currentDict().btnCopied;
    setTimeout(() => {
      btnCopyChk.textContent = currentDict().btnCopy;
    }, 1200);
  });

  btnClearChk.addEventListener('click', () => {
    if (!chkInput.value) return;
    saveUndoSnapshot(chkInput.value);
    chkInput.value = '';
    chkNanoStatus.textContent = '';
    lastNanoFindings = [];
    dismissedCheckerKeys.clear();
    selectedFindingIds.clear();
    runCheckerAudit();
  });

  btnLocSample.addEventListener('click', () => {
    locInput.value =
      '請閱讀我們的私隱政策及個人資料收集聲明，或親臨香港中環荷里活道聯絡香港個人資料（私隱）專員公署，查閱《個人資料（私隱）條例》並品嚐冰糖燉雪梨。';
    runLocalizer();
  });
  btnRunLocalize.addEventListener('click', runLocalizer);

  btnCopyAllLoc.addEventListener('click', async () => {
    if (!lastLocalizationResult) return;
    const lines = Object.entries(lastLocalizationResult.localizations).map(
      ([pid, text]) => `- **${pid}**: ${text}`
    );
    if (!(await copyTextSafely(lines.join('\n')))) return;
    btnCopyAllLoc.textContent = currentDict().btnCopied;
    setTimeout(() => {
      btnCopyAllLoc.textContent = currentDict().btnCopyAllMd;
    }, 1200);
  });

  glossQuery.addEventListener('input', runGlossarySearch);
  document.querySelectorAll('[data-quick-term]').forEach((btn) => {
    btn.addEventListener('click', () => {
      glossQuery.value = btn.dataset.quickTerm;
      runGlossarySearch();
    });
  });

  btnDictAdd.addEventListener('click', addIgnoredWord);
  dictInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addIgnoredWord();
    }
  });
  btnDictClear.addEventListener('click', async () => {
    settings = await saveSettings({ ignoredTerms: [] });
    renderDictionary();
    runCheckerAudit();
  });

  btnTryDemoNow.addEventListener('click', () => {
    selectSamplePreset.value = 'hk';
    loadCheckerPreset('hk');
    activateTab('checker', { moveFocus: true });
  });

  btnGuideReportL10n.addEventListener('click', () => {
    const url = buildGeneralIssueUrl({
      type: 'l10n',
      profile: settings?.profile,
      standard: settings?.standard,
      register: settings?.register,
      engineMode: resolveEngineMode(settings),
      uiLanguage: settings?.uiLanguage
    });
    openIssueUrl(url);
  });

  btnGuideReportBug.addEventListener('click', () => {
    const url = buildGeneralIssueUrl({
      type: 'bug',
      profile: settings?.profile,
      standard: settings?.standard,
      register: settings?.register,
      engineMode: resolveEngineMode(settings),
      uiLanguage: settings?.uiLanguage
    });
    openIssueUrl(url);
  });

  document.querySelectorAll('.code-copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const url = btn.dataset.copyUrl;
      if (!url) return;
      if (!(await copyTextSafely(url))) return;
      const tag = btn.querySelector('.copy-tag');
      if (tag) {
        tag.textContent = currentDict().btnCopied;
        setTimeout(() => {
          tag.textContent = currentDict().btnCopy;
        }, 1200);
      }
    });
  });

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.correctorAiSettings?.newValue) {
      const oldVal = changes.correctorAiSettings.oldValue;
      const nextVal = changes.correctorAiSettings.newValue;
      settings = nextVal;
      if (!oldVal || oldVal.profile !== nextVal.profile) {
        chkProfile.value = nextVal.profile;
        chkInput.lang = nextVal.profile;
        lastNanoFindings = [];
      }
      const prevMode = oldVal ? resolveEngineMode(oldVal) : null;
      const nextMode = resolveEngineMode(nextVal);
      if (!oldVal || prevMode !== nextMode) {
        chkEngineMode.value = nextMode;
        if (nextMode === 'rules') {
          lastNanoFindings = [];
          lastNanoCheckedInput = null;
        }
      }
      applyUiLocalization();
      renderDictionary();
      runLocalizer();
      runGlossarySearch();
      runCheckerAudit();
    }
    if (changes.correctorAiPendingSelection?.newValue) {
      consumePendingSelection().catch(() => {});
    }
  });
}

init().catch(() => {});
