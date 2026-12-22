import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowser } from './browser.js';
import { DEFAULT_CONFIG_FILENAME, DEFAULT_VIEWPORT, validateConfig } from './config.js';
import { FlowshotError } from './errors.js';
import { resolveStepUrl } from './runner.js';
import { startStaticServer } from './server.js';

// client-side init script injected into every page during interactive recording
const RECORDER_INIT_SCRIPT = `
(() => {
  if (window.__flowshotRecorderInstalled) return;
  window.__flowshotRecorderInstalled = true;

  const HUD_ID = '__flowshot_recorder_hud__';

  function isInsideHud(el) {
    return Boolean(el && el.closest && el.closest('#' + HUD_ID));
  }

  function cssEscapeIdent(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(str);
    }
    return String(str).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  }

  function escapeAttrVal(str) {
    return String(str).replace(/\\\\/g, '\\\\\\\\').replace(/'/g, "\\\\'");
  }

  function isUnique(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  }

  function computeSelector(el) {
    if (!el || el.nodeType !== 1) return 'body';

    if (el.id) {
      const byId = '#' + cssEscapeIdent(el.id);
      if (isUnique(byId)) return byId;
    }

    for (const attr of ['data-testid', 'data-test', 'data-qa', 'aria-label']) {
      const val = el.getAttribute(attr);
      if (val) {
        const candidate = "[" + attr + "='" + escapeAttrVal(val) + "']";
        if (isUnique(candidate)) return candidate;
      }
    }

    const tag = el.tagName.toLowerCase();
    const nameAttr = el.getAttribute('name');
    if (nameAttr) {
      const byName = tag + "[name='" + escapeAttrVal(nameAttr) + "']";
      if (isUnique(byName)) return byName;
    }

    if (tag === 'button' || tag === 'input') {
      const typeAttr = el.getAttribute('type');
      if (typeAttr) {
        const byType = tag + "[type='" + escapeAttrVal(typeAttr) + "']";
        if (isUnique(byType)) return byType;
      }
    }

    // build concise ancestor path
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 5) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) {
        seg = '#' + cssEscapeIdent(cur.id);
        parts.unshift(seg);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(
          (c) => c.tagName === cur.tagName
        );
        if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(cur) + 1;
          seg += ':nth-of-type(' + idx + ')';
        }
      }
      parts.unshift(seg);
      const joined = parts.join(' > ');
      if (isUnique(joined)) return joined;
      cur = parent;
    }

    return parts.join(' > ') || tag;
  }

  function emit(payload) {
    if (typeof window.__flowshotRecordEvent === 'function') {
      window.__flowshotRecordEvent(payload).catch(() => {});
    }
  }

  document.addEventListener(
    'click',
    (e) => {
      const target = e.target;
      if (!target || isInsideHud(target)) return;
      const actionable =
        target.closest('button, a, input[type="submit"], input[type="button"], [role="button"], label') ||
        target;
      if (isInsideHud(actionable)) return;
      const tag = actionable.tagName ? actionable.tagName.toLowerCase() : '';
      const inputType = (actionable.getAttribute && actionable.getAttribute('type')) || '';
      // skip focusing clicks on text inputs and selects (handled by input/change)
      if (
        tag === 'select' ||
        tag === 'textarea' ||
        (tag === 'input' && !['submit', 'button', 'checkbox', 'radio', 'reset'].includes(inputType.toLowerCase()))
      ) {
        return;
      }
      emit({ type: 'click', selector: computeSelector(actionable) });
    },
    true
  );

  document.addEventListener(
    'input',
    (e) => {
      const target = e.target;
      if (!target || isInsideHud(target)) return;
      const tag = target.tagName ? target.tagName.toLowerCase() : '';
      if (tag === 'select') return;
      if (tag === 'input' || tag === 'textarea') {
        const type = (target.getAttribute('type') || 'text').toLowerCase();
        if (['submit', 'button', 'checkbox', 'radio', 'file'].includes(type)) return;
        emit({
          type: 'fill',
          selector: computeSelector(target),
          value: String(target.value ?? ''),
          isPassword: type === 'password',
        });
      }
    },
    true
  );

  document.addEventListener(
    'change',
    (e) => {
      const target = e.target;
      if (!target || isInsideHud(target)) return;
      const tag = target.tagName ? target.tagName.toLowerCase() : '';
      if (tag === 'select') {
        const selected = target.multiple
          ? Array.from(target.selectedOptions).map((o) => o.value)
          : target.value;
        emit({
          type: 'select',
          selector: computeSelector(target),
          value: selected,
        });
      }
    },
    true
  );

  function mountHud() {
    if (document.getElementById(HUD_ID) || !document.body) return;
    const hud = document.createElement('div');
    hud.id = HUD_ID;
    hud.style.cssText = [
      'position:fixed',
      'bottom:16px',
      'right:16px',
      'z-index:2147483647',
      'display:flex',
      'align-items:center',
      'gap:8px',
      'padding:8px 12px',
      'border-radius:999px',
      'background:rgba(15,17,26,0.92)',
      'color:#fff',
      'font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
      'border:1px solid rgba(255,255,255,0.16)',
    ].join(';');

    const dot = document.createElement('span');
    dot.textContent = '● Recording';
    dot.style.cssText = 'color:#ff5f56;margin-right:4px;';

    const shotBtn = document.createElement('button');
    shotBtn.type = 'button';
    shotBtn.id = '__flowshot_hud_shot__';
    shotBtn.textContent = '+ Screenshot';
    shotBtn.style.cssText =
      'background:#3f55ce;color:#fff;border:0;border-radius:999px;padding:6px 10px;cursor:pointer;font:inherit;';
    shotBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      emit({ type: 'screenshot' });
    });

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.id = '__flowshot_hud_done__';
    doneBtn.textContent = 'Finish & Save';
    doneBtn.style.cssText =
      'background:#27c93f;color:#081c0c;border:0;border-radius:999px;padding:6px 10px;cursor:pointer;font:600 12px/1 inherit;';
    doneBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      emit({ type: 'finish' });
    });

    hud.appendChild(dot);
    hud.appendChild(shotBtn);
    hud.appendChild(doneBtn);
    document.body.appendChild(hud);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountHud, { once: true });
  } else {
    mountHud();
  }
})();
`;

// coalesce raw recorder events into clean, minimal flowshot steps
export function coalesceRecordedEvents(events, initialPath = '/') {
  const steps = [{ action: 'goto', url: initialPath }];
  let shotCounter = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;

    if (ev.type === 'fill' && typeof ev.selector === 'string') {
      const safeVal = ev.isPassword ? '${RECORDED_PASSWORD}' : String(ev.value ?? '');
      const prev = steps[steps.length - 1];
      if (prev && prev.action === 'fill' && prev.selector === ev.selector) {
        prev.value = safeVal;
      } else {
        steps.push({ action: 'fill', selector: ev.selector, value: safeVal });
      }
    } else if (ev.type === 'select' && typeof ev.selector === 'string') {
      const prev = steps[steps.length - 1];
      if (prev && prev.action === 'select' && prev.selector === ev.selector) {
        prev.value = ev.value;
      } else {
        steps.push({ action: 'select', selector: ev.selector, value: ev.value });
      }
    } else if (ev.type === 'click' && typeof ev.selector === 'string') {
      steps.push({ action: 'click', selector: ev.selector });
    } else if (ev.type === 'screenshot') {
      shotCounter += 1;
      steps.push({
        action: 'screenshot',
        name: `case-${shotCounter}-capture`,
        fullPage: false,
      });
    }
  }

  if (shotCounter === 0) {
    steps.push({
      action: 'screenshot',
      name: 'case-1-recorded',
      fullPage: false,
    });
  }

  return steps;
}

// interactively record user actions in Chromium and scaffold a flowshot.config.json
export async function recordInteractiveFlow({
  recordUrl,
  targetArg = null,
  force = false,
  serveDir = null,
  browserFlag = null,
  viewport = DEFAULT_VIEWPORT,
  headless = false,
  onInfo = null,
  onPageReady = null,
} = {}) {
  if (!recordUrl || typeof recordUrl !== 'string') {
    throw new FlowshotError(
      'Missing URL for interactive recording.',
      'Pass a URL or relative path, for example: flowshot init --record http://localhost:3000'
    );
  }

  let targetPath = path.resolve(targetArg || DEFAULT_CONFIG_FILENAME);
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
    targetPath = path.join(targetPath, DEFAULT_CONFIG_FILENAME);
  }
  if (fs.existsSync(targetPath)) {
    if (fs.statSync(targetPath).isDirectory()) {
      throw new FlowshotError(`Cannot write config file because path is a directory: ${targetPath}`);
    }
    if (!force) {
      throw new FlowshotError(
        `Config file already exists: ${targetPath}`,
        'Pass --force to overwrite it, or specify a different output path.'
      );
    }
  }

  const resolvedBrowser = resolveBrowser({ browserFlag });

  let server = null;
  let browser = null;

  try {
    let baseUrl = null;
    if (serveDir) {
      server = await startStaticServer(path.resolve(serveDir));
      baseUrl = server.url;
    }

    const fullStartUrl = resolveStepUrl(recordUrl, baseUrl);
    const parsedUrl = new URL(fullStartUrl);
    const configBaseUrl = serveDir ? null : `${parsedUrl.protocol}//${parsedUrl.host}`;
    const initialGotoPath = `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;

    if (onInfo) {
      onInfo(`Browser: ${resolvedBrowser.name} (${resolvedBrowser.executablePath})`);
      onInfo(`Recording flow at ${fullStartUrl}`);
      onInfo('Interact with the page, click "+ Screenshot" to add shots, and click "Finish & Save" (or close the tab) when done.');
    }

    browser = await chromium.launch({
      executablePath: resolvedBrowser.executablePath,
      headless: Boolean(headless),
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });

    const context = await browser.newContext({ viewport });
    const events = [];
    let finishResolve;
    const finishedPromise = new Promise((resolve) => {
      finishResolve = resolve;
    });

    await context.exposeBinding('__flowshotRecordEvent', (_source, payload) => {
      if (payload && payload.type === 'finish') {
        finishResolve();
        return;
      }
      events.push(payload);
    });
    await context.addInitScript(RECORDER_INIT_SCRIPT);

    const page = await context.newPage();
    page.on('close', () => finishResolve());

    await page.goto(fullStartUrl, { waitUntil: 'load' });

    if (onPageReady) {
      await onPageReady(page);
    }

    await finishedPromise;
    await context.close();

    const steps = coalesceRecordedEvents(events, initialGotoPath);
    const configObj = {
      ...(configBaseUrl ? { baseUrl: configBaseUrl } : {}),
      ...(serveDir
        ? { serveDir: path.relative(path.dirname(targetPath), path.resolve(serveDir)) || '.' }
        : {}),
      outDir: './screenshots',
      viewport: { width: viewport.width, height: viewport.height },
      scale: 2,
      theme: 'light',
      frame: 'none',
      format: 'png',
      gallery: false,
      timeout: 15000,
      groups: {
        recorded: steps,
      },
    };

    // verify generated config passes schema validation
    validateConfig(configObj, { RECORDED_PASSWORD: 'placeholder_password' });

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, `${JSON.stringify(configObj, null, 2)}\n`, 'utf8');

    return {
      configPath: targetPath,
      steps,
      config: configObj,
    };
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
    }
    if (server) {
      try {
        await server.close();
      } catch {
        // ignore
      }
    }
  }
}
