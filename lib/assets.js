/**
 * Versioned static assets: every page's own scripts and stylesheets are served once and then kept by the browser.
 *
 * There is no build step, so this is done at startup: every page, script and stylesheet under public/ is read once and
 * hashed into one build id. Pages are sent with their local .js/.css references (src/href, and the import specifiers of
 * any inline module) stamped `?v=<build>`; a stamped script is sent with its own relative imports stamped the same way.
 * A stamped URL never changes content within a build, so it is cached as immutable for a year — a page load is then the
 * page itself plus its API calls, with no revalidation round trip per asset. A deploy changes the build id, so the next
 * page load asks for new URLs.
 *
 * Unstamped URLs (an old tab, a bookmark to /orders.js) are served exactly as before, revalidated on every use.
 * A stamped URL from another build (a tab opened before a deploy) gets the current file, revalidated, never cached.
 * Pages themselves are always revalidated: they carry the build id.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const IMMUTABLE = 'private, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';

export function createAssets(publicDir) {
  const files = new Map();   // '/ui/nav.js' → source text
  (function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (TYPES[path.extname(ent.name)]) files.set(`/${path.relative(publicDir, abs).split(path.sep).join('/')}`, readFileSync(abs, 'utf8'));
    }
  }(publicDir));

  const hash = createHash('sha256');
  for (const rel of [...files.keys()].sort()) hash.update(rel).update('\0').update(files.get(rel)).update('\0');
  const build = hash.digest('hex').slice(0, 12);

  const stampable = (rel) => /\.(js|css)$/.test(rel) && files.has(rel);
  const stamp = (rel) => `${rel}?v=${build}`;

  /** `from './x.js'`, `import './x.js'`, `import('./x.js')` → the same specifier stamped, when it names one of our files. */
  const stampImports = (text, fromRel) => text.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])((?:\.{1,2})?\/[^'"?#\s]+\.js)\2/g,
    (m, pre, q, spec) => (stampable(path.posix.resolve(path.posix.dirname(fromRel), spec)) ? `${pre}${q}${spec}?v=${build}${q}` : m));

  /** The local modules `text` imports statically (dynamic import() is left to load when it runs). */
  const importsOf = (text, fromRel) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s+)(['"])((?:\.{1,2})?\/[^'"?#\s]+\.js)\1/g)]
    .map((m) => path.posix.resolve(path.posix.dirname(fromRel), m[2])).filter(stampable);
  /** Every module a page's module scripts load, however deep: preloaded together instead of one level at a time. */
  function moduleGraph(roots) {
    const seen = new Set();
    const visit = (rel) => { if (seen.has(rel)) return; seen.add(rel); for (const dep of importsOf(files.get(rel), rel)) visit(dep); };
    roots.forEach(visit);
    return [...seen];
  }

  const pages = new Map();     // '/orders.html' → stamped HTML
  const scripts = new Map();   // '/ui/nav.js' → script with stamped imports
  for (const [rel, text] of files) {
    if (rel.endsWith('.html')) {
      const roots = [
        ...[...text.matchAll(/<script\b[^>]*type="module"[^>]*\bsrc="(\/[^"?#]+\.js)"/g)].map((m) => m[1]).filter(stampable),
        ...[...text.matchAll(/<script\b[^>]*type="module"[^>]*>([\s\S]*?)<\/script>/g)].flatMap((m) => importsOf(m[1], rel)),
      ];
      const preloaded = new Set([...text.matchAll(/rel="modulepreload"\s+href="([^"]+)"/g)].map((m) => m[1]));
      const extra = moduleGraph(roots).filter((p) => !preloaded.has(p))
        .map((p) => `  <link rel="modulepreload" href="${p}" />\n`).join('');
      let html = extra ? text.replace(/<\/head>/i, `${extra}</head>`) : text;
      html = html.replace(/\b(src|href)="(\/[^"?#]+\.(?:js|css))"/g, (m, attr, p) => (stampable(p) ? `${attr}="${stamp(p)}"` : m));
      html = stampImports(html, rel);
      html = html.replace(/<head>/i, `<head>\n  <meta name="briyo-build" content="${build}" />`);
      pages.set(rel, html);
    } else if (rel.endsWith('.js')) scripts.set(rel, stampImports(text, rel));
  }

  const etagOf = (rel) => `"${build}-${createHash('sha1').update(rel).digest('hex').slice(0, 8)}"`;
  function send(req, res, rel, body, cacheControl) {
    const etag = etagOf(rel);
    res.set({ 'Content-Type': TYPES[path.extname(rel)], 'Cache-Control': cacheControl, ETag: etag });
    if (req.fresh || req.headers['if-none-match'] === etag) return res.status(304).end();
    return res.send(body);
  }

  /** Sends public/<name> (a page) with its assets stamped. */
  function sendPage(req, res, name) {
    const rel = `/${name}`;
    if (!pages.has(rel)) return res.status(404).type('text').send('Not found');
    return send(req, res, rel, pages.get(rel), REVALIDATE);
  }

  /**
   * GET/HEAD of a stamped script or stylesheet, and (unless `pages: false`) a page asked for directly: /x.html, or /
   * for index.html. `only` limits it to those paths (the sign-in page's assets, served before sign-in). Everything
   * else falls through to the next handler (express.static), unchanged.
   */
  function middleware({ only = null, pages: servePages = true } = {}) {
    const allowed = only && new Set(only);
    return (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const rel = req.path === '/' ? '/index.html' : req.path;
      if (allowed && !allowed.has(rel)) return next();
      if (servePages && pages.has(rel)) return send(req, res, rel, pages.get(rel), REVALIDATE);
      if (!stampable(rel) || req.query.v === undefined) return next();
      const body = scripts.get(rel) ?? files.get(rel);
      return send(req, res, rel, body, req.query.v === build ? IMMUTABLE : REVALIDATE);
    };
  }

  return { build, sendPage, middleware };
}
