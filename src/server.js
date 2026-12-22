import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { FlowshotError } from './errors.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function hasHiddenSegment(segments) {
  return segments.some(
    (seg) => seg.length > 0 && seg !== '.' && seg !== '..' && seg.startsWith('.') && seg !== '.well-known'
  );
}

function sendPlain(req, res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

// create the HTTP request handler for a resolved realRoot directory (exported for unit tests)
export function createStaticRequestHandler(realRoot, getPort) {
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const isWithinRoot = (targetPath) =>
    targetPath === realRoot || targetPath.startsWith(rootPrefix);

  return (req, res) => {
    const port = getPort();
    const host = String(req.headers.host || '').trim().toLowerCase();
    const validHosts = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]);
    if (!validHosts.has(host)) {
      sendPlain(req, res, 421, 'Misdirected Request');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendPlain(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      return;
    }

    const rawUrl = req.url || '/';
    const qIndex = rawUrl.indexOf('?');
    const rawPathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
    const rawSearch = qIndex === -1 ? '' : rawUrl.slice(qIndex);

    if (rawPathname.includes('\0')) {
      sendPlain(req, res, 400, 'Bad Request');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(rawPathname);
    } catch {
      sendPlain(req, res, 400, 'Bad Request');
      return;
    }

    if (pathname.includes('\0')) {
      sendPlain(req, res, 400, 'Bad Request');
      return;
    }

    if (pathname.includes('\\')) {
      sendPlain(req, res, 403, 'Forbidden');
      return;
    }

    const urlSegments = pathname.split('/');
    if (urlSegments.includes('..')) {
      sendPlain(req, res, 403, 'Forbidden');
      return;
    }

    // block dotfiles (.env, .git/*, etc.) except .well-known
    if (hasHiddenSegment(urlSegments)) {
      sendPlain(req, res, 404, 'Not Found');
      return;
    }

    // prevent directory traversal outside rootDir
    const safeRelative = pathname.replace(/^\/+/, '');
    const filePath = path.resolve(realRoot, safeRelative);

    if (!isWithinRoot(filePath)) {
      sendPlain(req, res, 403, 'Forbidden');
      return;
    }

    try {
      if (!fs.existsSync(filePath)) {
        sendPlain(req, res, 404, 'Not Found');
        return;
      }

      // resolve symlinks before serving to prevent escaping rootDir
      let realFile = fs.realpathSync(filePath);
      if (!isWithinRoot(realFile)) {
        sendPlain(req, res, 403, 'Forbidden');
        return;
      }

      const relSegments = path.relative(realRoot, realFile).split(path.sep).filter(Boolean);
      if (hasHiddenSegment(relSegments)) {
        sendPlain(req, res, 404, 'Not Found');
        return;
      }

      if (fs.statSync(realFile).isDirectory()) {
        // redirect /dir to /dir/ so relative assets resolve properly
        if (!pathname.endsWith('/')) {
          const location = `/${rawPathname.replace(/^\/+/, '')}/${rawSearch}`;
          sendPlain(req, res, 301, 'Moved Permanently', { Location: location });
          return;
        }

        const indexPath = path.join(realFile, 'index.html');
        if (!fs.existsSync(indexPath)) {
          sendPlain(req, res, 404, 'Not Found');
          return;
        }
        realFile = fs.realpathSync(indexPath);
        if (!isWithinRoot(realFile)) {
          sendPlain(req, res, 403, 'Forbidden');
          return;
        }
        const indexRelSegments = path.relative(realRoot, realFile).split(path.sep).filter(Boolean);
        if (hasHiddenSegment(indexRelSegments)) {
          sendPlain(req, res, 404, 'Not Found');
          return;
        }
      }

      const stat = fs.statSync(realFile);
      if (!stat.isFile()) {
        sendPlain(req, res, 404, 'Not Found');
        return;
      }

      const ext = path.extname(realFile).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(realFile);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendPlain(req, res, 500, 'Internal Server Error');
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    } catch {
      if (!res.headersSent) {
        sendPlain(req, res, 500, 'Internal Server Error');
      } else {
        res.end();
      }
    }
  };
}

// start a minimal static file server bound to an ephemeral localhost port
export async function startStaticServer(rootDir) {
  const resolvedRoot = path.resolve(rootDir);

  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new FlowshotError(
      `Static serve directory not found: ${resolvedRoot}`,
      'Pass an existing directory to --serve <dir> or "serveDir" in your config.'
    );
  }

  const realRoot = fs.realpathSync(resolvedRoot);
  if (path.parse(realRoot).root === realRoot) {
    throw new FlowshotError(
      `Refusing to serve filesystem root directory: ${realRoot}`,
      'Pass a project or build subdirectory to --serve <dir>.'
    );
  }

  const sockets = new Set();
  let boundPort = 0;

  const server = http.createServer(
    createStaticRequestHandler(realRoot, () => {
      if (boundPort) return boundPort;
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : 0;
    })
  );

  server.requestTimeout = 30000;
  server.headersTimeout = 15000;

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  boundPort = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${boundPort}`;

  const close = () =>
    new Promise((resolve) => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      server.close(() => resolve());
    });

  return { url, port: boundPort, rootDir: resolvedRoot, close };
}
