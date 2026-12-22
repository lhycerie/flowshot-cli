import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowser } from './browser.js';
import { FlowshotError } from './errors.js';
import { escapeMarkdownText } from './gallery.js';
import { MAX_IMAGE_PIXELS, readImageDimensions } from './webp.js';

export const DEFAULT_DIFF_THRESHOLD = 0.1;
export const DEFAULT_MAX_DIFF_PERCENT = 0;

const STRICT_DECIMAL_RE = /^(?:\d+\.?\d*|\.\d+)$/;

const COMPARABLE_EXTS = new Map([
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
]);

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function writeFileAtomic(targetPath, content, encoding = null) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    if (encoding) {
      fs.writeFileSync(tmpPath, content, encoding);
    } else {
      fs.writeFileSync(tmpPath, content);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

function parseStrictFloat(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : NaN;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!STRICT_DECIMAL_RE.test(trimmed)) return NaN;
    return Number(trimmed);
  }
  return NaN;
}

export function parseDiffThreshold(value) {
  const num = parseStrictFloat(value);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new FlowshotError(
      `Invalid diff threshold "${value}".`,
      'Provide a number between 0 and 1, for example: --threshold 0.1'
    );
  }
  return num;
}

export function parseMaxDiffPercent(value) {
  const num = parseStrictFloat(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new FlowshotError(
      `Invalid max-diff percentage "${value}".`,
      'Provide a percentage between 0 and 100, for example: --max-diff 0.5'
    );
  }
  return num;
}

// validate PNG, JPEG, or WebP header and check pixel count ceiling
export function inspectComparableImage(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new FlowshotError('Invalid or corrupt image file (too small).');
  }

  if (mimeType === 'image/png' || mimeType === 'image/jpeg') {
    const dims = readImageDimensions(buffer, mimeType);
    if (dims.width * dims.height > MAX_IMAGE_PIXELS) {
      throw new FlowshotError(
        `Image dimensions ${dims.width}x${dims.height} exceed maximum supported pixel count (${MAX_IMAGE_PIXELS}).`
      );
    }
    return dims;
  }

  if (mimeType === 'image/webp') {
    if (
      buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw new FlowshotError('Invalid or corrupt WebP image (bad RIFF/WEBP header).');
    }
    return null;
  }

  throw new FlowshotError(`Unsupported image MIME type "${mimeType}".`);
}

function collectComparableImages(dirPath, rootDir = dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const map = new Map();
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of collectComparableImages(full, rootDir).entries()) {
        map.set(k, v);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (COMPARABLE_EXTS.has(ext)) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        map.set(rel, full);
      }
    }
  }
  return map;
}

// compare two image buffers on a headless Chromium page canvas and optionally render a diff PNG
async function compareBuffersOnPage(
  page,
  baseBuf,
  baseMime,
  currBuf,
  currMime,
  threshold,
  renderDiffImage
) {
  const baseUri = `data:${baseMime};base64,${baseBuf.toString('base64')}`;
  const currUri = `data:${currMime};base64,${currBuf.toString('base64')}`;

  let evalResult;
  try {
    evalResult = await page.evaluate(
      async ({ srcA, srcB, tol, wantPng, maxPixels }) => {
        async function loadImg(src) {
          const img = new Image();
          img.decoding = 'sync';
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = () => reject(new Error('Failed to decode image'));
            img.src = src;
          });
          return img;
        }

        const [imgA, imgB] = await Promise.all([loadImg(srcA), loadImg(srcB)]);
        const wA = imgA.naturalWidth;
        const hA = imgA.naturalHeight;
        const wB = imgB.naturalWidth;
        const hB = imgB.naturalHeight;
        const width = Math.max(wA, wB);
        const height = Math.max(hA, hB);
        const totalPixels = width * height;

        if (totalPixels <= 0 || totalPixels > maxPixels) {
          throw new Error(`Image pixel count ${totalPixels} out of bounds`);
        }

        const canvasA = document.createElement('canvas');
        canvasA.width = wA;
        canvasA.height = hA;
        const ctxA = canvasA.getContext('2d', { willReadFrequently: true });
        ctxA.drawImage(imgA, 0, 0);
        const dataA = ctxA.getImageData(0, 0, wA, hA).data;

        const canvasB = document.createElement('canvas');
        canvasB.width = wB;
        canvasB.height = hB;
        const ctxB = canvasB.getContext('2d', { willReadFrequently: true });
        ctxB.drawImage(imgB, 0, 0);
        const dataB = ctxB.getImageData(0, 0, wB, hB).data;

        let diffCanvas = null;
        let diffCtx = null;
        let diffImgData = null;
        let out = null;

        if (wantPng) {
          diffCanvas = document.createElement('canvas');
          diffCanvas.width = width;
          diffCanvas.height = height;
          diffCtx = diffCanvas.getContext('2d');
          diffImgData = diffCtx.createImageData(width, height);
          out = diffImgData.data;
        }

        const maxChannelDelta = tol * 255;
        let diffPixels = 0;

        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            const outIdx = (y * width + x) * 4;
            const inA = x < wA && y < hA;
            const inB = x < wB && y < hB;

            if (!inA || !inB) {
              diffPixels += 1;
              if (out) {
                // dimension overflow highlighted in amber-red
                out[outIdx] = 255;
                out[outIdx + 1] = 120;
                out[outIdx + 2] = 0;
                out[outIdx + 3] = 255;
              }
              continue;
            }

            const idxA = (y * wA + x) * 4;
            const idxB = (y * wB + x) * 4;

            const rA = dataA[idxA];
            const gA = dataA[idxA + 1];
            const bA = dataA[idxA + 2];
            const aA = dataA[idxA + 3];

            const rB = dataB[idxB];
            const gB = dataB[idxB + 1];
            const bB = dataB[idxB + 2];
            const aB = dataB[idxB + 3];

            const delta = Math.max(
              Math.abs(rA - rB),
              Math.abs(gA - gB),
              Math.abs(bA - bB),
              Math.abs(aA - aB)
            );

            if (delta > maxChannelDelta) {
              diffPixels += 1;
              if (out) {
                // changed pixel highlighted in vibrant magenta-red (#ff2d55)
                out[outIdx] = 255;
                out[outIdx + 1] = 45;
                out[outIdx + 2] = 85;
                out[outIdx + 3] = 255;
              }
            } else if (out) {
              // dimmed grayscale baseline context blended over white
              const lum = Math.round(0.299 * rA + 0.587 * gA + 0.114 * bA);
              const blended = Math.round(255 * 0.65 + lum * 0.35);
              out[outIdx] = blended;
              out[outIdx + 1] = blended;
              out[outIdx + 2] = blended;
              out[outIdx + 3] = 255;
            }
          }
        }

        let diffDataUrl = null;
        if (wantPng && diffPixels > 0 && diffCtx && diffImgData) {
          diffCtx.putImageData(diffImgData, 0, 0);
          diffDataUrl = diffCanvas.toDataURL('image/png');
        }

        return {
          baselineSize: { width: wA, height: hA },
          currentSize: { width: wB, height: hB },
          totalPixels,
          diffPixels,
          diffDataUrl,
        };
      },
      {
        srcA: baseUri,
        srcB: currUri,
        tol: threshold,
        wantPng: Boolean(renderDiffImage),
        maxPixels: MAX_IMAGE_PIXELS,
      }
    );
  } catch {
    throw new FlowshotError('Failed to decode or compare images in browser canvas.');
  }

  let diffPngBuffer = null;
  const prefix = 'data:image/png;base64,';
  if (evalResult.diffDataUrl && evalResult.diffDataUrl.startsWith(prefix)) {
    diffPngBuffer = Buffer.from(evalResult.diffDataUrl.slice(prefix.length), 'base64');
  }

  return {
    baselineSize: evalResult.baselineSize,
    currentSize: evalResult.currentSize,
    totalPixels: evalResult.totalPixels,
    diffPixels: evalResult.diffPixels,
    diffPercent: (evalResult.diffPixels / evalResult.totalPixels) * 100,
    diffPngBuffer,
  };
}

function writeDiffMarkdownReport({
  reportDir,
  threshold,
  maxDiffPercent,
  unchanged,
  changed,
  added,
  removed,
}) {
  const reportPath = path.join(reportDir, 'DIFF.md');
  const lines = [
    '# Flowshot Visual Diff Report',
    '',
    `- Pixel threshold: \`${threshold}\``,
    `- Max allowed diff: \`${maxDiffPercent}%\``,
    `- Unchanged: ${unchanged.length}`,
    `- Changed: ${changed.length}`,
    `- Added: ${added.length}`,
    `- Removed: ${removed.length}`,
    '',
  ];

  if (changed.length > 0) {
    lines.push('## Changed Images', '');
    for (const item of changed) {
      const safeName = escapeMarkdownText(item.key);
      lines.push(
        `### ${safeName} (\`${item.diffPercent.toFixed(2)}%\` / ${item.diffPixels} px)`,
        ''
      );
      lines.push('| Baseline | Current | Diff |');
      lines.push('| --- | --- | --- |');
      const baseRel = `./${path.relative(reportDir, item.baselinePath).split(path.sep).join('/')}`;
      const currRel = `./${path.relative(reportDir, item.currentPath).split(path.sep).join('/')}`;
      const diffRel = item.diffImagePath
        ? `./${path.relative(reportDir, item.diffImagePath).split(path.sep).join('/')}`
        : '';
      const diffCell = diffRel ? `![diff](<${diffRel}>)` : '-';
      lines.push(
        `| ![baseline](<${baseRel}>) | ![current](<${currRel}>) | ${diffCell} |`,
        ''
      );
    }
  }

  if (added.length > 0) {
    lines.push('## Added Images', '');
    for (const item of added) {
      lines.push(`- \`${escapeMarkdownText(item.key)}\``);
    }
    lines.push('');
  }

  if (removed.length > 0) {
    lines.push('## Removed Images', '');
    for (const item of removed) {
      lines.push(`- \`${escapeMarkdownText(item.key)}\``);
    }
    lines.push('');
  }

  writeFileAtomic(reportPath, lines.join('\n'), 'utf8');
  return reportPath;
}

// compare two image files or two directories of screenshots using Chromium canvas with zero native deps
export async function diffScreenshots({
  baselinePath,
  currentPath,
  outDir = null,
  threshold = DEFAULT_DIFF_THRESHOLD,
  maxDiffPercent = DEFAULT_MAX_DIFF_PERCENT,
  report = false,
  browserFlag = null,
  onInfo = null,
  onFileResult = null,
} = {}) {
  if (!baselinePath || !currentPath) {
    throw new FlowshotError(
      'Both <baseline> and <current> paths are required for "flowshot diff".',
      'Usage: flowshot diff <baseline-file-or-dir> <current-file-or-dir> [--out <diff-dir>] [--threshold 0.1] [--report]'
    );
  }

  const resolvedBaseline = path.resolve(baselinePath);
  const resolvedCurrent = path.resolve(currentPath);

  if (!fs.existsSync(resolvedBaseline)) {
    throw new FlowshotError(`Baseline path not found: ${resolvedBaseline}`);
  }
  if (!fs.existsSync(resolvedCurrent)) {
    throw new FlowshotError(`Current path not found: ${resolvedCurrent}`);
  }

  const statBase = fs.lstatSync(resolvedBaseline);
  const statCurr = fs.lstatSync(resolvedCurrent);

  if (statBase.isSymbolicLink() || statCurr.isSymbolicLink()) {
    throw new FlowshotError('Refusing to diff symbolic link root paths directly.');
  }

  let pairs = [];
  const added = [];
  const removed = [];

  if (statBase.isFile() && statCurr.isFile()) {
    const extA = path.extname(resolvedBaseline).toLowerCase();
    const extB = path.extname(resolvedCurrent).toLowerCase();
    if (!COMPARABLE_EXTS.has(extA)) {
      throw new FlowshotError(`Unsupported baseline image format "${extA || 'unknown'}".`);
    }
    if (!COMPARABLE_EXTS.has(extB)) {
      throw new FlowshotError(`Unsupported current image format "${extB || 'unknown'}".`);
    }
    pairs.push({
      key: path.basename(resolvedCurrent),
      baselinePath: resolvedBaseline,
      currentPath: resolvedCurrent,
    });
  } else if (statBase.isDirectory() && statCurr.isDirectory()) {
    const baseFiles = collectComparableImages(resolvedBaseline);
    const currFiles = collectComparableImages(resolvedCurrent);

    if (baseFiles.size === 0 && currFiles.size === 0) {
      throw new FlowshotError('No comparable PNG, WebP, or JPEG images found in either directory.');
    }

    const allKeys = Array.from(new Set([...baseFiles.keys(), ...currFiles.keys()])).sort();
    for (const key of allKeys) {
      const bPath = baseFiles.get(key);
      const cPath = currFiles.get(key);
      if (bPath && cPath) {
        pairs.push({ key, baselinePath: bPath, currentPath: cPath });
      } else if (cPath && !bPath) {
        added.push({ key, currentPath: cPath });
      } else if (bPath && !cPath) {
        removed.push({ key, baselinePath: bPath });
      }
    }
  } else {
    throw new FlowshotError(
      'Cannot diff a file against a directory; pass either two image files or two directories.'
    );
  }

  const effectiveOutDir = outDir
    ? path.resolve(outDir)
    : report
      ? path.resolve('flowshot-diff')
      : null;

  // fast pre-scan for byte-identical image pairs so we only launch Chromium when bytes actually differ
  const unchanged = [];
  const pendingBrowserPairs = [];

  for (const pair of pairs) {
    const baseBuf = fs.readFileSync(pair.baselinePath);
    const currBuf = fs.readFileSync(pair.currentPath);
    const baseMime = COMPARABLE_EXTS.get(path.extname(pair.baselinePath).toLowerCase());
    const currMime = COMPARABLE_EXTS.get(path.extname(pair.currentPath).toLowerCase());

    const baseDims = inspectComparableImage(baseBuf, baseMime);
    inspectComparableImage(currBuf, currMime);

    if (baseMime === currMime && baseBuf.equals(currBuf)) {
      const entry = {
        key: pair.key,
        status: 'unchanged',
        baselinePath: pair.baselinePath,
        currentPath: pair.currentPath,
        baselineSize: baseDims,
        currentSize: baseDims,
        diffPixels: 0,
        totalPixels: baseDims ? baseDims.width * baseDims.height : 0,
        diffPercent: 0,
        diffImagePath: null,
      };
      unchanged.push(entry);
      if (onFileResult) onFileResult(entry);
    } else {
      pendingBrowserPairs.push({
        ...pair,
        baseBuf,
        currBuf,
        baseMime,
        currMime,
      });
    }
  }

  const changed = [];

  if (pendingBrowserPairs.length > 0) {
    const resolvedBrowser = resolveBrowser({ browserFlag });
    if (onInfo) {
      onInfo(`Browser: ${resolvedBrowser.name} (${resolvedBrowser.executablePath})`);
      onInfo(
        `Comparing ${pendingBrowserPairs.length} non-identical image${pendingBrowserPairs.length === 1 ? '' : 's'} (threshold=${threshold})`
      );
    }

    const browser = await chromium.launch({
      executablePath: resolvedBrowser.executablePath,
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });

    try {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();

        for (const item of pendingBrowserPairs) {
          const cmp = await compareBuffersOnPage(
            page,
            item.baseBuf,
            item.baseMime,
            item.currBuf,
            item.currMime,
            threshold,
            Boolean(effectiveOutDir)
          );

          const dimensionsDiffer =
            cmp.baselineSize.width !== cmp.currentSize.width ||
            cmp.baselineSize.height !== cmp.currentSize.height;
          const isChanged = cmp.diffPercent > maxDiffPercent || (dimensionsDiffer && maxDiffPercent === 0);

          let diffImagePath = null;
          if (isChanged && effectiveOutDir && cmp.diffPngBuffer) {
            const relNoExt = item.key.replace(/\.[^.]+$/, '');
            diffImagePath = path.join(effectiveOutDir, `${relNoExt}.diff.png`);
            writeFileAtomic(diffImagePath, cmp.diffPngBuffer);
          }

          const resultItem = {
            key: item.key,
            status: isChanged ? 'changed' : 'unchanged',
            baselinePath: item.baselinePath,
            currentPath: item.currentPath,
            baselineSize: cmp.baselineSize,
            currentSize: cmp.currentSize,
            diffPixels: cmp.diffPixels,
            totalPixels: cmp.totalPixels,
            diffPercent: cmp.diffPercent,
            diffImagePath,
          };

          if (isChanged) {
            changed.push(resultItem);
          } else {
            unchanged.push(resultItem);
          }
          if (onFileResult) onFileResult(resultItem);
        }
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  } else if (onInfo) {
    onInfo(`Compared ${unchanged.length} byte-identical image${unchanged.length === 1 ? '' : 's'} (no browser launch required).`);
  }

  for (const item of added) {
    if (onFileResult) onFileResult({ ...item, status: 'added' });
  }
  for (const item of removed) {
    if (onFileResult) onFileResult({ ...item, status: 'removed' });
  }

  let reportPath = null;
  if (report && effectiveOutDir) {
    reportPath = writeDiffMarkdownReport({
      reportDir: effectiveOutDir,
      threshold,
      maxDiffPercent,
      unchanged,
      changed,
      added,
      removed,
    });
  }

  const passed = changed.length === 0 && added.length === 0 && removed.length === 0;

  return {
    passed,
    unchanged,
    changed,
    added,
    removed,
    outDir: effectiveOutDir,
    reportPath,
  };
}
