import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { applyPageAnnotations, DEFAULT_BLUR_RADIUS } from './annotations.js';
import { resolveBrowser } from './browser.js';
import { parseViewportList } from './config.js';
import { FlowshotError } from './errors.js';
import { applyFrameToPng } from './frame.js';
import { writeGallery } from './gallery.js';
import { startStaticServer } from './server.js';
import { convertPngFileToWebp, DEFAULT_FORMAT, DEFAULT_QUALITY } from './webp.js';

const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing temp files
  }
}

function isAllowedProtocol(protocol, allowFileUrls) {
  if (protocol === 'http:' || protocol === 'https:') {
    return true;
  }
  if (allowFileUrls && protocol === 'file:') {
    return true;
  }
  return false;
}

// resolve relative paths against baseUrl, rejecting non-HTTP(S) schemes unless allowFileUrls is set
export function resolveStepUrl(
  stepUrl,
  baseUrl,
  { allowFileUrls = false, redact = (s) => s } = {}
) {
  const trimmed = typeof stepUrl === 'string' ? stepUrl.trim() : '';
  const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed);

  if (schemeMatch) {
    const protocol = `${schemeMatch[1].toLowerCase()}:`;
    if (!isAllowedProtocol(protocol, allowFileUrls)) {
      throw new FlowshotError(
        redact(`Unsupported URL scheme "${protocol}" in goto URL "${trimmed}".`),
        'Only http:// and https:// URLs are allowed by default (pass --allow-file-urls to allow file:// URLs).'
      );
    }
    try {
      return new URL(trimmed).toString();
    } catch (err) {
      throw new FlowshotError(redact(`Invalid URL "${trimmed}": ${err.message}`));
    }
  }

  if (trimmed.startsWith('//')) {
    throw new FlowshotError(
      redact(`Protocol-relative URL "${trimmed}" is not allowed.`),
      'Specify an explicit https:// or http:// scheme, or a relative path like "/login".'
    );
  }

  if (!baseUrl) {
    throw new FlowshotError(
      redact(`Cannot resolve relative URL "${trimmed}" because no baseUrl is set.`),
      'Set "baseUrl" in your config, pass --base-url <url>, or serve a local folder with --serve <dir>.'
    );
  }

  let resolved;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch (err) {
    throw new FlowshotError(
      redact(`Invalid URL "${trimmed}" with baseUrl "${baseUrl}": ${err.message}`)
    );
  }

  if (!isAllowedProtocol(resolved.protocol, allowFileUrls)) {
    throw new FlowshotError(
      redact(`Unsupported URL scheme "${resolved.protocol}" resolved from baseUrl "${baseUrl}".`),
      'Only http:// and https:// URLs are allowed by default (pass --allow-file-urls to allow file:// URLs).'
    );
  }

  return resolved.toString();
}

// format playwright errors into concise, actionable messages with secret redaction
export function formatStepError(err, groupName, stepIndex, step, redact = (s) => s) {
  if (err instanceof FlowshotError) {
    const redactedMsg = redact(err.message);
    const redactedHint = err.hint ? redact(err.hint) : null;
    if (redactedMsg !== err.message || redactedHint !== err.hint) {
      return new FlowshotError(redactedMsg, redactedHint);
    }
    return err;
  }

  const target = step.selector || step.url || step.pattern || step.name || step.path || '';
  const detail = target ? ` (${target})` : '';
  const loc = `Group "${groupName}", step ${stepIndex + 1} [${step.action}]${detail}`;
  const rawMessage = err && err.message ? err.message.split('\n')[0] : String(err);

  let hint = 'Run with --headed to watch the flow in a visible browser window.';
  if (rawMessage.toLowerCase().includes('timeout')) {
    hint = step.selector
      ? `Selector "${step.selector}" did not appear or become actionable in time. Verify the selector, increase "timeout" in config (or --timeout), or run with --headed.`
      : 'The step timed out. Increase "timeout" in config (or --timeout) or run with --headed to inspect the page.';
  } else if (rawMessage.includes('ERR_CONNECTION_REFUSED')) {
    hint = 'Ensure your target server is running, or use --serve <dir> for static HTML files.';
  }

  return new FlowshotError(redact(`${loc} failed: ${rawMessage}`), redact(hint));
}

// compute effective frame preset and background color for a screenshot step (fixing Q-05)
export function resolveStepFrameAndBg({ step, runFrame, runBg }) {
  const stepBg = step.bg === 'none' ? null : step.bg || runBg || null;

  let stepFrame;
  if (step.frame === 'none') {
    stepFrame = 'none';
  } else if (step.frame) {
    stepFrame = step.frame;
  } else if (step.bg && step.bg !== 'none') {
    stepFrame = runFrame !== 'none' ? runFrame : 'card';
  } else {
    stepFrame = runFrame;
  }

  return {
    stepFrame,
    stepBg: stepFrame === 'none' ? null : stepBg,
  };
}

// compute run-level framing preset and bg color from CLI overrides + config
export function resolveRunFrameAndBg({ frameOverride, bgOverride, configFrame, configBg }) {
  const runBg =
    bgOverride === 'none'
      ? null
      : bgOverride || (configBg && configBg !== 'none' ? configBg : null) || null;

  let runFrame;
  if (frameOverride !== null && frameOverride !== undefined) {
    if (frameOverride === 'none' && !bgOverride) {
      return { runFrame: 'none', runBg: null };
    }
    runFrame = frameOverride;
  } else if (configFrame && configFrame !== 'none') {
    runFrame = configFrame;
  } else if (runBg) {
    runFrame = 'card';
  } else {
    runFrame = 'none';
  }

  return {
    runFrame,
    runBg: runFrame === 'none' ? null : runBg,
  };
}

function resolveContainedStorageFile(relPath, configDir) {
  const resolvedBase = path.resolve(configDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new FlowshotError(
      `Storage state file path must stay inside config directory: "${relPath}"`
    );
  }
  return resolvedTarget;
}

async function saveContextStorage(context, ref, { storageRegistry, configDir, colorScheme }) {
  const state = await context.storageState();

  if (ref.name) {
    storageRegistry.set(`${ref.name}:${colorScheme}`, state);
    if (!storageRegistry.has(ref.name)) {
      storageRegistry.set(ref.name, state);
    } else {
      storageRegistry.set(ref.name, state);
    }
  }

  if (ref.path) {
    const filePath = resolveContainedStorageFile(ref.path, configDir);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      safeUnlink(tmpPath);
      throw err;
    }
  }
}

function loadSavedStorage(ref, { storageRegistry, configDir, colorScheme }) {
  if (ref.name) {
    if (storageRegistry.has(`${ref.name}:${colorScheme}`)) {
      return storageRegistry.get(`${ref.name}:${colorScheme}`);
    }
    if (storageRegistry.has(ref.name)) {
      return storageRegistry.get(ref.name);
    }
  }

  if (ref.path) {
    const filePath = resolveContainedStorageFile(ref.path, configDir);
    if (fs.existsSync(filePath)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        throw new FlowshotError(`Invalid storage state JSON in "${ref.path}": ${err.message}`);
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray(parsed.cookies) ||
        !Array.isArray(parsed.origins)
      ) {
        throw new FlowshotError(
          `Invalid Playwright storage state structure in "${ref.path}" (expected "cookies" and "origins" arrays).`
        );
      }
      return parsed;
    }
  }

  const label = ref.name || ref.path;
  throw new FlowshotError(
    `Storage state "${label}" not found.`,
    'Ensure an earlier group or step executes "saveStorage" first (without filtering it out via --group), or save/load from an existing relative "path" JSON file.'
  );
}

async function applyStorageToActivePage(page, state) {
  const context = page.context();
  if (Array.isArray(state.cookies) && state.cookies.length > 0) {
    await context.addCookies(state.cookies);
  }
  if (Array.isArray(state.origins) && state.origins.length > 0) {
    await context.addInitScript((origins) => {
      const entry = origins.find((o) => o && o.origin === window.location.origin);
      if (entry && Array.isArray(entry.localStorage)) {
        for (const item of entry.localStorage) {
          try {
            window.localStorage.setItem(item.name, item.value);
          } catch {
            // ignore storage quota or opaque origin errors
          }
        }
      }
    }, state.origins);

    const currentUrl = page.url();
    if (/^https?:\/\//i.test(currentUrl)) {
      await page.evaluate((origins) => {
        const entry = origins.find((o) => o && o.origin === window.location.origin);
        if (entry && Array.isArray(entry.localStorage)) {
          for (const item of entry.localStorage) {
            try {
              window.localStorage.setItem(item.name, item.value);
            } catch {
              // ignore
            }
          }
        }
      }, state.origins);
    }
  }
}

export function buildScreenshotStem({ baseName, viewportLabel, isMultiViewport, theme, colorScheme }) {
  let stem = baseName;
  if (isMultiViewport && viewportLabel) {
    stem += `-${viewportLabel}`;
  }
  if (theme === 'both') {
    stem += `-${colorScheme}`;
  }
  return stem;
}

// execute a single step on the active page
async function executeStep(
  page,
  step,
  {
    browser,
    config,
    configDir,
    storageRegistry,
    groupName,
    baseUrl,
    allowFileUrls,
    redact,
    outDir,
    scale,
    theme,
    colorScheme,
    viewportLabel,
    isMultiViewport,
    reducedMotion,
    runFrame,
    runBg,
    format,
    quality,
    onScreenshot,
    savedFiles,
    captures,
  }
) {
  switch (step.action) {
    case 'goto': {
      const targetUrl = resolveStepUrl(step.url, baseUrl, { allowFileUrls, redact });
      await page.goto(targetUrl, { waitUntil: step.waitUntil || 'load' });
      break;
    }

    case 'fill':
      await page.locator(step.selector).fill(step.value);
      break;

    case 'click':
      await page.locator(step.selector).click();
      break;

    case 'select':
      await page.locator(step.selector).selectOption(step.value);
      break;

    case 'scroll':
      await page.locator(step.selector).scrollIntoViewIfNeeded();
      break;

    case 'wait':
      if (step.selector) {
        await page.locator(step.selector).waitFor({ state: 'visible' });
      }
      if (step.ms !== undefined) {
        await page.waitForTimeout(step.ms);
      }
      break;

    case 'waitForUrl':
      await page.waitForURL(step.pattern);
      break;

    case 'saveStorage':
      await saveContextStorage(page.context(), step, {
        storageRegistry,
        configDir,
        colorScheme,
      });
      break;

    case 'useStorage': {
      const state = loadSavedStorage(step, {
        storageRegistry,
        configDir,
        colorScheme,
      });
      await applyStorageToActivePage(page, state);
      break;
    }

    case 'screenshot': {
      const baseName = step.name.replace(/\.(png|webp)$/i, '');
      const stem = buildScreenshotStem({
        baseName,
        viewportLabel,
        isMultiViewport,
        theme,
        colorScheme,
      });
      const { stepFrame, stepBg } = resolveStepFrameAndBg({ step, runFrame, runBg });
      const effectiveFormat = step.format || format || DEFAULT_FORMAT;
      const groupDir = path.join(outDir, groupName);
      fs.mkdirSync(groupDir, { recursive: true });

      const pngFileName = `${stem}.png`;
      const pngFilePath = path.join(groupDir, pngFileName);
      const webpFileName = `${stem}.webp`;
      const webpFilePath = path.join(groupDir, webpFileName);

      const token = `tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tmpPngPath = path.join(groupDir, `.${stem}.${token}.png`);
      const tmpWebpPath =
        effectiveFormat === 'webp' || effectiveFormat === 'both'
          ? path.join(groupDir, `.${stem}.${token}.webp`)
          : null;

      const maskOption =
        step.mask && step.mask.length > 0
          ? { mask: step.mask.map((sel) => page.locator(sel)) }
          : {};

      const effectiveHide = [...(config.hide || []), ...(step.hide || [])];
      const effectiveBlur = [...(config.blur || []), ...(step.blur || [])];
      const effectiveBlurRadius =
        step.blurRadius ?? config.blurRadius ?? DEFAULT_BLUR_RADIUS;
      const freezeAnimations = step.animations
        ? step.animations === 'disabled'
        : Boolean(reducedMotion);

      let cleanupAnnotations = null;
      try {
        cleanupAnnotations = await applyPageAnnotations(page, {
          hide: effectiveHide,
          blur: effectiveBlur,
          blurRadius: effectiveBlurRadius,
          highlight: step.highlight || null,
          freezeMotion: freezeAnimations,
        });

        const shotOpts = {
          path: tmpPngPath,
          type: 'png',
          caret: 'hide',
          ...(freezeAnimations ? { animations: 'disabled' } : {}),
          ...maskOption,
        };

        try {
          if (step.selector) {
            await page.locator(step.selector).screenshot(shotOpts);
          } else {
            await page.screenshot({
              ...shotOpts,
              fullPage: Boolean(step.fullPage),
            });
          }
        } finally {
          if (cleanupAnnotations) {
            await cleanupAnnotations();
            cleanupAnnotations = null;
          }
        }

        if (stepFrame !== 'none') {
          const pageTitle = await page.title().catch(() => '');
          await applyFrameToPng({
            browser,
            filePath: tmpPngPath,
            preset: stepFrame,
            scale,
            colorScheme,
            title: pageTitle,
            bg: stepBg,
          });
        }

        if (tmpWebpPath) {
          await convertPngFileToWebp({
            browser,
            inputPath: tmpPngPath,
            outputPath: tmpWebpPath,
            quality,
          });
        }

        if (effectiveFormat === 'png' || effectiveFormat === 'both') {
          fs.renameSync(tmpPngPath, pngFilePath);
        } else {
          safeUnlink(tmpPngPath);
        }

        if (tmpWebpPath) {
          fs.renameSync(tmpWebpPath, webpFilePath);
        }
      } catch (err) {
        if (cleanupAnnotations) {
          await cleanupAnnotations();
        }
        safeUnlink(tmpPngPath);
        safeUnlink(tmpWebpPath);
        throw err;
      }

      const outputs = [];
      if (effectiveFormat === 'png' || effectiveFormat === 'both') {
        outputs.push({ fileName: pngFileName, filePath: pngFilePath, includeInGallery: true });
      }
      if (effectiveFormat === 'webp' || effectiveFormat === 'both') {
        outputs.push({
          fileName: webpFileName,
          filePath: webpFilePath,
          includeInGallery: effectiveFormat === 'webp',
        });
      }

      for (const out of outputs) {
        const relativePath = path.relative(process.cwd(), out.filePath) || out.filePath;
        savedFiles.push(relativePath);
        if (out.includeInGallery) {
          captures.push({
            group: groupName,
            baseName,
            name: out.fileName,
            colorScheme,
            viewportLabel: isMultiViewport ? viewportLabel : null,
            path: out.filePath,
            relativePath,
          });
        }
        if (onScreenshot) {
          onScreenshot({
            group: groupName,
            name: out.fileName,
            colorScheme,
            viewportLabel: isMultiViewport ? viewportLabel : null,
            path: out.filePath,
            relativePath,
          });
        }
      }
      break;
    }
  }
}

function resolveViewports({ viewportsOverride, viewportOverride, config }) {
  if (viewportsOverride !== null && viewportsOverride !== undefined) {
    return Array.isArray(viewportsOverride) &&
      viewportsOverride.every((v) => v && typeof v === 'object' && v.label && v.width && v.height)
      ? viewportsOverride
      : parseViewportList(viewportsOverride);
  }
  if (viewportOverride !== null && viewportOverride !== undefined) {
    return parseViewportList(viewportOverride);
  }
  if (Array.isArray(config.viewports) && config.viewports.length > 0) {
    return config.viewports;
  }
  if (config.viewport) {
    return parseViewportList(config.viewport);
  }
  return [{ label: '1440x900', width: 1440, height: 900 }];
}

// run all selected flow groups with guaranteed cleanup of browser and static server
export async function runFlows({
  config,
  configDir = process.cwd(),
  group = null,
  headed = false,
  dryRun = false,
  browserFlag = null,
  allowConfigBrowser = null,
  allowFileUrls = false,
  baseUrlOverride = null,
  outDirOverride = null,
  viewportOverride = null,
  viewportsOverride = null,
  scaleOverride = null,
  timeoutOverride = null,
  serveDirOverride = null,
  themeOverride = null,
  frameOverride = null,
  bgOverride = null,
  formatOverride = null,
  qualityOverride = null,
  reducedMotionOverride = null,
  videoOverride = null,
  galleryOverride = null,
  onInfo = null,
  onScreenshot = null,
  onVideo = null,
} = {}) {
  const redact = typeof config.redact === 'function' ? config.redact : (s) => s;
  const allGroups = Object.keys(config.groups);
  const selectedGroups = group ? [group] : allGroups;

  if (group && !Object.prototype.hasOwnProperty.call(config.groups, group)) {
    throw new FlowshotError(
      `Group "${group}" not found in config.`,
      `Available groups: ${allGroups.join(', ')}.`
    );
  }

  let outDir;
  if (outDirOverride) {
    outDir = path.resolve(outDirOverride);
  } else {
    const resolvedConfigDir = path.resolve(configDir);
    outDir = path.resolve(resolvedConfigDir, config.outDir);
    const relOut = path.relative(resolvedConfigDir, outDir);
    if (relOut.startsWith('..') || path.isAbsolute(relOut)) {
      throw new FlowshotError(
        `Config "outDir" resolves outside config directory: ${config.outDir}`,
        'Keep "outDir" inside the config directory, or pass --out <dir> on the CLI.'
      );
    }
  }

  const resolvedBrowser = resolveBrowser({
    browserFlag,
    configBrowser: config.browser,
    configDir,
    allowConfigBrowser,
  });

  const viewports = resolveViewports({ viewportsOverride, viewportOverride, config });
  const isMultiViewport = viewports.length > 1;
  const primaryViewport = { width: viewports[0].width, height: viewports[0].height };

  const scale = scaleOverride !== null && scaleOverride !== undefined ? scaleOverride : config.scale;
  const timeout =
    timeoutOverride !== null && timeoutOverride !== undefined ? timeoutOverride : config.timeout;
  const theme = themeOverride || config.theme || 'light';
  const { runFrame, runBg } = resolveRunFrameAndBg({
    frameOverride,
    bgOverride,
    configFrame: config.frame,
    configBg: config.bg,
  });
  const format = formatOverride || config.format || DEFAULT_FORMAT;
  const quality =
    qualityOverride !== null && qualityOverride !== undefined
      ? qualityOverride
      : config.quality ?? DEFAULT_QUALITY;
  const reducedMotion =
    reducedMotionOverride !== null && reducedMotionOverride !== undefined
      ? Boolean(reducedMotionOverride)
      : Boolean(config.reducedMotion);
  const video =
    videoOverride !== null && videoOverride !== undefined
      ? Boolean(videoOverride)
      : Boolean(config.video);
  const gallery =
    galleryOverride === false
      ? false
      : galleryOverride === true
        ? typeof config.gallery === 'string'
          ? config.gallery
          : true
        : config.gallery || false;
  const schemesToRun = theme === 'both' ? ['light', 'dark'] : [theme];
  const serveDir = serveDirOverride
    ? path.resolve(serveDirOverride)
    : config.serveDir
      ? path.resolve(configDir, config.serveDir)
      : null;

  const formatViewportInfo = () =>
    isMultiViewport
      ? viewports.map((vp) => `${vp.label}(${vp.width}x${vp.height})`).join(', ')
      : `${primaryViewport.width}x${primaryViewport.height}`;

  if (dryRun) {
    const plannedBaseUrl =
      baseUrlOverride || (serveDir ? `http://127.0.0.1:<ephemeral> (${serveDir})` : config.baseUrl);
    const plannedFiles = [];
    const plannedVideos = [];

    for (const groupName of selectedGroups) {
      const steps = config.groups[groupName];
      for (const vp of viewports) {
        for (const colorScheme of schemesToRun) {
          for (const step of steps) {
            if (step.action === 'goto') {
              resolveStepUrl(
                step.url,
                baseUrlOverride || (serveDir ? 'http://127.0.0.1' : config.baseUrl),
                { allowFileUrls, redact }
              );
            } else if (step.action === 'screenshot') {
              const baseName = step.name.replace(/\.(png|webp)$/i, '');
              const stem = buildScreenshotStem({
                baseName,
                viewportLabel: vp.label,
                isMultiViewport,
                theme,
                colorScheme,
              });
              const effectiveFormat = step.format || format || DEFAULT_FORMAT;
              const groupDir = path.join(outDir, groupName);
              if (effectiveFormat === 'png' || effectiveFormat === 'both') {
                const p = path.join(groupDir, `${stem}.png`);
                plannedFiles.push(path.relative(process.cwd(), p) || p);
              }
              if (effectiveFormat === 'webp' || effectiveFormat === 'both') {
                const p = path.join(groupDir, `${stem}.webp`);
                plannedFiles.push(path.relative(process.cwd(), p) || p);
              }
            }
          }
          if (video) {
            const videoStem = buildScreenshotStem({
              baseName: groupName,
              viewportLabel: vp.label,
              isMultiViewport,
              theme,
              colorScheme,
            });
            const vpPath = path.join(outDir, groupName, `${videoStem}.webm`);
            plannedVideos.push(path.relative(process.cwd(), vpPath) || vpPath);
          }
        }
      }
    }

    let plannedGalleryPath = null;
    if (gallery && plannedFiles.length > 0) {
      const galleryFile = typeof gallery === 'string' ? gallery : 'GALLERY.md';
      plannedGalleryPath = path.resolve(outDir, galleryFile);
    }

    if (onInfo) {
      onInfo('[dry-run] Validated configuration without launching browser.');
      onInfo(`Browser: ${resolvedBrowser.name} (${resolvedBrowser.executablePath})`);
      if (plannedBaseUrl) {
        onInfo(`Base URL: ${redact(String(plannedBaseUrl))}`);
      }
      onInfo(`Output directory: ${outDir}`);
      const extras = [`theme=${theme}`];
      if (runFrame !== 'none') extras.push(`frame=${runFrame}`);
      if (runBg) extras.push(`bg=${runBg}`);
      if (format !== 'png') extras.push(`format=${format}`);
      if (reducedMotion) extras.push('reducedMotion=true');
      if (video) extras.push('video=webm');
      extras.push(`timeout=${timeout}ms`);
      onInfo(`Viewport: ${formatViewportInfo()} @${scale}x (${extras.join(', ')})`);
      onInfo(`Groups: ${selectedGroups.join(', ')}`);
    }

    return {
      dryRun: true,
      browser: resolvedBrowser,
      baseUrl: plannedBaseUrl ? redact(String(plannedBaseUrl)) : null,
      outDir,
      viewports,
      plannedFiles,
      plannedVideos,
      savedFiles: [],
      savedVideos: [],
      captures: [],
      galleryPath: plannedGalleryPath,
    };
  }

  let server = null;
  let browser = null;
  let cleanupPromise = null;

  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        if (browser) {
          const b = browser;
          browser = null;
          try {
            await b.close();
          } catch {
            // ignore close errors during shutdown
          }
        }
        if (server) {
          const s = server;
          server = null;
          try {
            await s.close();
          } catch {
            // ignore close errors during shutdown
          }
        }
      })();
    }
    return cleanupPromise;
  };

  const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  const handleSignal = (signal) => {
    cleanup().finally(() => {
      process.exit(exitCodes[signal] || 1);
    });
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
  process.once('SIGHUP', handleSignal);

  const savedFiles = [];
  const savedVideos = [];
  const captures = [];
  const storageRegistry = new Map();

  try {
    let baseUrl = baseUrlOverride || config.baseUrl || null;

    if (serveDir) {
      server = await startStaticServer(serveDir);
      if (!baseUrlOverride) {
        baseUrl = server.url;
      }
      if (onInfo) {
        onInfo(`Serving ${server.rootDir} at ${server.url}`);
      }
    }

    if (onInfo) {
      onInfo(
        `Browser: ${resolvedBrowser.name} (${resolvedBrowser.executablePath})`
      );
      const extras = [`theme=${theme}`];
      if (runFrame !== 'none') extras.push(`frame=${runFrame}`);
      if (runBg) extras.push(`bg=${runBg}`);
      if (format !== 'png') extras.push(`format=${format}`);
      if (reducedMotion) extras.push('reducedMotion=true');
      if (video) extras.push('video=webm');
      onInfo(`Viewport: ${formatViewportInfo()} @${scale}x (${extras.join(', ')})`);
    }

    browser = await chromium.launch({
      executablePath: resolvedBrowser.executablePath,
      headless: !headed,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });

    for (const groupName of selectedGroups) {
      const steps = config.groups[groupName];
      const groupOpts = (config.groupOptions && config.groupOptions[groupName]) || {};

      for (const vp of viewports) {
        for (const colorScheme of schemesToRun) {
          let initialStorageState;
          if (groupOpts.useStorage) {
            initialStorageState = loadSavedStorage(groupOpts.useStorage, {
              storageRegistry,
              configDir,
              colorScheme,
            });
          }

          let tmpVideoDir = null;
          if (video) {
            tmpVideoDir = path.join(
              outDir,
              groupName,
              `.video-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
            );
            fs.mkdirSync(tmpVideoDir, { recursive: true });
          }

          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            deviceScaleFactor: scale,
            colorScheme,
            ...(reducedMotion ? { reducedMotion: 'reduce' } : {}),
            ...(initialStorageState ? { storageState: initialStorageState } : {}),
            ...(tmpVideoDir
              ? { recordVideo: { dir: tmpVideoDir, size: { width: vp.width, height: vp.height } } }
              : {}),
          });

          let pageVideo = null;
          let flowSucceeded = false;

          try {
            const page = await context.newPage();
            if (video) {
              pageVideo = page.video();
            }
            page.setDefaultTimeout(timeout);

            for (let i = 0; i < steps.length; i += 1) {
              const step = steps[i];
              try {
                await executeStep(page, step, {
                  browser,
                  config,
                  configDir,
                  storageRegistry,
                  groupName,
                  baseUrl,
                  allowFileUrls,
                  redact,
                  outDir,
                  scale,
                  theme,
                  colorScheme,
                  viewportLabel: vp.label,
                  isMultiViewport,
                  reducedMotion,
                  runFrame,
                  runBg,
                  format,
                  quality,
                  onScreenshot,
                  savedFiles,
                  captures,
                });
              } catch (err) {
                throw formatStepError(err, groupName, i, step, redact);
              }
            }

            if (groupOpts.saveStorage) {
              await saveContextStorage(context, groupOpts.saveStorage, {
                storageRegistry,
                configDir,
                colorScheme,
              });
            }
            flowSucceeded = true;
          } finally {
            await context.close();
            if (tmpVideoDir) {
              try {
                if (flowSucceeded && pageVideo) {
                  const videoStem = buildScreenshotStem({
                    baseName: groupName,
                    viewportLabel: vp.label,
                    isMultiViewport,
                    theme,
                    colorScheme,
                  });
                  const videoFileName = `${videoStem}.webm`;
                  const finalVideoPath = path.join(outDir, groupName, videoFileName);
                  fs.mkdirSync(path.dirname(finalVideoPath), { recursive: true });
                  await pageVideo.saveAs(finalVideoPath);
                  await pageVideo.delete().catch(() => {});
                  const relVideo = path.relative(process.cwd(), finalVideoPath) || finalVideoPath;
                  savedVideos.push(relVideo);
                  if (onVideo) {
                    onVideo({
                      group: groupName,
                      name: videoFileName,
                      colorScheme,
                      viewportLabel: isMultiViewport ? vp.label : null,
                      path: finalVideoPath,
                      relativePath: relVideo,
                    });
                  }
                }
              } finally {
                fs.rmSync(tmpVideoDir, { recursive: true, force: true });
              }
            }
          }
        }
      }
    }

    let galleryPath = null;
    if (gallery && captures.length > 0) {
      const galleryFile = typeof gallery === 'string' ? gallery : 'GALLERY.md';
      galleryPath = writeGallery({
        outDir,
        galleryFile,
        captures,
        viewport: primaryViewport,
        viewports,
        scale,
        theme,
        frame: runFrame,
        format,
        partialGroup: group || null,
        groupOrder: allGroups,
        persistManifest: true,
      });
    }

    return {
      browser: resolvedBrowser,
      baseUrl: baseUrl ? redact(baseUrl) : null,
      outDir,
      viewports,
      savedFiles,
      savedVideos,
      captures,
      galleryPath,
    };
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    process.off('SIGHUP', handleSignal);
    await cleanup();
  }
}
