import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GITHUB_NEW_ISSUE_URL,
  clipSafeText,
  extractContextSnippet,
  buildFalsePositiveIssueUrl,
  buildL10nMistakeIssueUrl,
  buildGeneralIssueUrl
} from '../core/issue-report.js';

test('clipSafeText truncates without splitting UTF-16 surrogate pairs (CJK Ext B & emoji)', () => {
  const extB = '𠝹𨋢😀測試文字';
  const clipped = clipSafeText(extB, 3);
  assert.equal(clipped, '𠝹𨋢😀…');
  // Verify no lone surrogate code units
  assert.equal(/[\uD800-\uDFFF]/.test(clipped.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);
});

test('extractContextSnippet isolates a small surrounding window rather than full document', () => {
  const longText = `${'甲'.repeat(60)}軟體${'乙'.repeat(60)}`;
  const start = longText.indexOf('軟體');
  const snippet = extractContextSnippet(longText, start, start + 2, 10);
  assert.ok(snippet.startsWith('…'), 'Should prefix ellipsis when trimmed at start');
  assert.ok(snippet.endsWith('…'), 'Should suffix ellipsis when trimmed at end');
  assert.ok(snippet.includes('軟體'), 'Should contain flagged token');
  assert.ok(snippet.length < 40, 'Should not leak full surrounding document');
});

test('buildFalsePositiveIssueUrl prefills GitHub title, label, finding metadata, and snippet', () => {
  const urlStr = buildFalsePositiveIssueUrl({
    finding: {
      rule_id: 'REGIONAL_LEXICON',
      category: 'regional_lexicon',
      source: 'rules',
      confidence: 'CERTAIN',
      found: '軟體',
      suggestion: '軟件',
      rationale: 'Hong Kong uses 軟件 instead of 軟體.',
      start: 4,
      end: 6
    },
    text: '請下載新軟體並安裝。',
    profile: 'zh-Hant-HK',
    standard: 'ui',
    register: 'formal_swc',
    version: '1.0.0'
  });

  assert.ok(urlStr.startsWith(`${GITHUB_NEW_ISSUE_URL}?`));
  const parsed = new URL(urlStr);
  assert.equal(parsed.searchParams.get('labels'), 'false-positive');
  assert.equal(parsed.searchParams.get('title'), '[False Positive] "軟體" → "軟件" (zh-Hant-HK)');

  const body = parsed.searchParams.get('body');
  assert.ok(body.includes('`REGIONAL_LEXICON`'));
  assert.ok(body.includes('`regional_lexicon`'));
  assert.ok(body.includes('`zh-Hant-HK`'));
  assert.ok(body.includes('`1.0.0`'));
  assert.ok(body.includes('請下載新軟體並安裝。'));
  assert.ok(body.includes('redact any personal or sensitive text'));
});

test('buildL10nMistakeIssueUrl prefills localizer and glossary GitHub issues', () => {
  const locUrl = buildL10nMistakeIssueUrl({
    kind: 'localizer',
    profile: 'zh-Hant-TW',
    standard: 'official',
    sourceText: '請閱讀我們的私隱政策。',
    localizedText: '請閱讀我們的隱私權政策。',
    carveouts: [{ span: '中環荷里活道', type: 'street' }],
    version: '1.0.0'
  });
  const locParsed = new URL(locUrl);
  assert.equal(locParsed.searchParams.get('labels'), 'l10n');
  assert.ok(locParsed.searchParams.get('title').includes('zh-Hant-TW'));
  const locBody = locParsed.searchParams.get('body');
  assert.ok(locBody.includes('請閱讀我們的私隱政策。'));
  assert.ok(locBody.includes('請閱讀我們的隱私權政策。'));
  assert.ok(locBody.includes('中環荷里活道'));

  const glossUrl = buildL10nMistakeIssueUrl({
    kind: 'glossary',
    standard: 'official',
    glossaryItem: {
      english: 'ASEAN',
      category: 'organization',
      translations: {
        'zh-Hant-HK': '東盟',
        'zh-Hant-TW': '東協',
        'zh-Hans-SG': '亚细安'
      },
      notes: 'Regional official names'
    },
    version: '1.0.0'
  });
  const glossParsed = new URL(glossUrl);
  assert.equal(glossParsed.searchParams.get('labels'), 'l10n');
  assert.equal(glossParsed.searchParams.get('title'), '[L10n] Glossary: ASEAN');
  const glossBody = glossParsed.searchParams.get('body');
  assert.ok(glossBody.includes('東協'));
  assert.ok(glossBody.includes('亚细安'));
});

test('buildGeneralIssueUrl supports both l10n/false-positive and bug templates', () => {
  const l10nUrl = buildGeneralIssueUrl({
    type: 'l10n',
    profile: 'yue-Hant-HK',
    standard: 'official',
    register: 'colloquial_yue',
    uiLanguage: 'zh-Hant-HK',
    version: '1.0.0'
  });
  const l10nParsed = new URL(l10nUrl);
  assert.equal(l10nParsed.searchParams.get('labels'), 'l10n');
  assert.ok(l10nParsed.searchParams.get('title').includes('False Positive'));
  assert.ok(l10nParsed.searchParams.get('body').includes('`yue-Hant-HK`'));

  const bugUrl = buildGeneralIssueUrl({
    type: 'bug',
    profile: 'zh-Hant-HK',
    standard: 'ui',
    version: '1.0.0'
  });
  const bugParsed = new URL(bugUrl);
  assert.equal(bugParsed.searchParams.get('labels'), 'bug');
  assert.equal(bugParsed.searchParams.get('title'), '[Bug]');
  assert.ok(bugParsed.searchParams.get('body').includes('Steps to Reproduce'));
});
