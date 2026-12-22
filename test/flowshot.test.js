import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, before, describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveBrowser } from '../src/browser.js';
import { main } from '../src/cli.js';
import {
  assertSafeSegment,
  getStarterConfig,
  interpolateEnvString,
  loadConfig,
  normalizeHighlightConfig,
  parseFormat,
  parseQuality,
  parseScale,
  parseTheme,
  parseTimeout,
  parseViewport,
  parseViewportList,
  validateConfig,
} from '../src/config.js';
import { createRedactor, FlowshotError, SECRET_VALUES_SYMBOL } from '../src/errors.js';
import { buildFrameHtml, parseFramePreset, parseHexColor, parseHexColorOrNone } from '../src/frame.js';
import { escapeMarkdownText, writeGallery } from '../src/gallery.js';
import {
  buildScreenshotStem,
  formatStepError,
  resolveRunFrameAndBg,
  resolveStepFrameAndBg,
  resolveStepUrl,
  runFlows,
} from '../src/runner.js';
import { createStaticRequestHandler, startStaticServer } from '../src/server.js';
import { coalesceRecordedEvents, recordInteractiveFlow } from '../src/recorder.js';
import { diffScreenshots, parseDiffThreshold, parseMaxDiffPercent } from '../src/diff.js';
import { readImageDimensions } from '../src/webp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'flowshot.js');
const IS_CI = process.env.CI === 'true' || process.env.CI === '1';

function makeTempDir(prefix = 'flowshot-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBufferIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => { out += chunk; } },
    stderr: { write: (chunk) => { err += chunk; } },
    getOut: () => out,
    getErr: () => err,
  };
}

// read width and height from png IHDR chunk
function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'valid png signature');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

// build a minimal valid PNG header buffer with arbitrary reported IHDR dimensions
function makeSyntheticPngHeader(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

// build a minimal valid JPEG SOF0 header buffer with arbitrary dimensions
function makeSyntheticJpegHeader(width, height) {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xe0; // APP0
  buf.writeUInt16BE(4, 4);
  buf[8] = 0xff;
  buf[9] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 10);
  buf[12] = 8; // precision
  buf.writeUInt16BE(height, 13);
  buf.writeUInt16BE(width, 15);
  buf[17] = 3; // components
  buf[21] = 0xff;
  buf[22] = 0xd9; // EOI
  return buf;
}

// invoke createStaticRequestHandler directly in memory (works even in sandboxes without loopback)
function invokeHandler(handler, { method = 'GET', url = '/', host = '127.0.0.1:4321' } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      headers: host === null ? {} : { host },
    };
    const stream = new PassThrough();
    const chunks = [];
    let statusCode = 200;
    let headers = {};

    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('error', reject);
    stream.on('finish', () => {
      resolve({
        status: statusCode,
        headers,
        body: Buffer.concat(chunks),
        text: Buffer.concat(chunks).toString('utf8'),
      });
    });

    const origEnd = stream.end.bind(stream);
    stream.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      headers = Object.fromEntries(
        Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)])
      );
      stream.headersSent = true;
      return stream;
    };
    stream.end = (chunk) => {
      if (chunk !== undefined) {
        origEnd(chunk);
      } else {
        origEnd();
      }
      return stream;
    };

    handler(req, stream);
  });
}

// check whether local loopback TCP connections are allowed in the current test environment
async function checkLoopbackAllowed() {
  const srv = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', resolve);
    });
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.end();
        resolve();
      });
      sock.once('error', reject);
    });
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return false;
    }
    throw err;
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

// send a raw HTTP request over TCP so Node fetch URL normalization cannot rewrite `/../x` etc.
function rawHttpRequest(port, { method = 'GET', path: reqPath = '/', host = `127.0.0.1:${port}` }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const hostLine = host !== null ? `Host: ${host}\r\n` : '';
      socket.write(`${method} ${reqPath} HTTP/1.1\r\n${hostLine}Connection: close\r\n\r\n`);
    });
    const chunks = [];
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const [head, ...rest] = raw.split('\r\n\r\n');
      const lines = head.split('\r\n');
      const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(lines[0] || '');
      const headers = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':');
        if (idx !== -1) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        headers,
        body: rest.join('\r\n\r\n'),
      });
    });
  });
}

describe('browser detection and executable validation', () => {
  test('prefers brave over chrome, edge, and chromium across platforms', () => {
    const macBrave = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    const foundBrave = resolveBrowser({
      platform: 'darwin',
      env: {},
      existsSync: (p) => p === macBrave || p === macChrome,
    });
    assert.equal(foundBrave.name, 'Brave');
    assert.equal(foundBrave.executablePath, macBrave);

    const foundChrome = resolveBrowser({
      platform: 'darwin',
      env: {},
      existsSync: (p) => p === macChrome,
    });
    assert.equal(foundChrome.name, 'Google Chrome');
    assert.equal(foundChrome.executablePath, macChrome);

    const linuxEdge = '/usr/bin/microsoft-edge';
    const linuxChromium = '/usr/bin/chromium';
    const foundEdge = resolveBrowser({
      platform: 'linux',
      env: {},
      existsSync: (p) => p === linuxEdge || p === linuxChromium,
    });
    assert.equal(foundEdge.name, 'Microsoft Edge');
    assert.equal(foundEdge.executablePath, linuxEdge);

    const winChromium = 'C:\\Program Files\\Chromium\\Application\\chrome.exe';
    const foundWin = resolveBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: (p) => p === winChromium,
    });
    assert.equal(foundWin.name, 'Chromium');
    assert.equal(foundWin.executablePath, winChromium);
  });

  test('override precedence, bare name ignores CWD, directory rejection, config gating, and win32 PATHEXT', () => {
    const flagPath = '/custom/brave';
    const envPath = '/env/chrome';

    const fromFlag = resolveBrowser({
      browserFlag: flagPath,
      env: { FLOWSHOT_BROWSER: envPath },
      existsSync: (p) => p === flagPath || p === envPath,
    });
    assert.equal(fromFlag.executablePath, flagPath);
    assert.equal(fromFlag.source, '--browser flag');

    const fromEnv = resolveBrowser({
      env: { FLOWSHOT_BROWSER: envPath },
      existsSync: (p) => p === envPath,
    });
    assert.equal(fromEnv.executablePath, envPath);
    assert.equal(fromEnv.source, 'FLOWSHOT_BROWSER env var');

    // Bare command names must resolve through PATH, not the current directory.
    const fromBare = resolveBrowser({
      browserFlag: 'google-chrome',
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      existsSync: (p) => p === 'google-chrome' || p === '/usr/bin/google-chrome',
    });
    assert.equal(fromBare.executablePath, '/usr/bin/google-chrome');

    assert.throws(
      () =>
        resolveBrowser({
          browserFlag: 'google-chrome',
          platform: 'linux',
          env: { PATH: '/usr/bin' },
          existsSync: (p) => p === 'google-chrome', // only in CWD, not on PATH
        }),
      (err) => err instanceof FlowshotError && err.message.includes('not found on PATH')
    );

    // Config-selected browsers require explicit permission.
    assert.throws(
      () =>
        resolveBrowser({
          configBrowser: '/usr/bin/google-chrome',
          env: {},
          existsSync: () => true,
        }),
      (err) => err instanceof FlowshotError && err.message.includes('disabled by default')
    );

    // Relative config browser paths resolve from the config directory.
    const fromConfigRel = resolveBrowser({
      configBrowser: './tools/chromium',
      configDir: '/workspace/project',
      allowConfigBrowser: true,
      platform: 'linux',
      env: {},
      existsSync: (p) => p === '/workspace/project/tools/chromium',
    });
    assert.equal(fromConfigRel.executablePath, '/workspace/project/tools/chromium');
    assert.equal(fromConfigRel.source, 'config browser field');

    // A directory cannot be used as a browser executable.
    const tmpDir = makeTempDir();
    try {
      assert.throws(
        () => resolveBrowser({ browserFlag: tmpDir, env: {} }),
        (err) => err instanceof FlowshotError && err.message.includes('points to a directory')
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Windows browser names resolve using PATHEXT.
    const winFromBare = resolveBrowser({
      browserFlag: 'chrome',
      platform: 'win32',
      env: { PATH: 'C:\\Tools;C:\\Apps', PATHEXT: '.COM;.EXE;.BAT' },
      existsSync: (p) => p === 'C:\\Apps\\chrome.exe',
    });
    assert.equal(winFromBare.executablePath, 'C:\\Apps\\chrome.exe');

    assert.throws(
      () => resolveBrowser({ platform: 'linux', env: {}, existsSync: () => false }),
      (err) => err instanceof FlowshotError && err.message.includes('No installed Chromium browser found')
    );
  });
});

describe('config parsing and validation', () => {
  test('assertSafeSegment enforces allowlist and blocks injection & Windows reserved names', () => {
    assert.doesNotThrow(() => assertSafeSegment('case-1_home.v2', 'name'));
    assert.doesNotThrow(() => assertSafeSegment('Home Page 01.png', 'name'));

    const badNames = [
      '',
      '   ',
      '../escape',
      'a/b',
      'a\\b',
      'a..b',
      'line\nbreak',
      'null\u0000byte',
      '\u001b[31mansi',
      '<img onerror=alert(1)>',
      'table|inject',
      '[link](javascript:alert(1))',
      'CON',
      'nul',
      'com1.png',
      'LPT9',
      'x:stream',
      'trailing.',
      'trailing ',
      'trailing..png',
      '.png',
      '.hidden',
      'a'.repeat(129),
    ];
    for (const bad of badNames) {
      assert.throws(
        () => assertSafeSegment(bad, 'name'),
        FlowshotError,
        `expected assertSafeSegment to reject ${JSON.stringify(bad)}`
      );
    }
  });

  test('strict numeric and enum parsers reject hex, exponent, out-of-range, and handle case-insensitivity', () => {
    assert.deepEqual(parseViewport('1280x720'), { width: 1280, height: 720 });
    assert.deepEqual(parseViewport({ width: 800, height: 600 }), { width: 800, height: 600 });
    assert.throws(() => parseViewport('bad'), FlowshotError);
    assert.throws(() => parseViewport('10001x900'), FlowshotError);
    assert.throws(() => parseViewport({ width: 800, height: 20000 }), FlowshotError);

    assert.equal(parseScale('2'), 2);
    assert.equal(parseScale(3.5), 3.5);
    for (const badScale of [0, -1, 4.1, 1000, '0x10', '1e1', 'Infinity', 'NaN', '', '   ', true]) {
      assert.throws(() => parseScale(badScale), FlowshotError, `bad scale: ${badScale}`);
    }

    assert.equal(parseQuality('85'), 85);
    for (const badQ of [0, 101, '0x50', '1e2', 'Infinity', 'NaN', '', '   ', false]) {
      assert.throws(() => parseQuality(badQ), FlowshotError, `bad quality: ${badQ}`);
    }

    assert.equal(parseTimeout('30000'), 30000);
    for (const badT of [0, -5, 600001, '0x100', '1e4', 'Infinity', '']) {
      assert.throws(() => parseTimeout(badT), FlowshotError, `bad timeout: ${badT}`);
    }

    // Enum options accept different letter casing.
    assert.equal(parseTheme('DARK'), 'dark');
    assert.equal(parseTheme('Both'), 'both');
    assert.throws(() => parseTheme('sepia'), FlowshotError);

    assert.equal(parseFramePreset('WINDOW'), 'window');
    assert.equal(parseFramePreset('Gradient'), 'gradient');
    assert.throws(() => parseFramePreset('polaroid'), FlowshotError);

    assert.equal(parseFormat('WEBP'), 'webp');
    assert.equal(parseFormat('Both'), 'both');
    assert.throws(() => parseFormat('bmp'), FlowshotError);

    assert.equal(parseHexColor('#3F55CE'), '#3F55CE');
    assert.equal(parseHexColor('FFE6D6'), '#FFE6D6');
    assert.equal(parseHexColor('#000'), '#000');
    assert.equal(parseHexColorOrNone('NONE'), 'none');
    assert.throws(() => parseHexColor('red'), FlowshotError);
    assert.throws(() => parseHexColor('#12345'), FlowshotError);
  });

  test('validateConfig blocks __proto__, deep nesting, path escapes, duplicate shots, and bad step fields', () => {
    const valid = validateConfig({
      groups: {
        client: [
          { action: 'goto', url: '/', waitUntil: 'networkidle' },
          { action: 'fill', selector: '#name', value: 'ada' },
          { action: 'select', selector: '#plan', value: ['pro', 'team'] },
          { action: 'click', selector: 'button' },
          { action: 'scroll', selector: '#footer' },
          { action: 'wait', ms: 50 },
          { action: 'wait', selector: '#done' },
          { action: 'waitForUrl', pattern: '**/done**' },
          { action: 'screenshot', name: 'case-1', fullPage: true, mask: ['#secret'] },
        ],
      },
    });
    assert.deepEqual(valid.viewport, { width: 1440, height: 900 });
    assert.equal(valid.scale, 2);
    assert.equal(valid.outDir, './screenshots');

    // Prototype-related config keys are rejected.
    const protoPayload = JSON.parse(
      '{"__proto__":{"outDir":"/tmp/evil","browser":"/bin/evil"},"groups":{"g":[{"action":"goto","url":"/"}]}}'
    );
    assert.throws(
      () => validateConfig(protoPayload),
      (err) => err instanceof FlowshotError && err.message.includes('Forbidden key "__proto__"')
    );

    const ctorPayload = JSON.parse(
      '{"constructor":{"prototype":{}},"groups":{"g":[{"action":"goto","url":"/"}]}}'
    );
    assert.throws(
      () => validateConfig(ctorPayload),
      (err) => err instanceof FlowshotError && err.message.includes('Forbidden key "constructor"')
    );

    // Excessively nested config values return a readable validation error.
    let deep = { a: 'leaf' };
    for (let i = 0; i < 60; i += 1) {
      deep = { nested: deep };
    }
    assert.throws(
      () => validateConfig({ groups: { g: [{ action: 'goto', url: '/' }] }, extra: deep }),
      (err) => err instanceof FlowshotError && err.message.includes('maximum nesting depth')
    );

    // Wait durations have an upper bound.
    assert.throws(
      () => validateConfig({ groups: { g: [{ action: 'wait', ms: 1e12 }] } }),
      FlowshotError
    );

    // Step fields are checked for valid values and types.
    assert.throws(
      () => validateConfig({ groups: { g: [{ action: 'goto', url: '/', waitUntil: 'bogus' }] } }),
      FlowshotError
    );
    assert.throws(
      () => validateConfig({ groups: { g: [{ action: 'select', selector: '#s', value: [123] }] } }),
      FlowshotError
    );
    assert.throws(
      () =>
        validateConfig({
          groups: { g: [{ action: 'screenshot', name: 's', mask: [''] }] },
        }),
      FlowshotError
    );

    // Screenshot names cannot collide after extension and case normalization.
    assert.throws(
      () =>
        validateConfig({
          groups: {
            g: [
              { action: 'screenshot', name: 'shot' },
              { action: 'screenshot', name: 'shot.png' },
            ],
          },
        }),
      (err) => err instanceof FlowshotError && err.message.includes('Duplicate screenshot name')
    );
    assert.throws(
      () =>
        validateConfig({
          groups: {
            g: [
              { action: 'screenshot', name: 'Home' },
              { action: 'screenshot', name: 'home.webp' },
            ],
          },
        }),
      FlowshotError
    );

    // Output paths cannot escape the configured output directory.
    assert.throws(
      () =>
        validateConfig({
          gallery: '../../escaped.md',
          groups: { g: [{ action: 'goto', url: '/' }] },
        }),
      FlowshotError
    );
    assert.throws(
      () =>
        validateConfig({
          gallery: '/Users/victim/.zshrc',
          groups: { g: [{ action: 'goto', url: '/' }] },
        }),
      FlowshotError
    );
    assert.throws(
      () =>
        validateConfig({
          gallery: 'notes.txt',
          groups: { g: [{ action: 'goto', url: '/' }] },
        }),
      FlowshotError
    );
    assert.throws(
      () =>
        validateConfig({
          outDir: '../outside',
          groups: { g: [{ action: 'goto', url: '/' }] },
        }),
      FlowshotError
    );
    assert.throws(
      () =>
        validateConfig({
          outDir: '/tmp/outside',
          groups: { g: [{ action: 'goto', url: '/' }] },
        }),
      FlowshotError
    );

    // The starter config does not include a usable password default.
    const starter = JSON.parse(getStarterConfig());
    const pwStep = starter.groups.admin.find(
      (s) => s.action === 'fill' && s.selector.includes('password')
    );
    assert.equal(pwStep.value, '${ADMIN_PASSWORD}');
  });

  test('env interpolation avoids re-interpolation, supports braces in fallbacks, and populates secret redactor', () => {
    // values containing ${...} must NOT be recursively re-interpolated
    assert.equal(
      interpolateEnvString('${OUTER}', 'loc', {
        OUTER: '${INNER}',
        INNER: 'SHOULD_NOT_EXPAND',
      }),
      '${INNER}'
    );

    // fallback containing balanced braces
    assert.equal(
      interpolateEnvString('prefix-${UNSET:-{"k":"v"}}-suffix', 'loc', {}),
      'prefix-{"k":"v"}-suffix'
    );

    const secrets = new Set();
    assert.equal(
      interpolateEnvString(
        'https://api.example.com/cb?token=${API_TOKEN}&mode=${MODE:-demo}',
        'url',
        { API_TOKEN: 'sk_live_SUPERSECRET' },
        secrets
      ),
      'https://api.example.com/cb?token=sk_live_SUPERSECRET&mode=demo'
    );
    assert.ok(secrets.has('sk_live_SUPERSECRET'));
    assert.ok(!secrets.has('demo'));

    const cfg = validateConfig(
      {
        baseUrl: 'https://example.com',
        groups: {
          g: [{ action: 'goto', url: 'https://example.com/auth?key=${SECRET_KEY}' }],
        },
      },
      { SECRET_KEY: 'top_secret_token_123' }
    );
    assert.ok(cfg[SECRET_VALUES_SYMBOL].has('top_secret_token_123'));
    assert.equal(
      cfg.redact('Failed at https://example.com/auth?key=top_secret_token_123'),
      'Failed at https://example.com/auth?key=***'
    );
  });

  test('loadConfig reports invalid JSON cleanly', () => {
    const tmp = makeTempDir();
    try {
      const badPath = path.join(tmp, 'bad.json');
      fs.writeFileSync(badPath, '{ invalid json', 'utf8');
      assert.throws(
        () => loadConfig(badPath),
        (err) => err instanceof FlowshotError && err.message.includes('Invalid JSON')
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('runner URL resolution, step error redaction, and framing/image helpers', () => {
  test('resolveStepUrl allows web URLs and joins relative paths to the base URL', () => {
    assert.equal(
      resolveStepUrl('login', 'https://example.com/app/'),
      'https://example.com/app/login'
    );
    assert.equal(
      resolveStepUrl('/root-login', 'https://example.com/app/'),
      'https://example.com/root-login'
    );

    for (const forbidden of [
      'file:///etc/hosts',
      'data:text/html,<h1>hi</h1>',
      'javascript:alert(1)',
      'chrome://settings',
      '//evil.example/path',
    ]) {
      assert.throws(
        () => resolveStepUrl(forbidden, 'http://127.0.0.1:3000'),
        (err) =>
          err instanceof FlowshotError &&
          (err.message.includes('Unsupported URL scheme') ||
            err.message.includes('Protocol-relative')),
        `expected ${forbidden} to be rejected`
      );
    }

    // even without baseUrl, file:///etc/hosts reports unsupported scheme (not relative URL error)
    assert.throws(
      () => resolveStepUrl('file:///etc/hosts', null),
      (err) => err instanceof FlowshotError && err.message.includes('Unsupported URL scheme "file:"')
    );

    // opt-in allowFileUrls permits file://
    assert.equal(
      resolveStepUrl('file:///etc/hosts', null, { allowFileUrls: true }),
      'file:///etc/hosts'
    );
  });

  test('formatStepError redacts secrets and keeps errors readable', () => {
    const redact = createRedactor(['sk_live_SUPERSECRET']);
    const rawErr = new Error(
      'page.goto: net::ERR_UNSAFE_PORT at http://127.0.0.1:9/cb?token=sk_live_SUPERSECRET\nCall log:\n  - navigating to http://127.0.0.1:9/cb?token=sk_live_SUPERSECRET'
    );
    const formatted = formatStepError(
      rawErr,
      'auth',
      0,
      { action: 'goto', url: 'http://127.0.0.1:9/cb?token=sk_live_SUPERSECRET' },
      redact
    );

    assert.ok(formatted instanceof FlowshotError);
    assert.ok(!formatted.message.includes('sk_live_SUPERSECRET'));
    assert.ok(!formatted.message.includes('Call log'));
    assert.match(formatted.message, /\*\*\*/);

    const timeoutErr = formatStepError(
      new Error('Timeout 15000ms exceeded.'),
      'g',
      1,
      { action: 'click', selector: '#btn-sk_live_SUPERSECRET' },
      redact
    );
    assert.ok(!timeoutErr.hint.includes('sk_live_SUPERSECRET'));
    assert.match(timeoutErr.hint, /#btn-\*\*\*/);

    const domainErr = new FlowshotError('Custom error with sk_live_SUPERSECRET', 'Hint sk_live_SUPERSECRET');
    const passthrough = formatStepError(domainErr, 'g', 0, { action: 'goto' }, redact);
    assert.equal(passthrough.message, 'Custom error with ***');
    assert.equal(passthrough.hint, 'Hint ***');
  });

  test('frame precedence, title escaping, and image dimension reading', () => {
    // A step can disable framing even when a global background is set.
    const runCfg = resolveRunFrameAndBg({
      frameOverride: null,
      bgOverride: '#3F55CE',
      configFrame: 'none',
      configBg: null,
    });
    assert.equal(runCfg.runFrame, 'card');
    assert.equal(runCfg.runBg, '#3F55CE');

    const optedOut = resolveStepFrameAndBg({
      step: { action: 'screenshot', name: 'raw', frame: 'none' },
      runFrame: runCfg.runFrame,
      runBg: runCfg.runBg,
    });
    assert.equal(optedOut.stepFrame, 'none');
    assert.equal(optedOut.stepBg, null);

    // CLI --frame none overrides config frame & bg
    const clearedRun = resolveRunFrameAndBg({
      frameOverride: 'none',
      bgOverride: null,
      configFrame: 'window',
      configBg: '#FFE6D6',
    });
    assert.equal(clearedRun.runFrame, 'none');
    assert.equal(clearedRun.runBg, null);

    // buildFrameHtml escapes <script> in page title
    const html = buildFrameHtml({
      dataUri: 'data:image/png;base64,AAAA',
      cssWidth: 400,
      cssHeight: 300,
      preset: 'window',
      colorScheme: 'light',
      title: '<script>alert("xss")</script>',
      bg: null,
    });
    assert.ok(!html.includes('<script>alert'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

    // readImageDimensions parses PNG & JPEG headers and rejects corrupt files
    assert.deepEqual(readImageDimensions(makeSyntheticPngHeader(800, 18000), 'image/png'), {
      width: 800,
      height: 18000,
    });
    assert.deepEqual(readImageDimensions(makeSyntheticJpegHeader(1920, 1080), 'image/jpeg'), {
      width: 1920,
      height: 1080,
    });
    assert.throws(() => readImageDimensions(Buffer.from('not-an-image'), 'image/png'), FlowshotError);
    assert.throws(() => readImageDimensions(Buffer.from('not-a-jpeg'), 'image/jpeg'), FlowshotError);
  });
});

describe('gallery generation and partial group updates', () => {
  test('generates side-by-side tables, handles missing variant (- cell), escapes Markdown, and blocks traversal', () => {
    const tmp = makeTempDir();
    try {
      const galleryPath = writeGallery({
        outDir: tmp,
        captures: [
          {
            group: 'client|team',
            baseName: 'case 1 [home] <x>',
            name: 'case 1-light.png',
            colorScheme: 'light',
            path: path.join(tmp, 'client team', 'case 1-light.png'),
          },
          {
            group: 'client|team',
            baseName: 'case 1 [home] <x>',
            name: 'case 1-dark.png',
            colorScheme: 'dark',
            path: path.join(tmp, 'client team', 'case 1-dark.png'),
          },
          {
            group: 'client|team',
            baseName: 'only-light',
            name: 'only-light-light.png',
            colorScheme: 'light',
            path: path.join(tmp, 'client team', 'only-light-light.png'),
          },
        ],
        viewport: { width: 1440, height: 900 },
        scale: 2,
        theme: 'both',
        frame: 'window',
      });

      const md = fs.readFileSync(galleryPath, 'utf8');
      assert.match(md, /# Flowshot Gallery/);
      assert.match(md, /## client\\\|team/);
      assert.match(md, /\| Light \| Dark \|/);
      assert.ok(md.includes('(<./client team/case 1-light.png>)'), 'wraps destinations with spaces in <...>');
      assert.ok(!md.includes('<x>'), 'escapes raw HTML angle brackets');
      assert.match(md, /\| !\[only-light light\]\(<\.\/client team\/only-light-light\.png>\) \| - \|/);
      assert.equal(escapeMarkdownText('a\nb|c[d]<e>'), 'a b\\|c\\[d\\]\\<e\\>');

      // Gallery output stays in the output directory and uses a Markdown filename.
      assert.throws(
        () =>
          writeGallery({
            outDir: tmp,
            galleryFile: '../escaped.md',
            captures: [],
            viewport: { width: 800, height: 600 },
            scale: 1,
            theme: 'light',
            frame: 'none',
          }),
        FlowshotError
      );
      assert.throws(
        () =>
          writeGallery({
            outDir: tmp,
            galleryFile: '/tmp/escaped.md',
            captures: [],
            viewport: { width: 800, height: 600 },
            scale: 1,
            theme: 'light',
            frame: 'none',
          }),
        FlowshotError
      );
      assert.throws(
        () =>
          writeGallery({
            outDir: tmp,
            galleryFile: 'GALLERY.txt',
            captures: [],
            viewport: { width: 800, height: 600 },
            scale: 1,
            theme: 'light',
            frame: 'none',
          }),
        FlowshotError
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('filtered gallery runs preserve captures from other groups', () => {
    const tmp = makeTempDir();
    try {
      const clientShot = path.join(tmp, 'client', 'home.png');
      const adminShot = path.join(tmp, 'admin', 'dash.png');
      fs.mkdirSync(path.dirname(clientShot), { recursive: true });
      fs.mkdirSync(path.dirname(adminShot), { recursive: true });
      fs.writeFileSync(clientShot, 'png1');
      fs.writeFileSync(adminShot, 'png2');

      // initial full run
      writeGallery({
        outDir: tmp,
        captures: [
          { group: 'client', baseName: 'home', name: 'home.png', colorScheme: 'light', path: clientShot },
          { group: 'admin', baseName: 'dash', name: 'dash.png', colorScheme: 'light', path: adminShot },
        ],
        viewport: { width: 1440, height: 900 },
        scale: 2,
        theme: 'light',
        frame: 'none',
        groupOrder: ['client', 'admin'],
        persistManifest: true,
      });

      // subsequent filtered --group admin run
      const galleryPath = writeGallery({
        outDir: tmp,
        captures: [
          { group: 'admin', baseName: 'dash', name: 'dash.png', colorScheme: 'light', path: adminShot },
        ],
        viewport: { width: 1440, height: 900 },
        scale: 2,
        theme: 'light',
        frame: 'none',
        partialGroup: 'admin',
        groupOrder: ['client', 'admin'],
        persistManifest: true,
      });

      const md = fs.readFileSync(galleryPath, 'utf8');
      assert.match(md, /## client/);
      assert.match(md, /## admin/);
      assert.match(md, /- Screenshots: 2/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('static server paths, request validation, and redirects', () => {
  let rootParent;
  let rootDir;
  let siblingDir;
  let outsideDir;
  let handler;
  const MOCK_PORT = 4321;

  before(() => {
    rootParent = makeTempDir('flowshot-srv-parent-');
    rootDir = path.join(rootParent, 'root');
    siblingDir = path.join(rootParent, 'root-evil');
    outsideDir = makeTempDir('flowshot-outside-');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    fs.writeFileSync(path.join(siblingDir, 'x'), 'sibling-secret');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside-secret');
    fs.writeFileSync(path.join(outsideDir, 'index.html'), '<h1>outside index</h1>');

    fs.writeFileSync(path.join(rootDir, 'index.html'), '<h1>hello</h1>');
    fs.writeFileSync(path.join(rootDir, 'app.js'), 'console.log(1);');
    fs.writeFileSync(path.join(rootDir, 'blob.unknownext'), 'binary-data');
    fs.writeFileSync(path.join(rootDir, '.env'), 'API_KEY=supersecret');
    fs.mkdirSync(path.join(rootDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, '.git', 'config'), '[remote] token');
    fs.mkdirSync(path.join(rootDir, '.well-known'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, '.well-known', 'security.txt'), 'Contact: sec@example.com');

    fs.mkdirSync(path.join(rootDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'docs', 'index.html'), '<h1>Docs</h1>');

    // symlinks: file escape, dir escape, directory-index escape, and internal dotfile symlink
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(rootDir, 'leak.txt'));
    fs.symlinkSync(outsideDir, path.join(rootDir, 'linked-dir'));
    fs.mkdirSync(path.join(rootDir, 'bad-index-dir'), { recursive: true });
    fs.symlinkSync(path.join(outsideDir, 'index.html'), path.join(rootDir, 'bad-index-dir', 'index.html'));
    fs.symlinkSync(path.join(rootDir, '.env'), path.join(rootDir, 'env-alias.txt'));

    handler = createStaticRequestHandler(fs.realpathSync(rootDir), () => MOCK_PORT);
  });

  after(() => {
    fs.rmSync(rootParent, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  test('serves valid files, enforces nosniff, supports HEAD, and rejects non-GET/HEAD methods', async () => {
    const ok = await invokeHandler(handler, { url: '/' });
    assert.equal(ok.status, 200);
    assert.match(ok.headers['content-type'], /text\/html/);
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.equal(ok.text, '<h1>hello</h1>');

    const head = await invokeHandler(handler, { method: 'HEAD', url: '/app.js' });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], String(Buffer.byteLength('console.log(1);')));
    assert.equal(head.body.length, 0);

    const unknown = await invokeHandler(handler, { url: '/blob.unknownext' });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.headers['content-type'], 'application/octet-stream');
    assert.equal(unknown.headers['x-content-type-options'], 'nosniff');

    for (const method of ['POST', 'PUT', 'OPTIONS', 'DELETE']) {
      const res = await invokeHandler(handler, { method, url: '/' });
      assert.equal(res.status, 405);
      assert.equal(res.headers.allow, 'GET, HEAD');
    }
  });

  test('blocks traversal matrix, symlink escapes, dotfiles, and DNS-rebinding Host headers', async () => {
    // traversal & malformed URI matrix
    const matrix = [
      { url: '/../x', expected: 403 },
      { url: '/%2e%2e/x', expected: 403 },
      { url: '/%2e%2e%2fx', expected: 403 },
      { url: '/%252e%252e/x', expected: 404 },
      { url: '/..%5cx', expected: 403 },
      { url: '/../root-evil/x', expected: 403 },
      { url: '/%00', expected: 400 },
      { url: '/index.html%00.png', expected: 400 },
      { url: '/%E0%A4%A', expected: 400 },
      { url: '/leak.txt', expected: 403 },
      { url: '/linked-dir/secret.txt', expected: 403 },
      { url: '/bad-index-dir/', expected: 403 },
    ];

    for (const { url, expected } of matrix) {
      const res = await invokeHandler(handler, { url });
      assert.equal(res.status, expected, `URL ${url} expected ${expected}, got ${res.status}`);
      assert.ok(!res.text.includes('secret'), `URL ${url} leaked secret content`);
    }

    // Hidden files are blocked while the standard .well-known directory is served.
    assert.equal((await invokeHandler(handler, { url: '/.env' })).status, 404);
    assert.equal((await invokeHandler(handler, { url: '/.git/config' })).status, 404);
    assert.equal((await invokeHandler(handler, { url: '/env-alias.txt' })).status, 404);
    const wk = await invokeHandler(handler, { url: '/.well-known/security.txt' });
    assert.equal(wk.status, 200);

    // Requests with unexpected Host headers are rejected.
    assert.equal(
      (await invokeHandler(handler, { url: '/', host: 'evil.example' })).status,
      421
    );
    assert.equal(
      (await invokeHandler(handler, { url: '/', host: null })).status,
      421
    );
    assert.equal(
      (await invokeHandler(handler, { url: '/', host: `localhost:${MOCK_PORT}` })).status,
      200
    );

    // Directory redirects preserve the query string.
    const redir = await invokeHandler(handler, { url: '/docs?tab=api' });
    assert.equal(redir.status, 301);
    assert.equal(redir.headers.location, '/docs/?tab=api');

    const docsTrailing = await invokeHandler(handler, { url: '/docs/' });
    assert.equal(docsTrailing.status, 200);
    assert.equal(docsTrailing.text, '<h1>Docs</h1>');

    // Invalid server roots return a clear error.
    await assert.rejects(
      () => startStaticServer(path.parse(rootDir).root),
      (err) => err instanceof FlowshotError && err.message.includes('filesystem root')
    );
    await assert.rejects(
      () => startStaticServer(path.join(rootDir, 'does-not-exist')),
      FlowshotError
    );
  });

  test('live TCP static server lifecycle, keep-alive close(), and raw wire traversal checks', async (t) => {
    const canLoopback = await checkLoopbackAllowed();
    if (!canLoopback) {
      if (IS_CI) {
        assert.fail('Loopback networking blocked in CI');
      }
      t.skip('loopback sockets blocked in local sandbox');
      return;
    }

    const server = await startStaticServer(rootDir);
    const agent = new http.Agent({ keepAlive: true });
    try {
      const resOk = await rawHttpRequest(server.port, { path: '/' });
      assert.equal(resOk.status, 200);
      assert.equal(resOk.body, '<h1>hello</h1>');

      const resRebind = await rawHttpRequest(server.port, { path: '/', host: 'attacker.invalid' });
      assert.equal(resRebind.status, 421);

      const resDot = await rawHttpRequest(server.port, { path: '/.env' });
      assert.equal(resDot.status, 404);

      const resTrav = await rawHttpRequest(server.port, { path: '/../root-evil/x' });
      assert.equal(resTrav.status, 403);

      // hold an open keep-alive connection and ensure server.close() resolves promptly
      await new Promise((resolve, reject) => {
        const req = http.get(`${server.url}/app.js`, { agent }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
      });
    } finally {
      await server.close();
      agent.destroy();
    }
  });
});

describe('CLI options, config initialization, and precedence', () => {
  test('stdout/stderr separation, exit codes, extra positionals, inapplicable flags, and pre-config flag validation', async () => {
    const verIo = makeBufferIo();
    assert.equal(await main(['--version'], verIo), 0);
    assert.match(verIo.getOut(), /^\d+\.\d+\.\d+\n$/);
    assert.equal(verIo.getErr(), '');

    const helpIo = makeBufferIo();
    assert.equal(await main(['--help'], helpIo), 0);
    assert.match(helpIo.getOut(), /Usage:/);
    assert.equal(helpIo.getErr(), '');

    // unknown command -> exit 1, stderr only
    const unkIo = makeBufferIo();
    assert.equal(await main(['bogus'], unkIo), 1);
    assert.equal(unkIo.getOut(), '');
    assert.match(unkIo.getErr(), /Unknown command "bogus"/);

    // extra positional rejected
    const posIo = makeBufferIo();
    assert.equal(await main(['run', 'a.json', 'b.json'], posIo), 1);
    assert.equal(posIo.getOut(), '');
    assert.match(posIo.getErr(), /Unexpected extra argument "b\.json"/);

    // inapplicable flags rejected per command
    const badWebpFlagIo = makeBufferIo();
    assert.equal(await main(['webp', 'img.png', '--theme', 'dark'], badWebpFlagIo), 1);
    assert.equal(badWebpFlagIo.getOut(), '');
    assert.match(badWebpFlagIo.getErr(), /Option "--theme" is not supported for "flowshot webp"/);

    const badInitFlagIo = makeBufferIo();
    assert.equal(await main(['init', '--theme', 'dark'], badInitFlagIo), 1);
    assert.equal(badInitFlagIo.getOut(), '');
    assert.match(badInitFlagIo.getErr(), /Option "--theme" is not supported for "flowshot init"/);

    const recordOnlyInitFlagIo = makeBufferIo();
    assert.equal(await main(['init', '--serve', './site'], recordOnlyInitFlagIo), 1);
    assert.equal(recordOnlyInitFlagIo.getOut(), '');
    assert.match(
      recordOnlyInitFlagIo.getErr(),
      /Option "--serve" is only supported with "flowshot init --record <url>"/
    );

    // invalid flag value is caught BEFORE missing config file
    const flagFirstIo = makeBufferIo();
    assert.equal(
      await main(['run', '/nonexistent/flowshot.config.json', '--viewport', 'not-a-size'], flagFirstIo),
      1
    );
    assert.match(flagFirstIo.getErr(), /Invalid viewport "not-a-size"/);
  });

  test('init supports file paths, existing directories, and --force', async () => {
    const tmp = makeTempDir();
    try {
      // Passing a directory creates the default config inside it.
      const ioDir1 = makeBufferIo();
      assert.equal(await main(['init', tmp], ioDir1), 0);
      const expectedFile = path.join(tmp, 'flowshot.config.json');
      assert.ok(fs.existsSync(expectedFile));

      // second call without --force reports file already exists (not EISDIR)
      const ioDir2 = makeBufferIo();
      assert.equal(await main(['init', tmp], ioDir2), 1);
      assert.match(ioDir2.getErr(), /already exists/);

      // with --force overwrites cleanly without EISDIR
      const ioDir3 = makeBufferIo();
      assert.equal(await main(['init', tmp, '--force'], ioDir3), 0);
      assert.equal(ioDir3.getErr(), '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('--dry-run resolves precedence and redacts interpolated secrets without launching browser', async () => {
    const tmp = makeTempDir();
    const fakeBrowser = path.join(tmp, 'fake-chrome');
    fs.writeFileSync(fakeBrowser, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const cfgPath = path.join(tmp, 'flowshot.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        baseUrl: 'https://staging.example.com?api_key=${DRY_SECRET}',
        theme: 'light',
        frame: 'window',
        bg: '#FFE6D6',
        gallery: true,
        groups: {
          client: [
            { action: 'goto', url: '/' },
            { action: 'screenshot', name: 'landing' },
          ],
        },
      }),
      'utf8'
    );

    const prevSecret = process.env.DRY_SECRET;
    process.env.DRY_SECRET = 'super_secret_dry_key';
    try {
      const io = makeBufferIo();
      const code = await main(
        [
          'run',
          cfgPath,
          '--dry-run',
          '--browser',
          fakeBrowser,
          '--theme',
          'both',
          '--format',
          'webp',
          '--no-gallery',
          '--bg',
          'none',
          '--timeout',
          '25000',
        ],
        io
      );
      assert.equal(code, 0, io.getErr());
      const out = io.getOut();
      assert.match(out, /\[dry-run\]/);
      assert.ok(!out.includes('super_secret_dry_key'), 'redacts secret in dry-run output');
      assert.match(out, /\*\*\*/);
      assert.match(out, /landing-light\.webp/);
      assert.match(out, /landing-dark\.webp/);
      assert.ok(!out.includes('Planned gallery:'), '--no-gallery disables config gallery');
    } finally {
      if (prevSecret === undefined) delete process.env.DRY_SECRET;
      else process.env.DRY_SECRET = prevSecret;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('end-to-end browser, WebP, framing, gallery, and signal tests', () => {
  let detectedBrowser = null;
  let loopbackOk = false;
  let skipReason = null;
  let tmp;
  let siteDir;
  let configPath;

  before(async () => {
    if (process.env.FLOWSHOT_SKIP_E2E === '1') {
      skipReason = 'FLOWSHOT_SKIP_E2E=1 set';
      return;
    }

    try {
      detectedBrowser = resolveBrowser();
    } catch (err) {
      if (IS_CI) {
        throw err;
      }
      skipReason = 'no local Chromium browser installed';
      return;
    }

    loopbackOk = await checkLoopbackAllowed();
    if (!loopbackOk) {
      if (IS_CI) {
        throw new Error('Loopback networking blocked in CI environment');
      }
      skipReason = 'loopback sockets blocked in local sandbox';
      return;
    }

    tmp = makeTempDir('flowshot-e2e-');
    siteDir = path.join(tmp, 'site');
    fs.mkdirSync(path.join(siteDir, 'docs'), { recursive: true });

    fs.writeFileSync(
      path.join(siteDir, 'index.html'),
      `<!doctype html>
<html>
  <head><title>Flowshot Demo</title></head>
  <body style="margin:0; font-family: sans-serif;">
    <main style="padding: 24px;">
      <h1>Flowshot Demo</h1>
      <div id="secret-pill" style="width:120px; height:32px; background:#00ff00;">SECRET-123</div>
      <form id="demo-form">
        <input id="email" name="email" type="text" />
        <select id="role" name="role">
          <option value="viewer">Viewer</option>
          <option value="admin">Admin</option>
        </select>
        <button id="go" type="submit">Continue</button>
      </form>
      <section id="card" style="margin-top: 900px; width: 300px; height: 120px; background: #111; color: #fff; padding: 16px;">
        Footer Card
      </section>
    </main>
    <script>
      document.getElementById('demo-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const email = document.getElementById('email').value;
        const role = document.getElementById('role').value;
        window.location.href = '/dashboard.html?email=' + encodeURIComponent(email) + '&role=' + encodeURIComponent(role);
      });
    </script>
  </body>
</html>`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(siteDir, 'dashboard.html'),
      `<!doctype html>
<html>
  <head><title>Admin &lt;Dashboard&gt;</title></head>
  <body style="margin:0; font-family: sans-serif; padding: 24px;">
    <h1 id="dash-title">Dashboard</h1>
    <p id="status">Ready</p>
  </body>
</html>`,
      'utf8'
    );

    // The directory page uses a relative stylesheet URL.
    fs.writeFileSync(
      path.join(siteDir, 'docs', 'style.css'),
      'body { background: rgb(255, 0, 0); margin: 0; }',
      'utf8'
    );
    fs.writeFileSync(
      path.join(siteDir, 'docs', 'index.html'),
      `<!doctype html>
<html>
  <head><link rel="stylesheet" href="style.css" /></head>
  <body><h1 id="docs-heading">Docs</h1></body>
</html>`,
      'utf8'
    );

    // This page produces an image taller than WebP supports at 2x scale.
    fs.writeFileSync(
      path.join(siteDir, 'tall.html'),
      `<!doctype html><html><body style="margin:0;"><div style="width:400px;height:9000px;background:#224;">Tall</div></body></html>`,
      'utf8'
    );

    configPath = path.join(tmp, 'flowshot.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        groups: {
          client: [
            { action: 'goto', url: '/' },
            { action: 'scroll', selector: '#card' },
            { action: 'screenshot', name: 'case-1-card', selector: '#card' },
            { action: 'screenshot', name: 'case-2-full', fullPage: true, mask: ['#secret-pill'] },
          ],
          admin: [
            { action: 'goto', url: '/' },
            { action: 'fill', selector: '#email', value: 'admin@example.com' },
            { action: 'select', selector: '#role', value: 'admin' },
            { action: 'click', selector: '#go' },
            { action: 'waitForUrl', pattern: '**/dashboard.html**' },
            { action: 'wait', selector: '#status' },
            { action: 'wait', ms: 30 },
            { action: 'screenshot', name: 'case-1-dashboard', fullPage: false },
          ],
        },
      }),
      'utf8'
    );
  });

  after(() => {
    if (tmp) {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('executes multi-group flows with retina dimensions, masking, and directory redirect (/docs -> /docs/)', async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }

    const outDir = path.join(tmp, 'shots-core');
    const { config } = loadConfig(configPath);

    const res = await runFlows({
      config,
      configDir: tmp,
      serveDirOverride: siteDir,
      outDirOverride: outDir,
      viewportOverride: { width: 800, height: 600 },
      scaleOverride: 2,
      browserFlag: detectedBrowser.executablePath,
    });

    assert.equal(res.savedFiles.length, 3);
    assert.equal(res.captures.length, 3);

    const dashPng = path.join(outDir, 'admin', 'case-1-dashboard.png');
    const fullPng = path.join(outDir, 'client', 'case-2-full.png');
    assert.deepEqual(readPngDimensions(dashPng), { width: 1600, height: 1200 });
    assert.ok(readPngDimensions(fullPng).height > 1200);

    // The directory redirect keeps the page's relative stylesheet working.
    const docsCfg = validateConfig({
      groups: {
        docs: [
          { action: 'goto', url: '/docs' },
          { action: 'wait', selector: '#docs-heading' },
          { action: 'screenshot', name: 'docs-page' },
        ],
      },
    });
    const docsOut = path.join(tmp, 'shots-docs');
    const docsRes = await runFlows({
      config: docsCfg,
      configDir: tmp,
      serveDirOverride: siteDir,
      outDirOverride: docsOut,
      viewportOverride: { width: 400, height: 300 },
      scaleOverride: 1,
      browserFlag: detectedBrowser.executablePath,
    });
    assert.equal(docsRes.savedFiles.length, 1);
  });

  test('framing opt-out, theme and format variants, and filtered gallery updates', async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }

    // A global background adds a frame unless the screenshot step opts out.
    const q05CfgPath = path.join(tmp, 'q05.config.json');
    fs.writeFileSync(
      q05CfgPath,
      JSON.stringify({
        groups: {
          g: [
            { action: 'goto', url: '/dashboard.html' },
            { action: 'screenshot', name: 'framed-default' },
            { action: 'screenshot', name: 'unframed-optout', frame: 'none' },
          ],
        },
      }),
      'utf8'
    );
    const q05Out = path.join(tmp, 'shots-q05');
    const q05Io = makeBufferIo();
    const q05Code = await main(
      [
        'run',
        q05CfgPath,
        '--serve',
        siteDir,
        '--out',
        q05Out,
        '--viewport',
        '400x300',
        '--scale',
        '1',
        '--bg',
        '#3F55CE',
        '--browser',
        detectedBrowser.executablePath,
      ],
      q05Io
    );
    assert.equal(q05Code, 0, q05Io.getErr());
    const framedDims = readPngDimensions(path.join(q05Out, 'g', 'framed-default.png'));
    const rawDims = readPngDimensions(path.join(q05Out, 'g', 'unframed-optout.png'));
    assert.ok(framedDims.width > 400 && framedDims.height > 300, 'default shot gets card padding');
    assert.deepEqual(rawDims, { width: 400, height: 300 }, 'step frame:"none" opts out cleanly');

    // Both themes and formats combine with framing and partial gallery updates.
    const showcaseOut = path.join(tmp, 'shots-showcase');
    const ioFull = makeBufferIo();
    assert.equal(
      await main(
        [
          'run',
          configPath,
          '--serve',
          siteDir,
          '--out',
          showcaseOut,
          '--viewport',
          '800x600',
          '--scale',
          '1',
          '--theme',
          'both',
          '--frame',
          'window',
          '--format',
          'both',
          '--gallery',
          '--browser',
          detectedBrowser.executablePath,
        ],
        ioFull
      ),
      0,
      ioFull.getErr()
    );

    assert.ok(fs.existsSync(path.join(showcaseOut, 'admin', 'case-1-dashboard-light.png')));
    assert.ok(fs.existsSync(path.join(showcaseOut, 'admin', 'case-1-dashboard-dark.webp')));

    // Updating one group keeps the other group's gallery entries.
    const ioFiltered = makeBufferIo();
    assert.equal(
      await main(
        [
          'run',
          configPath,
          '--serve',
          siteDir,
          '--out',
          showcaseOut,
          '--group',
          'admin',
          '--viewport',
          '800x600',
          '--scale',
          '1',
          '--theme',
          'both',
          '--frame',
          'window',
          '--format',
          'both',
          '--gallery',
          '--browser',
          detectedBrowser.executablePath,
        ],
        ioFiltered
      ),
      0,
      ioFiltered.getErr()
    );

    const galleryMd = fs.readFileSync(path.join(showcaseOut, 'GALLERY.md'), 'utf8');
    assert.match(galleryMd, /## client/, 'client group preserved after --group admin run');
    assert.match(galleryMd, /## admin/);
    assert.match(galleryMd, /\| Light \| Dark \|/);
  });

  test('WebP dimension limits, output collisions, and corrupt batch inputs', async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }

    // Oversized output fails cleanly without leaving an intermediate PNG.
    const tallCfgPath = path.join(tmp, 'tall.config.json');
    fs.writeFileSync(
      tallCfgPath,
      JSON.stringify({
        groups: {
          g: [
            { action: 'goto', url: '/tall.html' },
            { action: 'screenshot', name: 'tall', fullPage: true },
          ],
        },
      }),
      'utf8'
    );
    const tallOut = path.join(tmp, 'shots-tall');
    const tallIo = makeBufferIo();
    const tallCode = await main(
      [
        'run',
        tallCfgPath,
        '--serve',
        siteDir,
        '--out',
        tallOut,
        '--viewport',
        '400x600',
        '--scale',
        '2',
        '--format',
        'webp',
        '--browser',
        detectedBrowser.executablePath,
      ],
      tallIo
    );
    assert.equal(tallCode, 1);
    assert.match(tallIo.getErr(), /16383px/);
    const leftoverFiles = fs.existsSync(path.join(tallOut, 'g'))
      ? fs.readdirSync(path.join(tallOut, 'g'))
      : [];
    assert.deepEqual(leftoverFiles, [], 'no stray tall.png or temp files left on disk');

    // prepare valid source PNG & JPEG for standalone `flowshot webp` tests
    const seedOut = path.join(tmp, 'shots-seed');
    const seedIo = makeBufferIo();
    assert.equal(
      await main(
        [
          'run',
          configPath,
          '--serve',
          siteDir,
          '--out',
          seedOut,
          '--group',
          'admin',
          '--viewport',
          '400x300',
          '--scale',
          '1',
          '--browser',
          detectedBrowser.executablePath,
        ],
        seedIo
      ),
      0
    );
    const validPngBuf = fs.readFileSync(path.join(seedOut, 'admin', 'case-1-dashboard.png'));

    // Different inputs that map to one output name are rejected before writing.
    const collideDir = path.join(tmp, 'webp-collide');
    fs.mkdirSync(collideDir, { recursive: true });
    fs.writeFileSync(path.join(collideDir, 'a.png'), validPngBuf);
    fs.writeFileSync(path.join(collideDir, 'a.jpg'), validPngBuf);

    const collideIo = makeBufferIo();
    assert.equal(
      await main(
        ['webp', collideDir, '--browser', detectedBrowser.executablePath],
        collideIo
      ),
      1
    );
    assert.match(collideIo.getErr(), /Output filename collision/);

    // A corrupt file is reported while valid neighboring files still convert.
    const batchDir = path.join(tmp, 'webp-batch');
    const batchOut = path.join(tmp, 'webp-batch-out');
    fs.mkdirSync(batchDir, { recursive: true });
    fs.writeFileSync(path.join(batchDir, 'a-good.png'), validPngBuf);
    fs.writeFileSync(path.join(batchDir, 'b-corrupt.png'), Buffer.from('corrupt-png-bytes'));
    fs.writeFileSync(path.join(batchDir, 'c-good.png'), validPngBuf);
    // symlink inside dir is skipped (including symlink loop)
    fs.symlinkSync(batchDir, path.join(batchDir, 'loop'));

    const batchIo = makeBufferIo();
    const batchCode = await main(
      [
        'webp',
        batchDir,
        '--out',
        batchOut,
        '--quality',
        '80',
        '--browser',
        detectedBrowser.executablePath,
      ],
      batchIo
    );
    assert.equal(batchCode, 1);
    assert.ok(!batchIo.getErr().includes('Unexpected error'));
    assert.match(batchIo.getErr(), /b-corrupt\.png/);
    assert.ok(fs.existsSync(path.join(batchOut, 'a-good.webp')), 'a-good converted');
    assert.ok(fs.existsSync(path.join(batchOut, 'c-good.webp')), 'c-good converted after corrupt file');

    // Existing WebP files require --force before they are overwritten.
    const singlePng = path.join(batchDir, 'a-good.png');
    const singleOut = path.join(tmp, 'webp-single-out');
    const ioFirst = makeBufferIo();
    assert.equal(
      await main(
        ['webp', singlePng, '--out', singleOut, '--browser', detectedBrowser.executablePath],
        ioFirst
      ),
      0
    );
    const ioOverwrite = makeBufferIo();
    assert.equal(
      await main(
        ['webp', singlePng, '--out', singleOut, '--browser', detectedBrowser.executablePath],
        ioOverwrite
      ),
      1
    );
    assert.match(ioOverwrite.getErr(), /already exists/);

    const ioForce = makeBufferIo();
    assert.equal(
      await main(
        ['webp', singlePng, '--out', singleOut, '--force', '--browser', detectedBrowser.executablePath],
        ioForce
      ),
      0
    );

    // empty directory & unsupported .txt input
    const emptyDir = path.join(tmp, 'webp-empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyIo = makeBufferIo();
    assert.equal(await main(['webp', emptyDir, '--browser', detectedBrowser.executablePath], emptyIo), 1);
    assert.match(emptyIo.getErr(), /No PNG or JPEG images found/);

    const txtFile = path.join(tmp, 'note.txt');
    fs.writeFileSync(txtFile, 'hello');
    const txtIo = makeBufferIo();
    assert.equal(await main(['webp', txtFile, '--browser', detectedBrowser.executablePath], txtIo), 1);
    assert.match(txtIo.getErr(), /Unsupported image format/);
  });

  test('redacts URL secrets, explains selector failures, and cleans up on SIGINT', async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }

    // Navigation errors must not reveal interpolated secrets.
    const secretCfgPath = path.join(tmp, 'secret.config.json');
    fs.writeFileSync(
      secretCfgPath,
      JSON.stringify({
        groups: {
          g: [{ action: 'goto', url: 'http://127.0.0.1:9/cb?token=${LIVE_API_TOKEN}' }],
        },
      }),
      'utf8'
    );
    const prevTok = process.env.LIVE_API_TOKEN;
    process.env.LIVE_API_TOKEN = 'sk_live_ULTRA_SECRET_999';
    try {
      const secretIo = makeBufferIo();
      const code = await main(
        ['run', secretCfgPath, '--browser', detectedBrowser.executablePath],
        secretIo
      );
      assert.equal(code, 1);
      assert.ok(!secretIo.getErr().includes('sk_live_ULTRA_SECRET_999'));
      assert.match(secretIo.getErr(), /\*\*\*/);
    } finally {
      if (prevTok === undefined) delete process.env.LIVE_API_TOKEN;
      else process.env.LIVE_API_TOKEN = prevTok;
    }

    // missing selector timeout names the selector in Hint
    const selCfgPath = path.join(tmp, 'missing-sel.config.json');
    fs.writeFileSync(
      selCfgPath,
      JSON.stringify({
        timeout: 250,
        groups: {
          g: [
            { action: 'goto', url: '/dashboard.html' },
            { action: 'click', selector: '#does-not-exist-anywhere' },
          ],
        },
      }),
      'utf8'
    );
    const selIo = makeBufferIo();
    assert.equal(
      await main(
        ['run', selCfgPath, '--serve', siteDir, '--browser', detectedBrowser.executablePath],
        selIo
      ),
      1
    );
    assert.match(selIo.getErr(), /#does-not-exist-anywhere/);

    // Interrupting a slow run closes resources and returns the standard exit code.
    const slowCfgPath = path.join(tmp, 'slow.config.json');
    fs.writeFileSync(
      slowCfgPath,
      JSON.stringify({
        groups: {
          g: [
            { action: 'goto', url: '/dashboard.html' },
            { action: 'wait', ms: 30000 },
          ],
        },
      }),
      'utf8'
    );

    const child = spawn(
      process.execPath,
      [BIN_PATH, 'run', slowCfgPath, '--serve', siteDir, '--browser', detectedBrowser.executablePath],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      if (stdoutBuf.includes('Viewport:')) {
        setTimeout(() => child.kill('SIGINT'), 150);
      }
    });

    const exitResult = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    assert.equal(exitResult.code, 130);
  });

  test('annotations, saved sessions, multiple viewports, and reduced motion work together', async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }

    // fixture page reflecting localStorage auth, prefers-reduced-motion, and elements to hide/blur/highlight
    fs.writeFileSync(
      path.join(siteDir, 'app.html'),
      `<!doctype html>
<html>
  <body style="margin:0; padding:20px; font-family:sans-serif;">
    <div id="cookie-banner" style="padding:12px; background:#ff0;">Cookie Banner</div>
    <p id="auth-state">guest</p>
    <p id="motion-state">motion-normal</p>
    <div id="user-email" style="padding:8px;">alice@secret.example</div>
    <button id="cta-btn" style="padding:10px 16px;">Upgrade Plan</button>
    <script>
      const tok = window.localStorage.getItem('session_user');
      if (tok) document.getElementById('auth-state').textContent = 'logged-in:' + tok;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        document.getElementById('motion-state').textContent = 'motion-reduced';
      }
      document.getElementById('cta-btn').addEventListener('click', () => {
        window.localStorage.setItem('session_user', 'alice');
        document.cookie = 'sid=abc123; path=/';
        document.getElementById('auth-state').textContent = 'logged-in:alice';
      });
    </script>
  </body>
</html>`,
      'utf8'
    );

    const featCfgPath = path.join(tmp, 'features14.config.json');
    fs.writeFileSync(
      featCfgPath,
      JSON.stringify({
        hide: ['#cookie-banner'],
        groups: {
          login: {
            saveStorage: { name: 'alice-auth', path: '.auth/alice.json' },
            steps: [
              { action: 'goto', url: '/app.html' },
              { action: 'click', selector: '#cta-btn' },
              {
                action: 'screenshot',
                name: 'after-login',
                blur: ['#user-email'],
                blurRadius: 10,
                highlight: { selector: '#cta-btn', color: '#3F55CE', padding: 6, dim: 0.3 },
              },
              // verify #cookie-banner was restored in DOM after screenshot
              { action: 'wait', selector: '#cookie-banner' },
            ],
          },
          account: {
            useStorage: 'alice-auth',
            steps: [
              { action: 'goto', url: '/app.html' },
              // only passes if localStorage('session_user') carried over from login group
              { action: 'click', selector: 'text=logged-in:alice' },
              // only passes if --reduced-motion activated prefers-reduced-motion: reduce
              { action: 'click', selector: 'text=motion-reduced' },
              { action: 'screenshot', name: 'account-view' },
            ],
          },
        },
      }),
      'utf8'
    );

    const featOut = path.join(tmp, 'shots-feat14');
    const featIo = makeBufferIo();
    const featCode = await main(
      [
        'run',
        featCfgPath,
        '--serve',
        siteDir,
        '--out',
        featOut,
        '--viewport',
        'desktop,mobile',
        '--scale',
        '1',
        '--theme',
        'both',
        '--reduced-motion',
        '--gallery',
        '--browser',
        detectedBrowser.executablePath,
      ],
      featIo
    );
    assert.equal(featCode, 0, featIo.getErr());

    // verify persisted auth file inside configDir
    assert.ok(fs.existsSync(path.join(tmp, '.auth', 'alice.json')));

    // verify multi-viewport x multi-theme outputs & exact dimensions
    const desktopShot = path.join(featOut, 'account', 'account-view-desktop-light.png');
    const mobileShot = path.join(featOut, 'account', 'account-view-mobile-dark.png');
    assert.deepEqual(readPngDimensions(desktopShot), { width: 1440, height: 900 });
    assert.deepEqual(readPngDimensions(mobileShot), { width: 390, height: 844 });

    const galleryMd = fs.readFileSync(path.join(featOut, 'GALLERY.md'), 'utf8');
    assert.match(galleryMd, /\| Viewport \| Light \| Dark \|/);
    assert.match(galleryMd, /`desktop`/);
    assert.match(galleryMd, /`mobile`/);
  });

  test('video recording, interactive recording, and image comparison work', async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }

    // `flowshot record` produces a valid .webm file and cleans up temporary files.
    const videoOut = path.join(tmp, 'shots-video');
    const videoIo = makeBufferIo();
    const videoCode = await main(
      [
        'record',
        configPath,
        '--serve',
        siteDir,
        '--out',
        videoOut,
        '--group',
        'admin',
        '--viewport',
        '400x300',
        '--scale',
        '1',
        '--browser',
        detectedBrowser.executablePath,
      ],
      videoIo
    );
    assert.equal(videoCode, 0, videoIo.getErr());
    const webmFile = path.join(videoOut, 'admin', 'admin.webm');
    assert.ok(fs.existsSync(webmFile), 'recorded .webm video exists');
    const webmBuf = fs.readFileSync(webmFile);
    assert.ok(webmBuf.length > 0, 'recorded .webm video is non-empty');
    // EBML header magic bytes for Matroska / WebM: 0x1A 0x45 0xDF 0xA3
    assert.equal(webmBuf.subarray(0, 4).toString('hex'), '1a45dfa3', 'valid WebM EBML header');
    const adminEntries = fs.readdirSync(path.join(videoOut, 'admin'));
    assert.ok(
      adminEntries.every((name) => !name.startsWith('.video-tmp-')),
      'no leftover temporary video directories'
    );

    // Interactive recording captures user actions, screenshots, and the finish action.
    const recordedCfgPath = path.join(tmp, 'recorded.config.json');
    const recResult = await recordInteractiveFlow({
      recordUrl: '/',
      targetArg: recordedCfgPath,
      serveDir: siteDir,
      browserFlag: detectedBrowser.executablePath,
      viewport: { width: 800, height: 600 },
      headless: true,
      onPageReady: async (page) => {
        await page.locator('#email').fill('recorder@example.com');
        await page.locator('#role').selectOption('admin');
        await page.locator('#__flowshot_hud_shot__').click();
        await page.locator('#__flowshot_hud_done__').click();
      },
    });
    assert.ok(fs.existsSync(recordedCfgPath));
    assert.ok(
      recResult.steps.some(
        (s) => s.action === 'fill' && s.selector === '#email' && s.value === 'recorder@example.com'
      )
    );
    assert.ok(
      recResult.steps.some(
        (s) => s.action === 'select' && s.selector === '#role' && s.value === 'admin'
      )
    );
    assert.ok(recResult.steps.some((s) => s.action === 'screenshot'));

    // `flowshot diff` writes comparison images and a Markdown report.
    const baseDir = path.join(tmp, 'diff-baseline');
    const currDir = path.join(tmp, 'diff-current');
    const diffOut = path.join(tmp, 'diff-report-out');
    fs.mkdirSync(path.join(baseDir, 'ui'), { recursive: true });
    fs.mkdirSync(path.join(currDir, 'ui'), { recursive: true });

    const shotA = fs.readFileSync(path.join(videoOut, 'admin', 'case-1-dashboard.png'));
    // capture a visually different page of same 400x300 viewport for pixel diffing
    const altCfgPath = path.join(tmp, 'alt-diff.config.json');
    fs.writeFileSync(
      altCfgPath,
      JSON.stringify({
        groups: {
          ui: [
            { action: 'goto', url: '/docs/' },
            { action: 'screenshot', name: 'changed-shot' },
          ],
        },
      }),
      'utf8'
    );
    const altOut = path.join(tmp, 'alt-shots');
    await main(
      [
        'run',
        altCfgPath,
        '--serve',
        siteDir,
        '--out',
        altOut,
        '--viewport',
        '400x300',
        '--scale',
        '1',
        '--browser',
        detectedBrowser.executablePath,
      ],
      makeBufferIo()
    );
    const shotB = fs.readFileSync(path.join(altOut, 'ui', 'changed-shot.png'));

    // Check unchanged, changed, added, and removed images.
    fs.writeFileSync(path.join(baseDir, 'ui', 'same.png'), shotA);
    fs.writeFileSync(path.join(currDir, 'ui', 'same.png'), shotA);

    fs.writeFileSync(path.join(baseDir, 'ui', 'hero.png'), shotA);
    fs.writeFileSync(path.join(currDir, 'ui', 'hero.png'), shotB);

    fs.writeFileSync(path.join(baseDir, 'ui', 'old-only.png'), shotA);
    fs.writeFileSync(path.join(currDir, 'ui', 'new-only.png'), shotB);

    // identical comparison passes with exit code 0 (and fast-paths without browser!)
    const sameIo = makeBufferIo();
    assert.equal(
      await main(['diff', path.join(baseDir, 'ui', 'same.png'), path.join(currDir, 'ui', 'same.png')], sameIo),
      0,
      sameIo.getErr()
    );
    assert.match(sameIo.getOut(), /no browser launch required/);

    // folder diff detects changed, added, removed, generates .diff.png + DIFF.md, and exits 1
    const diffIo = makeBufferIo();
    const diffCode = await main(
      [
        'diff',
        baseDir,
        currDir,
        '--out',
        diffOut,
        '--threshold',
        '0.05',
        '--report',
        '--browser',
        detectedBrowser.executablePath,
      ],
      diffIo
    );
    assert.equal(diffCode, 1);
    assert.match(diffIo.getOut(), /1 unchanged, 1 changed, 1 added, 1 removed/);
    assert.ok(fs.existsSync(path.join(diffOut, 'ui', 'hero.diff.png')), 'highlighted diff PNG generated');
    assert.deepEqual(readPngDimensions(path.join(diffOut, 'ui', 'hero.diff.png')), {
      width: 400,
      height: 300,
    });
    const reportMd = fs.readFileSync(path.join(diffOut, 'DIFF.md'), 'utf8');
    assert.match(reportMd, /# Flowshot Visual Diff Report/);
    assert.match(reportMd, /## Changed Images/);
    assert.match(reportMd, /## Added Images/);
    assert.match(reportMd, /## Removed Images/);
  });
});

describe('annotation, saved session, and viewport validation', () => {
  test('validates viewport presets, multi-viewport lists, highlight normalization, and storage containment', () => {
    assert.deepEqual(parseViewport('mobile'), { width: 390, height: 844 });
    assert.deepEqual(parseViewportList('desktop,mobile'), [
      { label: 'desktop', width: 1440, height: 900 },
      { label: 'mobile', width: 390, height: 844 },
    ]);
    assert.throws(() => parseViewportList('mobile,MOBILE'), FlowshotError);

    assert.equal(
      buildScreenshotStem({
        baseName: 'hero',
        viewportLabel: 'mobile',
        isMultiViewport: true,
        theme: 'both',
        colorScheme: 'dark',
      }),
      'hero-mobile-dark'
    );

    const hl = normalizeHighlightConfig('#cta');
    assert.deepEqual(hl.selectors, ['#cta']);
    assert.equal(hl.color, '#3F55CE');
    assert.throws(() => normalizeHighlightConfig({ selector: '#cta', dim: 2 }), FlowshotError);

    // storage path traversal rejected
    assert.throws(
      () =>
        validateConfig({
          groups: {
            g: {
              saveStorage: { path: '../outside.json' },
              steps: [{ action: 'goto', url: '/' }],
            },
          },
        }),
      FlowshotError
    );
  });

  test('recorder event handling and image comparison options are validated', () => {
    const steps = coalesceRecordedEvents(
      [
        { type: 'fill', selector: '#email', value: 'a' },
        { type: 'fill', selector: '#email', value: 'ada@example.com' },
        { type: 'fill', selector: '#pw', value: 'hunter2', isPassword: true },
        { type: 'select', selector: '#plan', value: 'pro' },
        { type: 'click', selector: '#submit' },
      ],
      '/login'
    );

    assert.deepEqual(steps, [
      { action: 'goto', url: '/login' },
      { action: 'fill', selector: '#email', value: 'ada@example.com' },
      { action: 'fill', selector: '#pw', value: '${RECORDED_PASSWORD}' },
      { action: 'select', selector: '#plan', value: 'pro' },
      { action: 'click', selector: '#submit' },
      { action: 'screenshot', name: 'case-1-recorded', fullPage: false },
    ]);

    assert.equal(parseDiffThreshold('0.15'), 0.15);
    assert.throws(() => parseDiffThreshold('1.5'), FlowshotError);
    assert.throws(() => parseDiffThreshold('0x1'), FlowshotError);

    assert.equal(parseMaxDiffPercent('2.5'), 2.5);
    assert.throws(() => parseMaxDiffPercent('105'), FlowshotError);
  });
});
