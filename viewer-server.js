/**
 * viewer-server.js — Minimal static file server for the image viewer.
 *
 * Serves the project root on http://localhost:3000 so that:
 *   - viewer.html can load sql.js from CDN
 *   - Images in images/site-{id}/ are served at the expected relative paths
 *
 * Usage: node viewer-server.js   (or: npm run view)
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT ?? 3000;

const MIME_TYPES = {
  '.html':  'text/html',
  '.js':    'application/javascript',
  '.css':   'text/css',
  '.json':  'application/json',
  '.db':    'application/octet-stream',
  '.jpg':   'image/jpeg',
  '.jpeg':  'image/jpeg',
  '.png':   'image/png',
  '.webp':  'image/webp',
  '.gif':   'image/gif',
  '.avif':  'image/avif',
  '.svg':   'image/svg+xml',
  '.wasm':  'application/wasm',
};

const server = http.createServer((req, res) => {
  // Normalize URL, default to viewer.html
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/viewer.html';

  // Security: prevent directory traversal
  const filePath = path.normalize(path.join(__dirname, urlPath));
  if (!filePath.startsWith(__dirname + path.sep) && filePath !== __dirname) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500);
      res.end(err.code === 'ENOENT' ? 'Not found' : 'Server error');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  Event Web Gen viewer → ${url}\n`);

  // Auto-open in the default browser (cross-platform)
  const open =
    process.platform === 'win32' ? `start ${url}` :
    process.platform === 'darwin' ? `open ${url}` :
    `xdg-open ${url}`;

  import('child_process').then(({ exec }) => exec(open));
});
