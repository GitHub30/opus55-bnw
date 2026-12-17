#!/usr/bin/env node
/**
 * Static server that mimics GitHub Pages for the built site:
 *   - serves ./dist under the base path (default /opus55-bnw/), nothing at the origin root
 *   - directory → index.html, missing → dist/404.html with status 404
 *   - gzip for text types, Cache-Control: max-age=600 (like GitHub Pages)
 * Usage: node scripts/serve.mjs [--port=4173] [--base=/opus55-bnw/] [--dir=dist]
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { extname, join, normalize, resolve } from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)=(.*)$/.exec(a);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ''), 'true'];
  }),
);
const port = +(args.port || 4173);
const base = args.base || '/opus55-bnw/';
const root = resolve(args.dir || 'dist');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};
const COMPRESS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.xml']);

async function fileFor(urlPath) {
  let p = decodeURIComponent(urlPath.split('?')[0]);
  if (!p.startsWith(base)) return null;
  p = p.slice(base.length);
  const full = normalize(join(root, p));
  if (!full.startsWith(root)) return null;
  try {
    const s = await stat(full);
    if (s.isDirectory()) {
      if (!urlPath.split('?')[0].endsWith('/')) return { redirect: urlPath.split('?')[0] + '/' };
      return { path: join(full, 'index.html') };
    }
    return { path: full };
  } catch {
    return null;
  }
}

createServer(async (req, res) => {
  const f = await fileFor(req.url || '/');
  if (f && f.redirect) {
    res.writeHead(301, { Location: f.redirect });
    res.end();
    return;
  }
  let status = 200;
  let path = f && f.path;
  let body;
  try {
    body = await readFile(path);
  } catch {
    status = 404;
    path = join(root, '404.html');
    try {
      body = await readFile(path);
    } catch {
      body = Buffer.from('Not found');
      path = 'x.txt';
    }
  }
  const ext = extname(path).toLowerCase();
  const headers = {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'max-age=600',
    'Access-Control-Allow-Origin': '*',
  };
  if (COMPRESS.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    body = gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}).listen(port, '127.0.0.1', () => console.log(`serving ${root} at http://127.0.0.1:${port}${base}`));
