import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  auditText,
  localizeText,
  lookupTerms,
  applyFix,
  applyAllFixes,
  resolveProfile,
  getPrimarySuggestion,
  getSuggestionOptions
} from '../core/zh-audit-engine.js';
import { STRINGS, resolveUiLanguage, getHtmlLangTag } from '../core/i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');

function loadShardsFromDisk() {
  const load = (name) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'));
  return {
    profiles_and_code: load('profiles_and_code.json'),
    orthography: load('orthography_and_glyphs.json'),
    cantonese: load('cantonese.json'),
    lexicon: load('regional_lexicon.json'),
    official: load('official_translations.json')
  };
}

const shards = loadShardsFromDisk();

test('resolveProfile resolves canonical profiles and legacy aliases', () => {
  assert.equal(resolveProfile('zh-Hant-HK', shards), 'zh-Hant-HK');
  assert.equal(resolveProfile('zh_hk', shards), 'zh-Hant-HK');
  assert.equal(resolveProfile('yue', shards), 'yue-Hant-HK');
  assert.equal(resolveProfile('zh-TW', shards), 'zh-Hant-TW');
  assert.equal(resolveProfile('zh-CN', shards), 'zh-Hans-CN');
  assert.equal(resolveProfile('zh_sg', shards), 'zh-Hans-SG');
  assert.equal(resolveProfile('zh_my', shards), 'zh-Hans-MY');
});

test('Cantonese defaults to Official LSHK 正字 standard while retaining low-level UI option', () => {
  const sample = '歡迎俾啲意見我哋，唔該哂！載入中……';

  // Default (official): 俾 -> 畀 and 哂 -> 晒 flagged as CERTAIN; …… accepted
  const defaultFindings = auditText(sample, { profile: 'yue-Hant-HK' }, shards);
  const offMap = Object.fromEntries(
    defaultFindings.filter((f) => f.confidence === 'CERTAIN').map((f) => [f.found, f.suggestion])
  );
  assert.equal(offMap['俾'], '畀');
  assert.equal(offMap['哂'], '晒');
  assert.equal(offMap['……'], undefined);

  // Explicit low-level UI mode remains supported for engine callers
  const uiFindings = auditText(sample, { profile: 'yue-Hant-HK', standard: 'ui' }, shards);
  const uiCertainIds = new Set(uiFindings.filter((f) => f.confidence === 'CERTAIN').map((f) => f.rule_id));
  assert.deepEqual(uiCertainIds, new Set(['ELLIPSIS_STYLE_UI']));
});

test('HK official mode flags core EDB forms as CERTAIN while softening archaic textbook glyphs (群/衛/麵) to advisories', () => {
  const sample = '請在系統帳戶群組完成身份驗證，注意個人衛生及購買麵包，並檢查這裡的溫度與書檯，載入中…';

  const findings = auditText(sample, { profile: 'zh-Hant-HK' }, shards);
  const certainMap = Object.fromEntries(
    findings.filter((f) => f.confidence === 'CERTAIN').map((f) => [f.found, f.suggestion])
  );
  const advisoryMap = Object.fromEntries(
    findings.filter((f) => f.confidence === 'CONTEXT_DEPENDENT').map((f) => [f.found, f.suggestion])
  );

  // Core HK EDB word forms & regional HK vs TW glyphs remain CERTAIN
  assert.equal(certainMap['帳戶'], '賬戶');
  assert.equal(certainMap['身份'], '身分');
  assert.equal(certainMap['裡'], '裏');
  assert.equal(certainMap['溫'], '温');
  assert.equal(certainMap['檯'], '枱');
  assert.equal(certainMap['…'], '……');

  // Archaic textbook-only HK EDB glyph variants are gentle advisories, NOT certain errors
  assert.equal(certainMap['群'], undefined);
  assert.equal(certainMap['衛'], undefined);
  assert.equal(certainMap['麵'], undefined);
  assert.equal(advisoryMap['群'], '羣');
  assert.equal(advisoryMap['衛'], '衞');
  assert.equal(advisoryMap['麵'], '麪');

  // Fix All (certainOnly: true) fixes all certain errors while preserving everyday 群組 / 衛生 / 麵包
  const { text: fixed } = applyAllFixes(sample, findings, { certainOnly: true });
  assert.equal(
    fixed,
    '請在系統賬戶群組完成身分驗證，注意個人衛生及購買麵包，並檢查這裏的温度與書枱，載入中……'
  );
});

test('HK statutory Hong Kong Identity Card carve-out preserved', () => {
  const sample = '請出示香港身份證以核實身分。';
  const findings = auditText(sample, { profile: 'zh-Hant-HK' }, shards);
  assert.equal(findings.filter((f) => f.confidence === 'CERTAIN').length, 0);
});

test('Japanese Kanji bleed detection and carve-out preservation', () => {
  const dirty = '請確認注文確認及税込価格，點擊読込並檢查数値與黒色歩數。';
  const findings = auditText(dirty, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  const map = Object.fromEntries(findings.map((f) => [f.found, f.suggestion]));
  assert.equal(map['注文確認'], '訂單確認');
  assert.equal(map['税込'], '含稅');
  assert.equal(map['読込'], '載入');
  assert.equal(map['値'], '值');
  assert.equal(map['黒'], '黑');
  assert.equal(map['歩'], '步');

  const clean = '芸芸眾生在公証行按「変換/無変換」鍵，前往[秋葉原ラジオ会館]辦理退税與喜悦分享。';
  const cleanFindings = auditText(clean, { profile: 'zh-Hant-HK', standard: 'ui' }, shards);
  assert.equal(cleanFindings.filter((f) => f.confidence === 'CERTAIN').length, 0);
});

test('1-to-many Hans->Hant conversion mergers and collocations', () => {
  const sample = '皇后在日歷標簽寫下：截止今日必需完成注冊，請稍後！';
  const findings = auditText(sample, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  const map = Object.fromEntries(findings.map((f) => [f.found, f.suggestion]));
  assert.equal(map['日歷'], '日曆');
  assert.equal(map['標簽'], '標籤');
  assert.equal(map['截止今日'], '截至今日');
  assert.equal(map['必需完成'], '必須完成');
  assert.equal(map['注冊'], '註冊');
  assert.equal(map['請稍後'], '請稍候');
  assert.equal(map['皇后'], undefined);

  // Verify exact UTF-16 span offsets for every finding
  for (const f of findings) {
    assert.equal(sample.slice(f.start, f.end), f.found);
  }
});

test('Formal SWC Cantonese tokens and syntactic calques', () => {
  const sample = '我哋走先，這次表現好過預期，請給一份報告我。';
  const findings = auditText(sample, { profile: 'zh-Hant-HK', standard: 'official' }, shards);
  const map = Object.fromEntries(findings.map((f) => [f.found, f.suggestion]));
  assert.equal(map['我哋'], '我們');
  assert.equal(map['好過預期'], '比預期好');
  assert.equal(map['給一份報告我'], '給我一份報告');
});

test('applyFix and applyAllFixes surgically repair text without corrupting offsets', () => {
  const sample = '皇后在日歷標簽寫下：截止今日必需完成注冊，請稍後！';
  const findings = auditText(sample, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);

  const single = applyFix(sample, findings.find((f) => f.found === '日歷'));
  assert.ok(single.includes('皇后在日曆標簽'));

  const { text: fixed, appliedCount } = applyAllFixes(sample, findings, { certainOnly: true });
  assert.equal(appliedCount, 6);
  assert.equal(fixed, '皇后在日曆標籤寫下：截至今日必須完成註冊，請稍候！');

  // Re-auditing fixed text produces zero CERTAIN defects
  const after = auditText(fixed, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  assert.equal(after.filter((f) => f.confidence === 'CERTAIN').length, 0);
});

test('ignoredTerms and disabledCategories filter findings cleanly', () => {
  const sample = '請更新軟體與Cookies設定。';
  const base = auditText(sample, { profile: 'zh-Hant-HK', standard: 'ui' }, shards);
  assert.ok(base.some((f) => f.found === '軟體'));
  assert.ok(base.some((f) => f.found === 'Cookies'));

  const filtered = auditText(
    sample,
    {
      profile: 'zh-Hant-HK',
      standard: 'ui',
      ignoredTerms: ['軟體'],
      disabledCategories: ['loanword_style']
    },
    shards
  );
  assert.equal(filtered.length, 0);
});

test('localizeText preserves named entities, streets, 《titles》, and culinary homographs', () => {
  const simple = localizeText(
    '请在默认设置中清理内存缓存',
    ['zh-Hant-HK', 'zh-Hant-TW', 'zh-Hans-CN', 'zh-Hans-SG', 'zh-Hans-MY'],
    'ui',
    shards
  );
  assert.equal(simple.localizations['zh-Hant-HK'], '請在預設設定中清理記憶體快取');
  assert.equal(simple.localizations['zh-Hant-TW'], '請在預設設定中清理記憶體快取');
  assert.equal(simple.localizations['zh-Hans-CN'], '请在默认设置中清理内存缓存');

  const complexSrc =
    '請閱讀我們的私隱政策及個人資料收集聲明，或親臨香港中環荷里活道聯絡香港個人資料（私隱）專員公署，查閱《個人資料（私隱）條例》並品嚐冰糖燉雪梨。';
  const res = localizeText(complexSrc, ['zh-Hant-TW', 'zh-Hans-CN', 'zh-Hans-SG'], 'ui', shards);
  const tw = res.localizations['zh-Hant-TW'];
  const cn = res.localizations['zh-Hans-CN'];
  const sg = res.localizations['zh-Hans-SG'];

  assert.ok(tw.includes('隱私權政策'));
  assert.ok(tw.includes('中環荷里活道'));
  assert.ok(tw.includes('香港個人資料（私隱）專員公署'));
  assert.ok(tw.includes('冰糖燉雪梨'));

  assert.ok(cn.includes('隐私政策'));
  assert.ok(cn.includes('个人信息'));
  assert.ok(cn.includes('中环荷里活道'));
  assert.ok(!cn.includes('好莱坞道'));
  assert.ok(cn.includes('冰糖炖雪梨'));
  assert.ok(!cn.includes('悉尼'));

  assert.ok(sg.includes('个人资料'));

  const hkVsTw = localizeText(
    '請在帳戶群組完成身份驗證…',
    ['zh-Hant-HK', 'zh-Hant-TW'],
    undefined,
    shards
  );
  assert.equal(hkVsTw.standard, 'official');
  assert.equal(hkVsTw.localizations['zh-Hant-HK'], '請在賬戶群組完成身分驗證……');
  assert.equal(hkVsTw.localizations['zh-Hant-TW'], '請在帳戶群組完成身分驗證……');
});

test('lookupTerms returns accurate statutory, org, toponym, and lexicon entries', () => {
  const privacy = lookupTerms('Privacy Policy', 'official', shards);
  assert.equal(privacy[0].translations['zh-Hant-HK'], '私隱政策');
  assert.equal(privacy[0].translations['zh-Hant-TW'], '隱私權政策');

  const asean = lookupTerms('ASEAN', 'official', shards);
  assert.equal(asean[0].translations['zh-Hans-SG'], '亚细安');

  const saudi = lookupTerms('Saudi Arabia', 'official', shards);
  assert.equal(saudi[0].translations['zh-Hant-TW'], '沙烏地阿拉伯');
  assert.equal(saudi[0].translations['zh-Hans-MY'], '沙地阿拉伯');
});

test('getSuggestionOptions and getPrimarySuggestion keep slash terms like 國家/地區 intact', () => {
  assert.deepEqual(getSuggestionOptions('請／謝謝'), ['請', '謝謝']);
  assert.deepEqual(getSuggestionOptions('國家/地區'), ['國家/地區']);
  assert.equal(getPrimarySuggestion('請／謝謝'), '請');
  assert.equal(getPrimarySuggestion('國家/地區'), '國家/地區');
  assert.equal(getPrimarySuggestion('国家/地区'), '国家/地区');
});

test('yue-Hant-HK inherits HK regional lexicon and statutory checks without false positives on MO', () => {
  const yueSample = '我部電腦裝咗新軟體同內存，仲睇緊隱私權政策。';
  const yueFindings = auditText(yueSample, { profile: 'yue-Hant-HK', standard: 'ui' }, shards);
  assert.equal(yueFindings.find((f) => f.found === '軟體')?.suggestion, '軟件');
  assert.equal(yueFindings.find((f) => f.found === '內存')?.suggestion, '記憶體');
  assert.equal(yueFindings.find((f) => f.found === '隱私權政策')?.suggestion, '私隱政策');

  // Macau statutory copyright is 著作權 — must never be flagged on zh-Hant-MO
  const moFindings = auditText('請參閱澳門著作權條款。', { profile: 'zh-Hant-MO', standard: 'official' }, shards);
  assert.equal(moFindings.find((f) => f.found === '著作權'), undefined);
});

test('Unicode Script=Han regexes detect punctuation & particles adjacent to CJK Extension B Cantonese chars', () => {
  const extB = '搭𨋢,好快而且𠝹刀の品質好';
  const findings = auditText(extB, { profile: 'yue-Hant-HK', standard: 'ui' }, shards);
  assert.equal(findings.find((f) => f.rule_id === 'HALFWIDTH_CJK_PUNCTUATION')?.suggestion, '，');
  assert.equal(findings.find((f) => f.rule_id === 'JAPANESE_NO_PARTICLE')?.suggestion, '嘅');
});

test('i18n dictionaries have complete key parity and valid BCP-47 HTML lang tags', () => {
  const enKeys = Object.keys(STRINGS.en).sort();
  for (const lang of ['zh-Hant-HK', 'zh-Hant-TW', 'zh-Hans']) {
    assert.deepEqual(Object.keys(STRINGS[lang]).sort(), enKeys, `Key mismatch in STRINGS[${lang}]`);
    assert.deepEqual(
      Object.keys(STRINGS[lang].categories).sort(),
      Object.keys(STRINGS.en.categories).sort(),
      `Category key mismatch in STRINGS[${lang}]`
    );
  }
  assert.equal(resolveUiLanguage('auto', 'zh-HK'), 'zh-Hant-HK');
  assert.equal(resolveUiLanguage('auto', 'yue-Hant-HK'), 'zh-Hant-HK');
  assert.equal(resolveUiLanguage('auto', 'zh-TW'), 'zh-Hant-TW');
  assert.equal(resolveUiLanguage('auto', 'zh-CN'), 'zh-Hans');
  assert.equal(resolveUiLanguage('auto', 'en-US'), 'en');
  assert.equal(getHtmlLangTag('zh-Hans'), 'zh-Hans-CN');
  assert.notEqual(getHtmlLangTag('zh-Hans'), 'zh');
});

test('offsetToLineCol counts Unicode code points accurately after emojis and supplementary CJK', () => {
  const sample = '😀 餅干\n𠝹刀與軟件';
  const findings = auditText(sample, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  const cookie = findings.find((f) => f.found === '餅干');
  const sw = findings.find((f) => f.found === '軟件');
  assert.equal(cookie.line, 1);
  assert.equal(cookie.column, 3); // '😀' (1) + ' ' (2) -> '餅' at col 3
  assert.equal(sw.line, 2);
  assert.equal(sw.column, 4); // '𠝹' (1) + '刀' (2) + '與' (3) -> '軟' at col 4
});

test('MIXED_PRONOUN_FORMALITY still detects standalone 您 even when preceded by 您們', () => {
  const sample = '您們好！你今天有空嗎？請檢查您的電郵。';
  const findings = auditText(sample, { profile: 'zh-Hant-HK', standard: 'ui' }, shards);
  const typo = findings.find((f) => f.rule_id === 'COLLOCATION_OR_TYPO');
  const mixed = findings.find((f) => f.rule_id === 'MIXED_PRONOUN_FORMALITY');
  assert.equal(typo.found, '您們');
  assert.ok(mixed, 'Expected MIXED_PRONOUN_FORMALITY on standalone 您');
  assert.equal(mixed.start, sample.indexOf('您的'));
  assert.deepEqual(getSuggestionOptions(mixed.suggestion), ['你', '您']);
});

test('GitHub Issue #1 & polysemous char regression: 周, 什麼, 甚至, 清澈, 狼藉, 慰藉 never false-positive', () => {
  // Exact snippet from GitHub Issue #1 (zh-Hant-HK, official)
  const issue1 = '董經緯等出席，今年主題是憲法與國家發展規劃。周霽致辭時稱，憲法為香港更好融入和服務國家發展大局。';
  assert.deepEqual(
    auditText(issue1, { profile: 'zh-Hant-HK', standard: 'official' }, shards),
    [],
    'Surname 周 in 周霽 and surrounding HK prose must produce 0 false positives'
  );

  // Traditional 周圍, 眾所周知, 什麼 in TW & HK
  const hantValid = '請問這是什麼意思？周先生在周圍檢查，眾所周知圓周率很重要。';
  assert.deepEqual(auditText(hantValid, { profile: 'zh-Hant-TW', standard: 'ui' }, shards), []);
  assert.deepEqual(auditText(hantValid, { profile: 'zh-Hant-HK', standard: 'ui' }, shards), []);

  // Simplified 甚至, 清澈, 狼藉, 慰藉 must produce 0 false positives, while Traditional 週 is still flagged in Hans
  const hansValid = '他甚至在杯盘狼藉的房间里看到清澈的湖水，寻得一丝慰藉。';
  assert.deepEqual(auditText(hansValid, { profile: 'zh-Hans-CN', standard: 'ui' }, shards), []);

  const hansWithTradWeek = '下週一请提交报告。';
  const weekFindings = auditText(hansWithTradWeek, { profile: 'zh-Hans-CN', standard: 'ui' }, shards);
  assert.equal(weekFindings.find((f) => f.found === '週')?.suggestion, '周');

  // localizeText must preserve 甚至, 清澈, 狼藉, 慰藉 in Simplified and 周圍 in Traditional
  const loc = localizeText(
    '我們甚至在清澈的湖邊尋求慰藉，周圍非常安靜。',
    ['zh-Hans-CN', 'zh-Hant-TW', 'zh-Hant-HK'],
    'ui',
    shards
  );
  assert.ok(loc.localizations['zh-Hans-CN'].includes('甚至'));
  assert.ok(loc.localizations['zh-Hans-CN'].includes('清澈'));
  assert.ok(loc.localizations['zh-Hans-CN'].includes('慰藉'));
  assert.ok(!loc.localizations['zh-Hant-TW'].includes('週圍'));
});

test('URLs, comparison operators (< / >), and middle dots (・ U+30FB) do not swallow Chinese clauses', () => {
  const afterUrl = '詳情請見 https://example.com/help，請在系統軟件清理內存並確認注文確認！';
  const urlFindings = auditText(afterUrl, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  assert.ok(urlFindings.some((f) => f.found === '軟件' && f.suggestion === '軟體'));
  assert.ok(urlFindings.some((f) => f.found === '內存' && f.suggestion === '記憶體'));
  assert.ok(urlFindings.some((f) => f.found === '注文確認' && f.suggestion === '訂單確認'));

  const withMath = '當 x < 10 時請更新軟件並清理內存 > 0。';
  const mathFindings = auditText(withMath, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  assert.equal(mathFindings.length, 2);

  const withMiddleDot = '馬克・吐溫推薦這款軟件與內存清理工具。';
  const dotFindings = auditText(withMiddleDot, { profile: 'zh-Hant-TW', standard: 'ui' }, shards);
  assert.equal(dotFindings.length, 2);
});

test('lookupTerms indexes forbidden/cross-region forms, localizeText protects carve-outs inside 《…》, and 迷你 avoids pronoun false positive', () => {
  assert.equal(lookupTerms('內存', 'ui', shards)[0]?.matched_id, 'memory_ram');
  assert.equal(lookupTerms('緩存', 'ui', shards)[0]?.matched_id, 'cache');
  assert.equal(lookupTerms('默認', 'ui', shards)[0]?.matched_id, 'default');

  const titled = localizeText('請查閱《佐治亚州指南》與《公证行手册》。', ['zh-Hant-HK', 'zh-Hant-TW'], 'official', shards);
  assert.ok(titled.localizations['zh-Hant-HK'].includes('《喬治亞州指南》'));
  assert.ok(titled.localizations['zh-Hant-HK'].includes('《公証行手冊》'));
  assert.ok(titled.localizations['zh-Hant-TW'].includes('《喬治亞州指南》'));

  // 迷你 ('mini') must not trigger MIXED_PRONOUN_FORMALITY alongside 您
  assert.deepEqual(
    auditText('這款迷你音箱非常適合您！', { profile: 'zh-Hant-HK', standard: 'ui' }, shards),
    []
  );

  // Bounded applyFix must not mutate a distant duplicate when original occurrence was deleted
  const distant = `${'甲'.repeat(80)}軟件`;
  const fakeFinding = { start: 2, end: 4, found: '軟件', suggestion: '軟體' };
  assert.equal(applyFix(distant, fakeFinding), distant);
});

test('expanded 2100+ 1-to-1 script table converts 親臨/品嚐/豐富/學習 accurately while respecting HK & Cantonese exemptions', () => {
  const sample =
    '請閱讀我們的私隱政策及個人資料收集聲明，或親臨香港中環荷里活道聯絡香港個人資料（私隱）專員公署，查閱《個人資料（私隱）條例》並品嚐冰糖燉雪梨。';
  const loc = localizeText(sample, ['zh-Hans-CN', 'zh-Hant-TW'], 'ui', shards);
  assert.ok(loc.localizations['zh-Hans-CN'].includes('亲临'), '親臨 must localize to 亲临 in Simplified');
  assert.ok(loc.localizations['zh-Hans-CN'].includes('品尝'), '品嚐 must localize to 品尝 in Simplified');

  const mixedHans = auditText('这个软件的內容非常豐富，歡迎大家學習與討論。', { profile: 'zh-Hans-CN', standard: 'ui' }, shards);
  const flaggedChars = mixedHans.map((f) => f.found);
  for (const ch of ['內', '豐', '歡', '學', '習', '與', '討', '論']) {
    assert.ok(flaggedChars.includes(ch), `Expected Traditional '${ch}' to be flagged in zh-Hans-CN`);
  }

  // HK EDB shared glyphs (恒生, 税務, 兑換, 温暖) must not false-positive in zh-Hant-HK
  assert.deepEqual(
    auditText('恒生銀行提供外幣兑換及税務查詢服務，態度温暖親切。', { profile: 'zh-Hant-HK', standard: 'ui' }, shards),
    []
  );

  // Cantonese UI conventional '試吓' and '唔該晒' must not trigger SIMPLIFIED_CHAR_IN_HANT on '吓' or '晒'
  assert.deepEqual(
    auditText('唔該晒你，等我試吓先！', { profile: 'yue-Hant-HK', standard: 'ui' }, shards),
    []
  );
});

test('resolveProfile rejects Object.prototype property names (constructor, toString, __proto__)', () => {
  for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => resolveProfile(protoKey, shards), /Unknown BCP-47 profile/);
  }
});

test('localizeText safely preserves $ replacement patterns ($&, $\', $`, $$, %1$s) and literal sentinel strings', () => {
  const tricky =
    '請打開 https://example.com/?a=1$&b=$\'&c=$`&d=$$ 檢查 %1$s 及 __ZH_CARVEOUT_0__ 的軟體設定';
  const res = localizeText(tricky, ['zh-Hant-HK', 'zh-Hans-CN'], 'official', shards);
  assert.equal(
    res.localizations['zh-Hant-HK'],
    '請打開 https://example.com/?a=1$&b=$\'&c=$`&d=$$ 檢查 %1$s 及 __ZH_CARVEOUT_0__ 的軟件設定'
  );
  assert.equal(
    res.localizations['zh-Hans-CN'],
    '请打开 https://example.com/?a=1$&b=$\'&c=$`&d=$$ 检查 %1$s 及 __ZH_CARVEOUT_0__ 的软件设置'
  );
});

test('Synced 1-to-many traps, modern tech lexicon, and MIXED_CJK_BRACKETS match skill parity', () => {
  const twSample = '我們采用新算法開發游戲，剩余時間請放松並檢查時鍾與折疊介面。';
  const twFindings = auditText(twSample, { profile: 'zh-Hant-TW', standard: 'official' }, shards);
  const twCertain = Object.fromEntries(
    twFindings.filter((f) => f.confidence === 'CERTAIN').map((f) => [f.found, f.suggestion])
  );
  assert.equal(twCertain['采用'], '採用');
  assert.equal(twCertain['算法'], '演算法');
  assert.equal(twCertain['游戲'], '遊戲');
  assert.equal(twCertain['剩余'], '剩餘');
  assert.equal(twCertain['放松'], '放鬆');
  assert.equal(twCertain['時鍾'], '時鐘');
  assert.equal(twCertain['折疊'], '摺疊');

  const hkSample = '這個擴展程序使用人工智慧和雲存儲，請檢查(備註）並確認「設定】。';
  const hkFindings = auditText(hkSample, { profile: 'zh-Hant-HK', standard: 'official' }, shards);
  const hkCertain = Object.fromEntries(
    hkFindings.filter((f) => f.confidence === 'CERTAIN').map((f) => [f.found, f.suggestion])
  );
  const hkAdvisoryRules = new Set(
    hkFindings.filter((f) => f.confidence === 'CONTEXT_DEPENDENT').map((f) => f.rule_id)
  );
  assert.equal(hkCertain['擴展程序'], '擴充功能');
  assert.equal(hkCertain['人工智慧'], '人工智能');
  assert.equal(hkCertain['雲存儲'], '雲端儲存');
  assert.ok(hkAdvisoryRules.has('MIXED_CJK_BRACKETS'));
});

test('adjustFindingsAfterEdit shifts remaining findings and applySelectedFixes applies chosen subset', async () => {
  const { adjustFindingsAfterEdit, applySelectedFixes } = await import('../core/zh-audit-engine.js');
  const text = '第一句有游戲，第二句有剩余，第三句有放松。';
  const findings = auditText(text, { profile: 'zh-Hant-TW', standard: 'official' }, shards);
  assert.equal(findings.length, 3);

  // Apply only the first fix ('游戲' -> '遊戲') and verify remaining two shift accurately without being wiped
  const first = findings[0];
  const afterFirst = text.slice(0, first.start) + first.suggestion + text.slice(first.end);
  const shifted = adjustFindingsAfterEdit(findings, first.start, first.end, first.suggestion, afterFirst);
  assert.equal(shifted.length, 2);
  assert.equal(afterFirst.slice(shifted[0].start, shifted[0].end), '剩余');
  assert.equal(afterFirst.slice(shifted[1].start, shifted[1].end), '放松');

  // Apply only a selected subset (1st and 3rd, skipping 2nd)
  const { text: selectedOut, appliedCount } = applySelectedFixes(text, [findings[0], findings[2]]);
  assert.equal(appliedCount, 2);
  assert.equal(selectedOut, '第一句有遊戲，第二句有剩余，第三句有放鬆。');
});
