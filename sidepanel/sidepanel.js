import { SUPPORTED_PROFILES, loadSettings, saveSettings } from '../core/settings.js';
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

const nanoLocal = new GeminiNanoManager(globalThis);

let shards = null;
let settings = null;
let lastRuleFindings = [];
let lastNanoFindings = [];
let selectedFindingIds = new Set();

// DOM refs
const chkProfile = document.getElementById('chk-profile');
const chkInput = document.getElementById('chk-input');
const btnFixSelected = document.getElementById('btn-fix-selected');
const btnFixAll = document.getElementById('btn-fix-all');
const btnNanoCheck = document.getElementById('btn-nano-check');
const btnNanoPolish = document.getElementById('btn-nano-polish');
const btnLoadSample = document.getElementById('btn-load-sample');
const btnCopyChk = document.getElementById('btn-copy-chk');
const chkSummary = document.getElementById('chk-summary');
const chkNanoStatus = document.getElementById('chk-nano-status');
const chkResults = document.getElementById('chk-results');

const locInput = document.getElementById('loc-input');
const btnLocSample = document.getElementById('btn-loc-sample');
const btnRunLocalize = document.getElementById('btn-run-localize');
const locCarveouts = document.getElementById('loc-carveouts');
const locOutputs = document.getElementById('loc-outputs');

const glossQuery = document.getElementById('gloss-query');
const glossResults = document.getElementById('gloss-results');

const dictInput = document.getElementById('dict-input');
const btnDictAdd = document.getElementById('btn-dict-add');
const dictList = document.getElementById('dict-list');

function setupTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${target}`);
      });
    });
  });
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
  const savedScrollY = preserveScroll ? window.scrollY : 0;
  const text = chkInput.value;
  if (!text.trim()) {
    lastRuleFindings = [];
    lastNanoFindings = [];
    selectedFindingIds.clear();
    chkSummary.textContent = 'Enter Chinese or Cantonese text to inspect.';
    btnFixAll.disabled = true;
    updateSelectedButton([]);
    chkResults.replaceChildren();
    return;
  }

  lastRuleFindings = auditText(
    text,
    {
      ...settings,
      profile: chkProfile.value,
      standard: 'official'
    },
    shards
  );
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
  const all = [...lastRuleFindings, ...lastNanoFindings].sort((a, b) => a.start - b.start);
  const certainCount = all.filter((f) => f.confidence === 'CERTAIN').length;
  const advisoryCount = all.length - certainCount;

  btnFixAll.disabled = certainCount === 0;
  btnFixAll.textContent = certainCount > 0 ? `Fix All Certain (${certainCount})` : 'Fix All Certain';
  updateSelectedButton(all);

  if (all.length === 0) {
    chkSummary.textContent = `✓ Clean for ${chkProfile.value}`;
    chkResults.replaceChildren(createEmptyState('No issues detected for ', chkProfile.value));
    return;
  }

  chkSummary.textContent = `${certainCount} certain • ${advisoryCount} advisory/AI`;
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
      f.source === 'gemini-nano' ? '✦ Gemini Nano' : f.confidence === 'CERTAIN' ? 'Certain' : 'Advisory';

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
    locSpan.style.cssText = 'font-size:11px;color:#64748b;font-weight:600;';
    locSpan.textContent = `L${f.line}:C${f.column} • ${f.rule_id}`;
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
        applySingleWorkbenchFix(f, opt);
      });
      chips.appendChild(btn);
    }
    diffLine.append(foundSpan, arrowSpan, chips);

    const rationaleP = document.createElement('p');
    rationaleP.className = 'rationale';
    rationaleP.textContent = f.rationale;

    card.append(head, diffLine, rationaleP);
    chkResults.appendChild(card);
  }
}

function activateTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
}

async function runNanoCheckInWorkbench() {
  const text = chkInput.value;
  if (!text.trim()) return;

  btnNanoCheck.disabled = true;
  chkNanoStatus.textContent = '✦ Running local Gemini Nano…';

  try {
    const profileMeta = shards.profiles_and_code.profiles[chkProfile.value];
    const register = settings.register === 'auto' ? profileMeta.default_register : settings.register;
    const opts = {
      profile: chkProfile.value,
      register,
      standard: 'official',
      ignoredTerms: settings.ignoredTerms
    };

    let res;
    if (getPromptApiProvider(globalThis).kind !== 'none') {
      res = await nanoLocal.auditText(text, opts, lastRuleFindings, shards);
    } else {
      res = await chrome.runtime.sendMessage({
        type: 'NANO_AUDIT',
        force: true,
        text,
        options: opts,
        existingFindings: lastRuleFindings
      });
    }

    if (res?.status === 'ok') {
      lastNanoFindings = res.findings || [];
      chkNanoStatus.textContent =
        lastNanoFindings.length > 0
          ? `✦ Gemini Nano added ${lastNanoFindings.length} suggestion(s)`
          : '✦ Gemini Nano: looks natural';
      renderCheckerResults();
    } else {
      chkNanoStatus.textContent = res?.detail || `Gemini Nano: ${res?.status || 'unavailable'}`;
    }
  } catch (err) {
    chkNanoStatus.textContent = err?.message || 'Gemini Nano error';
  } finally {
    btnNanoCheck.disabled = false;
  }
}

async function runNanoPolishInWorkbench() {
  const text = chkInput.value;
  if (!text.trim()) return;

  btnNanoPolish.disabled = true;
  chkNanoStatus.textContent = '✦ Polishing locally with Gemini Nano…';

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
      chkInput.value = res.text;
      lastNanoFindings = [];
      chkNanoStatus.textContent = '✦ Polished locally with Gemini Nano';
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
  const src = locInput.value;
  if (!src.trim()) {
    locCarveouts.replaceChildren();
    locOutputs.replaceChildren(createEmptyState('Enter Chinese text above to localize across profiles.'));
    return;
  }

  const targets = ['zh-Hant-HK', 'zh-Hant-MO', 'zh-Hant-TW', 'zh-Hans-CN', 'zh-Hans-SG', 'zh-Hans-MY'];
  const res = localizeText(src, targets, 'official', shards);

  if (res.preserved_carveouts.length > 0) {
    const box = document.createElement('div');
    box.className = 'carveout-box';
    const strong = document.createElement('strong');
    strong.textContent = 'Protected Carve-Outs: ';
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

    const head = document.createElement('div');
    head.className = 'locale-head';
    const tag = document.createElement('span');
    tag.className = 'locale-tag';
    tag.textContent = pid;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn';
    copyBtn.style.cssText = 'padding:2px 7px;font-size:11px;';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => copyTextWithFeedback(text, copyBtn));
    head.append(tag, copyBtn);

    const localeText = document.createElement('div');
    localeText.className = 'locale-text';
    localeText.setAttribute('lang', pid);
    localeText.textContent = text;

    card.append(head, localeText);
    locOutputs.appendChild(card);
  }
}

function runGlossarySearch() {
  const q = glossQuery.value.trim();
  if (!q) {
    glossResults.replaceChildren(
      createEmptyState('Type an English or Chinese term to compare across HK, MO, TW, CN, SG, MY.')
    );
    return;
  }

  const matches = lookupTerms(q, 'official', shards);
  if (matches.length === 0) {
    glossResults.replaceChildren(createEmptyState(`No bundled glossary entry matched "${q}".`));
    return;
  }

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
      profSpan.textContent = pid;
      const valSpan = document.createElement('span');
      valSpan.setAttribute('lang', pid);
      valSpan.textContent = val;
      grid.append(profSpan, valSpan);
    }

    card.append(head, grid);
    if (item.notes) {
      const notesP = document.createElement('p');
      notesP.className = 'rationale';
      notesP.style.marginTop = '6px';
      notesP.textContent = item.notes;
      card.appendChild(notesP);
    }
    glossResults.appendChild(card);
  }
}

function renderDictionary() {
  const terms = settings.ignoredTerms || [];
  if (terms.length === 0) {
    const empty = createEmptyState('No ignored words yet.');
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
    rmBtn.setAttribute('aria-label', 'Remove');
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
  if (pending?.text && Date.now() - pending.timestamp < 30000) {
    activateTab('checker');
    chkInput.value = pending.text;
    lastNanoFindings = [];
    await chrome.storage.local.remove('correctorAiPendingSelection');
    runCheckerAudit();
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

async function init() {
  setupTabs();
  [shards, settings] = await Promise.all([loadBundledShards(), loadSettings()]);

  chkProfile.replaceChildren();
  for (const p of SUPPORTED_PROFILES) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    chkProfile.appendChild(opt);
  }
  chkProfile.value = settings.profile;

  renderDictionary();
  runGlossarySearch();
  await consumePendingSelection();

  chkInput.addEventListener('input', () => {
    lastNanoFindings = [];
    selectedFindingIds.clear();
    runCheckerAudit();
  });
  chkProfile.addEventListener('change', () => {
    lastNanoFindings = [];
    selectedFindingIds.clear();
    runCheckerAudit();
  });

  if (btnFixSelected) {
    btnFixSelected.addEventListener('click', applySelectedWorkbenchFixes);
  }

  btnFixAll.addEventListener('click', () => {
    const savedInputScroll = chkInput.scrollTop;
    const certain = lastRuleFindings.filter((f) => f.confidence === 'CERTAIN');
    let workingText = chkInput.value;
    let nextNano = lastNanoFindings;
    const { text: updated, appliedEdits } = applySelectedFixes(workingText, certain);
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
  });

  btnNanoCheck.addEventListener('click', runNanoCheckInWorkbench);
  btnNanoPolish.addEventListener('click', runNanoPolishInWorkbench);

  btnLoadSample.addEventListener('click', () => {
    chkInput.value =
      '請在系統帳戶群組完成身份驗證，並確認注文確認及税込価格。截止今日必需完成注冊，請稍後！載入中…';
    lastNanoFindings = [];
    runCheckerAudit();
  });

  btnCopyChk.addEventListener('click', () => {
    if (!chkInput.value) return;
    copyTextWithFeedback(chkInput.value, btnCopyChk);
  });

  btnLocSample.addEventListener('click', () => {
    locInput.value =
      '請閱讀我們的私隱政策及個人資料收集聲明，或親臨香港中環荷里活道聯絡香港個人資料（私隱）專員公署，查閱《個人資料（私隱）條例》並品嚐冰糖燉雪梨。';
    runLocalizer();
  });
  btnRunLocalize.addEventListener('click', runLocalizer);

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

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.correctorAiSettings?.newValue) {
      settings = changes.correctorAiSettings.newValue;
      renderDictionary();
      runCheckerAudit();
    }
    if (changes.correctorAiPendingSelection?.newValue?.text) {
      consumePendingSelection();
    }
  });
}

init();
