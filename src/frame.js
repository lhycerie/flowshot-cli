import fs from 'node:fs';
import { FlowshotError } from './errors.js';

export const FRAME_PRESETS = new Set(['none', 'card', 'window', 'gradient']);
export const MAX_FRAME_PIXELS = 100_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEX_COLOR_RE = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

// parse frame preset option (case-insensitive)
export function parseFramePreset(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!FRAME_PRESETS.has(normalized)) {
    throw new FlowshotError(
      `Invalid frame preset "${value}".`,
      `Supported presets: ${Array.from(FRAME_PRESETS).join(', ')}.`
    );
  }
  return normalized;
}

// parse and normalize a hex color string (e.g. "#3F55CE", "3F55CE", "#000")
export function parseHexColor(value) {
  if (typeof value !== 'string' || !HEX_COLOR_RE.test(value.trim())) {
    throw new FlowshotError(
      `Invalid hex color "${value}".`,
      'Use a 3-, 4-, 6-, or 8-digit hex code, for example: --bg "#3F55CE" or --bg "#FFE6D6".'
    );
  }
  const trimmed = value.trim();
  return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

// parse hex color or "none" (used to clear inherited bg settings)
export function parseHexColorOrNone(value) {
  if (typeof value === 'string' && value.trim().toLowerCase() === 'none') {
    return 'none';
  }
  return parseHexColor(value);
}

// read png width and height from IHDR header
function readPngSize(buffer) {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < 24 ||
    !buffer.subarray(0, 8).equals(PNG_SIGNATURE) ||
    buffer.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    throw new FlowshotError('Cannot frame screenshot: invalid or corrupt PNG header.');
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new FlowshotError('Cannot frame screenshot: PNG has invalid zero dimensions.');
  }
  if (width * height > MAX_FRAME_PIXELS) {
    throw new FlowshotError(
      `Screenshot dimensions ${width}x${height} exceed maximum frameable pixel limit (${MAX_FRAME_PIXELS}).`,
      'Reduce --scale or capture a smaller viewport/element.'
    );
  }
  return { width, height };
}

// build html/css wrapper for showcase framing presets
export function buildFrameHtml({ dataUri, cssWidth, cssHeight, preset, colorScheme, title, bg }) {
  const isDark = colorScheme === 'dark';

  const themes = {
    card: {
      padding: 48,
      radius: 12,
      bg: isDark ? '#000000' : '#f4f6fc',
      border: isDark ? '1px solid rgba(151,175,228,0.18)' : '1px solid rgba(63,85,206,0.10)',
      shadow: isDark
        ? '0 24px 60px rgba(0,0,0,0.75), 0 4px 16px rgba(0,0,0,0.50)'
        : '0 20px 50px rgba(32,46,120,0.14), 0 4px 12px rgba(32,46,120,0.06)',
      chrome: false,
    },
    window: {
      padding: 48,
      radius: 12,
      bg: isDark
        ? 'linear-gradient(135deg, #0c0d12 0%, #050507 55%, #000000 100%)'
        : 'linear-gradient(135deg, #dce5f8 0%, #eef2fb 52%, #ffe6d6 100%)',
      border: isDark ? '1px solid rgba(151,175,228,0.20)' : '1px solid rgba(63,85,206,0.14)',
      shadow: isDark
        ? '0 28px 70px rgba(0,0,0,0.80), 0 6px 18px rgba(0,0,0,0.55)'
        : '0 24px 60px rgba(32,46,120,0.18), 0 4px 14px rgba(32,46,120,0.08)',
      chrome: true,
    },
    gradient: {
      padding: 56,
      radius: 14,
      bg: isDark
        ? 'linear-gradient(135deg, #000000 0%, #19245e 54%, #3f55ce 100%)'
        : 'linear-gradient(135deg, #3f55ce 0%, #97afe4 54%, #ffe6d6 100%)',
      border: isDark ? '1px solid rgba(255,230,214,0.18)' : '1px solid rgba(63,85,206,0.16)',
      shadow: isDark
        ? '0 30px 80px rgba(0,0,0,0.75), 0 8px 20px rgba(0,0,0,0.50)'
        : '0 28px 70px rgba(32,46,120,0.24), 0 6px 18px rgba(32,46,120,0.12)',
      chrome: false,
    },
  };

  const normalizedBg = bg && bg !== 'none' ? parseHexColor(bg) : null;
  const baseStyle = themes[preset] || themes.card;
  const style = normalizedBg ? { ...baseStyle, bg: normalizedBg } : baseStyle;
  const barBg = isDark ? '#0d0d10' : '#f8f9fd';
  const barBorder = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(63,85,206,0.09)';
  const titleColor = isDark ? '#97afe4' : '#5c6c9c';
  const safeTitle = String(title || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const chromeHtml = style.chrome
    ? `<div class="chrome">
         <div class="dots">
           <span class="dot red"></span>
           <span class="dot yellow"></span>
           <span class="dot green"></span>
         </div>
         <div class="title">${safeTitle}</div>
         <div class="spacer"></div>
       </div>`
    : '';

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body { background: transparent; width: max-content; height: max-content; }
      .stage {
        display: inline-flex;
        padding: ${style.padding}px;
        background: ${style.bg};
      }
      .frame {
        display: flex;
        flex-direction: column;
        border-radius: ${style.radius}px;
        overflow: hidden;
        border: ${style.border};
        box-shadow: ${style.shadow};
        background: ${isDark ? '#000000' : '#ffffff'};
      }
      .chrome {
        height: 36px;
        padding: 0 14px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        background: ${barBg};
        border-bottom: 1px solid ${barBorder};
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .dots { display: flex; gap: 7px; width: 52px; }
      .dot { width: 11px; height: 11px; border-radius: 50%; display: inline-block; }
      .dot.red { background: #ff5f56; }
      .dot.yellow { background: #ffbd2e; }
      .dot.green { background: #27c93f; }
      .title {
        font-size: 12px;
        color: ${titleColor};
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: ${Math.max(120, Math.round(cssWidth - 140))}px;
      }
      .spacer { width: 52px; }
      img {
        display: block;
        width: ${cssWidth}px;
        height: ${cssHeight}px;
      }
    </style>
  </head>
  <body>
    <div id="stage" class="stage">
      <div class="frame">
        ${chromeHtml}
        <img src="${dataUri}" width="${cssWidth}" height="${cssHeight}" />
      </div>
    </div>
  </body>
</html>`;
}

// wrap an existing png file with padding, rounded corners, shadow, and optional window chrome
// explicit preset === 'none' always skips framing, even when bg is set
export async function applyFrameToPng({
  browser,
  filePath,
  preset,
  scale = 2,
  colorScheme = 'light',
  title = '',
  bg = null,
}) {
  if (preset === 'none') {
    return;
  }
  const normalizedBg = bg && bg !== 'none' ? bg : null;
  const effectivePreset = preset || (normalizedBg ? 'card' : 'none');
  if (effectivePreset === 'none') {
    return;
  }

  const rawBuffer = fs.readFileSync(filePath);
  const { width, height } = readPngSize(rawBuffer);
  const cssWidth = Math.max(1, Math.round(width / scale));
  const cssHeight = Math.max(1, Math.round(height / scale));
  const dataUri = `data:image/png;base64,${rawBuffer.toString('base64')}`;

  const html = buildFrameHtml({
    dataUri,
    cssWidth,
    cssHeight,
    preset: effectivePreset,
    colorScheme,
    title,
    bg: normalizedBg,
  });

  const context = await browser.newContext({
    viewport: { width: cssWidth + 200, height: cssHeight + 240 },
    deviceScaleFactor: scale,
  });

  try {
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    await page.locator('#stage').screenshot({ path: filePath, type: 'png' });
  } finally {
    await context.close();
  }
}
