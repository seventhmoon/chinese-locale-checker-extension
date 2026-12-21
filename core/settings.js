/**
 * Default extension settings and storage helpers.
 * All configuration is stored locally in chrome.storage.local — zero cloud sync or external calls.
 */

export const SUPPORTED_PROFILES = [
  {
    id: 'zh-Hant-HK',
    label: '香港繁體 (zh-Hant-HK)',
    shortLabel: 'HK 繁體',
    description: 'Hong Kong Standard Written Chinese (HK EDB / UI)'
  },
  {
    id: 'yue-Hant-HK',
    label: '香港粵文 (yue-Hant-HK)',
    shortLabel: 'HK 粵文',
    description: 'Hong Kong Written Cantonese (LSHK / UI)'
  },
  {
    id: 'zh-Hant-MO',
    label: '澳門繁體 (zh-Hant-MO)',
    shortLabel: 'MO 繁體',
    description: 'Macau Standard Written Chinese (HK EDB / UI)'
  },
  {
    id: 'zh-Hant-TW',
    label: '台灣繁體 (zh-Hant-TW)',
    shortLabel: 'TW 繁體',
    description: 'Taiwan Traditional Chinese (TW MoE / UI)'
  },
  {
    id: 'zh-Hans-CN',
    label: '中国大陆简体 (zh-Hans-CN)',
    shortLabel: 'CN 简体',
    description: 'Mainland China Simplified Chinese (CN TGH)'
  },
  {
    id: 'zh-Hans-SG',
    label: '新加坡简体 (zh-Hans-SG)',
    shortLabel: 'SG 简体',
    description: 'Singapore Simplified Chinese (华语)'
  },
  {
    id: 'zh-Hans-MY',
    label: '马来西亚简体 (zh-Hans-MY)',
    shortLabel: 'MY 简体',
    description: 'Malaysia Simplified Chinese (华语)'
  }
];

export const RULE_CATEGORIES = [
  { id: 'kanji_bleed', label: 'Japanese Kanji / Shinjitai Bleed (日本漢字混入)' },
  { id: 'one_to_many_merger', label: '1-to-Many Conversion Traps (簡轉繁一對多)' },
  { id: 'collocation', label: 'Collocations & Typos (詞語搭配與錯別字)' },
  { id: 'regional_orthography', label: 'Regional Word Forms (地區規範字形)' },
  { id: 'glyph_standard', label: 'HK EDB / TW MoE Glyphs (港台異體字形)' },
  { id: 'official_terminology', label: 'Official & Statutory Terms (法定及官方譯名)' },
  { id: 'regional_lexicon', label: 'Regional Vocabulary (地區慣用詞彙)' },
  { id: 'register', label: 'Register & Cantonese Leaks (書面語/粵語語體)' },
  { id: 'cantonese_orthography', label: 'Written Cantonese Orthography (粵文正字)' },
  { id: 'script_mismatch', label: 'Script Bleed (繁簡混用)' },
  { id: 'punctuation', label: 'Punctuation & Ellipsis (標點與省略號)' },
  { id: 'formality', label: 'Formality Consistency (你/您一致性)' },
  { id: 'loanword_style', label: 'Loanword Plurals (外來詞複數)' }
];

export const ENGINE_MODES = ['rules', 'hybrid', 'nano_only'];

export const DEFAULT_SETTINGS = {
  enabled: true,
  uiLanguage: 'auto', // 'auto' | 'en' | 'zh-Hant-HK' | 'zh-Hant-TW' | 'zh-Hans'
  profile: 'zh-Hant-HK',
  standard: 'ui', // 'ui' (commercial) | 'official' (educational)
  register: 'auto', // 'auto' | 'formal_swc' | 'colloquial_yue'
  engineMode: 'nano_only', // 'nano_only' (default) | 'hybrid' (Rules + Nano) | 'rules' (Rules Only)
  useGeminiNano: true, // Synced boolean for backward compatibility (engineMode !== 'rules')
  nanoTriggerMode: 'auto', // 'auto' (after pause) | 'manual' (button click)
  showAdvisories: true,
  showInlineUnderlines: true,
  disabledCategories: [],
  disabledHosts: [],
  ignoredTerms: []
};

export function resolveEngineMode(obj = {}) {
  if (ENGINE_MODES.includes(obj?.engineMode)) {
    return obj.engineMode;
  }
  if (typeof obj?.useGeminiNano === 'boolean') {
    return obj.useGeminiNano ? 'hybrid' : 'rules';
  }
  return DEFAULT_SETTINGS.engineMode;
}

export function usesRulesEngine(settings = {}) {
  return resolveEngineMode(settings) !== 'nano_only';
}

export function usesNanoEngine(settings = {}) {
  return resolveEngineMode(settings) !== 'rules';
}

export function mergeSettings(stored = {}) {
  const engineMode = resolveEngineMode(stored);
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    engineMode,
    useGeminiNano: engineMode !== 'rules',
    disabledCategories: Array.isArray(stored.disabledCategories) ? stored.disabledCategories : [],
    disabledHosts: Array.isArray(stored.disabledHosts) ? stored.disabledHosts : [],
    ignoredTerms: Array.isArray(stored.ignoredTerms) ? stored.ignoredTerms : []
  };
}

export const SETTINGS_STORAGE_KEY = 'correctorAiSettings';

export async function loadSettings() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  const res = await chrome.storage.local.get([SETTINGS_STORAGE_KEY, 'zhorthoSettings']);
  return mergeSettings(res[SETTINGS_STORAGE_KEY] || res.zhorthoSettings || {});
}

export async function saveSettings(partial = {}) {
  const current = await loadSettings();
  const normalizedPartial = { ...partial };
  if (normalizedPartial.engineMode !== undefined && ENGINE_MODES.includes(normalizedPartial.engineMode)) {
    normalizedPartial.useGeminiNano = normalizedPartial.engineMode !== 'rules';
  } else if (normalizedPartial.useGeminiNano !== undefined && normalizedPartial.engineMode === undefined) {
    normalizedPartial.engineMode = normalizedPartial.useGeminiNano ? 'hybrid' : 'rules';
  }
  const next = mergeSettings({ ...current, ...normalizedPartial });
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
  }
  return next;
}
