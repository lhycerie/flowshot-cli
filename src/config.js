import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_BLUR_RADIUS,
  normalizeHighlightConfig,
  parseBlurRadius,
  validateSelectorArray,
} from './annotations.js';
import { createRedactor, FlowshotError, SECRET_VALUES_SYMBOL } from './errors.js';
import { parseFramePreset, parseHexColor, parseHexColorOrNone } from './frame.js';
import { DEFAULT_FORMAT, DEFAULT_QUALITY, parseFormat, parseQuality } from './webp.js';

export {
  DEFAULT_BLUR_RADIUS,
  DEFAULT_FORMAT,
  DEFAULT_QUALITY,
  normalizeHighlightConfig,
  parseBlurRadius,
  parseFormat,
  parseHexColor,
  parseHexColorOrNone,
  parseQuality,
};

export const DEFAULT_CONFIG_FILENAME = 'flowshot.config.json';
export const DEFAULT_VIEWPORT = { width: 1440, height: 900 };
export const DEFAULT_SCALE = 2;
export const DEFAULT_OUT_DIR = './screenshots';
export const DEFAULT_TIMEOUT = 15000;
export const DEFAULT_THEME = 'light';
export const DEFAULT_FRAME = 'none';

export const MAX_SCALE = 4;
export const MAX_VIEWPORT_SIDE = 10000;
export const MAX_VIEWPORTS = 8;
export const MAX_TIMEOUT_MS = 600000;
export const MAX_WAIT_MS = 600000;
export const MAX_CONFIG_DEPTH = 32;

export const VIEWPORT_PRESETS = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1280, height: 800 },
  tablet: { width: 820, height: 1180 },
  mobile: { width: 390, height: 844 },
};

export const VALID_THEMES = new Set(['light', 'dark', 'both']);
export const VALID_WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle', 'commit']);
export const VALID_ANIMATION_MODES = new Set(['disabled', 'allow']);

const VALID_ACTIONS = new Set([
  'goto',
  'fill',
  'click',
  'select',
  'scroll',
  'wait',
  'waitForUrl',
  'screenshot',
  'saveStorage',
  'useStorage',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const STRICT_DECIMAL_RE = /^(?:\d+\.?\d*|\.\d+)$/;

function sanitizeForError(value) {
  return String(value).replace(/[\x00-\x1f\x7f]/g, '?');
}

// parse color scheme / theme option (case-insensitive)
export function parseTheme(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!VALID_THEMES.has(normalized)) {
    throw new FlowshotError(
      `Invalid theme "${sanitizeForError(value)}".`,
      'Supported themes: light, dark, both.'
    );
  }
  return normalized;
}

// interpolate ${VAR} and ${VAR:-default} placeholders from env in a single pass
// supports balanced braces inside fallback values and records substituted env values for redaction
export function interpolateEnvString(value, location, env = process.env, secretValues = null) {
  if (typeof value !== 'string' || !value.includes('${')) {
    return value;
  }

  let result = '';
  let cursor = 0;

  while (cursor < value.length) {
    const start = value.indexOf('${', cursor);
    if (start === -1) {
      result += value.slice(cursor);
      break;
    }

    result += value.slice(cursor, start);

    const rest = value.slice(start + 2);
    const idMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
    if (!idMatch) {
      result += '${';
      cursor = start + 2;
      continue;
    }

    const varName = idMatch[1];
    const pos = start + 2 + varName.length;

    if (value[pos] === '}') {
      if (Object.prototype.hasOwnProperty.call(env, varName) && env[varName] !== undefined) {
        const resolved = String(env[varName]);
        if (secretValues && resolved.length >= 4) {
          secretValues.add(resolved);
        }
        result += resolved;
        cursor = pos + 1;
        continue;
      }
      throw new FlowshotError(
        `Missing environment variable "${varName}" referenced in ${location}.`,
        `Set ${varName} in your shell before running flowshot, or provide a default like \${${varName}:-fallback}.`
      );
    }

    if (value.slice(pos, pos + 2) === ':-') {
      const fallbackStart = pos + 2;
      let scan = fallbackStart;
      let braceDepth = 0;
      let endBrace = -1;

      while (scan < value.length) {
        const ch = value[scan];
        if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            endBrace = scan;
            break;
          }
          braceDepth -= 1;
        }
        scan += 1;
      }

      if (endBrace !== -1) {
        const fallback = value.slice(fallbackStart, endBrace);
        if (Object.prototype.hasOwnProperty.call(env, varName) && env[varName] !== undefined) {
          const resolved = String(env[varName]);
          if (secretValues && resolved.length >= 4) {
            secretValues.add(resolved);
          }
          result += resolved;
        } else {
          result += fallback;
        }
        cursor = endBrace + 1;
        continue;
      }
    }

    result += '${';
    cursor = start + 2;
  }

  return result;
}

// recursively interpolate env placeholders across config values with depth and prototype checks
function interpolateValue(value, location, env, secretValues, depth = 0) {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new FlowshotError(
      `Config exceeds maximum nesting depth (${MAX_CONFIG_DEPTH}).`
    );
  }

  if (typeof value === 'string') {
    return interpolateEnvString(value, location, env, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      interpolateValue(item, `${location}[${idx}]`, env, secretValues, depth + 1)
    );
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new FlowshotError(
        `Invalid object prototype in config${location ? ` at ${location}` : ''}.`
      );
    }

    const out = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new FlowshotError(
          `Forbidden key "${key}" in config${location ? ` at ${location}` : ''}.`
        );
      }
      const nextLoc = location ? `${location}.${key}` : key;
      const interpolatedVal = interpolateValue(value[key], nextLoc, env, secretValues, depth + 1);
      Object.defineProperty(out, key, {
        value: interpolatedVal,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return value;
}

// parse single viewport from "1440x900", preset ("desktop", "mobile", "tablet", "laptop"), or { width, height }
export function parseViewport(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VIEWPORT_PRESETS, lower)) {
      return { ...VIEWPORT_PRESETS[lower] };
    }

    const match = /^(\d+)x(\d+)$/i.exec(trimmed);
    if (!match) {
      throw new FlowshotError(
        `Invalid viewport "${sanitizeForError(value)}".`,
        `Use WIDTHxHEIGHT (e.g. 1440x900) or a preset (${Object.keys(VIEWPORT_PRESETS).join(', ')}).`
      );
    }
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > MAX_VIEWPORT_SIDE ||
      height > MAX_VIEWPORT_SIDE
    ) {
      throw new FlowshotError(
        `Invalid viewport "${sanitizeForError(value)}". Width and height must be integers between 1 and ${MAX_VIEWPORT_SIDE}.`
      );
    }
    return { width, height };
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { width, height } = value;
    if (
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > MAX_VIEWPORT_SIDE ||
      height > MAX_VIEWPORT_SIDE
    ) {
      throw new FlowshotError(
        `Invalid viewport in config. Expected integer "width" and "height" between 1 and ${MAX_VIEWPORT_SIDE}.`
      );
    }
    return { width, height };
  }

  throw new FlowshotError(
    'Invalid viewport value.',
    `Specify viewport as "WIDTHxHEIGHT", a preset (${Object.keys(VIEWPORT_PRESETS).join(', ')}), or { "width": 1440, "height": 900 }.`
  );
}

// parse one or multiple viewports (comma-separated string or array) into [{ label, width, height }]
export function parseViewportList(value) {
  let rawItems;
  if (typeof value === 'string') {
    rawItems = value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (rawItems.length === 0) {
      throw new FlowshotError(
        `Invalid viewport "${sanitizeForError(value)}".`,
        'Provide one or more comma-separated viewports, e.g. --viewport desktop,mobile or --viewport 1440x900,390x844'
      );
    }
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new FlowshotError('Config "viewports" array cannot be empty.');
    }
    rawItems = value;
  } else {
    rawItems = [value];
  }

  if (rawItems.length > MAX_VIEWPORTS) {
    throw new FlowshotError(
      `Too many viewports (${rawItems.length}); maximum is ${MAX_VIEWPORTS}.`
    );
  }

  const parsed = [];
  const seenLabels = new Set();

  for (const item of rawItems) {
    let dims;
    let label;

    if (typeof item === 'string') {
      const lower = item.trim().toLowerCase();
      dims = parseViewport(item);
      label = Object.prototype.hasOwnProperty.call(VIEWPORT_PRESETS, lower)
        ? lower
        : `${dims.width}x${dims.height}`;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      dims = parseViewport(item);
      if (item.name !== undefined) {
        assertSafeSegment(item.name, 'viewport name');
        label = item.name.trim();
      } else {
        label = `${dims.width}x${dims.height}`;
      }
    } else {
      throw new FlowshotError('Invalid entry in viewports list.');
    }

    const lowerLabel = label.toLowerCase();
    if (seenLabels.has(lowerLabel)) {
      throw new FlowshotError(
        `Duplicate viewport "${label}" in viewport list.`,
        'Each viewport in a multi-viewport run must have a distinct preset, size, or "name".'
      );
    }
    seenLabels.add(lowerLabel);
    parsed.push({ label, width: dims.width, height: dims.height });
  }

  return parsed;
}

function parseStrictNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : NaN;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!STRICT_DECIMAL_RE.test(trimmed)) {
      return NaN;
    }
    return Number(trimmed);
  }
  return NaN;
}

// parse device scale factor in (0, MAX_SCALE]
export function parseScale(value) {
  const num = parseStrictNumber(value);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_SCALE) {
    throw new FlowshotError(
      `Invalid scale "${sanitizeForError(value)}".`,
      `Provide a number greater than 0 and at most ${MAX_SCALE}, for example: --scale 2`
    );
  }
  return num;
}

// parse step/navigation timeout in (0, MAX_TIMEOUT_MS]
export function parseTimeout(value) {
  const num = parseStrictNumber(value);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_TIMEOUT_MS) {
    throw new FlowshotError(
      `Invalid timeout "${sanitizeForError(value)}".`,
      `Provide a positive duration in milliseconds up to ${MAX_TIMEOUT_MS} (10 minutes).`
    );
  }
  return Math.round(num);
}

// allowlist validation for group, session, and screenshot names
export function assertSafeSegment(value, label) {
  if (
    typeof value !== 'string' ||
    !SAFE_SEGMENT_RE.test(value) ||
    value.includes('..') ||
    /[. ]$/.test(value) ||
    WIN_RESERVED_RE.test(value)
  ) {
    throw new FlowshotError(
      `Invalid ${label} "${sanitizeForError(value)}".`,
      'Use 1-128 letters, numbers, spaces, dots, underscores, or hyphens (starting with a letter or number, no "..", no trailing dot/space, and no reserved device names).'
    );
  }

  const stripped = value.replace(/\.(png|webp)$/i, '');
  if (!stripped || /[. ]$/.test(stripped) || WIN_RESERVED_RE.test(stripped)) {
    throw new FlowshotError(
      `Invalid ${label} "${sanitizeForError(value)}".`,
      'Name must leave a valid non-empty base filename before any .png or .webp extension.'
    );
  }
}

export function assertContainedRelativePath(
  relPath,
  fieldName,
  { requireMarkdown = false, requireJson = false } = {}
) {
  if (
    typeof relPath !== 'string' ||
    relPath.trim().length === 0 ||
    /[\x00-\x1f\x7f]/.test(relPath)
  ) {
    throw new FlowshotError(`Config "${fieldName}" must be a valid non-empty path string.`);
  }

  if (path.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) {
    throw new FlowshotError(
      `Config "${fieldName}" must be a relative path ("${sanitizeForError(relPath)}" is absolute).`,
      fieldName === 'outDir'
        ? 'Keep "outDir" inside the config directory (e.g. "./screenshots"), or pass --out <dir> on the CLI.'
        : `Specify a relative path inside the project directory for "${fieldName}".`
    );
  }

  const normalizedPosix = relPath.replace(/\\/g, '/');
  const anchor = '/flowshot_root';
  const resolved = path.posix.resolve(anchor, normalizedPosix);
  const rel = path.posix.relative(anchor, resolved);

  if (rel.startsWith('..') || path.posix.isAbsolute(rel)) {
    throw new FlowshotError(
      `Config "${fieldName}" cannot traverse outside its parent directory ("${sanitizeForError(relPath)}").`,
      fieldName === 'outDir'
        ? 'Keep "outDir" inside the config directory, or pass --out <dir> on the CLI.'
        : `"${fieldName}" must stay inside its base directory.`
    );
  }

  if (requireMarkdown || requireJson) {
    const extRe = requireMarkdown ? /\.md$/i : /\.json$/i;
    const extLabel = requireMarkdown ? '.md' : '.json';
    if (!rel || !extRe.test(rel)) {
      throw new FlowshotError(
        `Config "${fieldName}" filename must end in ${extLabel} ("${sanitizeForError(relPath)}").`
      );
    }
    const segments = rel.split('/');
    for (const seg of segments) {
      if (WIN_RESERVED_RE.test(seg)) {
        throw new FlowshotError(
          `Config "${fieldName}" contains reserved filename "${sanitizeForError(seg)}".`
        );
      }
    }
  }
}

function validateStorageRef(ref, fieldLabel) {
  if (typeof ref === 'string') {
    assertSafeSegment(ref, fieldLabel);
    return { name: ref, path: null };
  }
  if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
    const hasName = ref.name !== undefined;
    const hasPath = ref.path !== undefined;
    if (!hasName && !hasPath) {
      throw new FlowshotError(`${fieldLabel} requires "name", "path", or both.`);
    }
    if (hasName) {
      assertSafeSegment(ref.name, `${fieldLabel}.name`);
    }
    if (hasPath) {
      assertContainedRelativePath(ref.path, `${fieldLabel}.path`, { requireJson: true });
    }
    return {
      name: hasName ? ref.name : null,
      path: hasPath ? ref.path : null,
    };
  }
  throw new FlowshotError(
    `Invalid ${fieldLabel}: expected a session name string or { "name": "...", "path": "auth.json" }.`
  );
}

// validate a single flow step
function validateStep(step, groupName, index, seenScreenshotKeys) {
  const loc = `groups.${groupName}[${index}]`;

  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    throw new FlowshotError(`Invalid step at ${loc}: expected an object.`);
  }

  if (typeof step.action !== 'string' || !VALID_ACTIONS.has(step.action)) {
    throw new FlowshotError(
      `Unknown action "${sanitizeForError(step.action)}" at ${loc}.`,
      `Supported actions: ${Array.from(VALID_ACTIONS).join(', ')}.`
    );
  }

  switch (step.action) {
    case 'goto':
      if (typeof step.url !== 'string' || step.url.trim().length === 0) {
        throw new FlowshotError(`Step ${loc} (goto) requires a non-empty string "url".`);
      }
      if (step.waitUntil !== undefined) {
        if (typeof step.waitUntil !== 'string' || !VALID_WAIT_UNTIL.has(step.waitUntil)) {
          throw new FlowshotError(
            `Step ${loc} (goto) has invalid waitUntil "${sanitizeForError(step.waitUntil)}".`,
            `Supported waitUntil values: ${Array.from(VALID_WAIT_UNTIL).join(', ')}.`
          );
        }
      }
      break;

    case 'fill':
      if (typeof step.selector !== 'string' || step.selector.trim().length === 0) {
        throw new FlowshotError(`Step ${loc} (fill) requires a non-empty string "selector".`);
      }
      if (typeof step.value !== 'string') {
        throw new FlowshotError(`Step ${loc} (fill) requires a string "value".`);
      }
      break;

    case 'click':
      if (typeof step.selector !== 'string' || step.selector.trim().length === 0) {
        throw new FlowshotError(`Step ${loc} (click) requires a non-empty string "selector".`);
      }
      break;

    case 'select':
      if (typeof step.selector !== 'string' || step.selector.trim().length === 0) {
        throw new FlowshotError(`Step ${loc} (select) requires a non-empty string "selector".`);
      }
      if (
        typeof step.value !== 'string' &&
        !(
          Array.isArray(step.value) &&
          step.value.length > 0 &&
          step.value.every((item) => typeof item === 'string')
        )
      ) {
        throw new FlowshotError(
          `Step ${loc} (select) requires a string or non-empty string[] "value".`
        );
      }
      break;

    case 'scroll':
      if (typeof step.selector !== 'string' || step.selector.trim().length === 0) {
        throw new FlowshotError(`Step ${loc} (scroll) requires a non-empty string "selector".`);
      }
      break;

    case 'wait': {
      const hasMs = step.ms !== undefined;
      const hasSelector = step.selector !== undefined;
      if (!hasMs && !hasSelector) {
        throw new FlowshotError(`Step ${loc} (wait) requires either "ms" or "selector".`);
      }
      if (
        hasMs &&
        (typeof step.ms !== 'number' ||
          !Number.isFinite(step.ms) ||
          step.ms < 0 ||
          step.ms > MAX_WAIT_MS)
      ) {
        throw new FlowshotError(
          `Step ${loc} (wait) "ms" must be a number between 0 and ${MAX_WAIT_MS}.`
        );
      }
      if (hasSelector && (typeof step.selector !== 'string' || step.selector.trim().length === 0)) {
        throw new FlowshotError(`Step ${loc} (wait) "selector" must be a non-empty string.`);
      }
      break;
    }

    case 'waitForUrl':
      if (typeof step.pattern !== 'string' || step.pattern.trim().length === 0) {
        throw new FlowshotError(`Step ${loc} (waitForUrl) requires a non-empty string "pattern".`);
      }
      break;

    case 'saveStorage':
    case 'useStorage': {
      const hasName = step.name !== undefined;
      const hasPath = step.path !== undefined;
      if (!hasName && !hasPath) {
        throw new FlowshotError(
          `Step ${loc} (${step.action}) requires "name", "path", or both.`
        );
      }
      if (hasName) {
        assertSafeSegment(step.name, `storage session name at ${loc}`);
      }
      if (hasPath) {
        assertContainedRelativePath(step.path, `${loc}.path`, { requireJson: true });
      }
      break;
    }

    case 'screenshot': {
      assertSafeSegment(step.name, `screenshot name at ${loc}`);
      const baseKey = step.name.replace(/\.(png|webp)$/i, '').toLowerCase();
      if (seenScreenshotKeys.has(baseKey)) {
        throw new FlowshotError(
          `Duplicate screenshot name "${step.name}" at ${loc}.`,
          `Screenshot names within group "${groupName}" must have unique base names (case-insensitive).`
        );
      }
      seenScreenshotKeys.add(baseKey);

      if (step.fullPage !== undefined && typeof step.fullPage !== 'boolean') {
        throw new FlowshotError(`Step ${loc} (screenshot) "fullPage" must be a boolean.`);
      }
      if (
        step.selector !== undefined &&
        (typeof step.selector !== 'string' || step.selector.trim().length === 0)
      ) {
        throw new FlowshotError(`Step ${loc} (screenshot) "selector" must be a non-empty string.`);
      }
      if (step.frame !== undefined) {
        step.frame = parseFramePreset(step.frame);
      }
      if (step.bg !== undefined && step.bg !== null) {
        step.bg = parseHexColorOrNone(step.bg);
      }
      if (step.format !== undefined) {
        step.format = parseFormat(step.format);
      }
      if (step.mask !== undefined) {
        step.mask = validateSelectorArray(step.mask, `Step ${loc} (screenshot) "mask"`);
      }
      if (step.hide !== undefined) {
        step.hide = validateSelectorArray(step.hide, `Step ${loc} (screenshot) "hide"`);
      }
      if (step.blur !== undefined) {
        step.blur = validateSelectorArray(step.blur, `Step ${loc} (screenshot) "blur"`);
      }
      if (step.blurRadius !== undefined) {
        step.blurRadius = parseBlurRadius(step.blurRadius, `Step ${loc} (screenshot) "blurRadius"`);
      }
      if (step.highlight !== undefined && step.highlight !== null) {
        step.highlight = normalizeHighlightConfig(
          step.highlight,
          `Step ${loc} (screenshot) "highlight"`
        );
      }
      if (step.animations !== undefined) {
        const animMode = typeof step.animations === 'string' ? step.animations.trim().toLowerCase() : '';
        if (!VALID_ANIMATION_MODES.has(animMode)) {
          throw new FlowshotError(
            `Step ${loc} (screenshot) "animations" must be "disabled" or "allow".`
          );
        }
        step.animations = animMode;
      }
      break;
    }
  }
}

// validate and normalize parsed config object
export function validateConfig(raw, env = process.env) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FlowshotError('Config root must be a JSON object.');
  }

  const secretValues = new Set();
  const interpolated = interpolateValue(raw, '', env, secretValues, 0);

  if (!interpolated.groups || typeof interpolated.groups !== 'object' || Array.isArray(interpolated.groups)) {
    throw new FlowshotError(
      'Config must define a "groups" object mapping group names to arrays of steps.',
      'Run "flowshot init" to generate a valid starter config.'
    );
  }

  const groupNames = Object.keys(interpolated.groups);
  if (groupNames.length === 0) {
    throw new FlowshotError('Config "groups" object cannot be empty.');
  }

  const groups = {};
  const groupOptions = {};
  const seenGroupKeys = new Set();

  for (const groupName of groupNames) {
    assertSafeSegment(groupName, 'group name');
    const lowerGroup = groupName.toLowerCase();
    if (seenGroupKeys.has(lowerGroup)) {
      throw new FlowshotError(
        `Duplicate group name "${groupName}" (case-insensitive collision).`,
        'Use distinct group names so outputs do not collide on case-insensitive filesystems.'
      );
    }
    seenGroupKeys.add(lowerGroup);

    const rawGroup = interpolated.groups[groupName];
    let steps;
    let useStorage = null;
    let saveStorage = null;

    if (Array.isArray(rawGroup)) {
      steps = rawGroup;
    } else if (rawGroup && typeof rawGroup === 'object') {
      steps = rawGroup.steps;
      if (rawGroup.useStorage !== undefined && rawGroup.useStorage !== null) {
        useStorage = validateStorageRef(rawGroup.useStorage, `groups.${groupName}.useStorage`);
      }
      if (rawGroup.saveStorage !== undefined && rawGroup.saveStorage !== null) {
        saveStorage = validateStorageRef(rawGroup.saveStorage, `groups.${groupName}.saveStorage`);
      }
    } else {
      throw new FlowshotError(
        `Group "${groupName}" must be a non-empty array of steps or { steps, useStorage?, saveStorage? }.`
      );
    }

    if (!Array.isArray(steps) || steps.length === 0) {
      throw new FlowshotError(`Group "${groupName}" must contain a non-empty array of steps.`);
    }
    const seenScreenshotKeys = new Set();
    steps.forEach((step, idx) => validateStep(step, groupName, idx, seenScreenshotKeys));
    groups[groupName] = steps;
    groupOptions[groupName] = { useStorage, saveStorage };
  }

  if (interpolated.viewport !== undefined && interpolated.viewports !== undefined) {
    throw new FlowshotError('Specify either "viewport" or "viewports" in config, not both.');
  }

  let viewports;
  let viewport;
  if (interpolated.viewports !== undefined) {
    viewports = parseViewportList(interpolated.viewports);
    viewport = { width: viewports[0].width, height: viewports[0].height };
  } else if (interpolated.viewport !== undefined) {
    viewports = parseViewportList(interpolated.viewport);
    viewport = { width: viewports[0].width, height: viewports[0].height };
  } else {
    viewport = { ...DEFAULT_VIEWPORT };
    viewports = [{ label: '1440x900', ...DEFAULT_VIEWPORT }];
  }

  const scale = interpolated.scale !== undefined ? parseScale(interpolated.scale) : DEFAULT_SCALE;
  const timeout =
    interpolated.timeout !== undefined ? parseTimeout(interpolated.timeout) : DEFAULT_TIMEOUT;
  const theme = interpolated.theme !== undefined ? parseTheme(interpolated.theme) : DEFAULT_THEME;
  const frame = interpolated.frame !== undefined ? parseFramePreset(interpolated.frame) : DEFAULT_FRAME;
  const bg =
    interpolated.bg !== undefined && interpolated.bg !== null
      ? parseHexColorOrNone(interpolated.bg)
      : null;
  const format = interpolated.format !== undefined ? parseFormat(interpolated.format) : DEFAULT_FORMAT;
  const quality = interpolated.quality !== undefined ? parseQuality(interpolated.quality) : DEFAULT_QUALITY;

  let reducedMotion = false;
  if (interpolated.reducedMotion !== undefined) {
    if (typeof interpolated.reducedMotion !== 'boolean') {
      throw new FlowshotError('Config "reducedMotion" must be a boolean.');
    }
    reducedMotion = interpolated.reducedMotion;
  }

  let video = false;
  if (interpolated.video !== undefined) {
    if (typeof interpolated.video !== 'boolean') {
      throw new FlowshotError('Config "video" must be a boolean.');
    }
    video = interpolated.video;
  }

  const hide =
    interpolated.hide !== undefined
      ? validateSelectorArray(interpolated.hide, 'Config "hide"')
      : [];
  const blur =
    interpolated.blur !== undefined
      ? validateSelectorArray(interpolated.blur, 'Config "blur"')
      : [];
  const blurRadius =
    interpolated.blurRadius !== undefined
      ? parseBlurRadius(interpolated.blurRadius, 'Config "blurRadius"')
      : DEFAULT_BLUR_RADIUS;

  if (interpolated.baseUrl !== undefined && interpolated.baseUrl !== null && typeof interpolated.baseUrl !== 'string') {
    throw new FlowshotError('Config "baseUrl" must be a string.');
  }

  if (interpolated.serveDir !== undefined && interpolated.serveDir !== null && typeof interpolated.serveDir !== 'string') {
    throw new FlowshotError('Config "serveDir" must be a string.');
  }

  const outDir = interpolated.outDir !== undefined ? interpolated.outDir : DEFAULT_OUT_DIR;
  if (typeof outDir !== 'string') {
    throw new FlowshotError('Config "outDir" must be a string.');
  }
  assertContainedRelativePath(outDir, 'outDir');

  if (interpolated.browser !== undefined && interpolated.browser !== null && typeof interpolated.browser !== 'string') {
    throw new FlowshotError('Config "browser" must be a string.');
  }

  let gallery = false;
  if (interpolated.gallery !== undefined && interpolated.gallery !== null) {
    if (typeof interpolated.gallery !== 'boolean' && typeof interpolated.gallery !== 'string') {
      throw new FlowshotError('Config "gallery" must be a boolean or a .md filename string.');
    }
    if (typeof interpolated.gallery === 'string') {
      assertContainedRelativePath(interpolated.gallery, 'gallery', { requireMarkdown: true });
    }
    gallery = interpolated.gallery;
  }

  const normalized = {
    baseUrl: interpolated.baseUrl || null,
    serveDir: interpolated.serveDir || null,
    outDir,
    browser: interpolated.browser || null,
    viewport,
    viewports,
    scale,
    timeout,
    theme,
    frame,
    bg,
    format,
    quality,
    reducedMotion,
    video,
    hide,
    blur,
    blurRadius,
    gallery,
    groups,
    groupOptions,
  };

  Object.defineProperty(normalized, SECRET_VALUES_SYMBOL, {
    value: secretValues,
    enumerable: false,
  });
  Object.defineProperty(normalized, 'redact', {
    value: createRedactor(secretValues),
    enumerable: false,
  });

  return normalized;
}

// load and validate config file from disk
export function loadConfig(configPath = DEFAULT_CONFIG_FILENAME, env = process.env) {
  const resolvedPath = path.resolve(configPath);

  if (!fs.existsSync(resolvedPath)) {
    throw new FlowshotError(
      `Config file not found: ${resolvedPath}`,
      'Run "flowshot init" to create a starter flowshot.config.json, or pass a path to "flowshot run <config>".'
    );
  }

  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    throw new FlowshotError(`Failed to inspect config file "${resolvedPath}": ${err.message}`);
  }
  if (stat.isDirectory()) {
    throw new FlowshotError(
      `Config path is a directory, not a JSON file: ${resolvedPath}`,
      `Pass a file path such as "${path.join(resolvedPath, DEFAULT_CONFIG_FILENAME)}".`
    );
  }

  let content;
  try {
    content = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    throw new FlowshotError(`Failed to read config file "${resolvedPath}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new FlowshotError(
      `Invalid JSON in "${resolvedPath}": ${err.message}`,
      'Check for trailing commas, missing quotes, or syntax errors.'
    );
  }

  const config = validateConfig(parsed, env);
  return {
    config,
    configPath: resolvedPath,
    configDir: path.dirname(resolvedPath),
  };
}

// starter config template for `flowshot init`
export function getStarterConfig() {
  return JSON.stringify(
    {
      baseUrl: 'http://localhost:3000',
      outDir: './screenshots',
      viewport: {
        width: 1440,
        height: 900,
      },
      scale: 2,
      theme: 'light',
      frame: 'none',
      format: 'png',
      reducedMotion: false,
      gallery: false,
      timeout: 15000,
      groups: {
        client: [
          { action: 'goto', url: '/' },
          { action: 'wait', ms: 300 },
          { action: 'screenshot', name: 'case-1-homepage', fullPage: true },
        ],
        admin: [
          { action: 'goto', url: '/admin/login' },
          { action: 'fill', selector: "input[name='email']", value: '${ADMIN_EMAIL:-admin@example.com}' },
          { action: 'fill', selector: "input[name='password']", value: '${ADMIN_PASSWORD}' },
          { action: 'click', selector: "button[type='submit']" },
          { action: 'waitForUrl', pattern: '**/admin**' },
          { action: 'screenshot', name: 'case-1-dashboard', fullPage: false },
        ],
      },
    },
    null,
    2
  ) + '\n';
}
