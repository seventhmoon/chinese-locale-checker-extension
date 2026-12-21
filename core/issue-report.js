/**
 * Corrector Ai — Prefilled GitHub Issue Report URL Builder.
 *
 * Constructs GitHub /issues/new URLs with prefilled title, labels, and markdown
 * body for reporting false positives, localization (l10n) mistakes, and bugs.
 *
 * Privacy-first: does NOT make any network requests. Only opens a GitHub form
 * in a new tab when the user explicitly clicks a Report button so they can
 * review, redact, or edit all prefilled text before submitting.
 */

export const GITHUB_REPO_URL = 'https://github.com/seventhmoon/chinese-locale-checker-extension';
export const GITHUB_NEW_ISSUE_URL = `${GITHUB_REPO_URL}/issues/new`;

const MAX_SNIPPET_CHARS = 120;
const MAX_EXCERPT_CHARS = 240;
const MAX_BODY_CHARS = 2200;

/**
 * Truncate a string cleanly without splitting UTF-16 surrogate pairs
 * (important for CJK Extension B Cantonese characters and emojis).
 */
export function clipSafeText(str, maxChars) {
  const s = String(str ?? '').trim();
  const cps = Array.from(s);
  if (cps.length <= maxChars) return s;
  return `${cps.slice(0, maxChars).join('')}…`;
}

/**
 * Extract a short surrounding window around a finding span to avoid copying
 * an entire private email/document into the GitHub issue body.
 */
export function extractContextSnippet(fullText, start, end, radius = 24) {
  const text = String(fullText || '');
  if (!text) return '';
  if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end < start || start > text.length) {
    return clipSafeText(text, MAX_SNIPPET_CHARS);
  }

  let lo = Math.max(0, start - radius);
  let hi = Math.min(text.length, end + radius);

  // Avoid splitting surrogate pairs at boundaries
  if (lo > 0) {
    const code = text.charCodeAt(lo);
    if (code >= 0xdc00 && code <= 0xdfff) lo -= 1;
  }
  if (hi < text.length) {
    const code = text.charCodeAt(hi - 1);
    if (code >= 0xd800 && code <= 0xdbff) hi += 1;
  }

  const prefix = lo > 0 ? '…' : '';
  const raw = text.slice(lo, hi).replace(/\r?\n/g, ' ');
  const clipped = clipSafeText(raw, MAX_SNIPPET_CHARS);
  const suffix = hi < text.length && !clipped.endsWith('…') ? '…' : '';
  return `${prefix}${clipped}${suffix}`;
}

function wrapCodeFence(str) {
  const safe = String(str ?? '').replace(/```/g, '`\u200b``');
  return ['```text', safe, '```'].join('\n');
}

export function getExtensionVersion() {
  try {
    return globalThis.chrome?.runtime?.getManifest?.()?.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function buildGithubIssueUrl({ title, body, labels = [] }) {
  const params = new URLSearchParams();
  if (title) params.set('title', clipSafeText(title, 120));
  if (labels.length > 0) params.set('labels', labels.join(','));
  if (body) params.set('body', clipSafeText(body, MAX_BODY_CHARS));
  return `${GITHUB_NEW_ISSUE_URL}?${params.toString()}`;
}

/**
 * Build a prefilled GitHub issue URL for reporting a false positive or rule mistake.
 */
export function buildFalsePositiveIssueUrl({
  finding = {},
  text = '',
  profile = '',
  standard = '',
  register = '',
  engineMode = '',
  version = getExtensionVersion()
} = {}) {
  const found = String(finding.found || '').trim();
  const suggestion = String(finding.suggestion || '').trim();
  const title = found
    ? `[False Positive] "${clipSafeText(found, 24)}" → "${clipSafeText(suggestion, 24)}" (${profile || 'unknown'})`
    : `[False Positive] Rule report (${profile || 'unknown'})`;

  const snippet = extractContextSnippet(text, finding.start, finding.end);
  const lines = [
    '### Issue Type',
    'False positive / incorrect suggestion',
    '',
    '### Finding Details',
    `- **Rule ID:** \`${finding.rule_id || 'unknown'}\``,
    `- **Category:** \`${finding.category || 'unknown'}\``,
    `- **Source:** \`${finding.source || 'rules'}\``,
    `- **Confidence:** \`${finding.confidence || 'unknown'}\``,
    `- **Flagged text:** \`${found || 'N/A'}\``,
    `- **Suggested replacement:** \`${suggestion || 'N/A'}\``,
    `- **Rationale shown:** ${finding.rationale || 'N/A'}`,
    '',
    '### Environment',
    `- **Profile:** \`${profile || 'unknown'}\``,
    `- **Standard:** \`${standard || 'unknown'}\``,
    `- **Register:** \`${register || 'auto'}\``,
    ...(engineMode ? [`- **Engine mode:** \`${engineMode}\``] : []),
    `- **Extension version:** \`${version}\``
  ];

  if (snippet) {
    lines.push(
      '',
      '### Context Snippet',
      '> Note: Please review and redact any personal or sensitive text before submitting.',
      wrapCodeFence(snippet)
    );
  }

  lines.push(
    '',
    '### Expected Behavior / Why is this a false positive?',
    '<!-- Describe why the original text is valid or what the suggestion should be. -->',
    ''
  );

  return buildGithubIssueUrl({
    title,
    body: lines.join('\n'),
    labels: ['false-positive']
  });
}

/**
 * Build a prefilled GitHub issue URL for reporting a localization (l10n) or glossary mistake.
 */
export function buildL10nMistakeIssueUrl({
  kind = 'localizer',
  profile = '',
  standard = '',
  sourceText = '',
  localizedText = '',
  carveouts = [],
  glossaryItem = null,
  version = getExtensionVersion()
} = {}) {
  if (kind === 'glossary' && glossaryItem) {
    const english = String(glossaryItem.english || '').trim();
    const title = `[L10n] Glossary: ${clipSafeText(english || 'term', 48)}`;
    const translationRows = Object.entries(glossaryItem.translations || {}).map(
      ([pid, val]) => `- **${pid}:** ${val}`
    );

    const lines = [
      '### Issue Type',
      'Localization / Glossary mistake',
      '',
      '### Glossary Entry',
      `- **English term:** ${english || 'N/A'}`,
      `- **Category:** \`${glossaryItem.category || 'unknown'}\``,
      `- **Standard:** \`${standard || 'official'}\``,
      ...translationRows
    ];

    if (glossaryItem.notes) {
      lines.push(`- **Notes:** ${glossaryItem.notes}`);
    }

    lines.push(
      '',
      '### Environment',
      `- **Extension version:** \`${version}\``,
      '',
      '### Suggested Correction & Reference',
      '<!-- Which locale(s) are incorrect, what should the term be, and any official reference/source? -->',
      ''
    );

    return buildGithubIssueUrl({
      title,
      body: lines.join('\n'),
      labels: ['l10n']
    });
  }

  const title = `[L10n] ${profile || 'Multi-locale'}: localization mistake`;
  const lines = [
    '### Issue Type',
    'Localization (l10n) mistake',
    '',
    '### Environment',
    `- **Target profile:** \`${profile || 'unknown'}\``,
    `- **Standard:** \`${standard || 'unknown'}\``,
    `- **Extension version:** \`${version}\``
  ];

  if (sourceText) {
    lines.push(
      '',
      '### Source Text (excerpt)',
      '> Note: Please review and redact any personal or sensitive text before submitting.',
      wrapCodeFence(clipSafeText(sourceText, MAX_EXCERPT_CHARS))
    );
  }

  if (localizedText) {
    lines.push(
      '',
      `### Localized Output (${profile || 'target'})`,
      wrapCodeFence(clipSafeText(localizedText, MAX_EXCERPT_CHARS))
    );
  }

  if (Array.isArray(carveouts) && carveouts.length > 0) {
    const summary = carveouts
      .slice(0, 8)
      .map((c) => `${c.span} (${c.type})`)
      .join(', ');
    lines.push('', `- **Protected carve-outs:** ${summary}`);
  }

  lines.push(
    '',
    '### Expected Localization / Reference',
    '<!-- What should the localized text be, and why? -->',
    ''
  );

  return buildGithubIssueUrl({
    title,
    body: lines.join('\n'),
    labels: ['l10n']
  });
}

/**
 * Build a prefilled GitHub issue URL for general issue reports (false positive, l10n mistake, or bug).
 */
export function buildGeneralIssueUrl({
  type = 'l10n',
  profile = '',
  standard = '',
  register = '',
  engineMode = '',
  uiLanguage = 'auto',
  version = getExtensionVersion()
} = {}) {
  const isBug = type === 'bug';
  const title = isBug ? '[Bug] ' : '[False Positive / L10n] ';
  const labels = isBug ? ['bug'] : ['l10n'];

  const lines = isBug
    ? [
        '### Description',
        '<!-- Describe the bug or feature request. -->',
        '',
        '### Steps to Reproduce',
        '1. ',
        '2. ',
        '',
        '### Environment',
        `- **Extension version:** \`${version}\``,
        `- **UI language:** \`${uiLanguage}\``,
        `- **Profile:** \`${profile || 'unknown'}\``,
        `- **Standard:** \`${standard || 'unknown'}\``,
        `- **Register:** \`${register || 'auto'}\``,
        ...(engineMode ? [`- **Engine mode:** \`${engineMode}\``] : [])
      ]
    : [
        '### Issue Type',
        '- [ ] False positive (valid text was flagged)',
        '- [ ] False negative (mistake was missed)',
        '- [ ] Localization / terminology mistake (l10n)',
        '',
        '### Sample Text',
        '> Note: Please avoid pasting personal or sensitive text.',
        '```text',
        '<!-- Paste the short Chinese/Cantonese phrase here -->',
        '```',
        '',
        '### Expected vs Actual Behavior',
        '- **Actual:** ',
        '- **Expected:** ',
        '- **Reference (optional):** ',
        '',
        '### Environment',
        `- **Extension version:** \`${version}\``,
        `- **UI language:** \`${uiLanguage}\``,
        `- **Profile:** \`${profile || 'unknown'}\``,
        `- **Standard:** \`${standard || 'unknown'}\``,
        `- **Register:** \`${register || 'auto'}\``,
        ...(engineMode ? [`- **Engine mode:** \`${engineMode}\``] : [])
      ];

  return buildGithubIssueUrl({
    title,
    body: lines.join('\n'),
    labels
  });
}

/**
 * Open a GitHub issue URL in a new browser tab.
 */
export function openIssueUrl(url) {
  if (!url) return;
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
      chrome.tabs.create({ url });
      return;
    }
  } catch {
    // Fallback to window.open
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
