import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_CONFIG_FILENAME,
  getStarterConfig,
  loadConfig,
  parseFormat,
  parseHexColorOrNone,
  parseQuality,
  parseScale,
  parseTheme,
  parseTimeout,
  parseViewport,
  parseViewportList,
} from './config.js';
import {
  DEFAULT_DIFF_THRESHOLD,
  DEFAULT_MAX_DIFF_PERCENT,
  diffScreenshots,
  parseDiffThreshold,
  parseMaxDiffPercent,
} from './diff.js';
import { FlowshotError } from './errors.js';
import { parseFramePreset } from './frame.js';
import { recordInteractiveFlow } from './recorder.js';
import { runFlows } from './runner.js';
import { convertToWebp, DEFAULT_QUALITY } from './webp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const HELP_TEXT = `flowshot v${pkg.version}
Automate multi-step web flows and capture retina screenshots, demo videos, and visual diffs using your installed Chromium browser.

Usage:
  flowshot init [path] [--record <url>]    Scaffold a config (or interactively record steps in browser)
  flowshot run [config] [options]          Execute flows and save screenshots (and optional --video)
  flowshot record [config] [options]       Execute flows and record .webm flow demo videos
  flowshot webp <input> [options]          Convert PNG/JPEG file or directory to WebP
  flowshot diff <baseline> <current>       Compare two images or screenshot folders with visual diff output

Options:
  --base-url <url>          Override base URL for relative goto paths
  --out <dir>               Output directory for screenshots, videos, WebP files, or visual diffs
  --viewport <list>         Viewport(s): WxH or preset (desktop, laptop, tablet, mobile), comma-separated
  --scale <number>          Device scale factor (0 < scale <= 4, default: 2)
  --timeout <ms>            Step timeout in milliseconds (1..600000, default: 15000)
  --theme <mode>            Color scheme: light, dark, or both (default: light)
  --frame <preset>          Showcase framing: none, card, window, or gradient (default: none)
  --bg <hex|none>           Custom hex background color for frame (e.g. #3F55CE, or none)
  --format <type>           Image format: png, webp, or both (default: png)
  --quality <1-100>         WebP encoding quality from 1 to 100 (default: 90)
  --reduced-motion          Emulate prefers-reduced-motion and freeze CSS animations/transitions
  --no-reduced-motion       Disable reduced-motion even if enabled in config
  --video                   Record .webm video per executed group during flowshot run
  --no-video                Disable video recording even if enabled in config
  --record <url>            Launch interactive browser recorder during "flowshot init"
  --threshold <0-1>         Per-pixel color tolerance for "flowshot diff" (default: 0.1)
  --max-diff <0-100>        Max allowed differing pixel percentage for "flowshot diff" (default: 0)
  --report                  Write a Markdown DIFF.md comparison report during "flowshot diff"
  --gallery                 Generate a Markdown GALLERY.md indexing captured screenshots
  --no-gallery              Disable gallery generation even if enabled in config
  --headed                  Run browser in visible (non-headless) mode
  --browser <path>          Path to Chromium browser executable (or set FLOWSHOT_BROWSER)
  --allow-config-browser    Allow running a browser executable specified in config
  --allow-file-urls         Allow file:// URLs in goto steps
  --serve <dir>             Serve a local static directory for the duration of the run
  --group <name>            Run only a single named group from the config
  --dry-run                 Validate config and print resolved outputs without launching browser
  --force                   Overwrite existing files during init or webp conversion
  --verbose                 Print full stack traces on unexpected errors
  -h, --help                Show this help message
  -v, --version             Show version number
`;

const RUN_FLAGS = [
  'base-url',
  'out',
  'viewport',
  'scale',
  'timeout',
  'theme',
  'frame',
  'bg',
  'format',
  'quality',
  'reduced-motion',
  'no-reduced-motion',
  'video',
  'no-video',
  'gallery',
  'no-gallery',
  'headed',
  'browser',
  'allow-config-browser',
  'allow-file-urls',
  'serve',
  'group',
  'dry-run',
  'verbose',
  'help',
  'version',
];

const ALLOWED_FLAGS = {
  init: new Set(['force', 'record', 'serve', 'browser', 'viewport', 'verbose', 'help', 'version']),
  run: new Set(RUN_FLAGS),
  record: new Set(RUN_FLAGS),
  webp: new Set([
    'out',
    'quality',
    'browser',
    'allow-config-browser',
    'force',
    'verbose',
    'help',
    'version',
  ]),
  diff: new Set([
    'out',
    'threshold',
    'max-diff',
    'report',
    'browser',
    'verbose',
    'help',
    'version',
  ]),
};

function assertAllowedFlags(command, values) {
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) return;
  for (const key of Object.keys(values)) {
    if (values[key] !== undefined && !allowed.has(key)) {
      throw new FlowshotError(
        `Option "--${key}" is not supported for "flowshot ${command}".`,
        'Run "flowshot --help" to view valid options for each command.'
      );
    }
  }
}

async function handleInit(targetArg, values, stdout) {
  if (values.record) {
    const vp = values.viewport !== undefined ? parseViewport(values.viewport) : undefined;
    const rec = await recordInteractiveFlow({
      recordUrl: values.record,
      targetArg,
      force: Boolean(values.force),
      serveDir: values.serve || null,
      browserFlag: values.browser || null,
      ...(vp ? { viewport: vp } : {}),
      onInfo: (msg) => stdout.write(`${msg}\n`),
    });
    const rel = path.relative(process.cwd(), rec.configPath) || rec.configPath;
    stdout.write(`Recorded ${rec.steps.length} steps into ${rel}\n`);
    stdout.write('Run your recorded flow with: flowshot run\n');
    return;
  }

  // without --record, --serve/--browser/--viewport do not apply to static init
  for (const recordOnlyKey of ['serve', 'browser', 'viewport']) {
    if (values[recordOnlyKey] !== undefined) {
      throw new FlowshotError(
        `Option "--${recordOnlyKey}" is only supported with "flowshot init --record <url>".`,
        'Run "flowshot --help" for usage.'
      );
    }
  }

  const force = Boolean(values.force);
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
        'Pass --force to overwrite it, or specify a different path.'
      );
    }
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, getStarterConfig(), 'utf8');

  const rel = path.relative(process.cwd(), targetPath) || targetPath;
  stdout.write(`Created ${rel}\n`);
  stdout.write('Edit the flows and run: flowshot run\n');
}

async function handleRun(configArg, values, stdout, onRedactorReady, { forceVideo = false } = {}) {
  if (values.gallery && values['no-gallery']) {
    throw new FlowshotError('Cannot specify both --gallery and --no-gallery.');
  }
  if (values['reduced-motion'] && values['no-reduced-motion']) {
    throw new FlowshotError('Cannot specify both --reduced-motion and --no-reduced-motion.');
  }
  if (values.video && values['no-video']) {
    throw new FlowshotError('Cannot specify both --video and --no-video.');
  }

  // validate CLI flags before loading config so invalid flag errors aren't hidden
  const viewportsOverride =
    values.viewport !== undefined ? parseViewportList(values.viewport) : null;
  const scaleOverride = values.scale !== undefined ? parseScale(values.scale) : null;
  const timeoutOverride = values.timeout !== undefined ? parseTimeout(values.timeout) : null;
  const themeOverride = values.theme !== undefined ? parseTheme(values.theme) : null;
  const frameOverride = values.frame !== undefined ? parseFramePreset(values.frame) : null;
  const bgOverride = values.bg !== undefined ? parseHexColorOrNone(values.bg) : null;
  const formatOverride = values.format !== undefined ? parseFormat(values.format) : null;
  const qualityOverride = values.quality !== undefined ? parseQuality(values.quality) : null;

  let reducedMotionOverride = null;
  if (values['reduced-motion']) {
    reducedMotionOverride = true;
  } else if (values['no-reduced-motion']) {
    reducedMotionOverride = false;
  }

  let videoOverride = null;
  if (forceVideo || values.video) {
    videoOverride = true;
  } else if (values['no-video']) {
    videoOverride = false;
  }

  let galleryOverride = null;
  if (values.gallery) {
    galleryOverride = true;
  } else if (values['no-gallery']) {
    galleryOverride = false;
  }

  const { config, configDir } = loadConfig(configArg || DEFAULT_CONFIG_FILENAME);
  if (typeof config.redact === 'function' && onRedactorReady) {
    onRedactorReady(config.redact);
  }

  const result = await runFlows({
    config,
    configDir,
    group: values.group || null,
    headed: Boolean(values.headed),
    dryRun: Boolean(values['dry-run']),
    browserFlag: values.browser || null,
    allowConfigBrowser: values['allow-config-browser'] ? true : null,
    allowFileUrls: Boolean(values['allow-file-urls']),
    baseUrlOverride: values['base-url'] || null,
    outDirOverride: values.out || null,
    viewportsOverride,
    scaleOverride,
    timeoutOverride,
    serveDirOverride: values.serve || null,
    themeOverride,
    frameOverride,
    bgOverride,
    formatOverride,
    qualityOverride,
    reducedMotionOverride,
    videoOverride,
    galleryOverride,
    onInfo: (msg) => stdout.write(`${msg}\n`),
    onScreenshot: ({ group, relativePath }) => {
      stdout.write(`  [${group}] saved ${relativePath}\n`);
    },
    onVideo: ({ group, relativePath }) => {
      stdout.write(`  [${group}] recorded ${relativePath}\n`);
    },
  });

  stdout.write('\n');
  if (result.dryRun) {
    if (result.plannedFiles.length === 0 && result.plannedVideos.length === 0) {
      stdout.write('Dry run complete. No screenshots or videos are defined in the selected flows.\n');
      return;
    }
    if (result.plannedFiles.length > 0) {
      stdout.write(
        `Planned (${result.plannedFiles.length} screenshot${result.plannedFiles.length === 1 ? '' : 's'}):\n`
      );
      for (const file of result.plannedFiles) {
        stdout.write(`  - ${file}\n`);
      }
    }
    if (result.plannedVideos.length > 0) {
      stdout.write(
        `Planned videos (${result.plannedVideos.length}):\n`
      );
      for (const v of result.plannedVideos) {
        stdout.write(`  - ${v}\n`);
      }
    }
    if (result.galleryPath) {
      const relGallery = path.relative(process.cwd(), result.galleryPath) || result.galleryPath;
      stdout.write(`Planned gallery: ${relGallery}\n`);
    }
    return;
  }

  if (result.savedFiles.length === 0 && result.savedVideos.length === 0) {
    stdout.write('Done. No screenshots or videos were captured.\n');
    return;
  }

  if (result.savedFiles.length > 0) {
    stdout.write(
      `Summary (${result.savedFiles.length} screenshot${result.savedFiles.length === 1 ? '' : 's'}):\n`
    );
    for (const file of result.savedFiles) {
      stdout.write(`  - ${file}\n`);
    }
  }
  if (result.savedVideos.length > 0) {
    stdout.write(
      `Videos (${result.savedVideos.length} recording${result.savedVideos.length === 1 ? '' : 's'}):\n`
    );
    for (const videoFile of result.savedVideos) {
      stdout.write(`  - ${videoFile}\n`);
    }
  }
  if (result.galleryPath) {
    const relGallery = path.relative(process.cwd(), result.galleryPath) || result.galleryPath;
    stdout.write(`Gallery: ${relGallery}\n`);
  }
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function handleWebp(inputArg, values, stdout, stderr) {
  const quality = values.quality !== undefined ? parseQuality(values.quality) : DEFAULT_QUALITY;

  let configBrowser = null;
  let configDir = process.cwd();
  const allowConfigBrowser =
    Boolean(values['allow-config-browser']) ||
    process.env.FLOWSHOT_ALLOW_CONFIG_BROWSER === '1' ||
    process.env.FLOWSHOT_ALLOW_CONFIG_BROWSER === 'true';

  if (!values.browser && !process.env.FLOWSHOT_BROWSER && allowConfigBrowser) {
    const candidateCfg = path.resolve(DEFAULT_CONFIG_FILENAME);
    if (fs.existsSync(candidateCfg) && fs.statSync(candidateCfg).isFile()) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidateCfg, 'utf8'));
        if (parsed && typeof parsed.browser === 'string') {
          configBrowser = parsed.browser;
          configDir = path.dirname(candidateCfg);
        }
      } catch {
        // ignore unrelated invalid config during standalone webp command
      }
    }
  }

  const result = await convertToWebp({
    inputPath: inputArg,
    outDir: values.out || null,
    quality,
    force: Boolean(values.force),
    browserFlag: values.browser || null,
    configBrowser,
    configDir,
    allowConfigBrowser: values['allow-config-browser'] ? true : null,
    onInfo: (msg) => stdout.write(`${msg}\n`),
    onConvert: ({ relativeInput, relativeOutput, inputBytes, outputBytes }) => {
      const pct = inputBytes > 0 ? Math.round(((outputBytes - inputBytes) / inputBytes) * 100) : 0;
      const delta = pct <= 0 ? `${pct}%` : `+${pct}%`;
      stdout.write(`  ${relativeInput} -> ${relativeOutput} (${formatKb(inputBytes)} -> ${formatKb(outputBytes)}, ${delta})\n`);
    },
    onError: ({ relativeInput, error }) => {
      stderr.write(`  ✗ ${relativeInput}: ${error}\n`);
    },
  });

  stdout.write('\n');
  stdout.write(
    `Converted ${result.converted.length} image${result.converted.length === 1 ? '' : 's'} to WebP.\n`
  );

  if (result.failed.length > 0) {
    throw new FlowshotError(
      `Failed to convert ${result.failed.length} image${result.failed.length === 1 ? '' : 's'}.`
    );
  }
}

async function handleDiff(baselineArg, currentArg, values, stdout, stderr) {
  const threshold =
    values.threshold !== undefined ? parseDiffThreshold(values.threshold) : DEFAULT_DIFF_THRESHOLD;
  const maxDiffPercent =
    values['max-diff'] !== undefined
      ? parseMaxDiffPercent(values['max-diff'])
      : DEFAULT_MAX_DIFF_PERCENT;

  const result = await diffScreenshots({
    baselinePath: baselineArg,
    currentPath: currentArg,
    outDir: values.out || null,
    threshold,
    maxDiffPercent,
    report: Boolean(values.report),
    browserFlag: values.browser || null,
    onInfo: (msg) => stdout.write(`${msg}\n`),
    onFileResult: (item) => {
      if (item.status === 'unchanged') {
        stdout.write(`  ✓ ${item.key} (${item.diffPercent.toFixed(2)}%)\n`);
      } else if (item.status === 'changed') {
        stderr.write(
          `  ✗ ${item.key}: ${item.diffPercent.toFixed(2)}% pixels differ (${item.diffPixels}/${item.totalPixels} px)\n`
        );
      } else if (item.status === 'added') {
        stderr.write(`  + ${item.key}: added (not in baseline)\n`);
      } else if (item.status === 'removed') {
        stderr.write(`  - ${item.key}: removed (missing in current)\n`);
      }
    },
  });

  stdout.write('\n');
  stdout.write(
    `Diff summary: ${result.unchanged.length} unchanged, ${result.changed.length} changed, ${result.added.length} added, ${result.removed.length} removed.\n`
  );
  if (result.reportPath) {
    const relReport = path.relative(process.cwd(), result.reportPath) || result.reportPath;
    stdout.write(`Report: ${relReport}\n`);
  }

  if (!result.passed) {
    throw new FlowshotError(
      `Visual diff detected differences (${result.changed.length} changed, ${result.added.length} added, ${result.removed.length} removed).`
    );
  }
}

function isVerboseEnabled(values, env = process.env) {
  if (values && values.verbose) return true;
  const dbg = env.DEBUG || '';
  return /(^|,|\s)(flowshot|\*)($|,|\s)/i.test(dbg);
}

const VALID_COMMANDS = new Set(['init', 'run', 'record', 'webp', 'diff']);

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'base-url': { type: 'string' },
        out: { type: 'string' },
        viewport: { type: 'string' },
        scale: { type: 'string' },
        timeout: { type: 'string' },
        theme: { type: 'string' },
        frame: { type: 'string' },
        bg: { type: 'string' },
        format: { type: 'string' },
        quality: { type: 'string' },
        'reduced-motion': { type: 'boolean' },
        'no-reduced-motion': { type: 'boolean' },
        video: { type: 'boolean' },
        'no-video': { type: 'boolean' },
        record: { type: 'string' },
        threshold: { type: 'string' },
        'max-diff': { type: 'string' },
        report: { type: 'boolean' },
        gallery: { type: 'boolean' },
        'no-gallery': { type: 'boolean' },
        headed: { type: 'boolean' },
        browser: { type: 'string' },
        'allow-config-browser': { type: 'boolean' },
        'allow-file-urls': { type: 'boolean' },
        serve: { type: 'string' },
        group: { type: 'string' },
        'dry-run': { type: 'boolean' },
        force: { type: 'boolean' },
        verbose: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (err) {
    io.stderr.write(`Error: ${err.message}\n`);
    io.stderr.write('Run "flowshot --help" for usage.\n');
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    io.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  if (values.help || positionals.length === 0) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }

  const [command, arg1, arg2, ...extraPositionals] = positionals;
  let redact = (s) => s;

  try {
    if (!VALID_COMMANDS.has(command)) {
      throw new FlowshotError(
        `Unknown command "${command}".`,
        'Run "flowshot --help" to see available commands (init, run, record, webp, diff).'
      );
    }

    const maxArgs = command === 'diff' ? 2 : 1;
    const unexpectedArg = maxArgs === 1 ? arg2 : extraPositionals[0];
    if (unexpectedArg !== undefined) {
      throw new FlowshotError(
        `Unexpected extra argument "${unexpectedArg}" for "flowshot ${command}".`,
        'Run "flowshot --help" for usage.'
      );
    }

    assertAllowedFlags(command, values);

    if (command === 'init') {
      await handleInit(arg1, values, io.stdout);
      return 0;
    }

    if (command === 'run') {
      await handleRun(arg1, values, io.stdout, (fn) => {
        redact = fn;
      });
      return 0;
    }

    if (command === 'record') {
      await handleRun(
        arg1,
        values,
        io.stdout,
        (fn) => {
          redact = fn;
        },
        { forceVideo: true }
      );
      return 0;
    }

    if (command === 'webp') {
      await handleWebp(arg1, values, io.stdout, io.stderr);
      return 0;
    }

    if (command === 'diff') {
      await handleDiff(arg1, arg2, values, io.stdout, io.stderr);
      return 0;
    }

    return 0;
  } catch (err) {
    if (err instanceof FlowshotError) {
      io.stderr.write(`Error: ${redact(err.message)}\n`);
      if (err.hint) {
        io.stderr.write(`Hint: ${redact(err.hint)}\n`);
      }
      return 1;
    }

    const msg = err && err.message ? err.message : String(err);
    io.stderr.write(`Unexpected error: ${redact(msg)}\n`);
    if (isVerboseEnabled(values) && err && err.stack) {
      io.stderr.write(`${redact(err.stack)}\n`);
    }
    return 1;
  }
}
