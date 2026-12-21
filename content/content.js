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
  let shards = null;
  let settings = {
    enabled: true,
    profile: 'zh-Hant-HK',
    register: 'auto',
    useGeminiNano: false,
    nanoTriggerMode: 'auto',
    showAdvisories: true,
    showInlineUnderlines: true,
    disabledCategories: [],
    disabledHosts: [],
    ignoredTerms: []
  };

  let activeEl = null;
  let isComposing = false;
  let ruleTimer = null;
  let nanoTimer = null;
  let nanoRunning = false;
  let nanoRequestSeq = 0;
  let currentText = '';
  let currentCeModel = null;
  let ruleFindings = [];
  let nanoFindings = [];
  let dismissedIds = new Set();
  let selectedFindingIds = new Set();
  const MAX_DISMISSED_IDS = 500;

  function rememberDismissedId(id) {
    if (!id) return;
    if (dismissedIds.size >= MAX_DISMISSED_IDS) {
      const oldest = dismissedIds.values().next().value;
      if (oldest !== undefined) dismissedIds.delete(oldest);
    }
    dismissedIds.add(id);
  }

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
    const host = (location.hostname || '').trim().toLowerCase();
    return Array.isArray(settings.disabledHosts) && settings.disabledHosts.includes(host);
  }

  const SENSITIVE_AUTOCOMPLETE_RE =
    /\b(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|cc-type|transaction-amount|webauthn)\b/i;
  const MAX_INLINE_TEXT_LENGTH = 30000;
  const MAX_INLINE_UNDERLINES = 250;

  function isSensitiveField(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const ac = el.getAttribute?.('autocomplete') || '';
    if (ac && SENSITIVE_AUTOCOMPLETE_RE.test(ac)) return true;
    if (
      el.hasAttribute?.('data-1p-ignore') ||
      el.hasAttribute?.('data-lpignore') ||
      el.hasAttribute?.('data-bwignore')
    ) {
      return true;
    }
    try {
      const sec = getComputedStyle(el).webkitTextSecurity;
      if (sec && sec !== 'none') return true;
    } catch {
      // ignore
    }
    return false;
  }

  function isIgnoredOrInsideOverlay(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
    if (shadowHost && (el === shadowHost || shadowHost.contains(el))) return true;
    if (el.closest?.('#corrector-ai-shadow-host')) return true;
    if (el.getAttribute?.('data-corrector-ai-ignore') === 'true') return true;
    if (el.getAttribute?.('aria-disabled') === 'true' || el.getAttribute?.('aria-readonly') === 'true') {
      return true;
    }
    return false;
  }

  function isEditableElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (isIgnoredOrInsideOverlay(el)) return false;
    if (isSensitiveField(el)) return false;

    const tag = el.tagName;
    if (tag === 'TEXTAREA') {
      return !el.disabled && !el.readOnly;
    }
    if (tag === 'INPUT') {
      const propType = typeof el.type === 'string' ? el.type.trim().toLowerCase() : '';
      const attrType = (el.getAttribute('type') || 'text').trim().toLowerCase();
      if (propType === 'password' || attrType === 'password') return false;
      const effectiveType = propType || attrType;
      return SUPPORTED_INPUT_TYPES.has(effectiveType) && !el.disabled && !el.readOnly;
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
      if (isIgnoredOrInsideOverlay(cur) || isSensitiveField(cur)) {
        return null;
      }
      if (cur.isContentEditable) {
        root = cur;
        if (
          cur.getAttribute('contenteditable') === 'true' ||
          cur.getAttribute('contenteditable') === '' ||
          cur.getAttribute('contenteditable') === 'plaintext-only' ||
          cur.getAttribute('role') === 'textbox'
        ) {
          if (!cur.parentElement?.isContentEditable) {
            return isEditableElement(cur) ? cur : null;
          }
        }
      } else if (root) {
        break;
      }
      cur = cur.parentElement;
    }
    return root && isEditableElement(root) ? root : null;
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
            return NodeFilter.FILTER_REJECT;
          }
          if (node.tagName === 'BR') return NodeFilter.FILTER_ACCEPT;
          return NodeFilter.FILTER_SKIP;
        }
        if (node.nodeValue && node.nodeValue.length > 0) {
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_SKIP;
      }
    });

    const blockCache = new Map();
    const isBlockElement = (el) => {
      let cached = blockCache.get(el);
      if (cached === undefined) {
        const display = getComputedStyle(el).display;
        cached = display === 'block' || display === 'list-item' || display === 'flex' || display === 'grid';
        blockCache.set(el, cached);
      }
      return cached;
    };

    let lastBlock = null;
    const findBlock = (node) => {
      let p = node.parentElement;
      while (p && p !== root) {
        if (isBlockElement(p)) {
          return p;
        }
        p = p.parentElement;
      }
      return root;
    };

    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'BR') {
        fullText += '\n';
        continue;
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

  function getFieldText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      currentCeModel = null;
      return el.value || '';
    }
    currentCeModel = extractContentEditableModel(el);
    return currentCeModel.text;
  }

  function getCombinedFindings() {
    const merged = [...ruleFindings, ...nanoFindings].filter((f) => !dismissedIds.has(f.id));
    merged.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return a.end - b.end;
    });
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM Overlay UI (Closed Mode — Inaccessible to Host Page Scripts)
  // ---------------------------------------------------------------------------

  function ensureShadowUI() {
    if (shadowHost && document.documentElement.contains(shadowHost)) return;

    shadowHost = document.createElement('div');
    shadowHost.id = 'corrector-ai-shadow-host';
    shadowHost.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483645;pointer-events:none;';
    shadowRoot = shadowHost.attachShadow({ mode: 'closed' });
    // Expose closed root reference strictly inside Chrome's ISOLATED content-script world (invisible to MAIN world)
    try {
      Object.defineProperty(window, '__CORRECTOR_AI_SHADOW_ROOT__', {
        value: shadowRoot,
        configurable: true,
        enumerable: false,
        writable: false
      });
    } catch {
      // ignore
    }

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
        max-height: 410px;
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
      .zh-btn-selected {
        background: #0f766e;
        border-color: #0f766e;
        color: #ffffff;
      }
      .zh-btn-selected:hover { background: #115e59; }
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
      .zh-issue-meta-left {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
      }
      .zh-issue-check {
        width: 14px;
        height: 14px;
        margin: 0;
        accent-color: #2563eb;
        cursor: pointer;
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
        gap: 8px;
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
      if (!e.isTrusted) return;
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

  function closePopover() {
    popoverMode = null;
    activeFindingId = null;
    if (popoverEl) {
      popoverEl.classList.remove('open');
      popoverEl.replaceChildren();
    }
  }

  function hideAllUI() {
    closePopover();
    if (underlineLayer) underlineLayer.replaceChildren();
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
    const mirror = ensureMirror();
    const cs = getComputedStyle(el);
    const elRect = el.getBoundingClientRect();
    const isSingleLine = el.tagName === 'INPUT';

    const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
    const borderTop = parseFloat(cs.borderTopWidth) || 0;
    const borderRight = parseFloat(cs.borderRightWidth) || 0;
    const borderBottom = parseFloat(cs.borderBottomWidth) || 0;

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

    // Account for vertical scrollbar width inside <textarea> so soft-wrap columns match 1:1
    const innerClientW = el.clientWidth > 0 ? el.clientWidth + borderLeft + borderRight : elRect.width;
    mirror.style.width = `${isSingleLine ? elRect.width : innerClientW}px`;
    mirror.style.height = isSingleLine ? `${elRect.height}px` : 'auto';
    mirror.style.display = isSingleLine ? 'flex' : 'block';
    mirror.style.alignItems = isSingleLine ? 'center' : 'stretch';
    mirror.style.whiteSpace = isSingleLine ? 'pre' : 'pre-wrap';
    mirror.style.wordWrap = isSingleLine ? 'normal' : 'break-word';

    // Build mirror DOM with <span> around each finding
    mirror.replaceChildren();
    const flowContainer = isSingleLine ? document.createElement('span') : mirror;
    if (isSingleLine) {
      flowContainer.style.whiteSpace = 'pre';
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
    const clipLeft = elRect.left + borderLeft;
    const clipTop = elRect.top + borderTop;
    const clipRight = elRect.right - borderRight;
    const clipBottom = elRect.bottom - borderBottom;

    const results = [];
    for (const f of findings) {
      const mark = spanMap.get(f.id);
      if (!mark) continue;
      const rects = mark.getClientRects();
      for (const r of rects) {
        const left = elRect.left + (r.left - mirrorRect.left) - el.scrollLeft;
        const top = elRect.top + (r.top - mirrorRect.top) - el.scrollTop;
        const right = left + r.width;
        const bottom = top + r.height;

        const cLeft = Math.max(left, clipLeft);
        const cRight = Math.min(right, clipRight);
        const cTop = Math.max(top, clipTop);
        const cBottom = Math.min(bottom, clipBottom);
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
    }
    return results;
  }

  function computeContentEditableRects(el, findings) {
    const model =
      currentCeModel && currentCeModel.segments.every((s) => el.contains(s.node))
        ? currentCeModel
        : (currentCeModel = extractContentEditableModel(el));
    const { segments } = model;
    const elRect = el.getBoundingClientRect();
    const results = [];

    const findPos = (offset) => {
      for (const seg of segments) {
        if (offset >= seg.start && offset <= seg.end) {
          return { node: seg.node, offset: offset - seg.start };
        }
      }
      return null;
    };

    for (const f of findings) {
      const startPos = findPos(f.start);
      const endPos = findPos(f.end);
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

  function renderOverlay() {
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

    // 1. Render floating status pill using pure DOM nodes
    pillBtn.style.display = 'inline-flex';
    const pillTop = Math.min(window.innerHeight - 30, Math.max(6, rect.bottom - 30));
    const pillLeft = Math.min(window.innerWidth - 96, Math.max(6, rect.right - 88));
    pillBtn.style.top = `${pillTop}px`;
    pillBtn.style.left = `${pillLeft}px`;

    const dotSpan = document.createElement('span');
    dotSpan.className = 'zh-pill-dot';

    if (nanoRunning) {
      pillBtn.className = 'zh-pill zh-pill-nano';
      const aiBadge = document.createElement('span');
      aiBadge.className = 'zh-pill-nano-badge';
      aiBadge.textContent = '✦ AI…';
      pillBtn.replaceChildren(dotSpan, aiBadge);
    } else if (certainCount > 0 || totalCount > 0) {
      pillBtn.className = certainCount > 0 ? 'zh-pill zh-pill-error' : 'zh-pill zh-pill-warn';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = '正';
      const countSpan = document.createElement('span');
      countSpan.className = 'zh-pill-count';
      countSpan.textContent = String(totalCount);
      pillBtn.replaceChildren(dotSpan, labelSpan, countSpan);
    } else {
      pillBtn.className = 'zh-pill zh-pill-clean';
      const cleanSpan = document.createElement('span');
      cleanSpan.textContent = '正 ✓';
      pillBtn.replaceChildren(dotSpan, cleanSpan);
    }

    // 2. Render inline underlines (capped at MAX_INLINE_UNDERLINES to prevent DOM DoS)
    underlineLayer.replaceChildren();
    if (settings.showInlineUnderlines && findings.length > 0) {
      const cappedFindings = findings.slice(0, MAX_INLINE_UNDERLINES);
      const boxes =
        activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT'
          ? computeInputRects(activeEl, currentText, cappedFindings)
          : computeContentEditableRects(activeEl, cappedFindings);

      for (const box of boxes) {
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
          if (!e.isTrusted) return;
          e.preventDefault();
          e.stopPropagation();
          openFindingCard(box.finding, box.anchorRect);
        });

        underlineLayer.appendChild(div);
      }
    }

    // Keep panel popover refreshed if open
    if (popoverMode === 'panel') {
      renderPanelPopoverContent();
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

  function getSuggestionOptionsLocal(suggestion) {
    if (engineMod?.getSuggestionOptions) {
      return engineMod.getSuggestionOptions(suggestion);
    }
    const raw = String(suggestion || '').trim();
    if (raw.includes('國家/地區') || raw.includes('国家/地区')) return [raw];
    const parts = raw.split('／').map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 ? parts : [raw];
  }

  function buildPopoverHeader(titleText, badgeText) {
    const header = document.createElement('div');
    header.className = 'zh-pop-header';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'zh-pop-title';
    titleSpan.appendChild(document.createTextNode(`${titleText} `));

    const badge = document.createElement('span');
    badge.className = 'zh-badge zh-badge-local';
    badge.textContent = badgeText;
    titleSpan.appendChild(badge);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'zh-close-btn';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      closePopover();
    });

    header.append(titleSpan, closeBtn);
    return header;
  }

  function buildIssueCardElement(finding, { selectable = false, onToggleSelect = null } = {}) {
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
        ? '✦ Gemini Nano'
        : finding.confidence === 'CERTAIN'
          ? 'Certain'
          : 'Advisory';

    const opts = getSuggestionOptionsLocal(finding.suggestion);
    const chipClass = finding.source === 'gemini-nano' ? 'zh-sug-chip zh-sug-chip-nano' : 'zh-sug-chip';

    const meta = document.createElement('div');
    meta.className = 'zh-issue-meta';
    const catSpan = document.createElement('span');
    catSpan.className = 'zh-issue-cat';
    catSpan.textContent = String(finding.category || '').replace(/_/g, ' ');
    const badgeSpan = document.createElement('span');
    badgeSpan.className = badgeClass;
    badgeSpan.textContent = badgeLabel;

    if (selectable) {
      const leftLabel = document.createElement('label');
      leftLabel.className = 'zh-issue-meta-left';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'zh-issue-check';
      cb.checked = selectedFindingIds.has(finding.id);
      cb.setAttribute('aria-label', `Select fix for ${finding.found}`);
      cb.addEventListener('change', (e) => {
        if (!e.isTrusted) return;
        if (cb.checked) selectedFindingIds.add(finding.id);
        else selectedFindingIds.delete(finding.id);
        if (typeof onToggleSelect === 'function') onToggleSelect();
      });
      leftLabel.append(cb, catSpan);
      meta.append(leftLabel, badgeSpan);
    } else {
      meta.append(catSpan, badgeSpan);
    }

    const diffRow = document.createElement('div');
    diffRow.className = 'zh-diff-row';
    const foundSpan = document.createElement('span');
    foundSpan.className = 'zh-found';
    foundSpan.textContent = finding.found;
    const arrowSpan = document.createElement('span');
    arrowSpan.className = 'zh-arrow';
    arrowSpan.textContent = '→';
    const slot = document.createElement('span');
    slot.className = 'zh-chips-slot';

    for (const opt of opts) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = chipClass;
      chip.textContent = opt;
      chip.title = `Replace "${finding.found}" with "${opt}"`;
      chip.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        applySingleFindingToField(finding, opt);
      });
      slot.appendChild(chip);
    }
    diffRow.append(foundSpan, arrowSpan, slot);

    const rationaleP = document.createElement('p');
    rationaleP.className = 'zh-rationale';
    rationaleP.textContent = finding.rationale;

    const actions = document.createElement('div');
    actions.className = 'zh-issue-actions';

    const ignoreBtn = document.createElement('button');
    ignoreBtn.type = 'button';
    ignoreBtn.className = 'zh-link-btn';
    ignoreBtn.dataset.action = 'ignore';
    ignoreBtn.textContent = `Ignore "${finding.found}"`;
    ignoreBtn.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      await ignoreTerm(finding.found);
    });

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'zh-link-btn';
    dismissBtn.dataset.action = 'dismiss';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      rememberDismissedId(finding.id);
      selectedFindingIds.delete(finding.id);
      if (popoverMode === 'card') closePopover();
      renderOverlay();
    });

    actions.append(ignoreBtn, dismissBtn);
    card.append(meta, diffRow, rationaleP, actions);
    return card;
  }

  function openFindingCard(finding, anchorRect) {
    popoverMode = 'card';
    activeFindingId = finding.id;

    const header = buildPopoverHeader('Corrector Ai', '100% Local');
    const body = document.createElement('div');
    body.className = 'zh-pop-body';
    body.appendChild(buildIssueCardElement(finding));

    popoverEl.replaceChildren(header, body);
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
    const prevBody = popoverEl?.querySelector('.zh-pop-body');
    const savedScrollTop = prevBody ? prevBody.scrollTop : 0;

    const findings = getCombinedFindings();
    const validIds = new Set(findings.map((f) => f.id));
    for (const id of selectedFindingIds) {
      if (!validIds.has(id)) selectedFindingIds.delete(id);
    }
    const certainFindings = findings.filter((f) => f.confidence === 'CERTAIN');

    const header = buildPopoverHeader('Corrector Ai 正字校對', 'Local');

    const toolbar = document.createElement('div');
    toolbar.className = 'zh-pop-toolbar';

    const profileSel = document.createElement('select');
    profileSel.className = 'zh-select';
    for (const [pid, label] of Object.entries(PROFILE_SHORT)) {
      const opt = document.createElement('option');
      opt.value = pid;
      opt.textContent = label;
      if (pid === settings.profile) opt.selected = true;
      profileSel.appendChild(opt);
    }
    profileSel.addEventListener('change', async () => {
      await updateSettings({ profile: profileSel.value });
    });

    toolbar.appendChild(profileSel);

    if (certainFindings.length > 0) {
      const fixAllBtn = document.createElement('button');
      fixAllBtn.type = 'button';
      fixAllBtn.className = 'zh-btn zh-btn-primary';
      fixAllBtn.textContent = `Fix All (${certainFindings.length})`;
      fixAllBtn.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        applyAllCertainToField();
      });
      toolbar.appendChild(fixAllBtn);
    }

    const fixSelectedBtn = document.createElement('button');
    fixSelectedBtn.type = 'button';
    fixSelectedBtn.className = 'zh-btn zh-btn-selected';
    const syncSelectedBtn = () => {
      const n = selectedFindingIds.size;
      fixSelectedBtn.hidden = n === 0;
      fixSelectedBtn.textContent = `Fix Selected (${n})`;
    };
    syncSelectedBtn();
    fixSelectedBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      applySelectedToField();
    });
    toolbar.appendChild(fixSelectedBtn);

    if (settings.useGeminiNano) {
      const nanoBtn = document.createElement('button');
      nanoBtn.type = 'button';
      nanoBtn.className = 'zh-btn zh-btn-nano';
      nanoBtn.disabled = nanoRunning;
      nanoBtn.textContent = nanoRunning ? '✦ Checking…' : '✦ Gemini Nano';
      nanoBtn.title = 'Run on-device Chrome Gemini Nano grammar & context check';
      nanoBtn.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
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
      const strong = document.createElement('strong');
      strong.textContent = '✓ No issues found';
      const span = document.createElement('span');
      span.textContent = `Checked against ${settings.profile}.`;
      empty.append(strong, span);
      body.appendChild(empty);
    } else {
      for (const f of findings) {
        body.appendChild(buildIssueCardElement(f, { selectable: true, onToggleSelect: syncSelectedBtn }));
      }
    }

    const note = document.createElement('div');
    note.className = 'zh-note';
    const noteSpan = document.createElement('span');
    noteSpan.textContent =
      lastNanoStatusNote ||
      (settings.useGeminiNano ? '✦ Local Gemini Nano enabled' : 'Deterministic rules • Zero cloud egress');
    note.appendChild(noteSpan);

    popoverEl.replaceChildren(header, toolbar, body, note);
    if (savedScrollTop > 0) {
      body.scrollTop = savedScrollTop;
    }
  }

  // ---------------------------------------------------------------------------
  // Text Replacement (React / Vue / ContentEditable Safe)
  // ---------------------------------------------------------------------------

  function setNativeInputValue(el, newValue, nextCursor) {
    const savedScrollTop = el.scrollTop;
    const savedScrollLeft = el.scrollLeft;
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
    el.scrollTop = savedScrollTop;
    el.scrollLeft = savedScrollLeft;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function replaceInContentEditable(el, start, end, replacement) {
    const { segments } = extractContentEditableModel(el);
    const findPos = (offset) => {
      for (const seg of segments) {
        if (offset >= seg.start && offset <= seg.end) {
          return { node: seg.node, offset: offset - seg.start };
        }
      }
      return null;
    };

    const startPos = findPos(start);
    const endPos = findPos(end);
    if (!startPos || !endPos) return false;

    const range = document.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);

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

  function adjustNanoAfterEditLocal(start, end, replacement, nextText) {
    if (nanoFindings.length === 0) return;
    if (engineMod?.adjustFindingsAfterEdit) {
      nanoFindings = engineMod.adjustFindingsAfterEdit(nanoFindings, start, end, replacement, nextText);
    } else {
      const delta = String(replacement || '').length - (end - start);
      nanoFindings = nanoFindings
        .filter((f) => !(f.end > start && f.start < end))
        .map((f) => {
          const ns = f.start >= end ? f.start + delta : f.start;
          const ne = f.start >= end ? f.end + delta : f.end;
          return { ...f, start: ns, end: ne };
        })
        .filter((f) => nextText.slice(f.start, f.end) === f.found);
    }
    if (lastNanoCheckedText) {
      lastNanoCheckedText = nextText;
    }
  }

  function applyAllFixesLocal(text, findings, certainOnly = true) {
    if (certainOnly && engineMod?.applyAllFixes) {
      return engineMod.applyAllFixes(text, findings, { certainOnly: true });
    }
    if (!certainOnly && engineMod?.applySelectedFixes) {
      return engineMod.applySelectedFixes(text, findings);
    }
    const eligible = findings
      .filter((f) => (!certainOnly || f.confidence === 'CERTAIN') && f.suggestion && f.found !== f.suggestion)
      .sort((a, b) => b.start - a.start);
    let updated = text;
    let lastStart = Infinity;
    let appliedCount = 0;
    const appliedEdits = [];
    for (const f of eligible) {
      if (f.end > lastStart) continue;
      if (updated.slice(f.start, f.end) !== f.found) continue;
      const rep = getPrimarySuggestionLocal(f.suggestion);
      updated = updated.slice(0, f.start) + rep + updated.slice(f.end);
      lastStart = f.start;
      appliedCount += 1;
      appliedEdits.push({ start: f.start, end: f.end, replacement: rep });
    }
    return { text: updated, appliedCount, appliedEdits };
  }

  function applySingleFindingToField(finding, chosenReplacement) {
    if (!activeEl) return;
    const replacement = chosenReplacement ?? getPrimarySuggestionLocal(finding.suggestion);
    const text = getFieldText(activeEl);

    // Resolve current span in case text shifted slightly
    let start = finding.start;
    let end = finding.end;
    if (text.slice(start, end) !== finding.found) {
      const idx = text.indexOf(finding.found, Math.max(0, start - 16));
      if (idx === -1) return;
      start = idx;
      end = idx + finding.found.length;
    }

    const nextText = text.slice(0, start) + replacement + text.slice(end);
    selectedFindingIds.delete(finding.id);

    if (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') {
      setNativeInputValue(activeEl, nextText, start + replacement.length);
    } else {
      replaceInContentEditable(activeEl, start, end, replacement);
    }

    // Shift remaining Gemini Nano findings instead of discarding them & restarting from scratch
    adjustNanoAfterEditLocal(start, end, replacement, getFieldText(activeEl));

    if (popoverMode === 'card') closePopover();
    runRuleAuditNow();
  }

  function applyFindingBatchToField(findingsBatch) {
    if (!activeEl || !Array.isArray(findingsBatch) || findingsBatch.length === 0) return;

    const text = getFieldText(activeEl);
    if (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') {
      let workingText = text;
      const { text: updated, appliedEdits } = applyAllFixesLocal(text, findingsBatch, false);
      setNativeInputValue(activeEl, updated, updated.length);
      if (Array.isArray(appliedEdits)) {
        for (const edit of appliedEdits) {
          const afterStep = workingText.slice(0, edit.start) + edit.replacement + workingText.slice(edit.end);
          adjustNanoAfterEditLocal(edit.start, edit.end, edit.replacement, afterStep);
          workingText = afterStep;
        }
      }
    } else {
      // Apply right-to-left so earlier DOM offsets remain valid
      const sorted = [...findingsBatch].sort((a, b) => b.start - a.start);
      let lastStart = Infinity;
      let workingText = text;
      for (const f of sorted) {
        if (f.end > lastStart) continue;
        const primary = getPrimarySuggestionLocal(f.suggestion);
        replaceInContentEditable(activeEl, f.start, f.end, primary);
        const afterStep = workingText.slice(0, f.start) + primary + workingText.slice(f.end);
        adjustNanoAfterEditLocal(f.start, f.end, primary, afterStep);
        workingText = afterStep;
        lastStart = f.start;
      }
    }

    selectedFindingIds.clear();
    runRuleAuditNow();
  }

  function applySelectedToField() {
    const chosen = getCombinedFindings().filter((f) => selectedFindingIds.has(f.id));
    applyFindingBatchToField(chosen);
  }

  function applyAllCertainToField() {
    const findings = getCombinedFindings().filter((f) => f.confidence === 'CERTAIN');
    applyFindingBatchToField(findings);
  }

  // ---------------------------------------------------------------------------
  // Audit Execution (Deterministic + Optional Local Gemini Nano)
  // ---------------------------------------------------------------------------

  async function ensureEngineLoaded() {
    if (engineMod && shards) return true;
    if (!isExtensionContextValid()) return false;
    try {
      if (!engineMod) {
        engineMod = await import(chrome.runtime.getURL('core/zh-audit-engine.js'));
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
    const rawText = getFieldText(activeEl);
    const text = rawText.length > MAX_INLINE_TEXT_LENGTH ? rawText.slice(0, MAX_INLINE_TEXT_LENGTH) : rawText;
    currentText = text;
    if (!CJK_RE.test(text)) {
      ruleFindings = [];
      nanoFindings = [];
      hideAllUI();
      return;
    }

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

    // Clear stale Nano findings when text changes
    if (text !== lastNanoCheckedText) {
      nanoFindings = [];
    }

    renderOverlay();

    if (
      settings.useGeminiNano &&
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
    if (!settings.useGeminiNano && !force) return;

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
          standard: 'official'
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
      } else if (resp?.status && resp.status !== 'disabled' && resp.status !== 'aborted') {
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
    selectedFindingIds.clear();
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
    currentCeModel = null;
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
      renderOverlay();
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
    chrome.runtime
      .sendMessage({ type: 'GET_SETTINGS' })
      .then((resp) => {
        if (resp?.ok && resp.settings) {
          settings = resp.settings;
        }
        const focused = resolveEditableRoot(document.activeElement);
        if (focused && settings.enabled && !isHostDisabled()) {
          attachToField(focused);
        }
      })
      .catch(() => {});
  }
})();
