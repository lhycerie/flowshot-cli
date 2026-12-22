import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowser } from './browser.js';
import { FlowshotError } from './errors.js';

export const DEFAULT_FORMAT = 'png';
export const DEFAULT_QUALITY = 90;
export const WEBP_MAX_DIMENSION = 16383;
export const MAX_IMAGE_PIXELS = 100_000_000;
export const VALID_FORMATS = new Set(['png', 'webp', 'both']);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STRICT_DECIMAL_RE = /^(?:\d+\.?\d*|\.\d+)$/;

const CONVERTIBLE_EXTS = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
]);

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing temp files
  }
}

// parse output image format: png, webp, or both (case-insensitive)
export function parseFormat(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!VALID_FORMATS.has(normalized)) {
    throw new FlowshotError(
      `Invalid format "${value}".`,
      'Supported formats: png, webp, both.'
    );
  }
  return normalized;
}

// parse webp encoding quality (1-100), rejecting hex/exponent/boolean coercions
export function parseQuality(value) {
  let num = NaN;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (STRICT_DECIMAL_RE.test(trimmed)) {
      num = Number(trimmed);
    }
  }
  if (!Number.isFinite(num) || num < 1 || num > 100) {
    throw new FlowshotError(
      `Invalid quality "${value}".`,
      'Provide a number between 1 and 100, for example: --quality 90'
    );
  }
  return Math.round(num);
}

// verify PNG/JPEG magic bytes and extract pixel dimensions before passing to browser canvas
export function readImageDimensions(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new FlowshotError('Corrupt or empty image file.');
  }

  if (mimeType === 'image/png') {
    if (
      buffer.length < 24 ||
      !buffer.subarray(0, 8).equals(PNG_SIGNATURE) ||
      buffer.subarray(12, 16).toString('ascii') !== 'IHDR'
    ) {
      throw new FlowshotError('Invalid or corrupt PNG image (bad PNG header).');
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width <= 0 || height <= 0) {
      throw new FlowshotError('Invalid or corrupt PNG image (zero dimensions).');
    }
    return { width, height };
  }

  if (mimeType === 'image/jpeg') {
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
      throw new FlowshotError('Invalid or corrupt JPEG image (bad JPEG signature).');
    }

    let offset = 2;
    while (offset < buffer.length) {
      if (buffer[offset] !== 0xff) {
        throw new FlowshotError('Invalid or corrupt JPEG image (malformed marker).');
      }
      while (offset < buffer.length && buffer[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buffer.length) break;
      const marker = buffer[offset];
      offset += 1;

      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9) break;
        continue;
      }

      if (offset + 2 > buffer.length) {
        throw new FlowshotError('Invalid or corrupt JPEG image (truncated segment length).');
      }
      const segLength = buffer.readUInt16BE(offset);
      if (segLength < 2 || offset + segLength > buffer.length) {
        throw new FlowshotError('Invalid or corrupt JPEG image (truncated segment).');
      }

      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        if (segLength < 7) {
          throw new FlowshotError('Invalid or corrupt JPEG image (truncated SOF header).');
        }
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0) {
          throw new FlowshotError('Invalid or corrupt JPEG image (zero dimensions).');
        }
        return { width, height };
      }

      if (marker === 0xda) {
        break;
      }
      offset += segLength;
    }

    throw new FlowshotError('Invalid or corrupt JPEG image (missing frame dimensions).');
  }

  throw new FlowshotError(`Unsupported MIME type "${mimeType}".`);
}

function assertWebpDimensions({ width, height }) {
  if (width > WEBP_MAX_DIMENSION || height > WEBP_MAX_DIMENSION) {
    throw new FlowshotError(
      `Image dimensions ${width}x${height} exceed WebP maximum of ${WEBP_MAX_DIMENSION}px per side.`,
      'Reduce --scale, disable fullPage, or use --format png.'
    );
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new FlowshotError(
      `Image dimensions ${width}x${height} exceed maximum supported pixel count (${MAX_IMAGE_PIXELS}).`
    );
  }
}

// encode an image buffer to webp using an active playwright page's canvas
async function encodeBufferToWebpOnPage(page, buffer, mimeType, quality) {
  const dims = readImageDimensions(buffer, mimeType);
  assertWebpDimensions(dims);

  const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`;
  let webpDataUrl;
  try {
    webpDataUrl = await page.evaluate(
      async ({ src, q }) => {
        const img = new Image();
        img.decoding = 'sync';
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = () => reject(new Error('Failed to decode source image'));
          img.src = src;
        });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return canvas.toDataURL('image/webp', q);
      },
      { src: dataUri, q: quality / 100 }
    );
  } catch {
    throw new FlowshotError('Failed to decode source image (corrupt or unreadable image data).');
  }

  const prefix = 'data:image/webp;base64,';
  if (typeof webpDataUrl !== 'string' || !webpDataUrl.startsWith(prefix)) {
    throw new FlowshotError(
      `Browser failed to encode WebP output for ${dims.width}x${dims.height} image.`
    );
  }
  return Buffer.from(webpDataUrl.slice(prefix.length), 'base64');
}

function writeFileAtomic(outputPath, buffer) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, outputPath);
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

// convert a single png file on disk to webp using an existing browser instance
export async function convertPngFileToWebp({
  browser,
  inputPath,
  outputPath,
  quality = DEFAULT_QUALITY,
}) {
  const buffer = fs.readFileSync(inputPath);
  const dims = readImageDimensions(buffer, 'image/png');
  assertWebpDimensions(dims);

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const webpBuffer = await encodeBufferToWebpOnPage(page, buffer, 'image/png', quality);
    writeFileAtomic(outputPath, webpBuffer);
    return {
      inputBytes: buffer.length,
      outputBytes: webpBuffer.length,
    };
  } finally {
    await context.close();
  }
}

// recursively collect regular convertible image files from a directory (symlinks are skipped)
function collectImageFiles(dirPath) {
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectImageFiles(full));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (CONVERTIBLE_EXTS.has(ext)) {
        results.push(full);
      }
    }
  }
  return results.sort();
}

// standalone converter: convert a single image file or directory of images to webp
export async function convertToWebp({
  inputPath,
  outDir = null,
  quality = DEFAULT_QUALITY,
  force = false,
  browserFlag = null,
  configBrowser = null,
  configDir = process.cwd(),
  allowConfigBrowser = null,
  onInfo = null,
  onConvert = null,
  onError = null,
} = {}) {
  if (!inputPath || typeof inputPath !== 'string') {
    throw new FlowshotError(
      'Missing input path for webp conversion.',
      'Usage: flowshot webp <file-or-dir> [--out <dir>] [--quality <1-100>] [--force]'
    );
  }

  const resolvedInput = path.resolve(inputPath);
  if (!fs.existsSync(resolvedInput)) {
    throw new FlowshotError(`Input path not found: ${resolvedInput}`);
  }

  const lstat = fs.lstatSync(resolvedInput);
  if (lstat.isSymbolicLink()) {
    throw new FlowshotError(
      `Refusing to convert symbolic link directly: ${resolvedInput}`,
      'Pass the real image file or directory path instead.'
    );
  }

  let files = [];
  let baseInputDir;

  if (lstat.isFile()) {
    const ext = path.extname(resolvedInput).toLowerCase();
    if (!CONVERTIBLE_EXTS.has(ext)) {
      throw new FlowshotError(
        `Unsupported image format "${ext || 'unknown'}".`,
        'Supported input formats: .png, .jpg, .jpeg'
      );
    }
    files = [resolvedInput];
    baseInputDir = path.dirname(resolvedInput);
  } else if (lstat.isDirectory()) {
    files = collectImageFiles(resolvedInput);
    baseInputDir = resolvedInput;
    if (files.length === 0) {
      throw new FlowshotError(
        `No PNG or JPEG images found in ${resolvedInput}.`
      );
    }
  } else {
    throw new FlowshotError(`Input path is neither a file nor a directory: ${resolvedInput}`);
  }

  const resolvedOutDir = outDir ? path.resolve(outDir) : null;

  // pre-flight plan: detect output collisions (e.g. a.png + a.jpg -> a.webp) and existing files
  const plan = [];
  const seenOutputs = new Map();
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    const mimeType = CONVERTIBLE_EXTS.get(ext);
    const relFromBase = path.relative(baseInputDir, file);
    const targetDir = resolvedOutDir
      ? path.join(resolvedOutDir, path.dirname(relFromBase))
      : path.dirname(file);
    const outName = `${path.basename(file, path.extname(file))}.webp`;
    const outputPath = path.join(targetDir, outName);
    const relativeInput = path.relative(process.cwd(), file) || file;
    const relativeOutput = path.relative(process.cwd(), outputPath) || outputPath;

    const collisionKey = outputPath.toLowerCase();
    if (seenOutputs.has(collisionKey)) {
      const firstInput = seenOutputs.get(collisionKey);
      throw new FlowshotError(
        `Output filename collision for "${relativeOutput}": both "${firstInput}" and "${relativeInput}" produce the same WebP path.`,
        'Rename one of the conflicting files so their base names differ.'
      );
    }
    seenOutputs.set(collisionKey, relativeInput);

    if (!force && fs.existsSync(outputPath)) {
      throw new FlowshotError(
        `Output WebP file already exists: ${relativeOutput}`,
        'Pass --force to overwrite existing WebP files, or choose a different --out directory.'
      );
    }

    plan.push({
      file,
      mimeType,
      outputPath,
      relativeInput,
      relativeOutput,
    });
  }

  const resolvedBrowser = resolveBrowser({
    browserFlag,
    configBrowser,
    configDir,
    allowConfigBrowser,
  });

  if (onInfo) {
    onInfo(`Browser: ${resolvedBrowser.name} (${resolvedBrowser.executablePath})`);
    onInfo(`Converting ${plan.length} image${plan.length === 1 ? '' : 's'} to WebP (quality=${quality})`);
  }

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

  const converted = [];
  const failed = [];

  try {
    browser = await chromium.launch({
      executablePath: resolvedBrowser.executablePath,
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();

      for (const entry of plan) {
        try {
          const inputBuffer = fs.readFileSync(entry.file);
          const webpBuffer = await encodeBufferToWebpOnPage(
            page,
            inputBuffer,
            entry.mimeType,
            quality
          );
          writeFileAtomic(entry.outputPath, webpBuffer);

          const item = {
            inputPath: entry.file,
            outputPath: entry.outputPath,
            relativeInput: entry.relativeInput,
            relativeOutput: entry.relativeOutput,
            inputBytes: inputBuffer.length,
            outputBytes: webpBuffer.length,
          };
          converted.push(item);
          if (onConvert) {
            onConvert(item);
          }
        } catch (err) {
          const reason =
            err instanceof FlowshotError
              ? err.message
              : err && err.message
                ? err.message.split('\n')[0]
                : String(err);
          const failure = {
            inputPath: entry.file,
            outputPath: entry.outputPath,
            relativeInput: entry.relativeInput,
            relativeOutput: entry.relativeOutput,
            error: reason,
          };
          failed.push(failure);
          if (onError) {
            onError(failure);
          }
        }
      }
    } finally {
      await context.close();
    }
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    process.off('SIGHUP', handleSignal);
    await cleanup();
  }

  return {
    browser: resolvedBrowser,
    converted,
    failed,
  };
}
