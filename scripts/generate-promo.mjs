#!/usr/bin/env node
/**
 * Generate pixel-exact 24-bit RGB Chrome Web Store screenshots (1280x800)
 * and promo tiles (440x280, 1400x560) for English (`en`), Traditional Chinese (`zh_TW`),
 * and Simplified Chinese (`zh_CN`) using headless Chrome CDP + zero-dependency RGB PNG encoding.
 */

import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PROMO_DIR = path.join(REPO_ROOT, 'promo');

function findChromeBinary() {
  const macCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ];
  for (const fullPath of macCandidates) {
    if (fs.existsSync(fullPath)) return fullPath;
  }
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try {
      execSync(`command -v ${bin}`, { stdio: 'ignore' });
      return bin;
    } catch {
      // continue
    }
  }
  throw new Error('Google Chrome / Chromium binary not found.');
}

// ---------------------------------------------------------------------------
// Zero-dependency RGBA PNG -> 24-bit RGB PNG (colorType = 2, no alpha) converter
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function convertPngToRgb24(pngBuf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBuf.subarray(0, 8).equals(sig)) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatChunks = [];

  while (offset < pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = pngBuf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data.readUInt8(8);
      colorType = data.readUInt8(9);
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }
  if (colorType === 2) {
    return pngBuf;
  }

  const bpp = 4;
  const rowBytes = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const recon = new Uint8Array(width * height * bpp);

  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (rowBytes + 1)];
    const srcStart = y * (rowBytes + 1) + 1;
    const dstStart = y * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const raw = inflated[srcStart + x];
      const a = x >= bpp ? recon[dstStart + x - bpp] : 0;
      const b = y > 0 ? recon[dstStart - rowBytes + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstStart - rowBytes + x - bpp] : 0;

      let val = raw;
      if (filterType === 1) val = (raw + a) & 0xff;
      else if (filterType === 2) val = (raw + b) & 0xff;
      else if (filterType === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      recon[dstStart + x] = val;
    }
  }

  // Encode 24-bit RGB with Sub filter (1) for compact lossless output
  const rgbRowBytes = width * 3;
  const outRaw = Buffer.alloc(height * (rgbRowBytes + 1));
  const rgbCurr = new Uint8Array(rgbRowBytes);

  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    for (let px = 0; px < width; px++) {
      const r = recon[rowOff + px * 4];
      const g = recon[rowOff + px * 4 + 1];
      const b = recon[rowOff + px * 4 + 2];
      const a = recon[rowOff + px * 4 + 3] / 255;
      rgbCurr[px * 3] = Math.round(r * a + 255 * (1 - a));
      rgbCurr[px * 3 + 1] = Math.round(g * a + 255 * (1 - a));
      rgbCurr[px * 3 + 2] = Math.round(b * a + 255 * (1 - a));
    }

    const outRowStart = y * (rgbRowBytes + 1);
    outRaw[outRowStart] = 1; // Sub filter
    for (let i = 0; i < rgbRowBytes; i++) {
      const left = i >= 3 ? rgbCurr[i - 3] : 0;
      outRaw[outRowStart + 1 + i] = (rgbCurr[i] - left) & 0xff;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bitDepth = 8
  ihdr.writeUInt8(2, 9); // colorType = 2 (RGB, no alpha)
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const compressed = zlib.deflateSync(outRaw, { level: 9 });
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

// ---------------------------------------------------------------------------
// Minimal CDP Pipe Client
// ---------------------------------------------------------------------------

class CdpPipe {
  constructor(proc) {
    this.pipeWrite = proc.stdio[3];
    this.pipeRead = proc.stdio[4];
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';

    this.pipeRead.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\0')) !== -1) {
        const raw = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.pipeWrite.write(JSON.stringify(payload) + '\0');
    });
  }
}

// ---------------------------------------------------------------------------
// Shared Base CSS & Localized Templates
// ---------------------------------------------------------------------------

const BASE_FONTS = `"PingFang HK", "Noto Sans HK", "PingFang TC", "Microsoft JhengHei", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;

const COPY = {
  en: {
    htmlLang: 'en',
    sampleLang: 'zh-Hant-HK',
    uiSwitchLabel: '🌐 English ▾',
    // Screenshot 1: Inline Checker
    s1Title: 'Real-Time Inline Chinese & Cantonese Proofreading',
    s1Sub: 'Works directly in any webpage text box or rich-text editor — 100% local, zero cloud uploads',
    s1Badge1: '🔒 100% Local',
    s1Badge2: '✦ Gemini Nano Ready',
    s1EditorLabel: 'Compose Message / Document (zh-Hant-HK • UI / Commercial)',
    s1Line1Html: `請在系統<span class="ul-red">軟體</span>設定清理<span class="ul-red">緩存</span>，並確認<span class="ul-red">注文確認</span>及<span class="ul-red">税込</span>價格。`,
    s1Line2Html: `<span class="ul-red">截止今日</span><span class="ul-red">必需</span>完成<span class="ul-red">注冊</span>，並請出示香港身份證（法定名稱自動保留）。`,
    s1Line3Html: `我今天<span class="ul-violet">再辦公室</span>處理報告，載入中<span class="ul-red">……</span>`,
    s1Legend1: 'Certain Fix',
    s1Legend2: 'Context Advisory',
    s1Legend3: '✦ On-Device Gemini Nano',
    s1PopTitle: 'Corrector Ai Proofreader',
    s1PopLocal: '100% Local',
    s1ProfPill: 'HK 繁體 ▾',
    s1StdPill: 'UI / Commercial ▾',
    s1FixBtn: 'Fix All (8)',
    s1NanoBtn: '✦ Gemini Nano',
    s1Cards: [
      { cat: 'Japanese Kanji / Shinjitai Bleed', badge: 'Certain', cls: 'b-red', found: '注文確認', sug: '訂單確認', sugCls: 'c-green', rat: "Unassimilated Japanese '注文確認'; use '訂單確認'." },
      { cat: 'Regional Vocabulary', badge: 'Certain', cls: 'b-red', found: '軟體', sug: '軟件', sugCls: 'c-green', rat: "zh-Hant-HK uses '軟件' rather than Taiwan '軟體'." },
      { cat: '1-to-Many Conversion Traps', badge: 'Certain', cls: 'b-red', found: '注冊', sug: '註冊', sugCls: 'c-green', rat: "'Register / sign up' in Traditional Chinese requires '註冊'." },
      { cat: 'AI Homophone / Typo', badge: '✦ Gemini Nano', cls: 'b-violet', found: '再辦公室', sug: '在辦公室', sugCls: 'c-violet', rat: "Locative preposition requires '在', not '再' (local on-device AI)." }
    ],
    s1FootLeft: '✦ Local Gemini Nano enabled',
    s1FootRight: 'Workbench ↗',

    // Screenshot 2: Popup + Language Switcher + Gemini Nano
    s2Kicker: '4-AXIS CHINESE LOCALIZATION + MULTI-LANGUAGE UI',
    s2Title: 'Switch Regional Standards, UI Language & Local AI in One Click',
    s2Desc: 'Chinese is more than a simple Simplified vs. Traditional toggle. Tailor proofreading to your exact region, standard, and written register — in English or Chinese UI.',
    s2Feat1T: '7 Regional Profiles + Switchable UI',
    s2Feat1D: 'HK, HK Written Cantonese, Macau, Taiwan, Mainland, Singapore & Malaysia — with English, 繁體 & 简体 UI.',
    s2Feat2T: 'UI / Commercial vs. Official / EDB / MoE',
    s2Feat2D: 'Live hints show exact rules: HK 帳戶/賬戶, 群組/羣組, Cantonese 俾/畀 & 哂/晒, TW 計畫, and …/……',
    s2Feat3T: 'Optional On-Device Gemini Nano AI',
    s2Feat3D: 'Zero API keys, zero cloud servers — contextual homophone & grammar checks right on your device.',
    popBrandSub: 'Chinese & Cantonese',
    popSiteCap: 'Current site',
    popSiteAct: 'Active',
    popPauseBtn: 'Pause on site',
    popSecLocale: 'LOCALE & ORTHOGRAPHY STANDARD',
    popProfVal: 'Hong Kong Traditional (zh-Hant-HK) ▾',
    popStdUi: 'UI / Commercial',
    popStdOff: 'Official / EDB / MoE',
    popStdHint: 'Commercial HK UI: accepts 帳戶 / 群組 / 身份驗證, single ellipsis …',
    popRegVal: 'Auto (match target profile) ▾',
    popSecNano: '✦ ON-DEVICE GEMINI NANO AI',
    popNanoReady: 'Ready',
    popUseNano: 'Use Local Gemini Nano',
    popUseNanoSub: 'Contextual grammar & homophones on-device',
    popNanoDet: 'Gemini Nano is ready on this device (100% local).',
    popTrigAuto: 'Auto (after pause)',
    popTrigMan: 'Manual (✦ button)',
    popOpenWb: 'Open Workbench (Checker, Localizer & Glossary)',
    popGuideBtn: '? How to Use',

    // Screenshot 3: Side Panel Workbench (7-Profile Localizer + Glossary)
    s3Title: 'Side Panel Workbench — 7-Profile Localizer & Offline Glossary',
    s3Sub: 'Adapt copy across HK, Cantonese, MO, TW, CN, SG & MY while protecting street names, agencies & 《titles》',
    s3Badge: '🔒 Works 100% Offline',
    wbTitle: 'Corrector Ai Workbench',
    wbTabs: ['Checker', 'Localizer', 'Glossary', 'Ignored', 'Guide'],
    locSourceLabel: 'Source:',
    locCarveLabel: 'Protected Proper Nouns & Carve-Outs:',
    locCopyAll: 'Copy All (Markdown)',
    locCopy: 'Copy',
    locProfTw: 'Taiwan Traditional (zh-Hant-TW)',
    locProfCn: 'Mainland China Simplified (zh-Hans-CN)',
    locProfSg: 'Singapore Simplified (zh-Hans-SG)',
    glossRightTitle: 'Browseable Offline Glossary (Click to Copy)',
    glossCount: 'Showing 38 offline glossary entries (click any term to copy)',

    // Screenshot 4: Interactive How-to-Use Guide & Cantonese Checker
    s4Title: 'Built-In Interactive Guide & Written Cantonese (粵文) Checker',
    s4Sub: 'Step-by-step onboarding, regional sample presets, 1-click Undo, and authentic LSHK Jyutping 正字 support',
    guideCardTitle: 'How to Use Corrector Ai',
    guideCardSub: '100% local, offline-ready Chinese & Cantonese proofreading across webpages and this Workbench.',
    guideTryBtn: '▶ Try Interactive Example in Checker',
    guideLeg1: 'Solid Red — Certain character, Kanji-bleed, typo, or regional vocabulary error.',
    guideLeg2: 'Dashed Amber — Context-dependent style, quote, formality, or glyph advisory.',
    guideLeg3: 'Dotted Violet — Optional on-device Gemini Nano grammar & homophone suggestion.',
    guideStepTitle: 'Quick Setup for Optional On-Device Gemini Nano (Chrome 138+)',
    yueCardTitle: 'Written Cantonese (yue-Hant-HK • Official LSHK 正字)',
    yueSampleHtml: `我<span class="ul-red">宜家</span><span class="ul-red">番工</span>好攰，今晚<span class="ul-red">返黎</span>想<span class="ul-red">早抖</span><span class="ul-red">訓覺</span>，唔該<span class="ul-red">曬</span><span class="ul-red">俾</span>啲意見我<span class="ul-red">試吓</span><span class="ul-red">咁樣</span>寫啱唔啱！`,
    yueFixes: [
      ['宜家', '而家', 'LSHK 正字 ji4 gaa1'],
      ['番工', '返工', 'Directional verb faan1 gung1'],
      ['早抖 / 訓覺', '早唞 / 瞓覺', 'Mouth/eye radical tau2 / fan3'],
      ['俾 / 試吓 / 咁樣', '畀 / 試下 / 噉樣', 'LSHK strict 正字 vs UI mode']
    ],

    // Small & Marquee Promo Tiles
    smallSub: '100% Local Chinese & Cantonese Checker',
    marqueeSub: '100% Local Chinese & Cantonese Checker • Switchable EN / 繁 / 简 UI',
    marqueeDesc: 'Real-time orthography, regional vocabulary, and grammar checking in any web text field — 100% on-device with optional Chrome Gemini Nano AI.',
    marqueePill1: '🔒 100% Local • Zero Cloud Uploads',
    marqueePill2: '✦ Optional On-Device Gemini Nano',
    marqueeCardTitle: 'Corrector Ai — In-Page Proofreader',
    marqueeFixRat: 'Japanese Kanji bleed • Click to fix instantly on-device',
    marqueeFixAll: 'Fix All (3)'
  },

  zh_TW: {
    htmlLang: 'zh-Hant-TW',
    sampleLang: 'zh-Hant-HK',
    uiSwitchLabel: '🌐 繁體中文 ▾',
    s1Title: '網頁文字框即時中文及粵文正字校對',
    s1Sub: '支援各類網頁輸入框與富文本編輯器 — 100% 本機離線運作，零雲端上傳',
    s1Badge1: '🔒 100% 本機執行',
    s1Badge2: '✦ 支援本機 Gemini Nano',
    s1EditorLabel: '撰寫郵件／文件（zh-Hant-HK • 商業／介面標準）',
    s1Line1Html: `請在系統<span class="ul-red">軟體</span>設定清理<span class="ul-red">緩存</span>，並確認<span class="ul-red">注文確認</span>及<span class="ul-red">税込</span>價格。`,
    s1Line2Html: `<span class="ul-red">截止今日</span><span class="ul-red">必需</span>完成<span class="ul-red">注冊</span>，並請出示香港身份證（法定名稱自動保留）。`,
    s1Line3Html: `我今天<span class="ul-violet">再辦公室</span>處理報告，載入中<span class="ul-red">……</span>`,
    s1Legend1: '確定修正（紅實線）',
    s1Legend2: '語境建議（黃虛線）',
    s1Legend3: '✦ 本機 Gemini Nano（紫點線）',
    s1PopTitle: 'Corrector Ai 正字校對',
    s1PopLocal: '100% 本機',
    s1ProfPill: 'HK 繁體 ▾',
    s1StdPill: '商業／介面慣用 ▾',
    s1FixBtn: '一鍵修正 (8)',
    s1NanoBtn: '✦ Gemini Nano',
    s1Cards: [
      { cat: '日文漢字／新字體混入', badge: '確定修正', cls: 'b-red', found: '注文確認', sug: '訂單確認', sugCls: 'c-green', rat: "日文詞彙混入：中文介面應改用「訂單確認」。" },
      { cat: '地區慣用詞彙', badge: '確定修正', cls: 'b-red', found: '軟體', sug: '軟件', sugCls: 'c-green', rat: "香港繁體使用「軟件」；台灣繁體使用「軟體」。" },
      { cat: '簡轉繁一對多誤轉', badge: '確定修正', cls: 'b-red', found: '注冊', sug: '註冊', sugCls: 'c-green', rat: "帳號登記應作言字旁「註冊」，非「注冊」。" },
      { cat: 'AI 同音別字', badge: '✦ Gemini Nano', cls: 'b-violet', found: '再辦公室', sug: '在辦公室', sugCls: 'c-violet', rat: "表示處所介詞應使用「在」，而非「再」（本機 AI 推論）。" }
    ],
    s1FootLeft: '✦ 已啟用本機 Gemini Nano',
    s1FootRight: '開啟工作台 ↗',

    s2Kicker: '四維度中文地區正字規範 ＋ 中英雙語介面切換',
    s2Title: '一鍵切換港澳台新馬陸標準、中英介面與本機 AI',
    s2Desc: '中文校對不只是「繁簡二元切換」。依目標讀者精準區分港台字形、地區詞彙與書面語／粵文語體，並支援繁體、簡體及英文操作介面。',
    s2Feat1T: '7 大地區規範 ＋ 繁／簡／英介面即時切換',
    s2Feat1D: '涵蓋香港繁體、香港粵文、澳門、台灣、大陸、新加坡與馬來西亞規範。',
    s2Feat2T: '商業介面慣用 vs. 教育局／教育部官方標準',
    s2Feat2D: '即時顯示規則提示：帳戶／賬戶、群組／羣組、粵文 俾／畀、台灣 計畫／澈底、省略號 …／……',
    s2Feat3T: '可選本機 Chrome Gemini Nano AI',
    s2Feat3D: '無須 API 金鑰、零雲端伺服器，直接於本機檢查同音別字與語境流暢度。',
    popBrandSub: '中文及粵文正字校對',
    popSiteCap: '目前網站',
    popSiteAct: '運作中',
    popPauseBtn: '在此網站暫停',
    popSecLocale: '地區與正字規範標準',
    popProfVal: '香港繁體 — 書面語 (zh-Hant-HK) ▾',
    popStdUi: '商業／介面慣用',
    popStdOff: '官方／教研正字',
    popStdHint: '香港商業介面：接受「帳戶／群組／身份驗證」、單格省略號「…」',
    popRegVal: '自動（依目標地區設定）▾',
    popSecNano: '✦ 本機 GEMINI NANO AI',
    popNanoReady: '已就緒',
    popUseNano: '啟用本機 Gemini Nano',
    popUseNanoSub: '於本機檢查語境語法與同音別字',
    popNanoDet: 'Gemini Nano 已於本機就緒（100% 離線推論）。',
    popTrigAuto: '自動（停頓後檢查）',
    popTrigMan: '手動（點擊 ✦ 按鈕）',
    popOpenWb: '開啟工作台（校對區、多區轉換及詞彙表）',
    popGuideBtn: '？使用教學',

    s3Title: '側邊欄校對工作台 — 7 區一鍵在地化轉換與離線詞彙表',
    s3Sub: '同時轉換台港澳及新馬陸版本，並自動保護本地街道、法定機構、《法規書名》與飲食專稱',
    s3Badge: '🔒 100% 離線運作',
    wbTitle: 'Corrector Ai 校對工作台',
    wbTabs: ['校對區', '多區轉換', '詞彙表', '忽略詞庫', '使用教學'],
    locSourceLabel: '原文：',
    locCarveLabel: '已自動保護專有名詞／豁免詞：',
    locCopyAll: '複製全部 (Markdown)',
    locCopy: '複製',
    locProfTw: '台灣繁體 — 書面語 (zh-Hant-TW)',
    locProfCn: '中國大陸簡體 (zh-Hans-CN)',
    locProfSg: '新加坡簡體 (zh-Hans-SG)',
    glossRightTitle: '離線地區與法定詞彙對照表（點擊即複製）',
    glossCount: '共顯示 38 筆離線詞條（點擊任何地區譯名即可複製）',

    s4Title: '內建互動「使用教學」與香港粵文（LSHK 正字）專項校對',
    s4Sub: '提供完整圖解上手指南、4 大地區互動範例、一鍵復原 (Undo) 及嚴謹粵語正字支援',
    guideCardTitle: 'Corrector Ai 使用教學',
    guideCardSub: '100% 本機離線運作的中文及粵文正字、地區詞彙與語法校對工具。',
    guideTryBtn: '▶ 立即在「校對區」載入互動範例',
    guideLeg1: '紅色實線 — 確定錯誤（日文漢字混入、簡轉繁誤轉、錯別字、跨區誤用詞彙）。',
    guideLeg2: '黃色虛線 — 語境或風格建議（引號格式、你／您混用、商業與官方異體字提示）。',
    guideLeg3: '紫色點線 — 本機 Gemini Nano AI 提供的同音字及語境流暢度建議。',
    guideStepTitle: '啟用本機 Gemini Nano AI 快速步驟（選用，Chrome 138+）',
    yueCardTitle: '香港粵文正字校對（yue-Hant-HK • LSHK 粵拼正字標準）',
    yueSampleHtml: `我<span class="ul-red">宜家</span><span class="ul-red">番工</span>好攰，今晚<span class="ul-red">返黎</span>想<span class="ul-red">早抖</span><span class="ul-red">訓覺</span>，唔該<span class="ul-red">曬</span><span class="ul-red">俾</span>啲意見我<span class="ul-red">試吓</span><span class="ul-red">咁樣</span>寫啱唔啱！`,
    yueFixes: [
      ['宜家', '而家', 'LSHK 正字 ji4 gaa1（保留「宜家家居」）'],
      ['番工 / 返黎', '返工 / 返嚟', '方向動詞「返」及口字旁「嚟」'],
      ['早抖 / 訓覺', '早唞 / 瞓覺', '休息「唞」(tau2) 與睡眠「瞓」(fan3)'],
      ['俾 / 試吓 / 咁樣', '畀 / 試下 / 噉樣', 'LSHK 嚴格正字 vs 商業慣用模式']
    ],

    smallSub: '100% 本機中文及粵文正字與語法校對',
    marqueeSub: '100% 本機中文及粵文正字校對 • 支援繁／簡／英介面切換',
    marqueeDesc: '在任何網頁輸入框即時檢查繁簡字形、港台新馬陸地區詞彙與粵文正字 — 100% 本機運作，可選配 Chrome 內建 Gemini Nano AI。',
    marqueePill1: '🔒 100% 本機運作 • 零雲端上傳',
    marqueePill2: '✦ 可選本機 Gemini Nano AI',
    marqueeCardTitle: 'Corrector Ai — 網頁輸入框即時校對',
    marqueeFixRat: '日文漢字混入 • 點擊即可於本機一鍵替換',
    marqueeFixAll: '一鍵修正 (3)'
  },

  zh_CN: {
    htmlLang: 'zh-Hans-CN',
    sampleLang: 'zh-Hans-CN',
    uiSwitchLabel: '🌐 简体中文 ▾',
    s1Title: '网页输入框实时中文及粤文正字校对',
    s1Sub: '支持各类网页文本框与富文本编辑器 — 100% 本地离线运行，零云端上传',
    s1Badge1: '🔒 100% 本地运行',
    s1Badge2: '✦ 支持本机 Gemini Nano',
    s1EditorLabel: '撰写邮件／文档（zh-Hans-CN • 商业／界面标准）',
    s1Line1Html: `欢迎<span class="ul-red">您们</span><span class="ul-red">立即登陆</span>系统，查看<span class="ul-red">私隐政策</span>并确认<span class="ul-red">注文確認</span>与<span class="ul-red">税込</span>价格。`,
    s1Line2Html: `<span class="ul-red">截至日期</span>前<span class="ul-red">必需</span>提交材料，清理<span class="ul-red">快取</span>后重新连接。`,
    s1Line3Html: `我今天<span class="ul-violet">再办公室</span>整理报告，加载中<span class="ul-red">……</span>`,
    s1Legend1: '确定修改（红实线）',
    s1Legend2: '语境建议（黄虚线）',
    s1Legend3: '✦ 本机 Gemini Nano（紫点线）',
    s1PopTitle: 'Corrector Ai 正字校对',
    s1PopLocal: '100% 本地',
    s1ProfPill: 'CN 简体 ▾',
    s1StdPill: '商业／界面惯用 ▾',
    s1FixBtn: '一键修复 (8)',
    s1NanoBtn: '✦ Gemini Nano',
    s1Cards: [
      { cat: '高频错别字与固定搭配', badge: '确定修改', cls: 'b-red', found: '立即登陆', sug: '立即登录', sugCls: 'c-green', rat: "账号认证应使用“登录”；“登陆”指渡海登岸。" },
      { cat: '法定及官方机构译名', badge: '确定修改', cls: 'b-red', found: '私隐政策', sug: '隐私政策', sugCls: 'c-green', rat: "中国大陆《个人信息保护法》规范用语为“隐私政策”。" },
      { cat: '日文汉字／新字体混入', badge: '确定修改', cls: 'b-red', found: '注文確認', sug: '订单确认', sugCls: 'c-green', rat: "日文词汇混入：中文界面应改为“订单确认”。" },
      { cat: 'AI 同音别字', badge: '✦ Gemini Nano', cls: 'b-violet', found: '再办公室', sug: '在办公室', sugCls: 'c-violet', rat: "表示处所介词应使用“在”，而非“再”（本机 AI 推理）。" }
    ],
    s1FootLeft: '✦ 已启用本机 Gemini Nano',
    s1FootRight: '打开工作台 ↗',

    s2Kicker: '四维度中文地区正字规范 ＋ 简／繁／英界面切换',
    s2Title: '一键切换陆新马港澳台标准、中文界面与本机 AI',
    s2Desc: '中文校对并非简单的“简繁转换”。按目标受众精准匹配字形规范、地区词汇与书面语／粤文语体，支持简体、繁体与英文界面随时切换。',
    s2Feat1T: '7 大地区规范 ＋ 简／繁／英界面自由切换',
    s2Feat1D: '覆盖中国大陆简体、新加坡简体、马来西亚简体、香港繁体、香港粤文、澳门与台湾规范。',
    s2Feat2T: '商业界面惯用 vs. 官方／教研规范标准',
    s2Feat2D: '实时提示规则差异：单双省略号 …／……、港台 帳戶／賬戶、計畫／澈底、LSHK 粤拼正字。',
    s2Feat3T: '可选本机 Chrome Gemini Nano AI',
    s2Feat3D: '无需 API 密钥、零云端服务器，直接在设备本地检查同音别字与语境通顺度。',
    popBrandSub: '中文及粤文正字校对',
    popSiteCap: '当前网站',
    popSiteAct: '运行中',
    popPauseBtn: '在此网站暂停',
    popSecLocale: '地区与正字规范标准',
    popProfVal: '中国大陆简体 (zh-Hans-CN) ▾',
    popStdUi: '商业／界面惯用',
    popStdOff: '官方／教研规范',
    popStdHint: '简体商业界面：采用单省略号“…”，弯引号“…”',
    popRegVal: '自动（跟随目标地区）▾',
    popSecNano: '✦ 本机 GEMINI NANO AI',
    popNanoReady: '已就绪',
    popUseNano: '启用本机 Gemini Nano',
    popUseNanoSub: '在设备本地检查语境语法与同音别字',
    popNanoDet: 'Gemini Nano 已在本机就绪（100% 离线推理）。',
    popTrigAuto: '自动（停顿后检查）',
    popTrigMan: '手动（点击 ✦ 按钮）',
    popOpenWb: '打开工作台（校对区、多区转换及词汇表）',
    popGuideBtn: '？使用指南',

    s3Title: '侧边栏校对工作台 — 7 区一键本地化转换与离线词汇表',
    s3Sub: '同时生成陆新马及港澳台版本，自动保护本地街道、法定机构、《法规书名》与饮食专名',
    s3Badge: '🔒 100% 离线运行',
    wbTitle: 'Corrector Ai 校对工作台',
    wbTabs: ['校对区', '多区转换', '词汇表', '忽略词库', '使用指南'],
    locSourceLabel: '原文：',
    locCarveLabel: '已自动保护专有名词／豁免词：',
    locCopyAll: '复制全部 (Markdown)',
    locCopy: '复制',
    locProfTw: '台湾繁体 — 书面语 (zh-Hant-TW)',
    locProfCn: '中国大陆简体 (zh-Hans-CN)',
    locProfSg: '新加坡简体 (zh-Hans-SG)',
    glossRightTitle: '离线地区与法定术语对照表（点击即复制）',
    glossCount: '共显示 38 条离线词条（点击任意地区译名即可复制）',

    s4Title: '内置互动“使用指南”与多地区／粤文专项校对',
    s4Sub: '提供完整图文上手教程、4 大地区预设示例、一键撤销 (Undo) 及粤语正字支持',
    guideCardTitle: 'Corrector Ai 使用指南',
    guideCardSub: '100% 本地离线运行的中文及粤文正字、地区词汇与语法校对工具。',
    guideTryBtn: '▶ 立即在“校对区”加载互动示例',
    guideLeg1: '红色实线 — 确定错误（日文汉字混入、简转繁误转、错别字、跨区词汇误用）。',
    guideLeg2: '黄色虚线 — 语境或风格建议（引号格式、你／您混用、商业与官方异体字提示）。',
    guideLeg3: '紫色点线 — 本机 Gemini Nano AI 提供的同音字及语境通顺度建议。',
    guideStepTitle: '启用本机 Gemini Nano AI 快速步骤（可选，Chrome 138+）',
    yueCardTitle: '香港粤文正字校对（yue-Hant-HK • LSHK 粤拼正字标准）',
    yueSampleHtml: `我<span class="ul-red">宜家</span><span class="ul-red">番工</span>好攰，今晚<span class="ul-red">返黎</span>想<span class="ul-red">早抖</span><span class="ul-red">訓覺</span>，唔該<span class="ul-red">曬</span><span class="ul-red">俾</span>啲意見我<span class="ul-red">試吓</span><span class="ul-red">咁樣</span>寫啱唔啱！`,
    yueFixes: [
      ['宜家', '而家', 'LSHK 正字 ji4 gaa1（保留“宜家家居”）'],
      ['番工 / 返黎', '返工 / 返嚟', '趋向动词“返”及口字旁“嚟”'],
      ['早抖 / 訓覺', '早唞 / 瞓覺', '休息“唞”(tau2) 与睡眠“瞓”(fan3)'],
      ['俾 / 試吓 / 咁樣', '畀 / 試下 / 噉樣', 'LSHK 严格正字 vs 商业惯用模式']
    ],

    smallSub: '100% 本地中文及粤文正字与语法校对',
    marqueeSub: '100% 本地中文及粤文正字校对 • 支持简／繁／英界面切换',
    marqueeDesc: '在任意网页文本框实时检查简繁字形、陆新马港澳台地区词汇与粤文正字 — 100% 本地运行，可选配 Chrome 内置 Gemini Nano AI。',
    marqueePill1: '🔒 100% 本地运行 • 零云端上传',
    marqueePill2: '✦ 可选本机 Gemini Nano AI',
    marqueeCardTitle: 'Corrector Ai — 网页文本框实时校对',
    marqueeFixRat: '日文汉字混入 • 点击即可在本地一键替换',
    marqueeFixAll: '一键修复 (3)'
  }
};

function iconMarkHtml(size = 44) {
  const r = Math.round(size * 0.24);
  const fs = Math.round(size * 0.54);
  return `
    <div style="position:relative;width:${size}px;height:${size}px;border-radius:${r}px;background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#fff;font-weight:800;font-size:${fs}px;display:flex;align-items:center;justify-content:center;box-shadow:0 6px 16px rgba(37,99,235,0.28);flex-shrink:0;" lang="zh-Hant-HK">
      正
      <span style="position:absolute;right:-3px;bottom:-3px;width:${Math.round(size * 0.36)}px;height:${Math.round(size * 0.36)}px;border-radius:50%;background:#16a34a;border:2px solid #fff;display:flex;align-items:center;justify-content:center;font-size:${Math.round(size * 0.2)}px;font-weight:900;">✓</span>
    </div>
  `;
}

function buildScreenshot1Html(c) {
  const cardsHtml = c.s1Cards
    .map(
      (item) => `
      <div class="icard">
        <div class="icard-top">
          <span class="icat">${item.cat}</span>
          <span class="ibadge ${item.cls}">${item.badge}</span>
        </div>
        <div class="idiff">
          <span class="ifound" lang="${c.sampleLang}">${item.found}</span>
          <span class="iarrow">→</span>
          <span class="isug ${item.sugCls}" lang="${c.sampleLang}">${item.sug}</span>
        </div>
        <div class="irat">${item.rat}</div>
      </div>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="${c.htmlLang}">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px; height: 800px; overflow: hidden;
    font-family: ${BASE_FONTS};
    background: radial-gradient(circle at 85% 15%, #eef2ff 0%, #f8fafc 55%, #f1f5f9 100%);
    color: #0f172a;
    padding: 36px 52px;
    display: flex; flex-direction: column; gap: 24px;
  }
  .top { display: flex; align-items: center; justify-content: space-between; }
  .brand-row { display: flex; align-items: center; gap: 16px; }
  .h1 { font-size: 27px; font-weight: 800; letter-spacing: -0.01em; color: #0f172a; }
  .sub { font-size: 14.5px; color: #475569; margin-top: 3px; }
  .badges { display: flex; gap: 10px; }
  .pill-top { padding: 7px 14px; border-radius: 999px; font-size: 13px; font-weight: 700; }
  .p-green { background: #dcfce7; color: #15803d; border: 1px solid #bbf7d0; }
  .p-violet { background: #ede9fe; color: #6d28d9; border: 1px solid #ddd6fe; }

  .browser {
    flex: 1; background: #ffffff; border-radius: 18px;
    border: 1px solid #dbe3ee;
    box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .bar {
    height: 46px; background: #f8fafc; border-bottom: 1px solid #e2e8f0;
    display: flex; align-items: center; padding: 0 18px; gap: 16px;
  }
  .dots { display: flex; gap: 7px; }
  .dots span { width: 11px; height: 11px; border-radius: 50%; }
  .url {
    background: #ffffff; border: 1px solid #e2e8f0; border-radius: 999px;
    padding: 5px 16px; font-size: 12.5px; color: #64748b; width: 420px;
  }
  .workspace {
    flex: 1; display: grid; grid-template-columns: 1.28fr 1fr; gap: 28px;
    padding: 28px 32px; align-items: start;
  }
  .editor-label { font-size: 13.5px; font-weight: 700; color: #334155; margin-bottom: 10px; }
  .editor-box {
    position: relative;
    border: 2px solid #2563eb; border-radius: 14px; background: #ffffff;
    padding: 24px 24px 52px 24px;
    box-shadow: 0 6px 20px rgba(37, 99, 235, 0.08);
    font-size: 20px; line-height: 2.05; color: #0f172a;
  }
  .ul-red { border-bottom: 3px solid #dc2626; background: rgba(220,38,38,0.09); padding: 0 1px; border-radius: 2px; }
  .ul-violet { border-bottom: 3px dotted #7c3aed; background: rgba(124,58,237,0.1); padding: 0 1px; border-radius: 2px; }
  .corner-pill {
    position: absolute; right: 16px; bottom: 14px;
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 11px; border-radius: 999px;
    background: #ffffff; border: 1px solid #cbd5e1;
    box-shadow: 0 3px 10px rgba(15,23,42,0.12);
    font-size: 13px; font-weight: 700;
  }
  .dot-red { width: 8px; height: 8px; border-radius: 50%; background: #dc2626; }
  .cnt-red { background: #dc2626; color: #fff; border-radius: 999px; padding: 0 6px; font-size: 11.5px; }
  .legend { display: flex; gap: 20px; margin-top: 14px; font-size: 12.5px; color: #475569; font-weight: 600; }
  .leg-red::before { content: ""; display: inline-block; width: 18px; border-bottom: 2.5px solid #dc2626; vertical-align: middle; margin-right: 6px; }
  .leg-amber::before { content: ""; display: inline-block; width: 18px; border-bottom: 2.5px dashed #d97706; vertical-align: middle; margin-right: 6px; }
  .leg-violet::before { content: ""; display: inline-block; width: 18px; border-bottom: 2.5px dotted #7c3aed; vertical-align: middle; margin-right: 6px; }

  .popover {
    background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px;
    box-shadow: 0 14px 36px rgba(15, 23, 42, 0.14);
    overflow: hidden; display: flex; flex-direction: column;
  }
  .pop-head {
    padding: 11px 14px; background: #f8fafc; border-bottom: 1px solid #e2e8f0;
    display: flex; align-items: center; justify-content: space-between;
    font-weight: 800; font-size: 13.5px;
  }
  .pop-loc { background: #dcfce7; color: #15803d; font-size: 11px; padding: 2px 8px; border-radius: 999px; }
  .pop-bar {
    padding: 9px 14px; border-bottom: 1px solid #f1f5f9;
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  }
  .sel-pill { border: 1px solid #cbd5e1; border-radius: 6px; padding: 4px 8px; font-size: 11.5px; font-weight: 600; color: #1e293b; }
  .btn-blue { background: #2563eb; color: #fff; border-radius: 6px; padding: 4px 10px; font-size: 11.5px; font-weight: 700; }
  .btn-vio { background: #f5f3ff; color: #6d28d9; border: 1px solid #c4b5fd; border-radius: 6px; padding: 4px 9px; font-size: 11.5px; font-weight: 700; }
  .pop-cards { padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
  .icard { border: 1px solid #e2e8f0; border-radius: 9px; padding: 8px 11px; }
  .icard-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
  .icat { font-size: 11px; color: #64748b; font-weight: 600; }
  .ibadge { font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 999px; }
  .b-red { background: #fee2e2; color: #b91c1c; }
  .b-violet { background: #ede9fe; color: #6d28d9; }
  .idiff { display: flex; align-items: center; gap: 7px; margin-bottom: 3px; }
  .ifound { background: #fef2f2; color: #b91c1c; text-decoration: line-through; padding: 1px 6px; border-radius: 4px; font-weight: 700; font-size: 13px; }
  .iarrow { color: #94a3b8; font-weight: 700; }
  .isug { color: #fff; padding: 2px 8px; border-radius: 5px; font-weight: 700; font-size: 13px; }
  .c-green { background: #16a34a; }
  .c-violet { background: #7c3aed; }
  .irat { font-size: 11.5px; color: #475569; }
  .pop-foot {
    padding: 7px 14px; background: #f8fafc; border-top: 1px solid #e2e8f0;
    display: flex; justify-content: space-between; font-size: 11px; color: #64748b; font-weight: 600;
  }
  .foot-link { color: #2563eb; font-weight: 700; }
</style>
</head>
<body>
  <div class="top">
    <div class="brand-row">
      ${iconMarkHtml(46)}
      <div>
        <div class="h1">${c.s1Title}</div>
        <div class="sub">${c.s1Sub}</div>
      </div>
    </div>
    <div class="badges">
      <span class="pill-top p-green">${c.s1Badge1}</span>
      <span class="pill-top p-violet">${c.s1Badge2}</span>
    </div>
  </div>

  <div class="browser">
    <div class="bar">
      <div class="dots">
        <span style="background:#ef4444;"></span>
        <span style="background:#f59e0b;"></span>
        <span style="background:#22c55e;"></span>
      </div>
      <div class="url">https://mail.example.com/compose</div>
    </div>

    <div class="workspace">
      <div>
        <div class="editor-label">${c.s1EditorLabel}</div>
        <div class="editor-box" lang="${c.sampleLang}">
          <div>${c.s1Line1Html}</div>
          <div style="margin-top:12px;">${c.s1Line2Html}</div>
          <div style="margin-top:12px;">${c.s1Line3Html}</div>
          <div class="corner-pill">
            <span class="dot-red"></span>
            <span lang="zh-Hant-HK">正</span>
            <span class="cnt-red">9</span>
          </div>
        </div>
        <div class="legend">
          <span class="leg-red">${c.s1Legend1}</span>
          <span class="leg-amber">${c.s1Legend2}</span>
          <span class="leg-violet">${c.s1Legend3}</span>
        </div>
      </div>

      <div class="popover">
        <div class="pop-head">
          <span>${c.s1PopTitle}</span>
          <span class="pop-loc">${c.s1PopLocal}</span>
        </div>
        <div class="pop-bar">
          <span class="sel-pill">${c.s1ProfPill}</span>
          <span class="sel-pill">${c.s1StdPill}</span>
          <span class="btn-blue">${c.s1FixBtn}</span>
          <span class="btn-vio">${c.s1NanoBtn}</span>
        </div>
        <div class="pop-cards">${cardsHtml}</div>
        <div class="pop-foot">
          <span>${c.s1FootLeft}</span>
          <span class="foot-link">${c.s1FootRight}</span>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function buildScreenshot2Html(c) {
  return `<!DOCTYPE html>
<html lang="${c.htmlLang}">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px; height: 800px; overflow: hidden;
    font-family: ${BASE_FONTS};
    background: radial-gradient(circle at 82% 78%, #3b1d8f 0%, #111b36 52%, #0b1222 100%);
    color: #ffffff;
    padding: 54px 68px;
    display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 54px; align-items: center;
  }
  .kicker { font-size: 13px; font-weight: 800; letter-spacing: 0.08em; color: #93c5fd; margin-bottom: 14px; }
  .title { font-size: 42px; font-weight: 800; line-height: 1.18; margin-bottom: 18px; }
  .desc { font-size: 16.5px; line-height: 1.6; color: #cbd5e1; margin-bottom: 28px; }
  .fstack { display: flex; flex-direction: column; gap: 14px; }
  .fcard {
    background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.13);
    border-radius: 13px; padding: 15px 18px;
  }
  .ftitle { font-size: 15px; font-weight: 700; color: #ffffff; margin-bottom: 4px; }
  .fdesc { font-size: 13px; color: #cbd5e1; line-height: 1.45; }

  .popup-mock {
    width: 434px; justify-self: center;
    background: #f8fafc; color: #0f172a;
    border-radius: 18px; overflow: hidden;
    box-shadow: 0 28px 65px rgba(0,0,0,0.48), 0 0 0 1px rgba(255,255,255,0.18);
  }
  .p-head {
    background: #ffffff; padding: 13px 16px; border-bottom: 1px solid #e2e8f0;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .p-brand { display: flex; align-items: center; gap: 10px; }
  .p-btitle { font-weight: 800; font-size: 15px; }
  .p-bsub { font-size: 11px; color: #64748b; display: flex; align-items: center; gap: 5px; margin-top: 2px; white-space: nowrap; }
  .loc-tag { background: #dcfce7; color: #15803d; font-weight: 700; font-size: 10px; padding: 1px 6px; border-radius: 999px; white-space: nowrap; }
  .p-hright { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .lang-box { background: #eff6ff; border: 1px solid #93c5fd; color: #1d4ed8; font-size: 11.5px; font-weight: 700; padding: 4px 8px; border-radius: 6px; white-space: nowrap; }
  .tog { width: 38px; height: 22px; border-radius: 999px; background: #2563eb; position: relative; }
  .tog::after { content: ""; position: absolute; right: 3px; top: 3px; width: 16px; height: 16px; border-radius: 50%; background: #fff; }
  .tog-vio { background: #7c3aed; }

  .p-body { padding: 12px 15px; display: flex; flex-direction: column; gap: 10px; }
  .p-card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 11px; padding: 11px 13px; }
  .p-card-nano { border-color: #ddd6fe; background: linear-gradient(180deg, #faf8ff 0%, #ffffff 50%); }
  .site-r { display: flex; align-items: center; justify-content: space-between; }
  .site-cap { font-size: 11px; color: #64748b; display: flex; align-items: center; gap: 6px; }
  .act-pill { background: #dcfce7; color: #15803d; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; }
  .site-host { font-size: 13px; font-weight: 700; margin-top: 1px; }
  .btn-sm { border: 1px solid #cbd5e1; background: #fff; border-radius: 7px; padding: 5px 10px; font-size: 11.5px; font-weight: 600; }

  .sec-lbl { font-size: 11px; font-weight: 800; color: #64748b; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center; }
  .sel-full { border: 1px solid #cbd5e1; border-radius: 7px; padding: 7px 10px; font-size: 12.5px; font-weight: 600; background: #fff; margin-bottom: 8px; }
  .seg { display: grid; grid-template-columns: 1fr 1fr; background: #f1f5f9; padding: 3px; border-radius: 8px; gap: 4px; }
  .seg span { text-align: center; padding: 5px 6px; font-size: 11.5px; font-weight: 700; border-radius: 6px; color: #475569; }
  .seg .on { background: #fff; color: #2563eb; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
  .seg .on-vio { background: #fff; color: #7c3aed; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
  .hint-box { font-size: 11px; color: #475569; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 5px 8px; margin: 6px 0 8px 0; }
  .ready-pill { background: #dcfce7; color: #15803d; font-size: 10.5px; font-weight: 800; padding: 2px 8px; border-radius: 999px; }
  .nano-r { display: flex; justify-content: space-between; align-items: center; margin-bottom: 5px; }
  .p-foot { padding: 2px 15px 14px 15px; display: flex; gap: 7px; }
  .cta-main { flex: 1; background: #2563eb; color: #fff; text-align: center; padding: 9px 10px; border-radius: 8px; font-size: 12px; font-weight: 700; }
  .cta-help { background: #fff; border: 1px solid #cbd5e1; color: #1e293b; padding: 9px 10px; border-radius: 8px; font-size: 12px; font-weight: 700; }
</style>
</head>
<body>
  <div>
    <div class="kicker">${c.s2Kicker}</div>
    <div class="title">${c.s2Title}</div>
    <p class="desc">${c.s2Desc}</p>
    <div class="fstack">
      <div class="fcard">
        <div class="ftitle">🌐 ${c.s2Feat1T}</div>
        <div class="fdesc">${c.s2Feat1D}</div>
      </div>
      <div class="fcard">
        <div class="ftitle">📐 ${c.s2Feat2T}</div>
        <div class="fdesc">${c.s2Feat2D}</div>
      </div>
      <div class="fcard">
        <div class="ftitle">✦ ${c.s2Feat3T}</div>
        <div class="fdesc">${c.s2Feat3D}</div>
      </div>
    </div>
  </div>

  <div class="popup-mock">
    <div class="p-head">
      <div class="p-brand">
        ${iconMarkHtml(32)}
        <div>
          <div class="p-btitle">Corrector Ai</div>
          <div class="p-bsub"><span class="loc-tag">${c.s1Badge1}</span><span>${c.popBrandSub}</span></div>
        </div>
      </div>
      <div class="p-hright">
        <span class="lang-box">${c.uiSwitchLabel}</span>
        <span class="tog"></span>
      </div>
    </div>

    <div class="p-body">
      <div class="p-card site-r">
        <div>
          <div class="site-cap"><span>${c.popSiteCap}</span><span class="act-pill">${c.popSiteAct}</span></div>
          <div class="site-host">notion.so</div>
        </div>
        <span class="btn-sm">${c.popPauseBtn}</span>
      </div>

      <div class="p-card">
        <div class="sec-lbl">${c.popSecLocale}</div>
        <div class="sel-full">${c.popProfVal}</div>
        <div class="seg">
          <span class="on">${c.popStdUi}</span>
          <span>${c.popStdOff}</span>
        </div>
        <div class="hint-box">${c.popStdHint}</div>
        <div class="sel-full" style="margin-bottom:0;">${c.popRegVal}</div>
      </div>

      <div class="p-card p-card-nano">
        <div class="sec-lbl"><span>${c.popSecNano}</span><span class="ready-pill">${c.popNanoReady}</span></div>
        <div class="nano-r">
          <div>
            <div style="font-size:12.5px;font-weight:700;">${c.popUseNano}</div>
            <div style="font-size:11px;color:#64748b;">${c.popUseNanoSub}</div>
          </div>
          <span class="tog tog-vio"></span>
        </div>
        <div style="font-size:11px;color:#64748b;margin-bottom:8px;">${c.popNanoDet}</div>
        <div class="seg">
          <span class="on-vio">${c.popTrigAuto}</span>
          <span>${c.popTrigMan}</span>
        </div>
      </div>
    </div>

    <div class="p-foot">
      <div class="cta-main">${c.popOpenWb}</div>
      <div class="cta-help">${c.popGuideBtn}</div>
    </div>
  </div>
</body>
</html>`;
}

function buildScreenshot3Html(c) {
  const tabsHtml = c.wbTabs
    .map((t, idx) => `<span class="wtab ${idx === 1 ? 'wtab-on' : ''}">${t}</span>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="${c.htmlLang}">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px; height: 800px; overflow: hidden;
    font-family: ${BASE_FONTS};
    background: linear-gradient(180deg, #f8fafc 0%, #eef2f6 100%);
    color: #0f172a;
    padding: 34px 48px;
    display: flex; flex-direction: column; gap: 20px;
  }
  .top { display: flex; align-items: center; justify-content: space-between; }
  .brand-row { display: flex; align-items: center; gap: 15px; }
  .h1 { font-size: 26px; font-weight: 800; }
  .sub { font-size: 14px; color: #475569; margin-top: 3px; }
  .badge-off { background: #dcfce7; color: #15803d; border: 1px solid #bbf7d0; padding: 7px 15px; border-radius: 999px; font-size: 13px; font-weight: 700; }

  .grid { flex: 1; display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 24px; }
  .panel {
    background: #ffffff; border: 1px solid #dbe3ee; border-radius: 16px;
    box-shadow: 0 14px 36px rgba(15,23,42,0.06);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .wb-top {
    padding: 12px 16px; border-bottom: 1px solid #e2e8f0;
    display: flex; align-items: center; justify-content: space-between;
  }
  .wb-title { display: flex; align-items: center; gap: 8px; font-weight: 800; font-size: 14px; }
  .lang-chip { background: #eff6ff; border: 1px solid #93c5fd; color: #1d4ed8; font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 6px; }
  .wb-tabs { display: flex; border-bottom: 1px solid #e2e8f0; padding: 0 10px; background: #f8fafc; }
  .wtab { padding: 9px 12px; font-size: 12.5px; font-weight: 700; color: #64748b; position: relative; }
  .wtab-on { color: #2563eb; }
  .wtab-on::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: 0; border-bottom: 3px solid #2563eb; }

  .wb-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  .src-box { background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 9px; padding: 10px 12px; font-size: 13px; line-height: 1.55; }
  .carve-box { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; border-radius: 9px; padding: 8px 11px; font-size: 11.5px; line-height: 1.5; }
  .loc-card { border: 1px solid #e2e8f0; border-radius: 9px; padding: 9px 12px; }
  .loc-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
  .loc-tag { font-size: 12px; font-weight: 800; color: #2563eb; }
  .cp-btn { border: 1px solid #cbd5e1; border-radius: 5px; padding: 2px 8px; font-size: 11px; font-weight: 600; color: #334155; }
  .loc-txt { font-size: 13px; line-height: 1.5; color: #0f172a; }
  .hi { background: #dbeafe; color: #1e40af; padding: 0 3px; border-radius: 3px; font-weight: 700; }

  .g-head { padding: 13px 18px; border-bottom: 1px solid #e2e8f0; display: flex; justify-content: space-between; align-items: center; background: #f8fafc; }
  .g-body { padding: 14px 18px; display: flex; flex-direction: column; gap: 11px; }
  .g-card { border: 1px solid #e2e8f0; border-radius: 10px; padding: 11px 14px; }
  .g-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 7px; }
  .g-cat { background: #fef3c7; color: #b45309; font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 999px; }
  .tgrid { display: grid; grid-template-columns: 98px 1fr; gap: 4px 10px; font-size: 12.5px; }
  .tp { color: #64748b; font-weight: 700; font-size: 11.5px; }
</style>
</head>
<body>
  <div class="top">
    <div class="brand-row">
      ${iconMarkHtml(44)}
      <div>
        <div class="h1">${c.s3Title}</div>
        <div class="sub">${c.s3Sub}</div>
      </div>
    </div>
    <span class="badge-off">${c.s3Badge}</span>
  </div>

  <div class="grid">
    <div class="panel">
      <div class="wb-top">
        <div class="wb-title">${iconMarkHtml(24)}<span>${c.wbTitle}</span></div>
        <div style="display:flex;gap:8px;align-items:center;">
          <span class="lang-chip">${c.uiSwitchLabel}</span>
          <span class="cp-btn">${c.locCopyAll}</span>
        </div>
      </div>
      <div class="wb-tabs">${tabsHtml}</div>
      <div class="wb-body">
        <div class="src-box" lang="zh-Hant-HK">
          <strong>${c.locSourceLabel}</strong>請閱讀我們的私隱政策及個人資料收集聲明，或親臨香港中環荷里活道聯絡香港個人資料（私隱）專員公署，查閱《個人資料（私隱）條例》並品嚐冰糖燉雪梨。
        </div>
        <div class="carve-box" lang="zh-Hant-HK">
          <strong>${c.locCarveLabel}</strong>「中環荷里活道」 (local_street)、「香港個人資料（私隱）專員公署」 (domestic_agency)、「《個人資料（私隱）條例》」 (work_or_statute_title)、「冰糖燉雪梨」 (culinary_homograph)
        </div>
        <div class="loc-card">
          <div class="loc-head"><span class="loc-tag">${c.locProfTw}</span><span class="cp-btn">${c.locCopy}</span></div>
          <div class="loc-txt" lang="zh-Hant-TW">請閱讀我們的<span class="hi">隱私權政策</span>及個人資料收集聲明，或親臨香港<strong>中環荷里活道</strong>聯絡香港個人資料（私隱）專員公署，查閱《個人資料（私隱）條例》並品嚐<strong>冰糖燉雪梨</strong>。</div>
        </div>
        <div class="loc-card">
          <div class="loc-head"><span class="loc-tag">${c.locProfCn}</span><span class="cp-btn">${c.locCopy}</span></div>
          <div class="loc-txt" lang="zh-Hans-CN">请阅读我们的<span class="hi">隐私政策</span>及<span class="hi">个人信息</span>收集声明，或亲临香港<strong>中环荷里活道</strong>联络香港个人资料（私隐）专员公署，查阅《个人资料（私隐）条例》并品尝<strong>冰糖炖雪梨</strong>。</div>
        </div>
        <div class="loc-card">
          <div class="loc-head"><span class="loc-tag">${c.locProfSg}</span><span class="cp-btn">${c.locCopy}</span></div>
          <div class="loc-txt" lang="zh-Hans-SG">请阅读我们的<span class="hi">隐私政策</span>及<span class="hi">个人资料</span>收集声明，或亲临香港<strong>中环荷里活道</strong>联络香港个人资料（私隐）专员公署，查阅《个人资料（私隐）条例》并品尝<strong>冰糖炖雪梨</strong>。</div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="g-head">
        <strong style="font-size:14px;">${c.glossRightTitle}</strong>
      </div>
      <div class="g-body">
        <div style="font-size:11.5px;color:#64748b;font-weight:600;">${c.glossCount}</div>

        <div class="g-card">
          <div class="g-top"><strong>Privacy Policy</strong><span class="g-cat">legal_statutory</span></div>
          <div class="tgrid">
            <span class="tp">HK 繁體</span><span lang="zh-Hant-HK">私隱政策 ✓</span>
            <span class="tp">TW 繁體</span><span lang="zh-Hant-TW">隱私權政策</span>
            <span class="tp">CN / SG 简体</span><span lang="zh-Hans-CN">隐私政策</span>
          </div>
        </div>

        <div class="g-card">
          <div class="g-top"><strong>ASEAN</strong><span class="g-cat">international_org</span></div>
          <div class="tgrid">
            <span class="tp">HK / CN</span><span lang="zh-Hant-HK">東盟 / 东盟</span>
            <span class="tp">TW / MY</span><span lang="zh-Hant-TW">東協 / 东协</span>
            <span class="tp">SG 简体</span><span lang="zh-Hans-SG">亚细安</span>
          </div>
        </div>

        <div class="g-card">
          <div class="g-top"><strong>Saudi Arabia</strong><span class="g-cat">toponym</span></div>
          <div class="tgrid">
            <span class="tp">HK / CN</span><span lang="zh-Hant-HK">沙特阿拉伯</span>
            <span class="tp">TW 繁體</span><span lang="zh-Hant-TW">沙烏地阿拉伯</span>
            <span class="tp">SG / MY 简体</span><span lang="zh-Hans-MY">沙地阿拉伯</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function buildScreenshot4Html(c) {
  const tabsGuideHtml = c.wbTabs
    .map((t, idx) => `<span class="wtab ${idx === 4 ? 'wtab-on' : ''}">${t}</span>`)
    .join('');

  const yueRowsHtml = c.yueFixes
    .map(
      ([wrong, right, note]) => `
      <div class="yrow">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="ifound" lang="yue-Hant-HK">${wrong}</span>
          <span style="color:#94a3b8;font-weight:700;">→</span>
          <span class="isug" lang="yue-Hant-HK">${right}</span>
        </div>
        <span class="ynote">${note}</span>
      </div>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="${c.htmlLang}">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px; height: 800px; overflow: hidden;
    font-family: ${BASE_FONTS};
    background: radial-gradient(circle at 15% 85%, #eff6ff 0%, #f8fafc 60%, #f1f5f9 100%);
    color: #0f172a;
    padding: 34px 48px;
    display: flex; flex-direction: column; gap: 20px;
  }
  .top { display: flex; align-items: center; justify-content: space-between; }
  .brand-row { display: flex; align-items: center; gap: 15px; }
  .h1 { font-size: 26px; font-weight: 800; }
  .sub { font-size: 14px; color: #475569; margin-top: 3px; }
  .lang-banner { display: flex; gap: 6px; }
  .lchip { padding: 6px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; border: 1px solid #cbd5e1; background: #fff; color: #334155; }
  .lchip-on { background: #2563eb; color: #fff; border-color: #2563eb; }

  .grid { flex: 1; display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
  .panel {
    background: #ffffff; border: 1px solid #dbe3ee; border-radius: 16px;
    box-shadow: 0 14px 36px rgba(15,23,42,0.06);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .wb-top { padding: 12px 16px; border-bottom: 1px solid #e2e8f0; display: flex; justify-content: space-between; align-items: center; font-weight: 800; font-size: 14px; }
  .wb-tabs { display: flex; border-bottom: 1px solid #e2e8f0; padding: 0 10px; background: #f8fafc; }
  .wtab { padding: 9px 12px; font-size: 12.5px; font-weight: 700; color: #64748b; position: relative; }
  .wtab-on { color: #2563eb; }
  .wtab-on::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: 0; border-bottom: 3px solid #2563eb; }

  .pbody { padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
  .hero { background: linear-gradient(135deg, #eff6ff 0%, #ffffff 75%); border: 1px solid #bfdbfe; border-radius: 11px; padding: 14px 15px; }
  .cta-btn { display: inline-block; margin-top: 10px; background: #2563eb; color: #fff; font-weight: 700; font-size: 12.5px; padding: 7px 14px; border-radius: 8px; }
  .leg-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 9px; font-size: 12.5px; }
  .sw { font-weight: 800; padding: 1px 6px; border-radius: 3px; margin-right: 8px; }
  .sw-r { border-bottom: 2.5px solid #dc2626; background: rgba(220,38,38,0.1); color: #b91c1c; }
  .sw-a { border-bottom: 2.5px dashed #d97706; background: rgba(217,119,6,0.1); color: #b45309; }
  .sw-v { border-bottom: 2.5px dotted #7c3aed; background: rgba(124,58,237,0.1); color: #6d28d9; }

  .flag-box { background: linear-gradient(180deg, #faf8ff 0%, #ffffff 60%); border: 1px solid #ddd6fe; border-radius: 10px; padding: 12px 14px; }
  .code-row { margin-top: 7px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 10px; font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; display: flex; justify-content: space-between; }

  .yue-box { border: 2px solid #2563eb; border-radius: 12px; padding: 16px 18px; font-size: 17.5px; line-height: 1.9; background: #fff; }
  .ul-red { border-bottom: 2.5px solid #dc2626; background: rgba(220,38,38,0.09); padding: 0 1px; }
  .yrow { border: 1px solid #e2e8f0; border-radius: 9px; padding: 10px 12px; display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .ifound { background: #fef2f2; color: #b91c1c; text-decoration: line-through; padding: 2px 7px; border-radius: 5px; font-weight: 700; font-size: 13px; }
  .isug { background: #16a34a; color: #fff; padding: 2px 8px; border-radius: 5px; font-weight: 700; font-size: 13px; }
  .ynote { font-size: 11.5px; color: #64748b; font-weight: 600; }
</style>
</head>
<body>
  <div class="top">
    <div class="brand-row">
      ${iconMarkHtml(44)}
      <div>
        <div class="h1">${c.s4Title}</div>
        <div class="sub">${c.s4Sub}</div>
      </div>
    </div>
    <div class="lang-banner">
      <span class="lchip ${c.htmlLang === 'en' ? 'lchip-on' : ''}">English</span>
      <span class="lchip ${c.htmlLang === 'zh-Hant-TW' ? 'lchip-on' : ''}" lang="zh-Hant-HK">繁體（港澳／台灣）</span>
      <span class="lchip ${c.htmlLang === 'zh-Hans-CN' ? 'lchip-on' : ''}" lang="zh-Hans-CN">简体中文</span>
    </div>
  </div>

  <div class="grid">
    <div class="panel">
      <div class="wb-top">
        <div style="display:flex;align-items:center;gap:8px;">${iconMarkHtml(24)}<span>${c.wbTitle}</span></div>
        <span style="font-size:11px;color:#1d4ed8;background:#eff6ff;padding:3px 8px;border-radius:6px;border:1px solid #93c5fd;">${c.uiSwitchLabel}</span>
      </div>
      <div class="wb-tabs">${tabsGuideHtml}</div>
      <div class="pbody">
        <div class="hero">
          <div style="font-size:16px;font-weight:800;margin-bottom:4px;">${c.guideCardTitle}</div>
          <div style="font-size:12.5px;color:#334155;">${c.guideCardSub}</div>
          <span class="cta-btn">${c.guideTryBtn}</span>
        </div>

        <div class="leg-box">
          <div><span class="sw sw-r" lang="zh-Hant-HK">誤</span>${c.guideLeg1}</div>
          <div><span class="sw sw-a" lang="zh-Hant-HK">議</span>${c.guideLeg2}</div>
          <div><span class="sw sw-v">AI</span>${c.guideLeg3}</div>
        </div>

        <div class="flag-box">
          <div style="font-size:12.5px;font-weight:800;color:#4c1d95;">✦ ${c.guideStepTitle}</div>
          <div class="code-row"><span>chrome://flags/#prompt-api-for-gemini-nano</span><span style="color:#2563eb;font-weight:700;">${c.locCopy}</span></div>
          <div class="code-row"><span>chrome://on-device-internals</span><span style="color:#2563eb;font-weight:700;">${c.locCopy}</span></div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="wb-top">
        <span>${c.yueCardTitle}</span>
        <span style="background:#dbeafe;color:#1d4ed8;font-size:11px;padding:3px 9px;border-radius:999px;">↶ Undo • Fix All</span>
      </div>
      <div class="pbody">
        <div class="yue-box" lang="yue-Hant-HK">${c.yueSampleHtml}</div>
        ${yueRowsHtml}
      </div>
    </div>
  </div>
</body>
</html>`;
}

function buildSmallPromoHtml(c) {
  const isHans = c.htmlLang === 'zh-Hans-CN';
  const sampleWrong = isHans ? '立即登陆' : '注文確認';
  const sampleRight = isHans ? '立即登录' : '訂單確認';
  const sampleTail = isHans ? '在办公室' : '做得好';

  return `<!DOCTYPE html>
<html lang="${c.htmlLang}">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 440px; height: 280px; overflow: hidden;
    font-family: ${BASE_FONTS};
    background: radial-gradient(circle at 88% 85%, #4c1d95 0%, #172554 55%, #0b132b 100%);
    color: #ffffff;
    padding: 24px 26px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .head { display: flex; align-items: center; gap: 14px; }
  .title { font-size: 28px; font-weight: 800; line-height: 1.1; }
  .sub { font-size: 13px; color: #93c5fd; font-weight: 600; margin-top: 4px; }
  .demo {
    background: rgba(255,255,255,0.09); border: 1px solid rgba(255,255,255,0.18);
    border-radius: 12px; padding: 13px 16px;
    display: flex; align-items: center; gap: 9px; font-size: 16.5px; font-weight: 700;
  }
  .wrong { background: rgba(239,68,68,0.22); border-bottom: 2.5px solid #f87171; padding: 2px 7px; border-radius: 5px; }
  .right { background: #16a34a; color: #fff; padding: 2px 9px; border-radius: 6px; }
  .ai { background: rgba(139,92,246,0.28); border-bottom: 2.5px dotted #c4b5fd; padding: 2px 7px; border-radius: 5px; }
  .pills { display: flex; gap: 8px; flex-wrap: wrap; }
  .p { font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px; }
  .pg { background: rgba(22,163,74,0.25); border: 1px solid #4ade80; color: #bbf7d0; }
  .pv { background: rgba(124,58,237,0.3); border: 1px solid #a78bfa; color: #ede9fe; }
  .ps { background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.2); color: #e2e8f0; }
</style>
</head>
<body>
  <div class="head">
    ${iconMarkHtml(52)}
    <div>
      <div class="title">Corrector Ai</div>
      <div class="sub">${c.smallSub}</div>
    </div>
  </div>

  <div class="demo" lang="${c.sampleLang}">
    <span class="wrong">${sampleWrong}</span>
    <span style="color:#6ee7b7;">→</span>
    <span class="right">${sampleRight}</span>
    <span style="opacity:0.5;">•</span>
    <span class="ai">${sampleTail} ✦</span>
  </div>

  <div class="pills">
    <span class="p pg">🔒 100% Local</span>
    <span class="p pv">✦ Gemini Nano</span>
    <span class="p ps">EN • 繁 • 简</span>
  </div>
</body>
</html>`;
}

function buildMarqueePromoHtml(c) {
  const isHans = c.htmlLang === 'zh-Hans-CN';
  const boxHtml = isHans
    ? `请确认<span class="ul-r">注文確認</span>与<span class="ul-r">私隐政策</span>设置，截止今日<span class="ul-r">必需</span>完成注册，并检查<span class="ul-v">再办公室</span>文档。`
    : `請確認<span class="ul-r">注文確認</span>與<span class="ul-r">軟體</span>設定，截止今日<span class="ul-r">必需完成</span>註冊，並檢查<span class="ul-v">再辦公室</span>檔案。`;
  const fixWrong = '注文確認';
  const fixRight = isHans ? '订单确认' : '訂單確認';

  return `<!DOCTYPE html>
<html lang="${c.htmlLang}">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1400px; height: 560px; overflow: hidden;
    font-family: ${BASE_FONTS};
    background: radial-gradient(circle at 82% 80%, #5b21b6 0%, #1d4ed8 42%, #0b1736 100%);
    color: #ffffff;
    padding: 58px 76px;
    display: grid; grid-template-columns: 1.08fr 0.92fr; gap: 56px; align-items: center;
  }
  .head { display: flex; align-items: center; gap: 18px; margin-bottom: 22px; }
  .title { font-size: 50px; font-weight: 800; line-height: 1.05; }
  .sub { font-size: 17px; color: #93c5fd; font-weight: 700; margin-top: 6px; }
  .desc { font-size: 18.5px; line-height: 1.6; color: #e2e8f0; margin-bottom: 26px; }
  .pills { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
  .pill { padding: 7px 15px; border-radius: 999px; font-size: 13.5px; font-weight: 700; }
  .pg { background: rgba(22,163,74,0.28); border: 1px solid #4ade80; color: #dcfce7; }
  .pv { background: rgba(124,58,237,0.35); border: 1px solid #c4b5fd; color: #f5f3ff; }
  .ps { background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.22); color: #f1f5f9; }

  .card {
    background: #ffffff; color: #0f172a; border-radius: 20px; padding: 26px 28px;
    box-shadow: 0 28px 65px rgba(0,0,0,0.38);
    display: flex; flex-direction: column; gap: 18px;
  }
  .ctop { display: flex; justify-content: space-between; align-items: center; font-weight: 800; font-size: 15px; }
  .cprof { background: #dcfce7; color: #15803d; font-size: 12px; padding: 3px 10px; border-radius: 999px; }
  .field {
    border: 2px solid #2563eb; border-radius: 13px; padding: 18px 20px;
    font-size: 19px; line-height: 1.85;
  }
  .ul-r { border-bottom: 3px solid #dc2626; background: rgba(220,38,38,0.1); padding: 0 2px; }
  .ul-v { border-bottom: 3px dotted #7c3aed; background: rgba(124,58,237,0.12); padding: 0 2px; }
  .fixbar {
    border: 1px solid #e2e8f0; border-radius: 13px; padding: 14px 16px;
    display: flex; justify-content: space-between; align-items: center; background: #f8fafc;
  }
  .w { background: #fef2f2; color: #b91c1c; text-decoration: line-through; font-weight: 800; padding: 3px 8px; border-radius: 6px; }
  .r { background: #16a34a; color: #fff; font-weight: 800; padding: 4px 11px; border-radius: 7px; }
  .cta { background: #2563eb; color: #fff; font-weight: 800; font-size: 14px; padding: 10px 18px; border-radius: 9px; }
</style>
</head>
<body>
  <div>
    <div class="head">
      ${iconMarkHtml(68)}
      <div>
        <div class="title">Corrector Ai</div>
        <div class="sub">${c.marqueeSub}</div>
      </div>
    </div>
    <p class="desc">${c.marqueeDesc}</p>
    <div class="pills">
      <span class="pill pg">${c.marqueePill1}</span>
      <span class="pill pv">${c.marqueePill2}</span>
    </div>
    <div class="pills">
      <span class="pill ps">HK • 粵 • MO • TW • CN • SG • MY</span>
    </div>
  </div>

  <div class="card">
    <div class="ctop">
      <span>${c.marqueeCardTitle}</span>
      <span class="cprof">${isHans ? 'zh-Hans-CN • UI' : 'zh-Hant-HK • UI'}</span>
    </div>
    <div class="field" lang="${c.sampleLang}">${boxHtml}</div>
    <div class="fixbar">
      <div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:5px;" lang="${c.sampleLang}">
          <span class="w">${fixWrong}</span>
          <span style="color:#94a3b8;font-weight:800;">→</span>
          <span class="r">${fixRight}</span>
        </div>
        <div style="font-size:12.5px;color:#64748b;">${c.marqueeFixRat}</div>
      </div>
      <span class="cta">${c.marqueeFixAll}</span>
    </div>
  </div>
</body>
</html>`;
}

async function renderHtmlToRgbPng(cdp, sessionId, html, width, height, outPath) {
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false },
    sessionId
  );
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  await cdp.send('Page.navigate', { url: dataUrl }, sessionId);
  await cdp.send(
    'Runtime.evaluate',
    {
      expression: `new Promise((r) => {
        if (document.readyState === 'complete') requestAnimationFrame(() => requestAnimationFrame(r));
        else window.addEventListener('load', () => requestAnimationFrame(() => requestAnimationFrame(r)));
      })`,
      awaitPromise: true
    },
    sessionId
  );

  const shot = await cdp.send(
    'Page.captureScreenshot',
    {
      format: 'png',
      clip: { x: 0, y: 0, width, height, scale: 1 },
      fromSurface: true
    },
    sessionId
  );
  const rgbaBuf = Buffer.from(shot.data, 'base64');
  const rgb24Buf = convertPngToRgb24(rgbaBuf);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rgb24Buf);
  console.log(`  ✓ ${path.relative(REPO_ROOT, outPath)} (${width}×${height} RGB24, ${(rgb24Buf.length / 1024).toFixed(1)} KB)`);
}

async function main() {
  const chromeBin = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrector-ai-promo-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--remote-debugging-pipe',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
  );

  const cdp = new CdpPipe(chrome);

  try {
    const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true
    });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    for (const [localeKey, copy] of Object.entries(COPY)) {
      const baseDir = localeKey === 'en' ? PROMO_DIR : path.join(PROMO_DIR, localeKey);
      console.log(`Generating Chrome Web Store assets for [${localeKey}] -> ${path.relative(REPO_ROOT, baseDir)}/`);

      await renderHtmlToRgbPng(
        cdp,
        sessionId,
        buildScreenshot1Html(copy),
        1280,
        800,
        path.join(baseDir, 'screenshot-1-inline-checker.png')
      );
      await renderHtmlToRgbPng(
        cdp,
        sessionId,
        buildScreenshot2Html(copy),
        1280,
        800,
        path.join(baseDir, 'screenshot-2-popup-gemini-nano.png')
      );
      await renderHtmlToRgbPng(
        cdp,
        sessionId,
        buildScreenshot3Html(copy),
        1280,
        800,
        path.join(baseDir, 'screenshot-3-sidepanel-workbench.png')
      );
      await renderHtmlToRgbPng(
        cdp,
        sessionId,
        buildScreenshot4Html(copy),
        1280,
        800,
        path.join(baseDir, 'screenshot-4-how-to-use-guide.png')
      );
      await renderHtmlToRgbPng(
        cdp,
        sessionId,
        buildSmallPromoHtml(copy),
        440,
        280,
        path.join(baseDir, 'promo-small.png')
      );
      await renderHtmlToRgbPng(
        cdp,
        sessionId,
        buildMarqueePromoHtml(copy),
        1400,
        560,
        path.join(baseDir, 'promo-marquee.png')
      );
    }
  } finally {
    chrome.kill('SIGKILL');
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
