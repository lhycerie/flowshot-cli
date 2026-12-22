import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowshotError } from './errors.js';

// check if a file exists and is a regular executable file
function checkExecutableCandidate(filePath, { existsSync, statSync, accessSync, platform }) {
  if (!filePath) return { exists: false, isDirectory: false, executable: false };
  try {
    if (!existsSync(filePath)) {
      return { exists: false, isDirectory: false, executable: false };
    }
  } catch {
    return { exists: false, isDirectory: false, executable: false };
  }

  const useRealFs = existsSync === fs.existsSync;
  const effectiveStat = statSync || (useRealFs ? fs.statSync : null);
  if (effectiveStat) {
    try {
      const st = effectiveStat(filePath);
      if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
        return { exists: true, isDirectory: true, executable: false };
      }
      if (st && typeof st.isFile === 'function' && !st.isFile()) {
        return { exists: true, isDirectory: false, executable: false };
      }
    } catch {
      return { exists: false, isDirectory: false, executable: false };
    }
  }

  const effectiveAccess = accessSync || (useRealFs && platform !== 'win32' ? fs.accessSync : null);
  if (effectiveAccess && platform !== 'win32') {
    try {
      effectiveAccess(filePath, fs.constants.X_OK);
    } catch {
      return { exists: true, isDirectory: false, executable: false };
    }
  }

  return { exists: true, isDirectory: false, executable: true };
}

function isBareCommandName(value, platform) {
  if (value.includes('/') || value.includes('\\')) {
    return false;
  }
  if (platform === 'win32' && /^[a-zA-Z]:/.test(value)) {
    return false;
  }
  return true;
}

function expandWinCommandNames(name, env) {
  if (path.win32.extname(name)) {
    return [name];
  }
  const rawPathext = env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  const exts = rawPathext
    .split(';')
    .map((e) => e.trim())
    .filter((e) => e.startsWith('.'));

  const seen = new Set();
  const variants = [];
  const add = (candidate) => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      variants.push(candidate);
    }
  };

  for (const ext of exts) {
    add(`${name}${ext.toLowerCase()}`);
    add(`${name}${ext}`);
  }
  add(name);
  return variants;
}

// search PATH for a list of executable names (never checking CWD implicitly)
function findOnPath(names, env, platform, checkOpts) {
  const pathEnv = env.PATH ?? env.Path ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathMod = platform === 'win32' ? path.win32 : path;
  const dirs = pathEnv.split(delimiter).filter(Boolean);

  for (const name of names) {
    const candidateNames = platform === 'win32' ? expandWinCommandNames(name, env) : [name];
    for (const dir of dirs) {
      for (const candidateName of candidateNames) {
        const candidate = pathMod.join(dir, candidateName);
        if (checkExecutableCandidate(candidate, checkOpts).executable) {
          return candidate;
        }
      }
    }
  }
  return null;
}

// build ordered candidate lists (brave -> chrome -> edge -> chromium)
export function getBrowserCandidates(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'darwin') {
    const userApps = path.join(homeDir, 'Applications');
    return [
      {
        name: 'Brave',
        paths: [
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          path.join(userApps, 'Brave Browser.app/Contents/MacOS/Brave Browser'),
        ],
        commands: ['brave-browser', 'brave'],
      },
      {
        name: 'Google Chrome',
        paths: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(userApps, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
          '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
          '/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        ],
        commands: ['google-chrome', 'chrome'],
      },
      {
        name: 'Microsoft Edge',
        paths: [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          path.join(userApps, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
        ],
        commands: ['microsoft-edge'],
      },
      {
        name: 'Chromium',
        paths: [
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          path.join(userApps, 'Chromium.app/Contents/MacOS/Chromium'),
        ],
        commands: ['chromium', 'chromium-browser'],
      },
    ];
  }

  if (platform === 'win32') {
    const roots = [
      env.PROGRAMFILES,
      env['PROGRAMFILES(X86)'],
      env.LOCALAPPDATA,
    ].filter(Boolean);

    const joinRoots = (rel) => roots.map((root) => path.win32.join(root, rel));

    return [
      {
        name: 'Brave',
        paths: joinRoots('BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
        commands: ['brave.exe', 'brave'],
      },
      {
        name: 'Google Chrome',
        paths: joinRoots('Google\\Chrome\\Application\\chrome.exe'),
        commands: ['chrome.exe', 'chrome'],
      },
      {
        name: 'Microsoft Edge',
        paths: joinRoots('Microsoft\\Edge\\Application\\msedge.exe'),
        commands: ['msedge.exe', 'msedge'],
      },
      {
        name: 'Chromium',
        paths: joinRoots('Chromium\\Application\\chrome.exe'),
        commands: ['chromium.exe', 'chromium'],
      },
    ];
  }

  // linux and other unix-like platforms
  const userFlatpak = path.join(homeDir, '.local/share/flatpak/exports/bin');
  return [
    {
      name: 'Brave',
      paths: [
        '/usr/bin/brave-browser',
        '/usr/bin/brave-browser-stable',
        '/snap/bin/brave',
        '/opt/brave.com/brave/brave-browser',
        '/var/lib/flatpak/exports/bin/com.brave.Browser',
        path.join(userFlatpak, 'com.brave.Browser'),
      ],
      commands: ['brave-browser', 'brave-browser-stable', 'brave'],
    },
    {
      name: 'Google Chrome',
      paths: [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/opt/google/chrome/chrome',
        '/var/lib/flatpak/exports/bin/com.google.Chrome',
        path.join(userFlatpak, 'com.google.Chrome'),
      ],
      commands: ['google-chrome', 'google-chrome-stable'],
    },
    {
      name: 'Microsoft Edge',
      paths: [
        '/usr/bin/microsoft-edge',
        '/usr/bin/microsoft-edge-stable',
        '/opt/microsoft/msedge/msedge',
        '/var/lib/flatpak/exports/bin/com.microsoft.Edge',
        path.join(userFlatpak, 'com.microsoft.Edge'),
      ],
      commands: ['microsoft-edge', 'microsoft-edge-stable'],
    },
    {
      name: 'Chromium',
      paths: [
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/snap/bin/chromium',
        '/var/lib/flatpak/exports/bin/org.chromium.Chromium',
        path.join(userFlatpak, 'org.chromium.Chromium'),
      ],
      commands: ['chromium', 'chromium-browser'],
    },
  ];
}

// resolve browser executable from flag, env, config, or auto-detection
export function resolveBrowser({
  browserFlag = null,
  configBrowser = null,
  configDir = process.cwd(),
  allowConfigBrowser = null,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  statSync = null,
  accessSync = null,
} = {}) {
  const checkOpts = { existsSync, statSync, accessSync, platform };
  const pathMod = platform === 'win32' ? path.win32 : path;

  const override = browserFlag || env.FLOWSHOT_BROWSER || configBrowser || null;

  if (override) {
    const source = browserFlag
      ? '--browser flag'
      : env.FLOWSHOT_BROWSER
        ? 'FLOWSHOT_BROWSER env var'
        : 'config browser field';

    if (source === 'config browser field') {
      const permitted =
        allowConfigBrowser !== null
          ? Boolean(allowConfigBrowser)
          : env.FLOWSHOT_ALLOW_CONFIG_BROWSER === '1' ||
            env.FLOWSHOT_ALLOW_CONFIG_BROWSER === 'true';
      if (!permitted) {
        throw new FlowshotError(
          `Config specifies browser executable "${override}", which is disabled by default for safety.`,
          'Pass --allow-config-browser, set FLOWSHOT_ALLOW_CONFIG_BROWSER=1, or specify the browser via --browser <path> or FLOWSHOT_BROWSER=<path>.'
        );
      }
    }

    // bare command names are resolved strictly on PATH, never relative to CWD
    if (isBareCommandName(override, platform)) {
      const onPath = findOnPath([override], env, platform, checkOpts);
      if (onPath) {
        return { name: pathMod.basename(onPath), executablePath: onPath, source };
      }
      throw new FlowshotError(
        `Browser executable not found on PATH: "${override}" (from ${source}).`,
        'Verify the command is installed on PATH, or pass an explicit file path to a Chromium-based browser binary.'
      );
    }

    const baseDir = source === 'config browser field' ? configDir : process.cwd();
    const candidatePath = pathMod.isAbsolute(override)
      ? override
      : pathMod.resolve(baseDir, override);

    const status = checkExecutableCandidate(candidatePath, checkOpts);
    if (status.executable) {
      return { name: pathMod.basename(candidatePath), executablePath: candidatePath, source };
    }
    if (status.isDirectory) {
      throw new FlowshotError(
        `Browser path points to a directory, not an executable file: "${candidatePath}" (from ${source}).`,
        'Point directly to the browser binary (for example, .../Contents/MacOS/Google Chrome on macOS).'
      );
    }
    if (status.exists) {
      throw new FlowshotError(
        `Browser path is not an executable file: "${candidatePath}" (from ${source}).`,
        'Check file permissions and ensure the path points to a valid Chromium browser binary.'
      );
    }

    throw new FlowshotError(
      `Browser executable not found: "${override}" (from ${source}).`,
      'Verify the path points to a valid Chromium-based browser binary (Brave, Chrome, Edge, or Chromium).'
    );
  }

  const candidates = getBrowserCandidates(platform, env, homeDir);

  for (const browser of candidates) {
    for (const candidatePath of browser.paths) {
      if (checkExecutableCandidate(candidatePath, checkOpts).executable) {
        return { name: browser.name, executablePath: candidatePath, source: 'auto-detected' };
      }
    }
    const onPath = findOnPath(browser.commands, env, platform, checkOpts);
    if (onPath) {
      return { name: browser.name, executablePath: onPath, source: 'auto-detected' };
    }
  }

  throw new FlowshotError(
    'No installed Chromium browser found (checked Brave, Google Chrome, Microsoft Edge, and Chromium).',
    'Install one of those browsers or pass a binary path via --browser <path> or FLOWSHOT_BROWSER=<path>.'
  );
}
