/**
 * Default extension settings and storage helpers.
 * All configuration is stored locally in chrome.storage.local — zero cloud sync or external calls.
 */

export const SUPPORTED_PROFILES = [
  {
    id: 'zh-Hant-HK',
    label: '香港繁體 (zh-Hant-HK)',
    shortLabel: 'HK 繁體',
    description: 'Hong Kong Standard Written Chinese (HK EDB)'
  },
  {
    id: 'yue-Hant-HK',
    label: '香港粵文 (yue-Hant-HK)',
    shortLabel: 'HK 粵文',
    description: 'Hong Kong Written Cantonese (LSHK 粵文正字)'
  },
  {
    id: 'zh-Hant-MO',
    label: '澳門繁體 (zh-Hant-MO)',
    shortLabel: 'MO 繁體',
    description: 'Macau Standard Written Chinese (HK EDB)'
  },
  {
    id: 'zh-Hant-TW',
    label: '台灣繁體 (zh-Hant-TW)',
    shortLabel: 'TW 繁體',
    description: 'Taiwan Traditional Chinese (TW MoE)'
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

const VALID_PROFILES = new Set(SUPPORTED_PROFILES.map((p) => p.id));
const VALID_REGISTERS = new Set(['auto', 'formal_swc', 'colloquial_yue']);
const VALID_UI_LANGUAGES = new Set(['auto', 'en', 'zh-Hant-HK', 'zh-Hant-TW', 'zh-Hans']);
const VALID_ENGINE_MODES = new Set(ENGINE_MODES);
const VALID_NANO_MODES = new Set(['auto', 'manual']);
const VALID_CATEGORIES = new Set(RULE_CATEGORIES.map((c) => c.id));

export function resolveEngineMode(obj = {}) {
  if (VALID_ENGINE_MODES.has(obj?.engineMode)) {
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

function sanitizeStringList(arr, maxItems = 500, maxLen = 128) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && trimmed.length <= maxLen) {
        out.push(trimmed);
        if (out.length >= maxItems) break;
      }
    }
  }
  return [...new Set(out)];
}

const HOSTNAME_RE = /^[a-z0-9.-]+$/;

function sanitizeHostList(arr, maxItems = 500) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      const normalized = item.trim().toLowerCase();
      if (normalized && normalized.length <= 253 && HOSTNAME_RE.test(normalized)) {
        out.push(normalized);
        if (out.length >= maxItems) break;
      }
    }
  }
  return [...new Set(out)];
}

export function mergeSettings(stored = {}) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const engineMode = resolveEngineMode(s);
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : DEFAULT_SETTINGS.enabled,
    uiLanguage: VALID_UI_LANGUAGES.has(s.uiLanguage) ? s.uiLanguage : DEFAULT_SETTINGS.uiLanguage,
    profile: VALID_PROFILES.has(s.profile) ? s.profile : DEFAULT_SETTINGS.profile,
    register: VALID_REGISTERS.has(s.register) ? s.register : DEFAULT_SETTINGS.register,
    engineMode,
    useGeminiNano: engineMode !== 'rules',
    nanoTriggerMode: VALID_NANO_MODES.has(s.nanoTriggerMode) ? s.nanoTriggerMode : DEFAULT_SETTINGS.nanoTriggerMode,
    showAdvisories: typeof s.showAdvisories === 'boolean' ? s.showAdvisories : DEFAULT_SETTINGS.showAdvisories,
    showInlineUnderlines:
      typeof s.showInlineUnderlines === 'boolean' ? s.showInlineUnderlines : DEFAULT_SETTINGS.showInlineUnderlines,
    disabledCategories: sanitizeStringList(s.disabledCategories, 50, 64).filter((c) => VALID_CATEGORIES.has(c)),
    disabledHosts: sanitizeHostList(s.disabledHosts, 500),
    ignoredTerms: sanitizeStringList(s.ignoredTerms, 1000, 64)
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

let saveQueue = Promise.resolve();

export function saveSettings(partial) {
  const run = async () => {
    const current = await loadSettings();
    const safePartial = partial && typeof partial === 'object' ? { ...partial } : {};
    if (safePartial.engineMode !== undefined && VALID_ENGINE_MODES.has(safePartial.engineMode)) {
      safePartial.useGeminiNano = safePartial.engineMode !== 'rules';
    } else if (safePartial.useGeminiNano !== undefined && safePartial.engineMode === undefined) {
      safePartial.engineMode = safePartial.useGeminiNano ? 'hybrid' : 'rules';
    }
    const next = mergeSettings({ ...current, ...safePartial });
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
    }
    return next;
  };
  const task = saveQueue.then(run, run);
  saveQueue = task.catch(() => {});
  return task;
}
