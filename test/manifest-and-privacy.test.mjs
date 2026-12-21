import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'test') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

test('manifest.json is valid MV3, references existing assets, and enforces local-only privacy', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.host_permissions, undefined, 'Must not declare external host_permissions');

  const csp = manifest.content_security_policy?.extension_pages || '';
  assert.ok(csp.includes("connect-src 'self'"), 'CSP must restrict connect-src to self');

  // Verify icons, popup, sidepanel, service worker, content scripts, and web accessible resources exist
  for (const iconPath of Object.values(manifest.icons || {})) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, iconPath)), `Missing icon: ${iconPath}`);
  }
  assert.ok(fs.existsSync(path.join(REPO_ROOT, manifest.action.default_popup)));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, manifest.side_panel.default_path)));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, manifest.background.service_worker)));

  for (const cs of manifest.content_scripts || []) {
    for (const jsPath of cs.js || []) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, jsPath)), `Missing content script: ${jsPath}`);
    }
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const resPath of war.resources || []) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, resPath)), `Missing web_accessible_resource: ${resPath}`);
    }
  }

  // Validate Chrome Web Store _locales and character limits
  assert.equal(manifest.default_locale, 'en');
  for (const locale of ['en', 'zh_TW', 'zh_CN']) {
    const msgPath = path.join(REPO_ROOT, '_locales', locale, 'messages.json');
    assert.ok(fs.existsSync(msgPath), `Missing locale file: ${msgPath}`);
    const msgs = JSON.parse(fs.readFileSync(msgPath, 'utf8'));
    assert.ok(msgs.extName?.message.length > 0 && msgs.extName.message.length <= 45, `${locale} extName must be <= 45 chars`);
    assert.ok(msgs.extDescription?.message.length > 0 && msgs.extDescription.message.length <= 132, `${locale} extDescription must be <= 132 chars`);
  }
});

test('extension source code makes zero outbound external network calls', () => {
  const jsFiles = walkFiles(REPO_ROOT, ['.js', '.mjs']);
  const forbiddenPatterns = [
    /fetch\s*\(\s*['"`]https?:\/\//i,
    /new\s+WebSocket\s*\(/i,
    /new\s+XMLHttpRequest\s*\(/i,
    /navigator\.sendBeacon\s*\(/i,
    /generativelanguage\.googleapis\.com/i,
    /api\.openai\.com/i
  ];

  for (const file of jsFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of forbiddenPatterns) {
      assert.equal(
        pat.test(content),
        false,
        `Forbidden external network call pattern ${pat} found in ${path.relative(REPO_ROOT, file)}`
      );
    }
  }
});

test('extension HTML and CSS adhere to Chinese BCP-47 and CJK font-stack rules from the skill', () => {
  const htmlFiles = walkFiles(REPO_ROOT, ['.html']);
  for (const file of htmlFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /\blang\s*=\s*['"]zh['"]/i.test(content),
      false,
      `Bare lang="zh" anti-pattern found in ${path.relative(REPO_ROOT, file)}`
    );
  }

  const cssFiles = walkFiles(REPO_ROOT, ['.css']);
  const jpBeforeCnRe = /font-family\s*:[^;\n{}]*(?:Hiragino\s+(?:Kaku\s+Gothic|Sans)|Yu\s*Gothic|Meiryo)[^;\n{}]*(?:PingFang|Noto\s+Sans\s+(?:CJK\s+)?(?:HK|TC|SC)|Microsoft\s+(?:JhengHei|YaHei))/i;
  for (const file of cssFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      jpBeforeCnRe.test(content),
      false,
      `Japanese-first CJK font stack found in ${path.relative(REPO_ROOT, file)}`
    );
  }
});

function readPngHeader(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be a valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf.readUInt8(24),
    colorType: buf.readUInt8(25) // 2 = RGB (no alpha), 6 = RGBA
  };
}

test('icons and Chrome Web Store promo assets match exact dimensions and RGB color specs', () => {
  for (const size of [16, 32, 48, 128]) {
    const hdr = readPngHeader(path.join(REPO_ROOT, `icons/icon${size}.png`));
    assert.equal(hdr.width, size);
    assert.equal(hdr.height, size);
  }

  const basePromos = [
    ['promo-small.png', 440, 280],
    ['promo-marquee.png', 1400, 560],
    ['screenshot-1-inline-checker.png', 1280, 800],
    ['screenshot-2-popup-gemini-nano.png', 1280, 800],
    ['screenshot-3-sidepanel-workbench.png', 1280, 800],
    ['screenshot-4-how-to-use-guide.png', 1280, 800]
  ];
  const expectedPromos = [];
  for (const prefix of ['promo', 'promo/zh_TW', 'promo/zh_CN']) {
    for (const [file, w, h] of basePromos) {
      expectedPromos.push([`${prefix}/${file}`, w, h]);
    }
  }
  for (const [relPath, w, h] of expectedPromos) {
    const hdr = readPngHeader(path.join(REPO_ROOT, relPath));
    assert.equal(hdr.width, w, `${relPath} width must be ${w}`);
    assert.equal(hdr.height, h, `${relPath} height must be ${h}`);
    assert.equal(hdr.colorType, 2, `${relPath} must be 24-bit RGB without alpha channel (colorType=2)`);
  }
});

test('release ZIP archive builds cleanly and excludes all dev, doc, and OS metadata files', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  execFileSync('bash', [path.join(REPO_ROOT, 'scripts/package.sh')], { cwd: REPO_ROOT, stdio: 'pipe' });

  const zipPath = path.join(REPO_ROOT, 'dist', `corrector-ai-v${manifest.version}.zip`);
  assert.ok(fs.existsSync(zipPath), `Expected release archive at ${zipPath}`);

  const stat = fs.statSync(zipPath);
  assert.ok(stat.size > 0 && stat.size < 10 * 1024 * 1024, 'Release ZIP must be non-empty and under 10 MB');

  const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  assert.ok(listing.includes('manifest.json'), 'ZIP must contain manifest.json at root');
  assert.ok(listing.includes('_locales/en/messages.json'), 'ZIP must contain default locale messages');

  const forbiddenPrefixes = ['.git/', 'node_modules/', 'test/', 'demo/', 'promo/', 'scripts/', 'dist/', '__MACOSX/'];
  const forbiddenExact = new Set(['CHROMEWEBSTORE.md', 'README.md', 'PRIVACY.md', 'package.json', 'package-lock.json', '.gitignore']);

  for (const entry of listing) {
    assert.equal(forbiddenExact.has(entry), false, `Forbidden file packaged in ZIP: ${entry}`);
    for (const prefix of forbiddenPrefixes) {
      assert.equal(entry.startsWith(prefix), false, `Forbidden directory packaged in ZIP: ${entry}`);
    }
    assert.equal(entry.endsWith('.DS_Store'), false, `macOS .DS_Store packaged in ZIP: ${entry}`);
    assert.equal(entry.endsWith('.map'), false, `Source map packaged in ZIP: ${entry}`);
  }
});

test('security audit: zero leaked API keys or credentials and anti-fingerprinting enabled', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  for (const war of manifest.web_accessible_resources || []) {
    assert.equal(war.use_dynamic_url, true, 'web_accessible_resources must set use_dynamic_url: true');
  }

  const allTextFiles = walkFiles(REPO_ROOT, ['.js', '.mjs', '.json', '.html', '.css', '.md', '.sh', '.yml']);
  const secretPatterns = [
    /\bAIza[0-9A-Za-z_-]{35}\b/,
    /\bsk-[A-Za-z0-9]{20,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
    /\bglpat-[A-Za-z0-9_-]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/
  ];

  for (const file of allTextFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of secretPatterns) {
      assert.equal(
        pat.test(content),
        false,
        `Potential secret pattern ${pat} detected in ${path.relative(REPO_ROOT, file)}`
      );
    }
  }

  // Verify settings schema whitelisting rejects unexpected keys (including legacy standard) and invalid hostnames
  const { mergeSettings, saveSettings } = await import('../core/settings.js');
  const polluted = mergeSettings({
    enabled: 'not-a-bool',
    profile: '<script>alert(1)</script>',
    standard: 'evil',
    arbitraryInjectedKey: 'should-be-dropped',
    disabledCategories: ['kanji_bleed', 'unknown_cat'],
    disabledHosts: ['  Example.COM ', 'https://evil.test/path', '<img onerror=alert(1)>', 'sub.domain.hk']
  });
  assert.equal(polluted.enabled, true);
  assert.equal(polluted.profile, 'zh-Hant-HK');
  assert.equal('standard' in polluted, false);
  assert.equal('arbitraryInjectedKey' in polluted, false);
  assert.deepEqual(polluted.disabledCategories, ['kanji_bleed']);
  assert.deepEqual(polluted.disabledHosts, ['example.com', 'sub.domain.hk']);

  // Verify concurrent saveSettings calls serialize cleanly without clobbering earlier writes
  let mockStore = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ ...mockStore }),
        set: async (patch) => {
          await new Promise((r) => setTimeout(r, 15));
          Object.assign(mockStore, patch);
        }
      }
    }
  };
  try {
    await Promise.all([
      saveSettings({ profile: 'zh-Hant-TW' }),
      saveSettings({ ignoredTerms: ['測試詞'] }),
      saveSettings({ showAdvisories: false })
    ]);
    assert.equal(mockStore.correctorAiSettings.profile, 'zh-Hant-TW');
    assert.deepEqual(mockStore.correctorAiSettings.ignoredTerms, ['測試詞']);
    assert.equal(mockStore.correctorAiSettings.showAdvisories, false);
  } finally {
    delete globalThis.chrome;
  }

  // Verify zero innerHTML usage across all extension JS files (Trusted Types & DOM XSS safe)
  const extJsFiles = walkFiles(REPO_ROOT, ['.js']);
  for (const jsFile of extJsFiles) {
    const src = fs.readFileSync(jsFile, 'utf8');
    assert.equal(
      /\.innerHTML\b/.test(src),
      false,
      `innerHTML prohibited in ${path.relative(REPO_ROOT, jsFile)} (use createElement + textContent + replaceChildren)`
    );
  }

  // Verify user-facing UI surfaces do not expose the removed Normative Standard switcher
  for (const relUi of ['popup/popup.html', 'sidepanel/sidepanel.html', 'content/content.js']) {
    const uiSrc = fs.readFileSync(path.join(REPO_ROOT, relUi), 'utf8');
    assert.equal(/UI \/ Commercial/i.test(uiSrc), false, `${relUi} must not expose UI / Commercial switcher`);
    assert.equal(/data-standard/i.test(uiSrc), false, `${relUi} must not contain data-standard controls`);
  }
});
