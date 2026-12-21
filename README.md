# Corrector Ai — Local Chinese & Cantonese Checker (Chrome Extension)

[![CI](https://github.com/seventhmoon/chinese-locale-checker-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/seventhmoon/chinese-locale-checker-extension/actions/workflows/ci.yml)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-2563eb)
![100% Local](https://img.shields.io/badge/Privacy-100%25%20Local%20%7C%20Zero%20Cloud-15803d)

A **100% local, zero-cloud** Manifest V3 Chrome extension for real-time **Chinese (`zh-*`)** and **Written Cantonese (`yue-Hant-HK`)** orthography, regional vocabulary, and grammar checking inside web text fields (`<input>`, `<textarea>`, and `contenteditable`) and a built-in **Side Panel Workbench**.

Powered by **on-device Chrome Gemini Nano AI** (`LanguageModel`) and the deterministic 4-axis linguistic rule shards of [`seventhmoon/chinese-locale-and-orthography`](https://github.com/seventhmoon/chinese-locale-and-orthography).

---

## Screenshots

| Inline Webpage Checker | Toolbar Popup & Engine Controls |
| :---: | :---: |
| ![Inline Checker](promo/screenshot-1-inline-checker.png) | ![Toolbar Popup](promo/screenshot-2-popup-gemini-nano.png) |

| Side Panel Workbench (Localizer & Glossary) | Interactive How-to-Use Guide |
| :---: | :---: |
| ![Side Panel Workbench](promo/screenshot-3-sidepanel-workbench.png) | ![How to Use Guide](promo/screenshot-4-how-to-use-guide.png) |

---

## Quick Start — How to Use

### 1. Real-Time Checking on Any Webpage
Click into any standard text box or rich-text editor (Gmail, Notion, GitHub, Reddit, X, Threads, LinkedIn, web forums) and type Chinese or Cantonese:

- **Solid Red Underline** — Certain deterministic error (Japanese Kanji bleed, Simplified-to-Traditional 1-to-many trap, typo, or cross-region vocabulary mismatch).
- **Dashed Amber Underline** — Context-dependent advisory (quote style, `你`/`您` formality mixing, or commercial vs. official glyph guidance).
- **Dotted Violet Underline** — On-device Gemini Nano contextual grammar, homophone (`在`/`再`, `的`/`得`/`地`), or natural phrasing suggestion.

**Actions inside any text box:**
- **Hover or click any underline** to apply a 1-click replacement, **Ignore** the word permanently, **Dismiss** the finding, or **Report** a false positive.
- **Click the floating corner `正` pill** to view all findings, switch your regional profile / normative standard / engine mode on the fly, run **Fix All**, trigger **✦ Gemini Nano**, or jump to **Workbench ↗**.
- **IME-safe:** Checking automatically pauses during active Cangjie, Quick, Pinyin, Zhuyin, or Jyutping composition (`compositionstart` / `compositionend`).

### 2. Right-Click Menu & Side Panel Workbench
Highlight text on any webpage → right-click → **Check Chinese / Cantonese with Corrector Ai** (or click **Open Workbench** in the toolbar popup) to access five built-in tools:

1. **Checker** — Paste or load regional sample presets, run 1-click **Fix All Certain**, **Undo**, **✦ Gemini Nano Check**, and **✦ Nano Polish** (supports long documents via automatic chunking).
2. **Localizer** — Convert copy across all **7 regional profiles** simultaneously (HK, HK Cantonese, MO, TW, CN, SG, MY) while preserving proper nouns, street names, agencies, `《titles》`, and culinary homographs, with 1-click **Copy All (Markdown)**.
3. **Glossary** — Browse or search bundled official statutory, organization, toponym, and software terms offline (including cross-region lookup such as `內存`, `緩存`, `默認`, `Privacy Policy`, `ASEAN`, `taxi`) with click-to-copy.
4. **Ignored** — Manage your personal locally stored ignored words.
5. **Guide** — Interactive walkthrough, underline color legend, 1-click copyable Chrome AI flag URLs, and feedback shortcuts.

### 3. Switchable Interface Language
Switch the entire extension UI anytime (Popup, Side Panel, In-Page Popover, and Context Menus) between **🌐 Auto (Browser)**, **繁體（香港／粵）**, **繁體（台灣）**, **简体中文**, and **English**.

---

## Choosing Your Checking Engine

Corrector Ai offers a **3-way Checking Engine** selector in the Toolbar Popup, Side Panel Checker, and In-Page Popover:

| Engine Mode | Default | Best For | Requirements |
| :--- | :---: | :--- | :--- |
| **Nano Only** (`nano_only`) | ✅ Yes | Contextual grammar, homophones (`在`/`再`, `的`/`得`/`地`), natural phrasing with minimal rigid dictionary noise | Chrome 138+ desktop with local Gemini Nano model `Ready` |
| **Rules + Nano** (`hybrid`) | — | Maximum coverage: instant deterministic codepoint/lexicon rules + on-device AI contextual checks | Rules work everywhere; Nano layers on when `Ready` |
| **Rules Only** (`rules`) | — | Instant (`<2ms`) offline checking on any Chrome version, strict HK EDB / TW MoE / LSHK / TGH glyph & statutory compliance | Any desktop Chrome (100% offline, zero AI download) |

> **Tip:** If your browser does not have Chrome's local Gemini Nano model downloaded yet, both the Side Panel Checker and In-Page Popover show a 1-click **Switch to Rules + Nano** button so you can start proofreading offline immediately.

### Setting Up On-Device Gemini Nano (Chrome 138+ Desktop)
Chrome's built-in Prompt API (`LanguageModel`) runs Gemini Nano locally on **Chrome 138+ Desktop** (Windows 10/11, macOS 13+, Linux, or Chromebook Plus with ≥ 4 GB VRAM or ≥ 16 GB RAM & 4+ CPU cores, and ≥ 22 GB free disk space):

1. Open `chrome://flags/#prompt-api-for-gemini-nano` and set it to **Enabled** (if not already enabled by default).
2. Open `chrome://flags/#optimization-guide-on-device-model` and set it to **Enabled** (or **Enabled BypassPerfRequirement**), then relaunch Chrome.
3. Click the **Corrector Ai** toolbar icon and click **Download / Prepare Model** if the status badge shows `Downloadable`.
4. Check Chrome's local model status anytime at `chrome://on-device-internals`.

---

## 7 Regional Profiles & Normative Standards

Unlike binary Simplified/Traditional converters, Corrector Ai checks four orthogonal axes: **Regional Profile**, **Normative Standard (`UI / Commercial` vs `Official / Educational`)**, **Written Register (`書面語` vs `粵文`)**, and **Script (`Hant` vs `Hans`)**.

| Profile | Region / Variety | UI / Commercial Examples | Official / Educational Examples |
| :--- | :--- | :--- | :--- |
| `zh-Hant-HK` | Hong Kong Traditional (書面語) | `帳戶`, `群組`, `身份驗證`, `軟件`, `記憶體`, `私隱政策`, `…` | HK EDB: `賬戶`, `羣組`, `身分驗證`, `着` vs `著`, `裏`, `温`, `衞`, `麪`, `……` |
| `yue-Hant-HK` | Hong Kong Written Cantonese (粵文) | Conventional `俾`, `哂`, `試吓`, `宜家`, `軟件`, `…` | LSHK 正字: `畀`, `晒`, `試下`, `而家`, `噉樣`, `瞓覺`, `返工`, `撳掣`, `𠝹刀`, `……` |
| `zh-Hant-MO` | Macau Traditional (書面語) | `帳戶`, `群組`, `軟件`, `私隱政策`, `著作權`, `…` | HK EDB glyphs, Macau statutory `著作權`, `……` |
| `zh-Hant-TW` | Taiwan Traditional (書面語) | `帳戶`, `身分`, `軟體`, `記憶體`, `隱私權政策`, `裡`, `溫`, `…` | TW MoE: noun `計畫`, `澈底` advisory, `著`, `東協`, `沙烏地阿拉伯`, `……` |
| `zh-Hans-CN` | Mainland China Simplified | `默认`, `设置`, `软件`, `内存`, `隐私政策`, `个人信息`, `…` | PRC TGH / W3C `clreq`: `……`, curly quotes `“…”`, `东盟`, `沙特阿拉伯` |
| `zh-Hans-SG` | Singapore Simplified (华语) | `软件`, `内存`, `隐私政策`, `个人资料`, `德士`, `…` | `亚细安` (ASEAN), `个人资料`, `……`, curly quotes `“…”` |
| `zh-Hans-MY` | Malaysia Simplified (华语) | `软件`, `内存`, `隐私政策`, `个人资料`, `德士`, `…` | `东协` / `东盟`, `沙地阿拉伯`, `纽西兰`, `……` |

### Key Offline Checks & Protected Carve-Outs
- **Checks:** Japanese Kanji / Shinjitai / Kokuji bleed (`値`/`歩`/`黒`/`税込`/`読込`/`注文確認`/`の`), 1-to-many `Hans → Hant` traps (`發`/`髮`, `後`/`后`, `乾`/`幹`/`干`, `復`/`複`, `歷`/`曆`, `請稍候`), collocations (`迫不及待`, `截至`/`截止`, `必須`/`必需`, `登入`/`登陸`, `您們`, mixed `你`/`您`), 2,100+ disjoint 1-to-1 script bleed checks, regional vocabulary, statutory/toponym names, and formal SWC Cantonese calques (`走先`, `好過預期`, `給一份報告我`).
- **Protected Carve-Outs:** Automatically preserves domestic agency titles (`香港個人資料（私隱）專員公署`), local street names (`中環荷里活道`), statutory names (`香港身份證`), `《book/statute titles》`, culinary homographs (`冰糖燉雪梨`), HK trade terms (`公証行`), code spans, URLs, Kana/Hangul spans, and placeholders (`%1$s`, `{var}`).

---

## Reporting False Positives & Localization Mistakes

Spot a false positive, missed error, or regional localization mistake?
- Click **Report** on any in-page issue card, Checker finding card, Localizer profile card, or Glossary entry—or click **Report Issue** in the Popup footer / Guide tab.
- Corrector Ai opens a **prefilled GitHub issue form** in a new browser tab with the rule ID, profile, standard, engine mode, extension version, and a short surrounding snippet so you can **review and redact** before submitting.
- You can also file issues directly via our [GitHub Issue Templates](https://github.com/seventhmoon/chinese-locale-checker-extension/issues/new/choose).

---

## Troubleshooting & FAQ

- **Why don't inline underlines appear on `chrome://` pages, the Chrome Web Store, or Google Docs?**
  Chrome restricts extensions from running content scripts on internal browser pages and the Web Store, and Google Docs uses a canvas renderer rather than standard DOM text inputs. Paste text into the **Side Panel Workbench → Checker** tab instead.
- **How do I disable Corrector Ai on a specific website?**
  Click the Corrector Ai toolbar icon and click **Pause on site**.
- **Gemini Nano says `Unavailable` or `Downloadable`—can I still use the extension?**
  Yes! Click **Switch to Rules + Nano** (or select **Rules Only**) to run all deterministic orthography, regional lexicon, and Cantonese rules 100% offline with zero AI download.

---

## 100% Local-Only Privacy Guarantee

- **Zero background network requests:** `manifest.json` declares **no external `host_permissions`** and enforces `content_security_policy.extension_pages: "script-src 'self'; object-src 'self'; connect-src 'self';"`.
- All deterministic rules and JSON shards are bundled inside the extension package, and Gemini Nano executes strictly on-device via Chrome's browser-managed `LanguageModel` API.
- Clicking a **Report** button only opens a prefilled GitHub URL in a new browser tab on explicit user action.
- Automated privacy tests (`test/manifest-and-privacy.test.mjs`) verify zero outbound network calls on every CI run. See [PRIVACY.md](PRIVACY.md).

---

## Installation (Load Unpacked — Zero Build Step)

1. Clone this repository:
   ```bash
   git clone https://github.com/seventhmoon/chinese-locale-checker-extension.git
   ```
2. Open Chrome (`chrome://extensions`) and enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the cloned folder.
4. Serve [`demo/test-page.html`](demo/test-page.html) locally (e.g., `python3 -m http.server 8000` → open `http://localhost:8000/demo/test-page.html`) and click into any text field to test immediately.

---

## Development, Testing & Distribution

```bash
# Run full unit, parity, Gemini Nano mock, issue-report, CWS asset, privacy & headless Chrome E2E test suite
npm test

# Build Chrome Web Store distribution archive (dist/corrector-ai-v1.1.0.zip)
npm run package

# Sync updated rule shards from a local checkout of seventhmoon/chinese-locale-and-orthography
bash scripts/sync-skill-data.sh /path/to/chinese-locale-and-orthography
```

See [CHROMEWEBSTORE.md](CHROMEWEBSTORE.md) for the complete Chrome Web Store submission kit (localized store copy in `_locales/en`, `_locales/zh_TW`, `_locales/zh_CN`, permissions justifications, privacy disclosures, and promo assets in `promo/`).

## License

[MIT](LICENSE)
