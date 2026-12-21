/**
 * Corrector Ai — In-Page Grammar, Orthography & Locale Checker (Content Script).
 *
 * Monitors <textarea>, text <input>, and contenteditable fields.
 * - Deterministic 4-axis Chinese & Cantonese rules run instantaneously in-page.
 * - Optional Chrome Built-in AI (Gemini Nano) runs locally via extension messaging.
 * - Renders Grammarly-style colored underlines, floating status pill, and
 *   interactive 1-click fix popovers inside an isolated Shadow DOM.
 *
 * Strictly 100% local processing — zero external requests.
 */

(() => {
  if (window.__CORRECTOR_AI_LOADED__) return;
  window.__CORRECTOR_AI_LOADED__ = true;

  const SUPPORTED_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url']);
  const PROFILE_SHORT = {
    'zh-Hant-HK': 'HK 繁體',
    'yue-Hant-HK': 'HK 粵文',
    'zh-Hant-MO': 'MO 繁體',
    'zh-Hant-TW': 'TW 繁體',
    'zh-Hans-CN': 'CN 简体',
    'zh-Hans-SG': 'SG 简体',
    'zh-Hans-MY': 'MY 简体'
  };

  let engineMod = null;
  let i18nMod = null;
  let issueReportMod = null;
  let shards = null;
  let settings = {
    enabled: true,
    uiLanguage: 'auto',
    profile: 'zh-Hant-HK',
    standard: 'ui',
    register: 'auto',
    engineMode: 'nano_only',
    useGeminiNano: true,
    nanoTriggerMode: 'auto',
    showAdvisories: true,
    showInlineUnderlines: true,
    disabledCategories: [],
    disabledHosts: [],
    ignoredTerms: []
  };

  function getEngineMode() {
    if (
      settings.engineMode === 'nano_only' ||
      settings.engineMode === 'hybrid' ||
      settings.engineMode === 'rules'
    ) {
      return settings.engineMode;
    }
    return typeof settings.useGeminiNano === 'boolean'
      ? settings.useGeminiNano
        ? 'hybrid'
        : 'rules'
      : 'nano_only';
  }

  function isRulesActive() {
    return getEngineMode() !== 'nano_only';
  }

  function isNanoActive() {
    return getEngineMode() !== 'rules';
  }

  let activeEl = null;
  let isComposing = false;
  let ruleTimer = null;
  let nanoTimer = null;
  let nanoRunning = false;
  let nanoRequestSeq = 0;
  let currentText = '';
  let ruleFindings = [];
  let nanoFindings = [];
  let dismissedIds = new Set();

  let popoverMode = null; // null | 'card' | 'panel'
  let activeFindingId = null;
  let hoverHideTimer = null;
  let lastNanoCheckedText = '';
  let lastNanoStatusNote = '';

  // Shadow DOM UI elements & observers
  let shadowHost = null;
  let shadowRoot = null;
  let underlineLayer = null;
  let pillBtn = null;
  let popoverEl = null;
  let mirrorEl = null;
  let fieldResizeObserver = null;
  let ceMutationObserver = null;
  let blurHideTimer = null;

  const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u{20000}-\u{2ceaf}]/u;
  const SKIP_CE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const BLOCK_DISPLAY_TYPES = new Set([
    'block',
    'list-item',
    'flex',
    'grid',
    'table',
    'table-row',
    'table-cell'
  ]);
  const MAX_INLINE_UNDERLINE_CHARS = 30000;
  let mirrorGeometryCache = null;

  function isExtensionContextValid() {
    try {
      return Boolean(globalThis.chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function teardownIfOrphaned() {
    if (isExtensionContextValid()) return false;
    detachFromField();
    if (shadowHost?.parentNode) {
      shadowHost.parentNode.removeChild(shadowHost);
    }
    shadowHost = null;
    shadowRoot = null;
    return true;
  }

  function isHostDisabled() {
    const host = location.hostname || '';
    return Array.isArray(settings.disabledHosts) && settings.disabledHosts.includes(host);
  }

  function isEditableElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.closest?.('#corrector-ai-shadow-host')) return false;
    if (el.getAttribute?.('data-corrector-ai-ignore') === 'true') return false;

    const tag = el.tagName;
    if (tag === 'TEXTAREA') {
      return !el.disabled && !el.readOnly;
    }
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return SUPPORTED_INPUT_TYPES.has(type) && !el.disabled && !el.readOnly;
    }
    if (el.isContentEditable) {
      return true;
    }
    return false;
  }

  function resolveEditableRoot(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return isEditableElement(el) ? el : null;
    }
    let cur = el;
    let root = null;
    while (cur && cur.nodeType === Node.ELEMENT_NODE) {
      if (cur.isContentEditable) {
        root = cur;
        if (
          cur.getAttribute('contenteditable') === 'true' ||
          cur.getAttribute('contenteditable') === '' ||
          cur.getAttribute('contenteditable') === 'plaintext-only' ||
          cur.getAttribute('role') === 'textbox'
        ) {
          if (!cur.parentElement?.isContentEditable) {
            return cur;
          }
        }
      } else if (root) {
        break;
      }
      cur = cur.parentElement;
    }
    return root;
  }

  function isFieldLargeEnough(el) {
    const rect = el.getBoundingClientRect();
    return rect.width >= 72 && rect.height >= 18;
  }

  /**
   * Extract plain text + text-node offset map for contenteditable elements,
   * rejecting <script>, <style>, and embedded contenteditable="false" widgets.
   */
  function extractContentEditableModel(root) {
    const segments = [];
    let fullText = '';

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (SKIP_CE_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (node !== root && node.getAttribute?.('contenteditable') === 'false') {
            return NodeFilter.FILTER_ACCEPT;
          }
          if (node.tagName === 'BR') return NodeFilter.FILTER_ACCEPT;
          return NodeFilter.FILTER_SKIP;
        }
        if (node.nodeValue && node.nodeValue.length > 0) {
          // Reject text nodes nested inside an already-accepted contenteditable="false" subtree
          let anc = node.parentElement;
          while (anc && anc !== root) {
            if (anc.getAttribute?.('contenteditable') === 'false') {
              return NodeFilter.FILTER_REJECT;
            }
            anc = anc.parentElement;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_SKIP;
      }
    });

    let lastBlock = null;
    const displayCache = new Map();
    const getCachedDisplay = (elNode) => {
      let d = displayCache.get(elNode);
      if (d === undefined) {
        d = getComputedStyle(elNode).display;
        displayCache.set(elNode, d);
      }
      return d;
    };
    const findBlock = (node) => {
      let p = node.parentElement;
      while (p && p !== root) {
        if (p.tagName === 'PRE' || BLOCK_DISPLAY_TYPES.has(getCachedDisplay(p))) {
          return p;
        }
        p = p.parentElement;
      }
      return root;
    };

    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'BR') {
          fullText += '\n';
          continue;
        }
        if (node !== root && node.getAttribute?.('contenteditable') === 'false') {
          // Insert Object Replacement Character so non-editable @mention chips isolate surrounding CJK spans
          fullText += '\uFFFC';
          continue;
        }
      }
      const blk = findBlock(node);
      if (lastBlock && blk !== lastBlock && fullText.length > 0 && !fullText.endsWith('\n')) {
        fullText += '\n';
      }
      lastBlock = blk;

      const start = fullText.length;
      const val = node.nodeValue;
      fullText += val;
      segments.push({ node, start, end: start + val.length });
    }

    return { text: fullText, segments };
  }

  function findSegmentStartPos(segments, offset) {
    for (const seg of segments) {
      if (offset >= seg.start && offset < seg.end) {
        return { node: seg.node, offset: offset - seg.start };
      }
    }
    for (const seg of segments) {
      if (offset === seg.end) {
        return { node: seg.node, offset: seg.end - seg.start };
      }
    }
    return null;
  }

  function findSegmentEndPos(segments, offset) {
    for (const seg of segments) {
      if (offset > seg.start && offset <= seg.end) {
        return { node: seg.node, offset: offset - seg.start };
      }
    }
    for (const seg of segments) {
      if (offset === seg.start) {
        return { node: seg.node, offset: 0 };
      }
    }
    return null;
  }

  function getFieldText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return el.value || '';
    }
    return extractContentEditableModel(el).text;
  }

  function makeDismissKey(f) {
    return `${f.rule_id}:${f.found}`;
  }

  function getCombinedFindings() {
    const ignoredSet = new Set(settings.ignoredTerms || []);
    const merged = [...ruleFindings, ...nanoFindings].filter(
      (f) =>
        !ignoredSet.has(f.found) &&
        !dismissedIds.has(f.id) &&
        !dismissedIds.has(makeDismissKey(f))
    );
    merged.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return a.end - b.end;
    });
    return merged;
  }

  function getUiStrings() {
    if (i18nMod?.getDict) {
      return i18nMod.getDict(settings.uiLanguage || 'auto');
    }
    return {
      stdUi: 'UI / Commercial',
      stdOfficial: 'Official / EDB / MoE',
      badgeCertain: 'Certain',
      badgeAdvisory: 'Advisory',
      badgeNano: '✦ Gemini Nano',
      btnIgnoreWord: 'Ignore "{word}"',
      btnDismiss: 'Dismiss',
      btnReportIssue: 'Report Issue',
      btnReportFalsePositive: 'Report',
      btnReportFalsePositiveTitle: 'Report false positive or rule mistake on GitHub',
      inpagePanelTitle: 'Corrector Ai Proofreader',
      inpageLocalBadge: '100% Local',
      inpageFixAllFmt: 'Fix All ({n})',
      inpageNanoChecking: '✦ Checking…',
      inpageNanoBtn: '✦ Gemini Nano',
      inpageCleanTitle: '✓ No issues found',
      inpageCleanSubFmt: 'Checked against {profile} ({std}).',
      inpageNanoOnlyWaiting: '✦ Nano Only mode',
      inpageNanoOnlyWaitingSub: 'Click "✦ Gemini Nano" above (or pause typing in Auto mode) to check locally.',
      inpageFootRulesOnly: 'Offline rules • Zero network calls',
      inpageFootNanoEnabled: '✦ Rules + Local Gemini Nano',
      inpageFootNanoOnly: '✦ Local Gemini Nano Only',
      engineRules: 'Rules Only',
      engineHybrid: 'Rules + Nano',
      engineNanoOnly: 'Nano Only',
      btnSwitchToRules: 'Switch to Rules + Nano',
      inpageOpenWorkbench: 'Workbench ↗',
      profileShort: PROFILE_SHORT,
      categories: {}
    };
  }

  function fmtStr(template, vars = {}) {
    return String(template || '').replace(/\{(\w+)\}/g, (_, k) =>
      vars[k] !== undefined ? String(vars[k]) : `{${k}}`
    );
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM Overlay UI
  // ---------------------------------------------------------------------------

  function ensureShadowUI() {
    if (shadowHost && document.documentElement.contains(shadowHost)) return;

    shadowHost = document.createElement('div');
    shadowHost.id = 'corrector-ai-shadow-host';
    shadowHost.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483645;pointer-events:none;';
    shadowRoot = shadowHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        color-scheme: light;
        font-family: "PingFang HK", "Noto Sans HK", "PingFang TC", "Microsoft JhengHei", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 13px;
        line-height: 1.45;
        color: #111827;
      }
      * { box-sizing: border-box; }

      .zh-mirror {
        position: fixed;
        top: -99999px;
        left: -99999px;
        visibility: hidden;
        pointer-events: none;
        overflow: hidden;
        margin: 0;
      }
      .zh-mirror span {
        margin: 0;
        padding: 0;
        border: 0;
        font: inherit;
        letter-spacing: inherit;
        word-spacing: inherit;
      }

      .zh-underlines {
        position: fixed;
        inset: 0;
        pointer-events: none;
        overflow: hidden;
      }

      .zh-ul {
        position: fixed;
        pointer-events: auto;
        cursor: pointer;
        border-radius: 2px;
        transition: background-color 0.12s ease;
      }
      .zh-ul-certain {
        border-bottom: 2px solid #dc2626;
        background: rgba(220, 38, 38, 0.08);
      }
      .zh-ul-certain:hover {
        background: rgba(220, 38, 38, 0.2);
      }
      .zh-ul-advisory {
        border-bottom: 2px dashed #d97706;
        background: rgba(217, 119, 6, 0.08);
      }
      .zh-ul-advisory:hover {
        background: rgba(217, 119, 6, 0.2);
      }
      .zh-ul-nano {
        border-bottom: 2px dotted #7c3aed;
        background: rgba(124, 58, 237, 0.08);
      }
      .zh-ul-nano:hover {
        background: rgba(124, 58, 237, 0.2);
      }

      .zh-pill {
        position: fixed;
        pointer-events: auto;
        display: none;
        align-items: center;
        gap: 5px;
        height: 24px;
        padding: 0 8px;
        border-radius: 999px;
        border: 1px solid rgba(15, 23, 42, 0.14);
        background: #ffffff;
        color: #111827;
        font-size: 11.5px;
        font-weight: 600;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.16);
        cursor: pointer;
        user-select: none;
        transition: transform 0.12s ease, box-shadow 0.12s ease;
        z-index: 2;
      }
      .zh-pill:hover {
        transform: translateY(-1px);
        box-shadow: 0 4px 12px rgba(15, 23, 42, 0.22);
      }
      .zh-pill-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .zh-pill-clean .zh-pill-dot { background: #16a34a; }
      .zh-pill-warn .zh-pill-dot { background: #d97706; }
      .zh-pill-error .zh-pill-dot { background: #dc2626; }
      .zh-pill-nano .zh-pill-dot {
        background: #7c3aed;
        animation: zh-pulse 1.1s infinite ease-in-out;
      }
      .zh-pill-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
        border-radius: 999px;
        font-size: 10.5px;
        font-weight: 700;
        color: #ffffff;
      }
      .zh-pill-error .zh-pill-count { background: #dc2626; }
      .zh-pill-warn .zh-pill-count { background: #d97706; }
      .zh-pill-nano-badge { color: #7c3aed; font-size: 11px; }

      @keyframes zh-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.4; transform: scale(0.82); }
      }

      .zh-popover {
        position: fixed;
        pointer-events: auto;
        display: none;
        width: 348px;
        max-width: calc(100vw - 16px);
        max-height: min(410px, calc(100vh - 16px));
        background: #ffffff;
        border: 1px solid #e5e7eb;
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.2);
        overflow: hidden;
        flex-direction: column;
        z-index: 3;
      }
      .zh-popover.open {
        display: flex;
      }

      .zh-pop-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        background: #f8fafc;
        border-bottom: 1px solid #e5e7eb;
      }
      .zh-pop-title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-weight: 700;
        font-size: 12.5px;
        color: #0f172a;
      }
      .zh-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border-radius: 999px;
        font-size: 10.5px;
        font-weight: 600;
      }
      .zh-badge-rule { background: #fee2e2; color: #b91c1c; }
      .zh-badge-advisory { background: #fef3c7; color: #b45309; }
      .zh-badge-nano { background: #ede9fe; color: #6d28d9; }
      .zh-badge-local { background: #dcfce7; color: #15803d; }

      .zh-close-btn {
        border: none;
        background: transparent;
        color: #64748b;
        font-size: 16px;
        line-height: 1;
        cursor: pointer;
        padding: 2px 4px;
        border-radius: 4px;
      }
      .zh-close-btn:hover { background: #e2e8f0; color: #0f172a; }

      .zh-pop-toolbar {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 8px 12px;
        border-bottom: 1px solid #f1f5f9;
        background: #ffffff;
      }
      .zh-select {
        font-family: inherit;
        font-size: 11.5px;
        padding: 3px 6px;
        border: 1px solid #cbd5e1;
        border-radius: 6px;
        background: #ffffff;
        color: #0f172a;
        cursor: pointer;
      }
      .zh-btn {
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 600;
        padding: 4px 9px;
        border-radius: 6px;
        border: 1px solid #cbd5e1;
        background: #ffffff;
        color: #334155;
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease;
      }
      .zh-btn:hover { background: #f1f5f9; }
      .zh-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .zh-btn-primary {
        background: #2563eb;
        border-color: #2563eb;
        color: #ffffff;
      }
      .zh-btn-primary:hover { background: #1d4ed8; }
      .zh-btn-nano {
        background: #f5f3ff;
        border-color: #c4b5fd;
        color: #6d28d9;
      }
      .zh-btn-nano:hover { background: #ede9fe; }

      .zh-pop-body {
        padding: 10px 12px;
        overflow-y: auto;
        max-height: 290px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .zh-issue-card {
        border: 1px solid #e2e8f0;
        border-radius: 8px;
        padding: 9px 10px;
        background: #ffffff;
      }
      .zh-issue-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 6px;
      }
      .zh-issue-cat {
        font-size: 11px;
        color: #64748b;
        font-weight: 600;
      }
      .zh-diff-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin-bottom: 6px;
      }
      .zh-found {
        padding: 2px 6px;
        border-radius: 5px;
        background: #fef2f2;
        color: #b91c1c;
        text-decoration: line-through;
        font-weight: 600;
      }
      .zh-arrow { color: #94a3b8; font-weight: 700; }
      .zh-sug-chip {
        border: none;
        padding: 3px 8px;
        border-radius: 6px;
        background: #16a34a;
        color: #ffffff;
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 700;
        cursor: pointer;
        transition: background 0.12s ease;
      }
      .zh-sug-chip:hover { background: #15803d; }
      .zh-sug-chip-nano { background: #7c3aed; }
      .zh-sug-chip-nano:hover { background: #6d28d9; }

      .zh-rationale {
        font-size: 12px;
        color: #475569;
        margin: 0 0 7px 0;
      }
      .zh-issue-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      .zh-link-btn-report {
        margin-left: auto;
      }
      .zh-link-btn {
        border: none;
        background: transparent;
        padding: 0;
        font-family: inherit;
        font-size: 11px;
        color: #64748b;
        cursor: pointer;
      }
      .zh-link-btn:hover { color: #0f172a; text-decoration: underline; }
      .zh-note-actions {
        display: inline-flex;
        align-items: center;
        gap: 10px;
      }

      .zh-empty {
        text-align: center;
        padding: 18px 8px;
        color: #475569;
      }
      .zh-empty strong {
        display: block;
        color: #15803d;
        margin-bottom: 4px;
      }
      .zh-note {
        font-size: 11px;
        color: #64748b;
        padding: 6px 12px;
        background: #f8fafc;
        border-top: 1px solid #f1f5f9;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
    `;

    underlineLayer = document.createElement('div');
    underlineLayer.className = 'zh-underlines';

    pillBtn = document.createElement('button');
    pillBtn.type = 'button';
    pillBtn.className = 'zh-pill zh-pill-clean';
    pillBtn.title = 'Corrector Ai — Local Chinese & Cantonese Checker';
    pillBtn.addEventListener('mousedown', (e) => {
      e.preventDefault(); // Keep focus in the text field
    });
    pillBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (popoverMode === 'panel') {
        closePopover();
      } else {
        openPanelPopover();
      }
    });

    popoverEl = document.createElement('div');
    popoverEl.className = 'zh-popover';
    popoverEl.addEventListener('mousedown', (e) => {
      // Allow <select> interaction while preventing unwanted blur on buttons
      if (e.target.tagName !== 'SELECT' && e.target.tagName !== 'OPTION') {
        e.preventDefault();
      }
    });
    popoverEl.addEventListener('mouseenter', () => {
      clearTimeout(hoverHideTimer);
    });
    popoverEl.addEventListener('mouseleave', () => {
      if (popoverMode === 'card') {
        scheduleHoverClose();
      }
    });

    mirrorEl = document.createElement('div');
    mirrorEl.className = 'zh-mirror';
    mirrorEl.setAttribute('aria-hidden', 'true');

    shadowRoot.append(style, mirrorEl, underlineLayer, pillBtn, popoverEl);
    document.documentElement.appendChild(shadowHost);
  }

  function scheduleHoverClose() {
    clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(() => {
      if (popoverMode === 'card') {
        closePopover();
      }
    }, 260);
  }

  function scheduleDetachIfBlurred() {
    if (!activeEl) return;
    clearTimeout(blurHideTimer);
    blurHideTimer = setTimeout(() => {
      if (!activeEl) return;
      const focused = document.activeElement;
      if (focused && (focused === activeEl || activeEl.contains(focused))) return;
      if (focused && shadowHost && (focused === shadowHost || shadowHost.contains(focused))) return;
      if (popoverMode) return;
      detachFromField();
    }, 180);
  }

  function closePopover({ checkFocus = true } = {}) {
    const wasOpen = popoverMode !== null;
    popoverMode = null;
    activeFindingId = null;
    if (popoverEl) {
      popoverEl.classList.remove('open');
      popoverEl.innerHTML = '';
    }
    if (wasOpen && checkFocus && activeEl) {
      const focused = document.activeElement;
      if (!focused || (focused !== activeEl && !activeEl.contains(focused))) {
        if (focused === shadowHost || shadowHost?.contains(focused)) {
          try {
            document.activeElement?.blur?.();
          } catch {
            // ignore
          }
        }
        scheduleDetachIfBlurred();
      }
    }
  }

  function hideAllUI() {
    closePopover({ checkFocus: false });
    if (underlineLayer) underlineLayer.innerHTML = '';
    if (pillBtn) pillBtn.style.display = 'none';
  }

  // ---------------------------------------------------------------------------
  // Mirror-based & Range-based Underline Geometry
  // ---------------------------------------------------------------------------

  function ensureMirror() {
    ensureShadowUI();
    return mirrorEl;
  }

  function computeInputRects(el, text, findings) {
    if (text.length > MAX_INLINE_UNDERLINE_CHARS) return [];

    const cs = getComputedStyle(el);
    const elRect = el.getBoundingClientRect();
    const isSingleLine = el.tagName === 'INPUT';

    const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
    const borderTop = parseFloat(cs.borderTopWidth) || 0;
    const borderRight = parseFloat(cs.borderRightWidth) || 0;
    const borderBottom = parseFloat(cs.borderBottomWidth) || 0;
    const innerClientW = el.clientWidth > 0 ? el.clientWidth + borderLeft + borderRight : elRect.width;
    const layoutW = isSingleLine ? elRect.width : innerClientW;
    const layoutH = isSingleLine ? elRect.height : 0;
    const styleSig = `${layoutW}|${layoutH}|${cs.fontFamily}|${cs.fontSize}|${cs.lineHeight}|${cs.paddingLeft}|${cs.paddingTop}|${cs.paddingRight}|${cs.letterSpacing}`;
    const findingsKey = findings.map((f) => `${f.id}:${f.start}:${f.end}`).join(',');

    let relativeItems;
    if (
      mirrorGeometryCache &&
      mirrorGeometryCache.el === el &&
      mirrorGeometryCache.text === text &&
      mirrorGeometryCache.findingsKey === findingsKey &&
      mirrorGeometryCache.styleSig === styleSig
    ) {
      relativeItems = mirrorGeometryCache.relativeItems;
    } else {
      const mirror = ensureMirror();
      const copyProps = [
        'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant',
        'letterSpacing', 'wordSpacing', 'lineHeight', 'textTransform', 'textIndent',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
        'direction', 'tabSize', 'wordBreak', 'overflowWrap', 'textAlign'
      ];
      for (const p of copyProps) {
        mirror.style[p] = cs[p];
      }
      mirror.style.borderStyle = 'solid';
      mirror.style.borderColor = 'transparent';
      mirror.style.boxSizing = 'border-box';
      mirror.style.width = `${layoutW}px`;
      mirror.style.height = isSingleLine ? `${elRect.height}px` : 'auto';
      mirror.style.display = isSingleLine ? 'flex' : 'block';
      mirror.style.alignItems = isSingleLine ? 'center' : 'stretch';
      mirror.style.whiteSpace = isSingleLine ? 'pre' : 'pre-wrap';
      mirror.style.wordWrap = isSingleLine ? 'normal' : 'break-word';

      mirror.innerHTML = '';
      const flowContainer = isSingleLine ? document.createElement('span') : mirror;
      if (isSingleLine) {
        flowContainer.style.whiteSpace = 'pre';
        flowContainer.style.flexShrink = '0';
        mirror.appendChild(flowContainer);
      }

      let cursor = 0;
      const spanMap = new Map();
      for (const f of findings) {
        if (f.start < cursor || f.end > text.length) continue;
        if (f.start > cursor) {
          flowContainer.appendChild(document.createTextNode(text.slice(cursor, f.start)));
        }
        const mark = document.createElement('span');
        mark.textContent = text.slice(f.start, f.end);
        flowContainer.appendChild(mark);
        spanMap.set(f.id, mark);
        cursor = f.end;
      }
      if (cursor < text.length) {
        flowContainer.appendChild(document.createTextNode(text.slice(cursor)));
      }
      flowContainer.appendChild(document.createTextNode('\u200b'));

      const mirrorRect = mirror.getBoundingClientRect();
      relativeItems = [];
      for (const f of findings) {
        const mark = spanMap.get(f.id);
        if (!mark) continue;
        for (const r of mark.getClientRects()) {
          relativeItems.push({
            finding: f,
            relLeft: r.left - mirrorRect.left,
            relTop: r.top - mirrorRect.top,
            width: r.width,
            height: r.height
          });
        }
      }
      mirrorGeometryCache = { el, text, findingsKey, styleSig, relativeItems };
    }

    const clipLeft = elRect.left + borderLeft;
    const clipTop = elRect.top + borderTop;
    const clipRight = elRect.right - borderRight;
    const clipBottom = elRect.bottom - borderBottom;

    const results = [];
    for (const item of relativeItems) {
      const left = elRect.left + item.relLeft - el.scrollLeft;
      const top = elRect.top + item.relTop - el.scrollTop;
      const right = left + item.width;
      const bottom = top + item.height;

      const cLeft = Math.max(left, clipLeft);
      const cRight = Math.min(right, clipRight);
      const cTop = Math.max(top, clipTop);
      const cBottom = Math.min(bottom, clipBottom);
      if (cRight - cLeft >= 2 && cBottom - cTop >= 4) {
        results.push({
          finding: item.finding,
          left: cLeft,
          top: cBottom - 4,
          width: cRight - cLeft,
          height: 4,
          anchorRect: { left: cLeft, top: cTop, right: cRight, bottom: cBottom }
        });
      }
    }
    return results;
  }

  function computeContentEditableRects(el, findings) {
    if (currentText.length > MAX_INLINE_UNDERLINE_CHARS) return [];
    const { segments } = extractContentEditableModel(el);
    const elRect = el.getBoundingClientRect();
    const results = [];

    for (const f of findings) {
      const startPos = findSegmentStartPos(segments, f.start);
      const endPos = findSegmentEndPos(segments, f.end);
      if (!startPos || !endPos) continue;
      try {
        const range = document.createRange();
        range.setStart(startPos.node, startPos.offset);
        range.setEnd(endPos.node, endPos.offset);
        const rects = range.getClientRects();
        for (const r of rects) {
          const cLeft = Math.max(r.left, elRect.left);
          const cRight = Math.min(r.right, elRect.right);
          const cTop = Math.max(r.top, elRect.top);
          const cBottom = Math.min(r.bottom, elRect.bottom);
          if (cRight - cLeft >= 2 && cBottom - cTop >= 4) {
            results.push({
              finding: f,
              left: cLeft,
              top: cBottom - 4,
              width: cRight - cLeft,
              height: 4,
              anchorRect: { left: cLeft, top: cTop, right: cRight, bottom: cBottom }
            });
          }
        }
      } catch {
        // Ignore stale DOM ranges
      }
    }
    return results;
  }

  function renderOverlay({ repositionOnly = false } = {}) {
    if (!activeEl || !settings.enabled || isHostDisabled() || !document.contains(activeEl)) {
      hideAllUI();
      return;
    }

    const rect = activeEl.getBoundingClientRect();
    if (
      rect.width < 72 ||
      rect.height < 18 ||
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth
    ) {
      hideAllUI();
      return;
    }

    if (!CJK_RE.test(currentText)) {
      hideAllUI();
      return;
    }

    ensureShadowUI();

    const findings = getCombinedFindings();
    const certainCount = findings.filter((f) => f.confidence === 'CERTAIN').length;
    const totalCount = findings.length;

    // 1. Render floating status pill
    pillBtn.style.display = 'inline-flex';
    const pillTop = Math.min(window.innerHeight - 30, Math.max(6, rect.bottom - 30));
    const pillLeft = Math.min(window.innerWidth - 96, Math.max(6, rect.right - 88));
    pillBtn.style.top = `${pillTop}px`;
    pillBtn.style.left = `${pillLeft}px`;

    let pillClass = 'zh-pill ';
    let pillHtml = '';
    if (nanoRunning) {
      pillClass += 'zh-pill-nano';
      pillHtml = `<span class="zh-pill-dot"></span><span class="zh-pill-nano-badge">✦ AI…</span>`;
    } else if (certainCount > 0) {
      pillClass += 'zh-pill-error';
      pillHtml = `<span class="zh-pill-dot"></span><span>正</span><span class="zh-pill-count">${totalCount}</span>`;
    } else if (totalCount > 0) {
      pillClass += 'zh-pill-warn';
      pillHtml = `<span class="zh-pill-dot"></span><span>正</span><span class="zh-pill-count">${totalCount}</span>`;
    } else if (getEngineMode() === 'nano_only' && currentText !== lastNanoCheckedText) {
      pillClass += 'zh-pill-clean';
      pillHtml = `<span class="zh-pill-dot" style="background:#7c3aed;"></span><span>正 ✦</span>`;
    } else {
      pillClass += 'zh-pill-clean';
      pillHtml = `<span class="zh-pill-dot"></span><span>正 ✓</span>`;
    }
    pillBtn.className = pillClass;
    pillBtn.innerHTML = pillHtml;

    // 2. Render inline underlines
    underlineLayer.innerHTML = '';
    let renderedBoxes = [];
    if (settings.showInlineUnderlines && findings.length > 0) {
      renderedBoxes =
        activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT'
          ? computeInputRects(activeEl, currentText, findings)
          : computeContentEditableRects(activeEl, findings);

      for (const box of renderedBoxes) {
        const div = document.createElement('div');
        const cls =
          box.finding.source === 'gemini-nano'
            ? 'zh-ul zh-ul-nano'
            : box.finding.confidence === 'CERTAIN'
              ? 'zh-ul zh-ul-certain'
              : 'zh-ul zh-ul-advisory';
        div.className = cls;
        div.style.left = `${box.left}px`;
        div.style.top = `${box.top}px`;
        div.style.width = `${box.width}px`;
        div.style.height = `${box.height}px`;
        div.title = `${box.finding.found} → ${box.finding.suggestion}`;

        div.addEventListener('mouseenter', () => {
          clearTimeout(hoverHideTimer);
          openFindingCard(box.finding, box.anchorRect);
        });
        div.addEventListener('mouseleave', () => {
          scheduleHoverClose();
        });
        div.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFindingCard(box.finding, box.anchorRect);
        });

        underlineLayer.appendChild(div);
      }
    }

    // Keep popover anchored on scroll/resize without destroying internal scroll/select state
    if (popoverMode === 'panel') {
      if (!repositionOnly) {
        renderPanelPopoverContent();
      }
      positionPopoverNear(pillBtn.getBoundingClientRect());
    } else if (popoverMode === 'card' && repositionOnly && activeFindingId) {
      const matchingBox = renderedBoxes.find((b) => b.finding.id === activeFindingId);
      if (matchingBox) {
        positionPopoverNear(matchingBox.anchorRect);
      } else {
        closePopover();
      }
    }
  }

  function positionPopoverNear(anchorRect) {
    const popW = 348;
    const popH = Math.min(410, popoverEl.offsetHeight || 260);
    let left = anchorRect.left;
    if (left + popW > window.innerWidth - 10) {
      left = Math.max(10, window.innerWidth - popW - 10);
    }
    let top = anchorRect.bottom + 8;
    if (top + popH > window.innerHeight - 10) {
      top = Math.max(10, anchorRect.top - popH - 8);
    }
    popoverEl.style.left = `${Math.max(8, left)}px`;
    popoverEl.style.top = `${Math.max(8, top)}px`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getSuggestionOptionsLocal(suggestion) {
    if (engineMod?.getSuggestionOptions) {
      return engineMod.getSuggestionOptions(suggestion);
    }
    const raw = String(suggestion || '').trim();
    if (raw.includes('國家/地區') || raw.includes('国家/地区')) return [raw];
    const parts = raw.split('／').map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 ? parts : [raw];
  }

  function openFindingReport(finding) {
    let url;
    if (issueReportMod?.buildFalsePositiveIssueUrl) {
      url = issueReportMod.buildFalsePositiveIssueUrl({
        finding,
        text: currentText,
        profile: settings.profile,
        standard: settings.standard,
        register: settings.register,
        engineMode: getEngineMode()
      });
    } else {
      const params = new URLSearchParams({
        title: `[False Positive] "${finding.found || ''}" → "${finding.suggestion || ''}" (${settings.profile})`,
        labels: 'false-positive',
        body: `Rule ID: ${finding.rule_id || 'unknown'}\nProfile: ${settings.profile}\nStandard: ${settings.standard}\nFlagged: ${finding.found || ''}\nSuggestion: ${finding.suggestion || ''}\n`
      });
      url = `https://github.com/seventhmoon/chinese-locale-checker-extension/issues/new?${params.toString()}`;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function openGeneralReport() {
    let url;
    if (issueReportMod?.buildGeneralIssueUrl) {
      url = issueReportMod.buildGeneralIssueUrl({
        type: 'l10n',
        profile: settings.profile,
        standard: settings.standard,
        register: settings.register,
        engineMode: getEngineMode(),
        uiLanguage: settings.uiLanguage
      });
    } else {
      const params = new URLSearchParams({
        title: '[False Positive / L10n] ',
        labels: 'l10n',
        body: `Profile: ${settings.profile}\nStandard: ${settings.standard}\n`
      });
      url = `https://github.com/seventhmoon/chinese-locale-checker-extension/issues/new?${params.toString()}`;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function buildIssueCardElement(finding) {
    const dict = getUiStrings();
    const card = document.createElement('div');
    card.className = 'zh-issue-card';

    const badgeClass =
      finding.source === 'gemini-nano'
        ? 'zh-badge zh-badge-nano'
        : finding.confidence === 'CERTAIN'
          ? 'zh-badge zh-badge-rule'
          : 'zh-badge zh-badge-advisory';
    const badgeLabel =
      finding.source === 'gemini-nano'
        ? dict.badgeNano
        : finding.confidence === 'CERTAIN'
          ? dict.badgeCertain
          : dict.badgeAdvisory;

    const catLabel = dict.categories?.[finding.category] || finding.category.replace(/_/g, ' ');
    const opts = getSuggestionOptionsLocal(finding.suggestion);
    const chipClass = finding.source === 'gemini-nano' ? 'zh-sug-chip zh-sug-chip-nano' : 'zh-sug-chip';

    card.innerHTML = `
      <div class="zh-issue-meta">
        <span class="zh-issue-cat">${escapeHtml(catLabel)}</span>
        <span class="${badgeClass}">${escapeHtml(badgeLabel)}</span>
      </div>
      <div class="zh-diff-row">
        <span class="zh-found">${escapeHtml(finding.found)}</span>
        <span class="zh-arrow">→</span>
        <span class="zh-chips-slot"></span>
      </div>
      <p class="zh-rationale">${escapeHtml(finding.rationale)}</p>
      <div class="zh-issue-actions">
        <button type="button" class="zh-link-btn" data-action="ignore">${escapeHtml(
          fmtStr(dict.btnIgnoreWord, { word: finding.found })
        )}</button>
        <button type="button" class="zh-link-btn" data-action="dismiss">${escapeHtml(dict.btnDismiss)}</button>
        <button type="button" class="zh-link-btn zh-link-btn-report" data-action="report" title="${escapeHtml(
          dict.btnReportFalsePositiveTitle || 'Report false positive on GitHub'
        )}">${escapeHtml(dict.btnReportFalsePositive || 'Report')}</button>
      </div>
    `;

    const slot = card.querySelector('.zh-chips-slot');
    for (const opt of opts) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = chipClass;
      chip.textContent = opt;
      chip.title = `${finding.found} → ${opt}`;
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        applySingleFindingToField(finding, opt);
      });
      slot.appendChild(chip);
    }

    card.querySelector('[data-action="ignore"]').addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await ignoreTerm(finding.found);
    });

    card.querySelector('[data-action="dismiss"]').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissedIds.add(finding.id);
      dismissedIds.add(makeDismissKey(finding));
      if (popoverMode === 'card') closePopover();
      renderOverlay();
    });

    card.querySelector('[data-action="report"]').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFindingReport(finding);
    });

    return card;
  }

  function openFindingCard(finding, anchorRect) {
    const dict = getUiStrings();
    popoverMode = 'card';
    activeFindingId = finding.id;
    popoverEl.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'zh-pop-header';
    header.innerHTML = `
      <span class="zh-pop-title">Corrector Ai <span class="zh-badge zh-badge-local">${escapeHtml(
        dict.inpageLocalBadge
      )}</span></span>
      <button type="button" class="zh-close-btn" aria-label="Close">×</button>
    `;
    header.querySelector('.zh-close-btn').addEventListener('click', () => closePopover());

    const body = document.createElement('div');
    body.className = 'zh-pop-body';
    body.appendChild(buildIssueCardElement(finding));

    popoverEl.append(header, body);
    popoverEl.classList.add('open');
    positionPopoverNear(anchorRect);
  }

  function openPanelPopover() {
    popoverMode = 'panel';
    activeFindingId = null;
    renderPanelPopoverContent();
    popoverEl.classList.add('open');
    const pillRect = pillBtn.getBoundingClientRect();
    positionPopoverNear(pillRect);
  }

  function renderPanelPopoverContent() {
    const dict = getUiStrings();
    const findings = getCombinedFindings();
    const certainFindings = findings.filter((f) => f.confidence === 'CERTAIN');

    popoverEl.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'zh-pop-header';
    header.innerHTML = `
      <span class="zh-pop-title">
        ${escapeHtml(dict.inpagePanelTitle)}
        <span class="zh-badge zh-badge-local">${escapeHtml(dict.inpageLocalBadge)}</span>
      </span>
      <button type="button" class="zh-close-btn" aria-label="Close">×</button>
    `;
    header.querySelector('.zh-close-btn').addEventListener('click', () => closePopover());

    const toolbar = document.createElement('div');
    toolbar.className = 'zh-pop-toolbar';

    const profileSel = document.createElement('select');
    profileSel.className = 'zh-select';
    const shortLabels = dict.profileShort || PROFILE_SHORT;
    for (const [pid, label] of Object.entries(shortLabels)) {
      const opt = document.createElement('option');
      opt.value = pid;
      opt.textContent = label;
      if (pid === settings.profile) opt.selected = true;
      profileSel.appendChild(opt);
    }
    profileSel.addEventListener('change', async () => {
      await updateSettings({ profile: profileSel.value });
    });

    const stdSel = document.createElement('select');
    stdSel.className = 'zh-select';
    stdSel.innerHTML = `
      <option value="ui" ${settings.standard === 'ui' ? 'selected' : ''}>${escapeHtml(dict.stdUi)}</option>
      <option value="official" ${settings.standard === 'official' ? 'selected' : ''}>${escapeHtml(dict.stdOfficial)}</option>
    `;
    stdSel.addEventListener('change', async () => {
      await updateSettings({ standard: stdSel.value });
    });

    const engineMode = getEngineMode();
    const engineSel = document.createElement('select');
    engineSel.className = 'zh-select';
    engineSel.innerHTML = `
      <option value="nano_only" ${engineMode === 'nano_only' ? 'selected' : ''}>${escapeHtml(dict.engineNanoOnly || 'Nano Only')}</option>
      <option value="hybrid" ${engineMode === 'hybrid' ? 'selected' : ''}>${escapeHtml(dict.engineHybrid || 'Rules + Nano')}</option>
      <option value="rules" ${engineMode === 'rules' ? 'selected' : ''}>${escapeHtml(dict.engineRules || 'Rules Only')}</option>
    `;
    engineSel.addEventListener('change', async () => {
      await updateSettings({ engineMode: engineSel.value });
    });

    toolbar.append(profileSel, stdSel, engineSel);

    if (certainFindings.length > 0) {
      const fixAllBtn = document.createElement('button');
      fixAllBtn.type = 'button';
      fixAllBtn.className = 'zh-btn zh-btn-primary';
      fixAllBtn.textContent = fmtStr(dict.inpageFixAllFmt, { n: certainFindings.length });
      fixAllBtn.addEventListener('click', (e) => {
        e.preventDefault();
        applyAllCertainToField();
      });
      toolbar.appendChild(fixAllBtn);
    }

    if (isNanoActive()) {
      const nanoBtn = document.createElement('button');
      nanoBtn.type = 'button';
      nanoBtn.className = 'zh-btn zh-btn-nano';
      nanoBtn.disabled = nanoRunning;
      nanoBtn.textContent = nanoRunning ? dict.inpageNanoChecking : dict.inpageNanoBtn;
      nanoBtn.addEventListener('click', (e) => {
        e.preventDefault();
        triggerNanoAudit(true);
      });
      toolbar.appendChild(nanoBtn);
    }

    const body = document.createElement('div');
    body.className = 'zh-pop-body';

    if (findings.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'zh-empty';
      if (engineMode === 'nano_only' && currentText !== lastNanoCheckedText) {
        empty.innerHTML = `
          <strong style="color:#6d28d9;">${escapeHtml(dict.inpageNanoOnlyWaiting || '✦ Nano Only mode')}</strong>
          <div style="margin-bottom:8px;">${escapeHtml(
            lastNanoStatusNote ||
              dict.inpageNanoOnlyWaitingSub ||
              'Click "✦ Gemini Nano" above to check locally.'
          )}</div>
          <button type="button" class="zh-btn" data-action="switch-hybrid">${escapeHtml(
            dict.btnSwitchToRules || 'Switch to Rules + Nano'
          )}</button>
        `;
        empty.querySelector('[data-action="switch-hybrid"]').addEventListener('click', (e) => {
          e.preventDefault();
          updateSettings({ engineMode: 'hybrid' });
        });
      } else {
        empty.innerHTML = `
          <strong>${escapeHtml(dict.inpageCleanTitle)}</strong>
          <span>${escapeHtml(
            fmtStr(dict.inpageCleanSubFmt, {
              profile: settings.profile,
              std: settings.standard === 'ui' ? dict.stdUi : dict.stdOfficial
            })
          )}</span>
        `;
      }
      body.appendChild(empty);
    } else {
      for (const f of findings) {
        body.appendChild(buildIssueCardElement(f));
      }
    }

    const note = document.createElement('div');
    note.className = 'zh-note';
    const defaultFoot =
      engineMode === 'nano_only'
        ? dict.inpageFootNanoOnly || dict.inpageFootNanoEnabled
        : engineMode === 'hybrid'
          ? dict.inpageFootNanoEnabled
          : dict.inpageFootRulesOnly;
    const footText = lastNanoStatusNote || defaultFoot;
    note.innerHTML = `
      <span>${escapeHtml(footText)}</span>
      <span class="zh-note-actions">
        <button type="button" class="zh-link-btn" data-action="report-general" title="${escapeHtml(
          dict.btnReportFalsePositiveTitle || 'Report issue on GitHub'
        )}">${escapeHtml(dict.btnReportIssue || 'Report Issue')}</button>
        <button type="button" class="zh-link-btn" data-action="workbench">${escapeHtml(
          dict.inpageOpenWorkbench
        )}</button>
      </span>
    `;
    note.querySelector('[data-action="report-general"]').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openGeneralReport();
    });
    note.querySelector('[data-action="workbench"]').addEventListener('click', async (e) => {
      e.preventDefault();
      if (!isExtensionContextValid()) return;
      try {
        await chrome.runtime.sendMessage({
          type: 'OPEN_SIDEPANEL',
          pendingText: currentText,
          pendingTab: 'checker'
        });
        closePopover();
      } catch {
        // ignore
      }
    });

    popoverEl.append(header, toolbar, body, note);
  }

  // ---------------------------------------------------------------------------
  // Text Replacement (React / Vue / ContentEditable Safe)
  // ---------------------------------------------------------------------------

  function setNativeInputValue(el, newValue, nextCursor) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, newValue);
    } else {
      el.value = newValue;
    }
    if (typeof nextCursor === 'number') {
      try {
        el.setSelectionRange(nextCursor, nextCursor);
      } catch {
        // ignore unsupported input types
      }
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function replaceInContentEditable(el, start, end, replacement, expectedFound = null) {
    const { text, segments } = extractContentEditableModel(el);
    if (expectedFound !== null && text.slice(start, end) !== expectedFound) return false;
    const startPos = findSegmentStartPos(segments, start);
    const endPos = findSegmentEndPos(segments, end);
    if (!startPos || !endPos) return false;

    const range = document.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);
    if (expectedFound !== null && range.toString() !== expectedFound) return false;

    el.focus();
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    let ok = false;
    try {
      ok = document.execCommand('insertText', false, replacement);
    } catch {
      ok = false;
    }
    if (!ok) {
      range.deleteContents();
      const textNode = document.createTextNode(replacement);
      range.insertNode(textNode);
      range.setStartAfter(textNode);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: replacement }));
    }
    return true;
  }

  function getPrimarySuggestionLocal(suggestion) {
    if (engineMod?.getPrimarySuggestion) {
      return engineMod.getPrimarySuggestion(suggestion);
    }
    if (!suggestion) return '';
    const raw = String(suggestion).trim();
    if (raw.includes('國家/地區') || raw.includes('国家/地区')) return raw;
    const parts = raw.split(/[／/]/).map((s) => s.trim()).filter(Boolean);
    return parts[0] || raw;
  }

  function applyAllFixesLocal(text, findings) {
    if (engineMod?.applyAllFixes) {
      return engineMod.applyAllFixes(text, findings, { certainOnly: true });
    }
    const eligible = findings
      .filter((f) => f.confidence === 'CERTAIN' && f.suggestion && f.found !== f.suggestion)
      .sort((a, b) => b.start - a.start);
    let updated = text;
    let lastStart = Infinity;
    let appliedCount = 0;
    for (const f of eligible) {
      if (f.end > lastStart) continue;
      if (updated.slice(f.start, f.end) !== f.found) continue;
      const rep = getPrimarySuggestionLocal(f.suggestion);
      updated = updated.slice(0, f.start) + rep + updated.slice(f.end);
      lastStart = f.start;
      appliedCount += 1;
    }
    return { text: updated, appliedCount };
  }

  function applySingleFindingToField(finding, chosenReplacement) {
    if (!activeEl) return;
    const replacement = chosenReplacement ?? getPrimarySuggestionLocal(finding.suggestion);
    const text = getFieldText(activeEl);

    // Resolve current span in case text shifted slightly (bounded to ±16 code units)
    let start = finding.start;
    let end = finding.end;
    if (text.slice(start, end) !== finding.found) {
      const idx = text.indexOf(finding.found, Math.max(0, start - 16));
      if (idx === -1 || idx > start + 16) return;
      start = idx;
      end = idx + finding.found.length;
    }

    if (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') {
      const next = text.slice(0, start) + replacement + text.slice(end);
      setNativeInputValue(activeEl, next, start + replacement.length);
    } else {
      replaceInContentEditable(activeEl, start, end, replacement, finding.found);
    }

    if (popoverMode === 'card') closePopover();
    runRuleAuditNow();
  }

  function applyAllCertainToField() {
    if (!activeEl) return;
    const findings = getCombinedFindings().filter((f) => f.confidence === 'CERTAIN');
    if (findings.length === 0) return;

    const text = getFieldText(activeEl);
    if (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') {
      const { text: updated } = applyAllFixesLocal(text, findings);
      setNativeInputValue(activeEl, updated, updated.length);
    } else {
      // Apply right-to-left so earlier DOM offsets remain valid
      const sorted = [...findings].sort((a, b) => b.start - a.start);
      let lastStart = Infinity;
      for (const f of sorted) {
        if (f.end > lastStart) continue;
        const primary = getPrimarySuggestionLocal(f.suggestion);
        if (!primary || f.found === primary) continue;
        if (replaceInContentEditable(activeEl, f.start, f.end, primary, f.found)) {
          lastStart = f.start;
        }
      }
    }

    runRuleAuditNow();
  }

  // ---------------------------------------------------------------------------
  // Audit Execution (Deterministic + Optional Local Gemini Nano)
  // ---------------------------------------------------------------------------

  async function ensureEngineLoaded() {
    if (engineMod && shards && i18nMod && issueReportMod) return true;
    if (!isExtensionContextValid()) return false;
    try {
      if (!engineMod) {
        engineMod = await import(chrome.runtime.getURL('core/zh-audit-engine.js'));
      }
      if (!i18nMod) {
        i18nMod = await import(chrome.runtime.getURL('core/i18n.js'));
      }
      if (!issueReportMod) {
        issueReportMod = await import(chrome.runtime.getURL('core/issue-report.js'));
      }
      if (!shards) {
        const loader = await import(chrome.runtime.getURL('core/shards-loader.js'));
        shards = await loader.loadBundledShards();
      }
      return true;
    } catch {
      // Fallback: will ask background service worker via message passing
      return false;
    }
  }

  async function runRuleAuditNow() {
    if (teardownIfOrphaned()) return;
    if (!activeEl || !settings.enabled || isHostDisabled() || !document.contains(activeEl)) {
      hideAllUI();
      return;
    }
    const text = getFieldText(activeEl);
    currentText = text;
    if (!CJK_RE.test(text)) {
      ruleFindings = [];
      nanoFindings = [];
      hideAllUI();
      return;
    }

    if (!isRulesActive()) {
      ruleFindings = [];
      await ensureEngineLoaded();
    } else {
      const loaded = await ensureEngineLoaded();
      if (loaded && engineMod && shards) {
        ruleFindings = engineMod.auditText(text, settings, shards);
      } else if (isExtensionContextValid()) {
        try {
          const resp = await chrome.runtime.sendMessage({
            type: 'AUDIT_TEXT',
            text,
            options: settings
          });
          ruleFindings = resp?.ok && Array.isArray(resp.findings) ? resp.findings : [];
        } catch {
          ruleFindings = [];
        }
      } else {
        ruleFindings = [];
      }
    }

    // Clear stale Nano findings when text changes or Nano is disabled
    if (!isNanoActive() || text !== lastNanoCheckedText) {
      nanoFindings = [];
    }
    if (!isNanoActive()) {
      clearTimeout(nanoTimer);
      lastNanoStatusNote = '';
    }

    renderOverlay();

    if (
      isNanoActive() &&
      settings.nanoTriggerMode === 'auto' &&
      text.trim().length >= 4 &&
      text !== lastNanoCheckedText
    ) {
      clearTimeout(nanoTimer);
      nanoTimer = setTimeout(() => triggerNanoAudit(false), 950);
    }
  }

  async function triggerNanoAudit(force = false) {
    if (teardownIfOrphaned()) return;
    if (!activeEl || !settings.enabled || isHostDisabled()) return;
    if (!isNanoActive() && !force) return;

    const text = getFieldText(activeEl);
    if (!text || !CJK_RE.test(text) || text.trim().length < 4) return;

    const reqId = ++nanoRequestSeq;
    nanoRunning = true;
    lastNanoStatusNote = '✦ Running local Gemini Nano…';
    renderOverlay();

    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'NANO_AUDIT',
        text,
        force,
        options: {
          profile: settings.profile,
          register: settings.register,
          standard: settings.standard
        },
        existingFindings: ruleFindings
      });

      // Discard stale response if user kept typing
      if (reqId !== nanoRequestSeq || text !== getFieldText(activeEl)) return;

      if (resp?.ok && resp.status === 'ok') {
        nanoFindings = Array.isArray(resp.findings) ? resp.findings : [];
        lastNanoCheckedText = text;
        lastNanoStatusNote =
          nanoFindings.length > 0
            ? `✦ Gemini Nano found ${nanoFindings.length} suggestion(s)`
            : '✦ Gemini Nano: looks natural';
      } else if (resp?.status === 'aborted') {
        return;
      } else if (resp?.status && resp.status !== 'disabled') {
        nanoFindings = [];
        lastNanoStatusNote = resp.detail || `Gemini Nano: ${resp.status}`;
      }
    } catch (err) {
      if (reqId === nanoRequestSeq) {
        lastNanoStatusNote = err?.message || 'Local Gemini Nano unavailable';
      }
    } finally {
      if (reqId === nanoRequestSeq) {
        nanoRunning = false;
        renderOverlay();
      }
    }
  }

  function scheduleAudit() {
    if (isComposing) return;
    if (nanoRunning && isExtensionContextValid()) {
      nanoRequestSeq += 1;
      nanoRunning = false;
      chrome.runtime.sendMessage({ type: 'NANO_ABORT' }).catch(() => {});
    }
    clearTimeout(ruleTimer);
    ruleTimer = setTimeout(runRuleAuditNow, 150);
  }

  async function updateSettings(partial) {
    if (isExtensionContextValid()) {
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: partial });
        if (resp?.ok && resp.settings) {
          settings = resp.settings;
        } else {
          settings = { ...settings, ...partial };
        }
      } catch {
        settings = { ...settings, ...partial };
      }
    } else {
      settings = { ...settings, ...partial };
    }
    lastNanoCheckedText = '';
    dismissedIds.clear();
    runRuleAuditNow();
  }

  async function ignoreTerm(term) {
    if (isExtensionContextValid()) {
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'ADD_IGNORED_TERM', term });
        if (resp?.ok && resp.settings) {
          settings = resp.settings;
        }
      } catch {
        settings.ignoredTerms = [...new Set([...(settings.ignoredTerms || []), term])];
      }
    } else {
      settings.ignoredTerms = [...new Set([...(settings.ignoredTerms || []), term])];
    }
    if (popoverMode === 'card') closePopover();
    runRuleAuditNow();
  }

  // ---------------------------------------------------------------------------
  // Field Lifecycle & Global Event Hooks
  // ---------------------------------------------------------------------------

  function attachToField(el) {
    clearTimeout(blurHideTimer);
    if (activeEl === el) {
      runRuleAuditNow();
      return;
    }
    detachFromField();

    if (!el || !isFieldLargeEnough(el)) return;
    activeEl = el;
    dismissedIds.clear();
    lastNanoCheckedText = '';
    lastNanoStatusNote = '';

    activeEl.addEventListener('input', handleFieldInput);
    activeEl.addEventListener('keyup', handleFieldKeyUp);
    activeEl.addEventListener('scroll', handleFieldReposition, { passive: true });
    activeEl.addEventListener('compositionstart', handleCompStart);
    activeEl.addEventListener('compositionend', handleCompEnd);

    if (typeof ResizeObserver === 'function') {
      fieldResizeObserver = new ResizeObserver(() => handleFieldReposition());
      fieldResizeObserver.observe(activeEl);
    }

    if (activeEl.isContentEditable && typeof MutationObserver === 'function') {
      ceMutationObserver = new MutationObserver(() => {
        if (activeEl && getFieldText(activeEl) !== currentText) {
          scheduleAudit();
        }
      });
      ceMutationObserver.observe(activeEl, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    runRuleAuditNow();
  }

  function detachFromField() {
    clearTimeout(ruleTimer);
    clearTimeout(nanoTimer);
    clearTimeout(blurHideTimer);
    if (fieldResizeObserver) {
      fieldResizeObserver.disconnect();
      fieldResizeObserver = null;
    }
    if (ceMutationObserver) {
      ceMutationObserver.disconnect();
      ceMutationObserver = null;
    }
    if (activeEl) {
      activeEl.removeEventListener('input', handleFieldInput);
      activeEl.removeEventListener('keyup', handleFieldKeyUp);
      activeEl.removeEventListener('scroll', handleFieldReposition);
      activeEl.removeEventListener('compositionstart', handleCompStart);
      activeEl.removeEventListener('compositionend', handleCompEnd);
    }
    activeEl = null;
    mirrorGeometryCache = null;
    if (nanoRunning && isExtensionContextValid()) {
      nanoRequestSeq += 1;
      nanoRunning = false;
      chrome.runtime.sendMessage({ type: 'NANO_ABORT' }).catch(() => {});
    }
    ruleFindings = [];
    nanoFindings = [];
    currentText = '';
    hideAllUI();
  }

  function handleFieldInput() {
    scheduleAudit();
  }

  function handleFieldKeyUp(e) {
    // Detect programmatic field clear on Enter submit (e.g. chat composers)
    if (e.key === 'Enter' && activeEl && getFieldText(activeEl) !== currentText) {
      scheduleAudit();
    }
  }

  function handleCompStart() {
    isComposing = true;
  }

  function handleCompEnd() {
    isComposing = false;
    scheduleAudit();
  }

  let repositionRaf = null;
  function handleFieldReposition() {
    if (!activeEl) return;
    if (repositionRaf) cancelAnimationFrame(repositionRaf);
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = null;
      renderOverlay({ repositionOnly: true });
    });
  }

  document.addEventListener(
    'focusin',
    (e) => {
      if (teardownIfOrphaned()) return;
      if (!settings.enabled || isHostDisabled()) return;
      clearTimeout(blurHideTimer);
      const root = resolveEditableRoot(e.target);
      if (root) {
        attachToField(root);
      }
    },
    true
  );

  document.addEventListener(
    'focusout',
    () => {
      scheduleDetachIfBlurred();
    },
    true
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && popoverMode) {
        e.stopPropagation();
        closePopover();
      }
    },
    true
  );

  document.addEventListener(
    'mousedown',
    (e) => {
      if (shadowHost && (e.target === shadowHost || e.composedPath().includes(shadowHost))) {
        return;
      }
      if (popoverMode) {
        closePopover();
      }
    },
    true
  );

  window.addEventListener('scroll', handleFieldReposition, true);
  window.addEventListener('resize', handleFieldReposition, { passive: true });

  // Sync settings changes live from Popup / Side Panel
  if (isExtensionContextValid()) {
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes.correctorAiSettings?.newValue) {
        settings = changes.correctorAiSettings.newValue;
        lastNanoCheckedText = '';
        dismissedIds.clear();
        if (!settings.enabled || isHostDisabled()) {
          hideAllUI();
        } else if (activeEl) {
          runRuleAuditNow();
        }
      }
    });

    // Initial settings load
    (async () => {
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
        if (resp?.ok && resp.settings) {
          settings = resp.settings;
        }
        const focused = resolveEditableRoot(document.activeElement);
        if (focused && settings.enabled && !isHostDisabled()) {
          attachToField(focused);
        }
      } catch {
        // Ignore if background context is not ready yet
      }
    })();
  }
})();
