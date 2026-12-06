import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const files = {
  '/': 'panel.html',
  '/panel.css': 'panel.css',
  '/panel.mjs': 'panel.mjs',
  '/quota.mjs': 'quota.mjs',
  '/json.mjs': 'json.mjs',
  '/presentation.mjs': 'presentation.mjs',
  '/provider-marks.mjs': 'provider-marks.mjs',
  '/cycle.mjs': 'cycle.mjs',
  '/antigravity.png': 'antigravity.png',
};
createServer(async (request, response) => {
  const file = files[request.url];
  if (!file) { response.writeHead(404); response.end(); return; }
  const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/javascript';
  response.setHeader('Content-Type', type);
  response.end(await readFile(new URL(`../src/${file}`, import.meta.url)));
}).listen(4179, '127.0.0.1');
