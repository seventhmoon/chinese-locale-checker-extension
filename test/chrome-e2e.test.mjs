import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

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
      // try next
    }
  }
  return null;
}

/**
 * Minimal zero-dependency Chrome DevTools Protocol client over --remote-debugging-pipe.
 */
class CdpPipeClient {
  constructor(proc) {
    this.proc = proc;
    this.pipeWrite = proc.stdio[3];
    this.pipeRead = proc.stdio[4];
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = [];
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
          if (msg.error) {
            reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`));
          } else {
            resolve(msg.result);
          }
        } else if (msg.method) {
          for (const fn of this.eventListeners) fn(msg);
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

  onEvent(fn) {
    this.eventListeners.push(fn);
  }

  async evalInSession(sessionId, expression, contextId = undefined) {
    const params = {
      expression,
      awaitPromise: true,
      returnByValue: true
    };
    if (contextId !== undefined) {
      params.contextId = contextId;
    }
    const res = await this.send('Runtime.evaluate', params, sessionId);
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime exception in page: ${res.exceptionDetails.text} ${
          res.exceptionDetails.exception?.description || ''
        }`
      );
    }
    return res.result?.value;
  }

  async trustedClick(sessionId, x, y) {
    await this.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
      sessionId
    );
    await this.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
      sessionId
    );
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

const CHROME_BIN = findChromeBinary();

test(
  'End-to-End Chrome Browser Test: Unpacked Extension, Popup, Side Panel & In-Page Content Script',
  { skip: !CHROME_BIN ? 'Chrome binary not installed' : false, timeout: 45000 },
  async () => {
    // 1. Start local HTTP server serving demo/test-page.html
    const demoHtml = fs.readFileSync(path.join(REPO_ROOT, 'demo/test-page.html'), 'utf8');
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(demoHtml);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const testPageUrl = `http://127.0.0.1:${port}/demo/test-page.html`;

    // 2. Launch headless Chrome with CDP pipe + unsafe extension debugging
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrector-ai-e2e-'));
    const chrome = spawn(
      CHROME_BIN,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,900',
        '--enable-unsafe-extension-debugging',
        '--remote-debugging-pipe',
        `--user-data-dir=${userDataDir}`,
        'about:blank'
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
    );

    const cdp = new CdpPipeClient(chrome);
    const runtimeExceptions = [];
    cdp.onEvent((evt) => {
      if (evt.method === 'Runtime.exceptionThrown') {
        runtimeExceptions.push(evt.params.exceptionDetails);
      }
    });

    try {
      // 3. Load unpacked Corrector Ai extension via CDP
      let loadRes;
      try {
        loadRes = await cdp.send('Extensions.loadUnpacked', { path: REPO_ROOT });
      } catch (err) {
        // Older Chrome versions without Extensions.loadUnpacked
        if (/wasn't found/i.test(err.message)) return;
        throw err;
      }
      const extId = loadRes.id;
      assert.ok(extId && extId.length === 32, `Expected 32-char extension ID, got ${extId}`);

      // Wait for background service worker target to register
      const swTarget = await waitFor(
        async () => {
          const { targetInfos } = await cdp.send('Target.getTargets');
          return targetInfos.find(
            (t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`)
          );
        },
        { label: 'extension background service worker' }
      );
      assert.ok(swTarget, 'Service worker started');

      // 4. Test Popup Page in Real Chrome
      const popupTarget = await cdp.send('Target.createTarget', {
        url: `chrome-extension://${extId}/popup/popup.html`
      });
      const { sessionId: popupSession } = await cdp.send('Target.attachToTarget', {
        targetId: popupTarget.targetId,
        flatten: true
      });
      await cdp.send('Runtime.enable', {}, popupSession);

      const popupInfo = await waitFor(
        async () =>
          cdp.evalInSession(
            popupSession,
            `(() => {
              const sel = document.getElementById('select-profile');
              const langSel = document.getElementById('select-ui-lang');
              if (langSel && langSel.value !== 'en') {
                langSel.value = 'en';
                langSel.dispatchEvent(new Event('change', { bubbles: true }));
              }
              const nanoBadge = document.getElementById('nano-status-badge')?.textContent?.trim();
              if (!sel || sel.options.length < 7 || !nanoBadge || nanoBadge === 'Checking…') return null;
              const activeEngineMode = document.querySelector('[data-engine-mode][aria-pressed="true"]')?.dataset?.engineMode;
              return {
                title: document.querySelector('.brand-title')?.textContent?.trim(),
                profileCount: sel.options.length,
                selectedProfile: sel.value,
                activeEngineMode,
                standardButtons: document.querySelectorAll('[data-standard]').length,
                nanoBadge,
                hasReportBtn: Boolean(document.getElementById('btn-report-issue'))
              };
            })()`
          ),
        { label: 'popup initialization & Gemini Nano availability check' }
      );
      assert.equal(popupInfo.title, 'Corrector Ai');
      assert.equal(popupInfo.profileCount, 7);
      assert.equal(popupInfo.selectedProfile, 'zh-Hant-HK');
      assert.equal(popupInfo.activeEngineMode, 'nano_only', 'Nano Only must be the default engine mode');
      assert.equal(popupInfo.standardButtons, 0, 'Normative Standard toggle must be removed from popup');
      assert.equal(popupInfo.hasReportBtn, true, 'Popup should include Report Issue button');
      assert.ok(['Ready', 'Downloadable', 'Downloading…', 'Unavailable'].includes(popupInfo.nanoBadge));

      // 4b. Test live Chinese UI language switching in Popup (en -> zh-Hant-HK -> zh-Hans -> en)
      const switchedHk = await waitFor(
        async () =>
          cdp.evalInSession(
            popupSession,
            `(() => {
              const langSel = document.getElementById('select-ui-lang');
              if (langSel.value !== 'zh-Hant-HK') {
                langSel.value = 'zh-Hant-HK';
                langSel.dispatchEvent(new Event('change', { bubbles: true }));
                return null;
              }
              const sub = document.getElementById('i18n-brand-sub')?.textContent;
              return document.documentElement.lang === 'zh-Hant-HK' && sub?.includes('正字校對') ? sub : null;
            })()`
          ),
        { label: 'popup UI language switch to zh-Hant-HK' }
      );
      assert.ok(switchedHk.includes('正字校對'));

      // Switch back to English for deterministic assertions below
      await cdp.evalInSession(
        popupSession,
        `(() => {
          const langSel = document.getElementById('select-ui-lang');
          langSel.value = 'en';
          langSel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`
      );

      // 5. Test Side Panel Workbench in Real Chrome
      const spTarget = await cdp.send('Target.createTarget', {
        url: `chrome-extension://${extId}/sidepanel/sidepanel.html`
      });
      const { sessionId: spSession } = await cdp.send('Target.attachToTarget', {
        targetId: spTarget.targetId,
        flatten: true
      });
      await cdp.send('Runtime.enable', {}, spSession);

      // Wait for shards to load in Side Panel, then exercise Sample -> Fix All -> Localizer -> Glossary -> Ignored
      await waitFor(
        async () =>
          cdp.evalInSession(
            spSession,
            `document.getElementById('chk-profile')?.options?.length === 7`
          ),
        { label: 'sidepanel initialization' }
      );

      const workbenchCheck = await cdp.evalInSession(
        spSession,
        `(async () => {
          const hasRemovedStandardSelects = Boolean(
            document.getElementById('chk-standard') ||
            document.getElementById('loc-standard') ||
            document.getElementById('gloss-standard')
          );
          // Verify Nano Only is selected by default in Checker
          const initialEngineMode = document.getElementById('chk-engine-mode')?.value;

          // Exercise Guide tab -> verify Report buttons & click "Try Interactive Example in Checker"
          document.querySelector('[data-tab="guide"]').click();
          const guideVisible = !document.getElementById('tab-guide').hasAttribute('hidden');
          const hasGuideReportBtns =
            Boolean(document.getElementById('btn-guide-report-l10n')) &&
            Boolean(document.getElementById('btn-guide-report-bug'));
          document.getElementById('btn-try-demo-now').click();

          // In Nano Only mode, deterministic rules must NOT run
          const nanoOnlyCardCount = document.querySelectorAll('#chk-results .card').length;
          const nanoOnlySummary = document.getElementById('chk-summary').textContent;

          // Switch engine mode to 'hybrid' (Rules + Nano) and await storage sync
          const engSel = document.getElementById('chk-engine-mode');
          engSel.value = 'hybrid';
          engSel.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 80));

          const beforeCount = document.querySelectorAll('#chk-results .card').length;
          const checkerReportBtns = document.querySelectorAll('#chk-results .link-btn-report').length;
          document.getElementById('btn-fix-all').click();
          const afterSummary = document.getElementById('chk-summary').textContent;
          const afterValue = document.getElementById('chk-input').value;
          const fixAllDisabled = document.getElementById('btn-fix-all').disabled;
          const undoAvailable = !document.getElementById('btn-undo-chk').hidden;

          // Localizer tab (all 7 profiles)
          document.getElementById('btn-loc-sample').click();
          const localeCards = document.querySelectorAll('#loc-outputs .locale-card').length;
          const localeReportBtns = document.querySelectorAll('#loc-outputs [data-action="report-l10n"]').length;
          const carveoutText = document.getElementById('loc-carveouts').textContent;

          // Glossary tab
          const glossInput = document.getElementById('gloss-query');
          glossInput.value = 'ASEAN';
          glossInput.dispatchEvent(new Event('input', { bubbles: true }));
          const glossText = document.getElementById('gloss-results').textContent;
          const glossReportBtns = document.querySelectorAll('#gloss-results .link-btn-report').length;

          return {
            hasRemovedStandardSelects,
            initialEngineMode,
            nanoOnlyCardCount,
            nanoOnlySummary,
            guideVisible,
            hasGuideReportBtns,
            beforeCount,
            checkerReportBtns,
            afterSummary,
            afterValue,
            fixAllDisabled,
            undoAvailable,
            localeCards,
            localeReportBtns,
            carveoutText,
            glossText,
            glossReportBtns
          };
        })()`
      );
      assert.equal(workbenchCheck.hasRemovedStandardSelects, false, 'Standard selects must be removed from Side Panel');
      assert.equal(workbenchCheck.initialEngineMode, 'nano_only', 'Side Panel Checker should default to nano_only');
      assert.equal(workbenchCheck.nanoOnlyCardCount, 0, 'Nano Only mode must skip deterministic rules');
      assert.ok(workbenchCheck.nanoOnlySummary.includes('Nano Only'), `Expected Nano Only prompt, got ${workbenchCheck.nanoOnlySummary}`);
      assert.equal(workbenchCheck.guideVisible, true, 'Guide tab should render cleanly');
      assert.equal(workbenchCheck.hasGuideReportBtns, true, 'Guide tab should include report issue buttons');
      assert.ok(workbenchCheck.beforeCount >= 8, 'Hybrid mode should flag multiple rule defects in official mode');
      assert.equal(workbenchCheck.checkerReportBtns, workbenchCheck.beforeCount, 'Each finding card should have a Report button');
      assert.equal(workbenchCheck.fixAllDisabled, true, 'Fix All Certain button disables once 0 certain remain');
      assert.equal(workbenchCheck.undoAvailable, true, 'Undo button should appear after Fix All');
      assert.ok(workbenchCheck.afterValue.includes('賬戶群組完成身分驗證'), '帳戶->賬戶 and 身份->身分 fixed while 群組 is preserved');
      assert.ok(workbenchCheck.afterValue.endsWith('載入中……'), 'Single ellipsis fixed to clreq ……');
      assert.equal(workbenchCheck.localeCards, 7, 'Localizer should output all 7 regional profiles');
      assert.ok(workbenchCheck.carveoutText.includes('中環荷里活道'));
      assert.ok(workbenchCheck.glossText.includes('亚细安') && workbenchCheck.glossText.includes('東協'));
      assert.ok(workbenchCheck.glossReportBtns >= 1, 'Glossary entries should have Report buttons');

      // Simulate right-click context menu selection while on Glossary tab -> should auto-switch to Checker tab!
      await cdp.evalInSession(
        spSession,
        `(async () => {
          document.querySelector('[data-tab="glossary"]').click();
          await chrome.storage.local.set({
            correctorAiPendingSelection: { text: '請在軟體清理緩存', timestamp: Date.now() }
          });
        })()`
      );
      const pendingHandled = await waitFor(
        async () =>
          cdp.evalInSession(
            spSession,
            `(() => {
              const active = document.querySelector('.tab-btn.active')?.dataset?.tab;
              const cards = document.querySelectorAll('#chk-results .card').length;
              return active === 'checker' && cards === 2 ? true : null;
            })()`
          ),
        { label: 'context menu selection auto-routing to Checker tab' }
      );
      assert.equal(pendingHandled, true);

      // 6. Test In-Page Content Script on <input>, <textarea>, and <div contenteditable="true">
      const pageTarget = await cdp.send('Target.createTarget', { url: testPageUrl });
      const { sessionId: pageSession } = await cdp.send('Target.attachToTarget', {
        targetId: pageTarget.targetId,
        flatten: true
      });

      const candidateContextIds = [];
      cdp.onEvent((evt) => {
        if (evt.sessionId === pageSession && evt.method === 'Runtime.executionContextCreated') {
          const ctx = evt.params?.context;
          if (ctx && (ctx.auxData?.isDefault === false || String(ctx.origin || '').startsWith('chrome-extension://'))) {
            candidateContextIds.push(ctx.id);
          }
        }
      });

      await cdp.send('Page.enable', {}, pageSession);
      await cdp.send('Runtime.enable', {}, pageSession);

      // Wait for test page document to finish loading and content script isolated world to initialize
      await waitFor(
        async () => cdp.evalInSession(pageSession, `document.readyState === 'complete'`),
        { label: 'test page document_idle ready' }
      );

      const isolatedCtxId = await waitFor(
        async () => {
          for (const ctxId of candidateContextIds) {
            try {
              const loaded = await cdp.evalInSession(
                pageSession,
                `Boolean(window.__CORRECTOR_AI_LOADED__)`,
                ctxId
              );
              if (loaded) return ctxId;
            } catch {
              // ignore stale context
            }
          }
          return null;
        },
        { label: 'content script ISOLATED world execution context' }
      );

      const clickShadowButton = async (selector) => {
        const pt = await waitFor(
          async () =>
            cdp.evalInSession(
              pageSession,
              `(() => {
                const el = window.__CORRECTOR_AI_SHADOW_ROOT__?.querySelector(${JSON.stringify(selector)});
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (r.width < 2 || r.height < 2) return null;
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              })()`,
              isolatedCtxId
            ),
          { label: `visible shadow button ${selector}` }
        );
        await cdp.trustedClick(pageSession, pt.x, pt.y);
      };

      // Verify content script runs in Chrome's ISOLATED world (not leaking globals into MAIN world)
      const leakedMainGlobal = await cdp.evalInSession(
        pageSession,
        `Boolean(window.__CORRECTOR_AI_LOADED__ || window.__CORRECTOR_AI_SHADOW_ROOT__)`
      );
      assert.equal(leakedMainGlobal, false, 'Content script must stay strictly in ISOLATED world');

      // Inject hostile host-page CSS (`span { margin: 24px !important; padding: 18px !important; }`)
      // and an embedded contenteditable="false" chip inside #f-ce to prove Shadow DOM & TreeWalker resilience!
      await cdp.evalInSession(
        pageSession,
        `(() => {
          const hostile = document.createElement('style');
          hostile.textContent = 'div span { margin: 24px !important; padding: 18px !important; }';
          document.head.appendChild(hostile);

          const ce = document.getElementById('f-ce');
          const chip = document.createElement('span');
          chip.setAttribute('contenteditable', 'false');
          chip.id = 'non-editable-chip';
          chip.textContent = '【注文確認】';
          ce.appendChild(chip);
        })()`
      );

      // 6a. Focus single-line <input id="f-input">, verify closed Shadow DOM & underline geometry
      const inputAudit = await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const inp = document.getElementById('f-input');
              if (document.activeElement !== inp) {
                inp.focus();
                inp.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
              }
              const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
              if (!sr) return null;
              const uls = [...sr.querySelectorAll('.zh-ul')];
              if (uls.length === 0) return null;
              const inpRect = inp.getBoundingClientRect();
              const ulRects = uls.map((u) => u.getBoundingClientRect());
              const allInsideInput = ulRects.every(
                (r) =>
                  r.width >= 2 &&
                  r.left >= inpRect.left - 1 &&
                  r.right <= inpRect.right + 1 &&
                  r.top >= inpRect.top &&
                  r.bottom <= inpRect.bottom + 1
              );
              const pillCount = sr.querySelector('.zh-pill-count')?.textContent;
              return { ulCount: uls.length, allInsideInput, pillCount };
            })()`,
            isolatedCtxId
          ),
        { label: '<input> inline underlines and pill' }
      );
      assert.ok(inputAudit.ulCount >= 6, `Expected >= 6 visible underlines in <input>, got ${inputAudit.ulCount}`);
      assert.equal(inputAudit.allInsideInput, true, 'All <input> underlines must lie strictly inside <input> rect despite hostile page CSS');
      assert.ok(Number(inputAudit.pillCount) >= 11, `Expected >= 11 defects, got ${inputAudit.pillCount}`);

      // Verify Shadow DOM is CLOSED (shadowHost.shadowRoot === null in page MAIN world!)
      const mainWorldShadowRoot = await cdp.evalInSession(
        pageSession,
        `document.getElementById('corrector-ai-shadow-host')?.shadowRoot ?? null`
      );
      assert.equal(mainWorldShadowRoot, null, 'Shadow DOM must be mode: "closed" so web page scripts cannot read or click inside it');

      // Verify untrusted synthetic .click() on .zh-pill is rejected by e.isTrusted guard
      const syntheticOpened = await cdp.evalInSession(
        pageSession,
        `(() => {
          const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
          sr.querySelector('.zh-pill').click();
          return sr.querySelector('.zh-popover').classList.contains('open');
        })()`,
        isolatedCtxId
      );
      assert.equal(syntheticOpened, false, 'Untrusted synthetic .click() must be ignored');

      // Track input events, then perform real trusted clicks on pill -> Fix All
      await cdp.evalInSession(
        pageSession,
        `(() => {
          window.__TEST_INPUT_EVENTS__ = 0;
          document.getElementById('f-input').addEventListener('input', () => {
            window.__TEST_INPUT_EVENTS__ += 1;
          });
        })()`
      );
      await clickShadowButton('.zh-pill');
      await clickShadowButton('.zh-btn-primary');

      const inputFixed = await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const inp = document.getElementById('f-input');
              if (!inp.value.includes('訂單確認')) return null;
              return { value: inp.value, inputEvents: window.__TEST_INPUT_EVENTS__ };
            })()`
          ),
        { label: '<input> Fix All completion' }
      );
      assert.ok(inputFixed.inputEvents >= 1, 'Expected native input event on replacement');
      assert.equal(
        inputFixed.value,
        '請確認訂單確認及含稅價格，點擊載入並檢查數值與黑色步數，截至今日必須完成註冊，請稍候！'
      );

      await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `window.__CORRECTOR_AI_SHADOW_ROOT__?.querySelector('.zh-pill')?.classList.contains('zh-pill-clean')`,
            isolatedCtxId
          ),
        { label: '<input> clean pill state after Fix All' }
      );

      // 6b. Focus multi-line <textarea id="f-textarea">, verify single profile selector in popover,
      // live profile switching (zh-Hant-HK -> yue-Hant-HK -> zh-Hant-HK), and advisory preservation on Fix All!
      await cdp.evalInSession(
        pageSession,
        `(() => {
          const ta = document.getElementById('f-textarea');
          ta.focus();
          ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        })()`
      );

      const taHkAudit = await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
              const cnt = Number(sr?.querySelector('.zh-pill-count')?.textContent || 0);
              const advUls = sr?.querySelectorAll('.zh-ul-advisory')?.length || 0;
              return cnt >= 10 && advUls >= 1 ? { cnt, advUls } : null;
            })()`,
            isolatedCtxId
          ),
        { label: '<textarea> zh-Hant-HK official audit with advisory underline' }
      );
      assert.ok(taHkAudit.advUls >= 1, 'Expected amber advisory underline on 群 in zh-Hant-HK');

      // Open popover with trusted click -> verify only 1 <select> (profile) exists -> switch to yue-Hant-HK live!
      await clickShadowButton('.zh-pill');
      const selectCount = await cdp.evalInSession(
        pageSession,
        `(() => {
          const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
          const selects = sr.querySelectorAll('.zh-select');
          selects[0].value = 'yue-Hant-HK';
          selects[0].dispatchEvent(new Event('change', { bubbles: true }));
          return selects.length;
        })()`,
        isolatedCtxId
      );
      assert.equal(selectCount, 2, 'Popover toolbar must have only profile and engine mode selectors (no standard selector)');

      await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
              const cnt = Number(sr?.querySelector('.zh-pill-count')?.textContent || 0);
              return cnt > 0 && cnt < ${taHkAudit.cnt} ? cnt : null;
            })()`,
            isolatedCtxId
          ),
        { label: '<textarea> yue-Hant-HK profile switch updated defect count' }
      );

      // Switch back to zh-Hant-HK and click Fix All -> verify 帳戶->賬戶 and 身份->身分 fixed while 群組 & 香港身份證 stay intact!
      await cdp.evalInSession(
        pageSession,
        `(() => {
          const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
          const profileSelect = sr.querySelector('.zh-select');
          profileSelect.value = 'zh-Hant-HK';
          profileSelect.dispatchEvent(new Event('change', { bubbles: true }));
        })()`,
        isolatedCtxId
      );
      await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `Number(window.__CORRECTOR_AI_SHADOW_ROOT__?.querySelector('.zh-pill-count')?.textContent || 0) === ${taHkAudit.cnt}`,
            isolatedCtxId
          ),
        { label: '<textarea> restored zh-Hant-HK defect count' }
      );
      await clickShadowButton('.zh-btn-primary');
      const taFixedVal = await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const v = document.getElementById('f-textarea').value;
              return v.includes('系統賬戶群組') ? v : null;
            })()`
          ),
        { label: '<textarea> Fix All update' }
      );
      assert.ok(taFixedVal.includes('系統賬戶群組完成身分驗證'), 'Fix All repairs 賬戶 & 身分 while preserving 群組');
      assert.ok(taFixedVal.includes('香港身份證'), 'Statutory 香港身份證 carve-out preserved');

      // 6c. Focus <div contenteditable="true" id="f-ce">, verify embedded contenteditable="false" chip is untouched on Fix All!
      await cdp.evalInSession(
        pageSession,
        `(() => {
          const ce = document.getElementById('f-ce');
          ce.focus();
          ce.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        })()`
      );

      await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `window.__CORRECTOR_AI_SHADOW_ROOT__?.querySelectorAll('.zh-ul')?.length >= 4`,
            isolatedCtxId
          ),
        { label: 'contenteditable underlines rendered' }
      );

      await clickShadowButton('.zh-pill');
      await clickShadowButton('.zh-btn-primary');

      const ceAfterFix = await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const ce = document.getElementById('f-ce');
              if (!ce.textContent.includes('私隱政策')) return null;
              const chipText = document.getElementById('non-editable-chip')?.textContent;
              return { text: ce.textContent, chipText };
            })()`
          ),
        { label: 'contenteditable Fix All completion' }
      );
      assert.equal(ceAfterFix.chipText, '【注文確認】', 'Embedded contenteditable="false" widget must never be mutated');
      assert.ok(ceAfterFix.text.includes('私隱政策'), '隱私權政策 -> 私隱政策');
      assert.ok(ceAfterFix.text.includes('個人資料'), '個人信息 -> 個人資料');
      assert.ok(ceAfterFix.text.includes('的士'), '計程車 -> 的士');
      assert.ok(ceAfterFix.text.includes('影片'), '視頻 -> 影片');
      assert.ok(ceAfterFix.text.includes('Cookie設定'), 'Cookies -> Cookie');
      assert.ok(ceAfterFix.text.includes('中環荷里活道'), 'Street carve-out preserved');
      assert.ok(ceAfterFix.text.includes('冰糖燉雪梨'), 'Culinary carve-out preserved');

      // 6d. Verify Escape closes popover and blurring hides overlay cleanly
      await cdp.evalInSession(
        pageSession,
        `(() => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          document.getElementById('f-ce').blur();
          document.body.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        })()`
      );

      const hiddenAfterBlur = await waitFor(
        async () =>
          cdp.evalInSession(
            pageSession,
            `(() => {
              const sr = window.__CORRECTOR_AI_SHADOW_ROOT__;
              return sr?.querySelector('.zh-pill')?.style.display === 'none' &&
                !sr?.querySelector('.zh-popover')?.classList.contains('open');
            })()`,
            isolatedCtxId
          ),
        { label: 'overlay cleanup after Escape + blur' }
      );
      assert.equal(hiddenAfterBlur, true);

      // 6e. Security E2E:
      // - Revealed password <input> AND sensitive contenteditable fields must NEVER be inspected
      // - Static extension-ID fetch from page MAIN world must be blocked by use_dynamic_url
      // - Content-script IPC privilege separation must block global setting tampering & forced Nano runs
      const mainSecurityChecks = await cdp.evalInSession(
        pageSession,
        `(async () => {
          const pwRevealed = document.createElement('input');
          pwRevealed.type = 'text';
          pwRevealed.setAttribute('autocomplete', 'current-password');
          pwRevealed.style.cssText = 'width:300px;height:36px;';
          pwRevealed.value = '請更新軟體與緩存密碼';
          document.body.appendChild(pwRevealed);
          pwRevealed.focus();
          pwRevealed.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 220));

          let staticIdBlocked = false;
          try {
            await fetch('chrome-extension://${extId}/core/zh-audit-engine.js');
          } catch {
            staticIdBlocked = true;
          }
          return { staticIdBlocked };
        })()`
      );
      const pillVisibleOnPassword = await cdp.evalInSession(
        pageSession,
        `window.__CORRECTOR_AI_SHADOW_ROOT__?.querySelector('.zh-pill')?.style.display !== 'none'`,
        isolatedCtxId
      );
      assert.equal(pillVisibleOnPassword, false, 'Revealed password field must never be inspected');
      assert.equal(mainSecurityChecks.staticIdBlocked, true, 'Static extension-ID probing from page must be blocked by use_dynamic_url');

      // Test sensitive contenteditable (data-1p-ignore & autocomplete="one-time-code")
      await cdp.evalInSession(
        pageSession,
        `(async () => {
          const secCe = document.createElement('div');
          secCe.setAttribute('contenteditable', 'true');
          secCe.setAttribute('data-1p-ignore', '');
          secCe.style.cssText = 'width:320px;height:60px;';
          secCe.textContent = '請更新軟體與緩存助記詞';
          document.body.appendChild(secCe);
          secCe.focus();
          secCe.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 220));
        })()`
      );
      const pillVisibleOnSensitiveCe = await cdp.evalInSession(
        pageSession,
        `window.__CORRECTOR_AI_SHADOW_ROOT__?.querySelector('.zh-pill')?.style.display !== 'none'`,
        isolatedCtxId
      );
      assert.equal(pillVisibleOnSensitiveCe, false, 'Sensitive contenteditable field must never be inspected');

      // First switch to 'rules' mode from the privileged Side Panel page
      await cdp.evalInSession(
        spSession,
        `(async () => {
          const engSel = document.getElementById('chk-engine-mode');
          engSel.value = 'rules';
          engSel.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 80));
        })()`
      );

      // Test content-script IPC privilege separation from isolated world
      const ipcPrivCheck = await cdp.evalInSession(
        pageSession,
        `(async () => {
          const saveResp = await chrome.runtime.sendMessage({
            type: 'SAVE_SETTINGS',
            settings: {
              enabled: false,
              useGeminiNano: true,
              engineMode: 'nano_only',
              disabledHosts: ['127.0.0.1'],
              profile: 'zh-Hant-HK'
            }
          });
          const nanoForceResp = await chrome.runtime.sendMessage({
            type: 'NANO_AUDIT',
            force: true,
            text: '我今天再辦公室工作。'
          });
          return {
            settings: saveResp.settings,
            nanoStatus: nanoForceResp.status
          };
        })()`,
        isolatedCtxId
      );
      assert.equal(ipcPrivCheck.settings.enabled, true, 'Content script must not disable extension globally');
      assert.equal(ipcPrivCheck.settings.useGeminiNano, false, 'Content script must not force-enable Gemini Nano');
      assert.equal(ipcPrivCheck.settings.engineMode, 'rules', 'Content script must not change engineMode');
      assert.deepEqual(ipcPrivCheck.settings.disabledHosts, [], 'Content script must not tamper with disabledHosts');
      assert.equal(ipcPrivCheck.nanoStatus, 'disabled', 'Content script must not bypass Nano opt-in via force: true');

      // 7. Assert zero uncaught runtime exceptions across Popup, Side Panel, and Content Script!
      assert.deepEqual(runtimeExceptions, [], 'Expected zero uncaught runtime exceptions in Chrome');
    } finally {
      chrome.kill('SIGKILL');
      server.close();
      await sleep(250);
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  }
);
