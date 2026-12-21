import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkNanoAvailability,
  clipSafeUtf16,
  buildAuditSystemPrompt,
  parseNanoIssuesResponse,
  validateNanoFindings,
  GeminiNanoManager
} from '../core/nano-client.js';
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  resolveEngineMode,
  usesRulesEngine,
  usesNanoEngine
} from '../core/settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');

function loadShards() {
  const load = (name) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'));
  return {
    profiles_and_code: load('profiles_and_code.json'),
    orthography: load('orthography_and_glyphs.json'),
    cantonese: load('cantonese.json'),
    lexicon: load('regional_lexicon.json'),
    official: load('official_translations.json')
  };
}

const shards = loadShards();

test('checkNanoAvailability handles absent, modern LanguageModel, and legacy ai.languageModel APIs', async () => {
  const none = await checkNanoAvailability({});
  assert.equal(none.status, 'unavailable');
  assert.equal(none.api, 'none');

  const modernReady = await checkNanoAvailability({
    LanguageModel: { availability: async () => 'available' }
  });
  assert.equal(modernReady.status, 'available');
  assert.equal(modernReady.api, 'LanguageModel');

  const modernDownloadable = await checkNanoAvailability({
    LanguageModel: { availability: async () => 'downloadable' }
  });
  assert.equal(modernDownloadable.status, 'downloadable');

  const legacyReadily = await checkNanoAvailability({
    ai: { languageModel: { capabilities: async () => ({ available: 'readily' }) } }
  });
  assert.equal(legacyReadily.status, 'available');
  assert.equal(legacyReadily.api, 'ai.languageModel');
});

test('parseNanoIssuesResponse handles raw JSON, fenced code blocks, and malformed output', () => {
  const raw = '{"issues":[{"found":"再這裏","suggestion":"在這裏","category":"typo","rationale":"Use locative 在"}]}';
  assert.equal(parseNanoIssuesResponse(raw).length, 1);

  const fenced = '```json\n{"issues":[{"found":"做的很好","suggestion":"做得很好","category":"grammar","rationale":"Complement uses 得"}]}\n```';
  assert.equal(parseNanoIssuesResponse(fenced).length, 1);

  assert.deepEqual(parseNanoIssuesResponse('not valid json'), []);
});

test('validateNanoFindings blocks hallucinations, deterministic overlaps, carve-outs, and ignored terms', () => {
  const text = '我們在荷里活道品嚐冰糖燉雪梨，真的做的很好，請使用軟體。';
  const existingRuleFindings = [
    { start: text.indexOf('軟體'), end: text.indexOf('軟體') + 2, found: '軟體' }
  ];

  const rawIssues = [
    // Valid contextual grammar fix
    { found: '做的很好', suggestion: '做得很好', category: 'grammar', rationale: 'Complement takes 得' },
    // Hallucination not in text
    { found: '不存在的詞', suggestion: '改寫', category: 'typo', rationale: 'hallucinated' },
    // Overlaps deterministic rule finding -> must be dropped
    { found: '軟體', suggestion: '軟件', category: 'word_choice', rationale: 'duplicate' },
    // Protected carve-out -> must be dropped
    { found: '荷里活道', suggestion: '好萊塢道', category: 'word_choice', rationale: 'bad rewrite' },
    // Culinary homograph carve-out -> must be dropped
    { found: '冰糖燉雪梨', suggestion: '冰糖燉悉尼', category: 'word_choice', rationale: 'bad rewrite' },
    // No-op -> must be dropped
    { found: '真的', suggestion: '真的', category: 'grammar', rationale: 'noop' }
  ];

  const valid = validateNanoFindings(
    rawIssues,
    text,
    { profile: 'zh-Hant-HK', register: 'formal_swc', standard: 'ui' },
    existingRuleFindings,
    shards
  );

  assert.equal(valid.length, 1);
  assert.equal(valid[0].found, '做的很好');
  assert.equal(valid[0].suggestion, '做得很好');
  assert.equal(valid[0].source, 'gemini-nano');
  assert.equal(text.slice(valid[0].start, valid[0].end), '做的很好');
});

test('GeminiNanoManager executes end-to-end local audit and polish with mocked LanguageModel', async () => {
  let destroyedCount = 0;
  const mockGlobal = {
    LanguageModel: {
      availability: async () => 'available',
      params: async () => ({ defaultTopK: 3, maxTopK: 64, defaultTemperature: 1, maxTemperature: 2 }),
      create: async () => ({
        clone: async () => ({
          prompt: async () =>
            JSON.stringify({
              issues: [
                {
                  found: '再辦公室',
                  suggestion: '在辦公室',
                  category: 'typo',
                  rationale: 'Locative preposition requires 在, not 再.'
                }
              ]
            }),
          destroy: () => {
            destroyedCount += 1;
          }
        }),
        prompt: async () => '我今天在辦公室工作。',
        destroy: () => {
          destroyedCount += 1;
        }
      })
    }
  };

  const manager = new GeminiNanoManager(mockGlobal);
  const res = await manager.auditText(
    '我今天再辦公室工作。',
    { profile: 'zh-Hant-HK', register: 'formal_swc', standard: 'ui' },
    [],
    shards
  );

  assert.equal(res.status, 'ok');
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].found, '再辦公室');
  assert.equal(res.findings[0].suggestion, '在辦公室');
  assert.ok(destroyedCount >= 1);

  const polished = await manager.polishText(
    '我今天再辦公室工作。',
    { profile: 'zh-Hant-HK', register: 'formal_swc', standard: 'ui' },
    shards
  );
  assert.equal(polished.status, 'ok');
  assert.equal(polished.text, '我今天在辦公室工作。');

  manager.destroy();
});

test('validateNanoFindings blocks AI edits inside placeholders, URLs, and inline code spans', () => {
  const text = '請打開 `軟體設定` 並瀏覽 https://example.com/軟體 查看 {user_name} 的檔案。';
  const rawIssues = [
    { found: '軟體設定', suggestion: '軟件設定', category: 'word_choice', rationale: 'inside code' },
    { found: '軟體', suggestion: '軟件', category: 'word_choice', rationale: 'inside URL' },
    { found: 'user_name', suggestion: 'username', category: 'typo', rationale: 'inside placeholder' }
  ];
  const valid = validateNanoFindings(
    rawIssues,
    text,
    { profile: 'zh-Hant-HK', register: 'formal_swc', standard: 'ui' },
    [],
    shards
  );
  assert.equal(valid.length, 0);
});

test('GeminiNanoManager destroys single-use sessions when clone() is unavailable to prevent context overflow', async () => {
  let createdCount = 0;
  let destroyedCount = 0;
  const mockNoClone = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => {
        createdCount += 1;
        return {
          prompt: async () => '{"issues":[]}',
          destroy: () => {
            destroyedCount += 1;
          }
        };
      }
    }
  };
  const mgr = new GeminiNanoManager(mockNoClone);
  await mgr.auditText('測試第一句中文內容', { profile: 'zh-Hant-HK', register: 'formal_swc', standard: 'ui' }, [], shards);
  await mgr.auditText('測試第二句中文內容', { profile: 'zh-Hant-HK', register: 'formal_swc', standard: 'ui' }, [], shards);
  assert.equal(createdCount, 2);
  assert.equal(destroyedCount, 2);
});

test('clipSafeUtf16 never leaves an unpaired high surrogate when truncating supplementary CJK', () => {
  // '𠝹' is U+20779 (2 UTF-16 code units: 0xD841, 0xDF79)
  const prefix = '中'.repeat(9); // length 9
  const withSurrogateAtBoundary = `${prefix}𠝹後文`; // index 9 is high surrogate 0xD841, index 10 is 0xDF79
  const clipped = clipSafeUtf16(withSurrogateAtBoundary, 10);
  assert.equal(clipped, prefix);
  assert.equal(/[\uD800-\uDBFF]$/.test(clipped), false);
});

test('GeminiNanoManager resolves register="auto" for yue-Hant-HK, polishes >1500 chars without truncation, and serializes concurrent session creation', async () => {
  const capturedSystemPrompts = [];
  let activeBaseSessions = 0;
  let maxConcurrentBaseSessions = 0;

  const mockGlobal = {
    LanguageModel: {
      availability: async () => 'available',
      create: async (opts) => {
        const sys = opts?.initialPrompts?.[0]?.content || '';
        capturedSystemPrompts.push(sys);
        activeBaseSessions += 1;
        maxConcurrentBaseSessions = Math.max(maxConcurrentBaseSessions, activeBaseSessions);
        await new Promise((r) => setTimeout(r, 15));
        return {
          clone: async () => ({
            prompt: async () => '{"issues":[]}',
            destroy: () => {}
          }),
          prompt: async (input) => input.replaceAll('軟件', '軟體'),
          destroy: () => {
            activeBaseSessions -= 1;
          }
        };
      }
    }
  };

  const mgr = new GeminiNanoManager(mockGlobal);

  // 1. Concurrent auditText calls with register: 'auto' on yue-Hant-HK
  await Promise.all([
    mgr.auditText('我今日返工好開心，唔該晒你！', { profile: 'yue-Hant-HK', register: 'auto', standard: 'ui' }, [], shards),
    mgr.auditText('聽日一齊去食飯好唔好呀？', { profile: 'yue-Hant-HK', register: 'auto', standard: 'ui' }, [], shards)
  ]);

  assert.ok(
    capturedSystemPrompts[0].includes('Written Cantonese (粵文 / colloquial_yue)'),
    `Expected colloquial_yue prompt for yue-Hant-HK with register=auto, got: ${capturedSystemPrompts[0]}`
  );
  assert.equal(activeBaseSessions, 1, 'Concurrent calls with same key must not leak base sessions');

  // 2. Multi-chunk polishText > 1500 UTF-16 units must preserve full document length
  const longDoc = Array.from({ length: 120 }, (_, i) => `第${i + 1}段：請更新系統軟件以提升效能。`).join('\n');
  assert.ok(longDoc.length > 2000);
  const polished = await mgr.polishText(
    longDoc,
    { profile: 'zh-Hant-TW', register: 'auto', standard: 'ui' },
    shards
  );
  assert.equal(polished.status, 'ok');
  assert.ok(polished.text.includes('第1段：請更新系統軟體'));
  assert.ok(polished.text.includes('第120段：請更新系統軟體'), 'Last paragraph past 1500 chars must not be truncated');

  mgr.destroy();
  assert.equal(activeBaseSessions, 0);
});

test('settings engineMode defaults to nano_only and preserves backward compatibility with legacy useGeminiNano', () => {
  assert.equal(DEFAULT_SETTINGS.engineMode, 'nano_only');
  assert.equal(DEFAULT_SETTINGS.useGeminiNano, true);

  const fresh = mergeSettings({});
  assert.equal(fresh.engineMode, 'nano_only');
  assert.equal(fresh.useGeminiNano, true);
  assert.equal(usesRulesEngine(fresh), false);
  assert.equal(usesNanoEngine(fresh), true);

  const hybrid = mergeSettings({ engineMode: 'hybrid' });
  assert.equal(hybrid.engineMode, 'hybrid');
  assert.equal(hybrid.useGeminiNano, true);
  assert.equal(usesRulesEngine(hybrid), true);
  assert.equal(usesNanoEngine(hybrid), true);

  const rulesOnly = mergeSettings({ engineMode: 'rules' });
  assert.equal(rulesOnly.engineMode, 'rules');
  assert.equal(rulesOnly.useGeminiNano, false);
  assert.equal(usesRulesEngine(rulesOnly), true);
  assert.equal(usesNanoEngine(rulesOnly), false);

  // Legacy stored boolean without engineMode
  assert.equal(resolveEngineMode({ useGeminiNano: false }), 'rules');
  assert.equal(resolveEngineMode({ useGeminiNano: true }), 'hybrid');
});

test('GeminiNanoManager audits multi-chunk >1500 char docs, rejects ambiguous 1-char matches, localizes rationale, and handles AbortSignal', async () => {
  // 1. Ambiguous 1-char match ('在' appears twice) must be rejected, while unique phrase ('不在遲到') is mapped accurately
  const ambigText = '他在家裡工作，他保證不在遲到了。公証行已完成檢驗。';
  const validated = validateNanoFindings(
    [
      { found: '在', suggestion: '再', category: 'typo', rationale: 'ambiguous 1-char' },
      { found: '不在遲到', suggestion: '不再遲到', category: 'typo', rationale: 'unambiguous phrase' },
      { found: '公証行', suggestion: '公證行', category: 'typo', rationale: 'protected kanji carveout' },
      { found: '家裡', suggestion: '家裏', category: 'word_choice', rationale: 'disabled category' }
    ],
    ambigText,
    {
      profile: 'zh-Hant-HK',
      register: 'formal_swc',
      standard: 'ui',
      disabledCategories: ['nano_word_choice']
    },
    [],
    shards
  );
  assert.equal(validated.length, 1);
  assert.equal(validated[0].found, '不在遲到');
  assert.equal(validated[0].start, ambigText.indexOf('不在遲到'));

  // 2. Rationale language adapts to uiLanguage
  assert.ok(buildAuditSystemPrompt({ profile: 'zh-Hant-HK', uiLanguage: 'zh-Hant-HK' }).includes('Traditional Chinese'));
  assert.ok(buildAuditSystemPrompt({ profile: 'zh-Hans-CN', uiLanguage: 'zh-Hans' }).includes('Simplified Chinese'));
  assert.ok(buildAuditSystemPrompt({ profile: 'zh-Hant-HK', uiLanguage: 'en' }).includes('in English'));

  // 3. Multi-chunk auditText (>1500 chars) maps chunk-2 offsets & line numbers back to global text
  const chunk1 = `${'這是第一段完全正常的中文內容，沒有任何語法錯誤。'.repeat(58)}\n`; // ~1393 chars ending at newline
  const chunk2 = `${'這是第二段正常敘述，確保總長度超過一千六百字。'.repeat(12)}我們不能在拖延進度了。`;
  const fullDoc = chunk1 + chunk2;
  assert.ok(fullDoc.length > 1650);

  const mockMultiChunk = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        clone: async () => ({
          prompt: async (p) =>
            p.includes('在拖延')
              ? JSON.stringify({
                  issues: [{ found: '在拖延', suggestion: '再拖延', category: 'typo', rationale: '應用「再」' }]
                })
              : '{"issues":[]}',
          destroy: () => {}
        }),
        destroy: () => {}
      })
    }
  };

  const mgr = new GeminiNanoManager(mockMultiChunk);
  const multiRes = await mgr.auditText(fullDoc, { profile: 'zh-Hant-HK', standard: 'ui', uiLanguage: 'zh-Hant-HK' }, [], shards);
  assert.equal(multiRes.status, 'ok');
  assert.equal(multiRes.findings.length, 1);
  const hit = multiRes.findings[0];
  assert.equal(fullDoc.slice(hit.start, hit.end), '在拖延');
  assert.equal(hit.line, 2);

  // 4. Pre-aborted AbortController returns status: 'aborted' cleanly without throwing
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await mgr.auditText(fullDoc, { profile: 'zh-Hant-HK', standard: 'ui' }, [], shards, ac.signal);
  assert.equal(abortedRes.status, 'aborted');
  assert.deepEqual(abortedRes.findings, []);
  mgr.destroy();
});

