#!/usr/bin/env node
// site-check: checks a built static site directory for broken internal links,
// missing meta tags, a broken agent layer (llms.txt, Markdown twins) and sitemap
// entries that do not point at real pages. Zero dependencies, Node 20+.
//
//   node scripts/site-check.mjs [--config site-check.config.json] [--dir <dir>]
//
// Exit code: 0 = no failures (warnings allowed), 1 = at least one failure,
// 2 = bad usage or config.
//
// Config (site-check.config.json in the repo root; paths relative to it):
//   site            required  canonical origin, e.g. "https://example.com"
//   dir             required  build output: "dist", "_site", "dist/client"
//   altOrigins      []        more origins counted as internal (e.g. the www host)
//   extraRoutes     []        path prefixes served at runtime (Functions, Workers), e.g. "/api/"
//   ignorePages     []        globs of page URLs to skip ("*" = one segment, "**" = any depth)
//   ignoreLinks     []        link targets never flagged: path prefixes or "/regex/"
//   ignoreMd        []        globs of .md files that are standalone documents, not page twins
//   twins           "none"    Markdown twin layout: "sibling" (/x/ -> /x.md) or "index" (/x/ -> /x/index.md)
//   requireTwins    false     true = a page without a twin fails instead of warning
//   requireLlmsTxt  false     true = a missing llms.txt fails
//
// Rules (fail unless marked warn): meta/title, meta/description, meta/canonical,
// links/internal, agent/alternate, agent/llms, agent/twin-orphan, agent/twin-missing (warn),
// sitemap/url, sitemap/noindex (warn), redirects/target. Keys starting with "_" are comments.

import { existsSync, readFileSync, readdirSync, appendFileSync } from 'node:fs';
import { join, resolve, dirname, relative, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

const started = performance.now();

// --- CLI and config ------------------------------------------------------------------

function usage(message) {
  if (message) console.error(`site-check: ${message}`);
  console.error('usage: node scripts/site-check.mjs [--config site-check.config.json] [--dir <dir>]');
  process.exit(2);
}

const args = process.argv.slice(2);
let configPath;
let dirArg;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--config') configPath = args[++i];
  else if (arg.startsWith('--config=')) configPath = arg.slice(9);
  else if (arg === '--dir') dirArg = args[++i];
  else if (arg.startsWith('--dir=')) dirArg = arg.slice(6);
  else if (arg === '-h' || arg === '--help') usage();
  else usage(`unknown argument ${arg}`);
}

const KNOWN_KEYS = new Set([
  'dir', 'site', 'altOrigins', 'extraRoutes', 'ignorePages', 'ignoreLinks',
  'twins', 'requireTwins', 'requireLlmsTxt', 'ignoreMd',
]);

let config = {};
let configDir = process.cwd();
const defaultConfig = 'site-check.config.json';
if (configPath || existsSync(defaultConfig)) {
  const path = resolve(configPath ?? defaultConfig);
  if (!existsSync(path)) usage(`config file not found: ${path}`);
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    usage(`config file ${path} is not valid JSON: ${error.message}`);
  }
  configDir = dirname(path);
}
for (const key of Object.keys(config)) {
  if (!KNOWN_KEYS.has(key) && !key.startsWith('_') && !key.startsWith('$')) {
    console.warn(`site-check: unknown config key "${key}" ignored`);
  }
}

// --dir is relative to the working directory; "dir" in the config is relative to the config file.
const DIR = dirArg ? resolve(dirArg) : config.dir ? resolve(configDir, config.dir) : null;
if (!DIR) usage('no build directory: set "dir" in the config or pass --dir');
if (!existsSync(DIR)) usage(`build directory not found: ${DIR}`);
if (!config.site) usage('"site" (the canonical origin, e.g. https://example.com) is required in the config');

let SITE;
try {
  SITE = new URL(config.site);
} catch {
  usage(`"site" is not a valid URL: ${config.site}`);
}
const ORIGINS = new Set([SITE.origin]);
for (const alt of config.altOrigins ?? []) {
  try {
    ORIGINS.add(new URL(alt).origin);
  } catch {
    usage(`altOrigins entry is not a valid URL: ${alt}`);
  }
}
const TWINS = config.twins ?? 'none';
if (!['none', 'sibling', 'index'].includes(TWINS)) usage(`"twins" must be none, sibling or index, not ${TWINS}`);
const REQUIRE_TWINS = Boolean(config.requireTwins);
const EXTRA_ROUTES = config.extraRoutes ?? [];

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}
const IGNORE_PAGES = (config.ignorePages ?? []).map(globToRegExp);
const IGNORE_MD = (config.ignoreMd ?? []).map(globToRegExp);
// ignoreLinks: a plain string is a path prefix (also tried against the raw link);
// "/.../" or "/.../flags" is a regular expression tested against the raw link and the path.
const IGNORE_LINKS = (config.ignoreLinks ?? []).map((entry) => {
  const m = /^\/(.+)\/([a-z]*)$/.exec(entry);
  if (m) {
    const re = new RegExp(m[1], m[2]);
    return (raw, path) => re.test(raw) || re.test(path);
  }
  return (raw, path) => path.startsWith(entry) || raw.startsWith(entry);
});

// --- Findings ------------------------------------------------------------------------

const RULES = {
  'meta/title': 'fail',
  'meta/description': 'fail',
  'meta/canonical': 'fail',
  'links/internal': 'fail',
  'agent/llms': 'fail',
  'agent/alternate': 'fail',
  'agent/twin-orphan': 'fail',
  'agent/twin-missing': REQUIRE_TWINS ? 'fail' : 'warn',
  'sitemap/url': 'fail',
  'sitemap/noindex': 'warn',
  'redirects/target': 'fail',
};
const findings = new Map(Object.keys(RULES).map((rule) => [rule, []]));
const seen = new Set();
// where: the page URL or file the problem sits in; file: path for annotations; target: what is wrong.
function report(rule, where, target, detail = '', file = '') {
  const key = `${rule}\0${where}\0${target}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.get(rule).push({ where, target, detail, file });
}

// --- Build inventory -----------------------------------------------------------------

const files = new Set(); // every file, relative to DIR, with "/" separators, no leading slash
const dirs = new Set(['']);
function walk(abs, rel) {
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      dirs.add(childRel);
      walk(join(abs, entry.name), childRel);
    } else if (entry.isFile() || entry.isSymbolicLink()) files.add(childRel);
  }
}
walk(DIR, '');

const read = (rel) => readFileSync(join(DIR, rel), 'utf8');
const fileUrl = (rel) => (rel === 'index.html' ? '/' : rel.endsWith('/index.html') ? `/${rel.slice(0, -10)}` : `/${rel.replace(/\.html$/, '')}`);

// --- HTML helpers --------------------------------------------------------------------

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(text) {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, ref) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return NAMED[ref.toLowerCase()] ?? all;
  });
}

// Removes comments and the bodies of <script>/<style> (keeping the opening tag, so
// script[src] is still seen) before any tag is parsed.
function stripNonMarkup(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi, '$1</script>')
    .replace(/(<style\b[^>]*>)[\s\S]*?<\/style\s*>/gi, '$1</style>');
}

const TAG_RE = /<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?|\s*\/(?!>))*)\s*\/?>/g;
const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
function parseAttrs(text) {
  const attrs = {};
  if (!text) return attrs;
  for (const m of text.matchAll(ATTR_RE)) {
    const name = m[1].toLowerCase();
    if (name in attrs) continue; // first one wins, as in browsers
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}
function* tags(html, wanted) {
  for (const m of html.matchAll(TAG_RE)) {
    const name = m[1].toLowerCase();
    if (wanted.has(name)) yield { name, attrs: parseAttrs(m[2]), index: m.index };
  }
}
const relTokens = (attrs) => (attrs.rel ?? '').toLowerCase().split(/\s+/).filter(Boolean);

// srcset per the HTML spec: a URL is a run of non-whitespace; a trailing comma ends it.
function srcsetUrls(value) {
  const out = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i++;
    if (i >= value.length) break;
    let j = i;
    while (j < value.length && !/\s/.test(value[j])) j++;
    let url = value.slice(i, j);
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
      i = j;
    } else {
      // skip descriptors up to the next comma
      while (j < value.length && value[j] !== ',') j++;
      i = j + 1;
    }
    if (url) out.push(url);
  }
  return out;
}

// --- Redirect rules ------------------------------------------------------------------

const redirects = [];
if (files.has('_redirects')) {
  const lines = read('_redirects').split(/\r?\n/);
  lines.forEach((line, n) => {
    const text = line.replace(/#.*$/, '').trim();
    if (!text) return;
    const [from, to, status = '302'] = text.split(/\s+/);
    if (!from || !to) return;
    let path = from;
    if (/^https?:\/\//i.test(from)) {
      try {
        const u = new URL(from);
        // A host-qualified rule (e.g. https://www.example.com/* -> apex) only fires for that
        // host. Links are resolved as if served on the canonical origin, so only rules for that
        // origin apply; rules for altOrigins or other hosts are skipped.
        if (u.origin !== SITE.origin) return;
        path = u.pathname;
      } catch {
        return;
      }
    }
    const names = [];
    const pattern = path
      .split(/(\*|:[A-Za-z_]\w*)/)
      .map((part) => {
        if (part === '*') {
          names.push('splat');
          return '(.*)';
        }
        if (/^:[A-Za-z_]\w*$/.test(part)) {
          names.push(part.slice(1));
          return '([^/]+)';
        }
        return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('');
    redirects.push({ re: new RegExp(`^${pattern}$`), names, from, to, status: Number(status), line: n + 1 });
  });
}
function matchRedirect(path) {
  for (const rule of redirects) {
    const m = rule.re.exec(path);
    if (!m) continue;
    let to = rule.to;
    rule.names.forEach((name, i) => {
      to = to.split(`:${name}`).join(m[i + 1]);
    });
    return { rule, to };
  }
  return null;
}

// --- Resolver ------------------------------------------------------------------------

// Pages: url -> { rel, stub, noindex }. Filled before any link is resolved.
const pages = new Map();
const htmlKind = (rel) => (pages.get(fileUrl(rel))?.rel === rel && pages.get(fileUrl(rel)).stub ? 'redirect' : 'page');

// Resolution kinds:
//   page      an HTML page at exactly this URL (the form Cloudflare serves with 200)
//   variant   an HTML page reached through another form of the URL (/a vs /a/, /a/index.html):
//             Cloudflare answers with a redirect to the canonical form
//   file      a non-HTML file
//   redirect  a _redirects rule or a meta-refresh stub
//   route     an extraRoutes prefix (functions, workers)
//   ignored   matched ignoreLinks
const cache = new Map();
function resolvePath(path, raw = path) {
  const key = `${path}\0${raw}`;
  if (cache.has(key)) return cache.get(key);
  const result = resolveUncached(path, raw);
  cache.set(key, result);
  return result;
}
function resolveUncached(path, raw) {
  if (IGNORE_LINKS.some((test) => test(raw, path))) return { kind: 'ignored' };
  const rel = path.replace(/^\/+/, '');
  // Every form Cloudflare Pages / Workers assets can serve: the exact file, dir/index.html,
  // path.html. Only the URL a file maps to (fileUrl) answers 200; other forms redirect.
  const candidates = rel === '' || rel.endsWith('/') ? [`${rel}index.html`] : [rel];
  const bare = rel.replace(/\/+$/, '');
  candidates.push(bare ? `${bare}/index.html` : 'index.html', `${bare}.html`);
  for (const candidate of candidates) {
    if (!candidate || !files.has(candidate)) continue;
    if (!candidate.endsWith('.html')) return { kind: 'file', rel: candidate };
    if (htmlKind(candidate) === 'redirect') return { kind: 'redirect', rel: candidate };
    return { kind: fileUrl(candidate) === path ? 'page' : 'variant', rel: candidate };
  }
  const redirect = matchRedirect(path);
  if (redirect) return { kind: redirect.rule.status === 200 ? 'rewrite' : 'redirect', to: redirect.to, rule: redirect.rule };
  if (EXTRA_ROUTES.some((prefix) => path.startsWith(prefix))) return { kind: 'route' };
  return null;
}

let internalRefs = 0;
const SKIP_SCHEME = /^(mailto|tel|sms|javascript|data|blob|about|file|ftp|geo|skype|whatsapp|callto):/i;
// Returns null for links that are not checked (external, mail, fragments...),
// otherwise { path, resolved } where resolved is null when nothing serves the path.
function checkUrl(raw, base) {
  const value = raw.trim();
  if (!value || value.startsWith('#') || SKIP_SCHEME.test(value)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:/i.test(value)) return null;
  let url;
  try {
    url = new URL(value, base);
  } catch {
    return { path: value, resolved: null, detail: 'malformed URL' };
  }
  if (!ORIGINS.has(url.origin)) return null;
  internalRefs++;
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    path = url.pathname;
  }
  return { path, resolved: resolvePath(path, value) };
}

// --- Pages ---------------------------------------------------------------------------

function load(rel) {
  const html = stripNonMarkup(read(rel));
  const headEnd = html.search(/<\/head\s*>|<body[\s>]/i);
  return { html, head: headEnd === -1 ? html : html.slice(0, headEnd) };
}

const htmlFiles = [...files].filter((rel) => rel.endsWith('.html')).sort();
let skippedStubs = 0;
let skipped404 = 0;
let skippedIgnored = 0;
const parsed = [];
for (const rel of htmlFiles) {
  const url = fileUrl(rel);
  const { head } = load(rel);
  let stub = false;
  let noindex = false;
  for (const { attrs } of tags(head, new Set(['meta']))) {
    if ((attrs['http-equiv'] ?? '').toLowerCase() === 'refresh') stub = true;
    const name = (attrs.name ?? '').toLowerCase();
    if ((name === 'robots' || name === 'googlebot') && /\bnoindex\b|\bnone\b/i.test(attrs.content ?? '')) noindex = true;
  }
  if (!pages.has(url)) pages.set(url, { rel, stub, noindex });
  const is404 = rel === '404.html' || rel === '404/index.html';
  if (stub) skippedStubs++;
  else if (is404) skipped404++;
  else if (IGNORE_PAGES.some((re) => re.test(url))) skippedIgnored++;
  else parsed.push({ rel, url, noindex }); // HTML is re-read in the link pass to keep memory flat
}

const LINK_RELS = new Set(['alternate', 'icon', 'shortcut', 'apple-touch-icon', 'apple-touch-icon-precomposed', 'mask-icon', 'stylesheet', 'preload', 'modulepreload', 'prefetch', 'manifest']);
const LINK_TAGS = new Set(['a', 'area', 'link', 'img', 'source', 'script', 'video', 'audio', 'iframe', 'track', 'base']);
const fileRef = (rel) => relative(process.cwd(), join(DIR, rel)).split(sep).join('/');

for (const page of parsed) {
  const { rel, url, noindex } = page;
  const { html, head } = load(rel);
  const file = fileRef(rel);
  let base = SITE.origin + encodeURI(url);

  // meta/title: exactly one non-empty <title> in <head>.
  const titles = [...head.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi)].map((m) => decodeEntities(m[1]).trim());
  if (titles.length === 0) report('meta/title', url, 'no <title> in <head>', '', file);
  else if (titles.length > 1) report('meta/title', url, `${titles.length} <title> elements in <head>`, '', file);
  else if (!titles[0]) report('meta/title', url, 'empty <title>', '', file);

  const headMeta = [...tags(head, new Set(['meta', 'link', 'base']))];
  if (!noindex) {
    const descriptions = headMeta.filter((t) => t.name === 'meta' && (t.attrs.name ?? '').toLowerCase() === 'description');
    if (!descriptions.length) report('meta/description', url, 'no <meta name="description">', '', file);
    else if (!descriptions.some((t) => (t.attrs.content ?? '').trim())) report('meta/description', url, 'empty description', '', file);
  }

  const baseTag = headMeta.find((t) => t.name === 'base' && t.attrs.href);
  if (baseTag) {
    try {
      base = new URL(baseTag.attrs.href, base).href;
    } catch {
      /* keep the page URL */
    }
  }

  // meta/canonical: one absolute canonical on our origin, pointing at a page that exists.
  const canonicals = [...tags(html, new Set(['link']))].filter((t) => relTokens(t.attrs).includes('canonical'));
  if (!noindex) {
    if (canonicals.length === 0) report('meta/canonical', url, 'no <link rel="canonical">', '', file);
    else if (canonicals.length > 1) report('meta/canonical', url, `${canonicals.length} canonical links`, '', file);
    else {
      const href = (canonicals[0].attrs.href ?? '').trim();
      let target;
      try {
        target = /^https?:\/\//i.test(href) ? new URL(href) : null;
      } catch {
        target = null;
      }
      if (!target) report('meta/canonical', url, href || '(empty)', 'not an absolute URL', file);
      else if (!ORIGINS.has(target.origin)) report('meta/canonical', url, href, `origin is not ${[...ORIGINS].join(' or ')}`, file);
      else {
        const result = checkUrl(href, base);
        const kind = result?.resolved?.kind;
        if (kind !== 'page' && kind !== 'ignored') {
          report('meta/canonical', url, href, describe(result?.resolved, result?.path), file);
        }
      }
    }
  }

  // links/internal and agent/alternate.
  for (const { name, attrs } of tags(html, LINK_TAGS)) {
    const urls = [];
    if (name === 'a' || name === 'area') {
      if (attrs.href !== undefined) urls.push(['href', attrs.href]);
    } else if (name === 'link') {
      const rels = relTokens(attrs);
      if (rels.includes('canonical')) continue; // meta/canonical
      if (!rels.some((r) => LINK_RELS.has(r))) continue;
      if (attrs.href !== undefined) urls.push(['href', attrs.href]);
      if (attrs.imagesrcset) srcsetUrls(attrs.imagesrcset).forEach((u) => urls.push(['imagesrcset', u]));
    } else if (name === 'base') {
      continue;
    } else {
      if (attrs.src !== undefined) urls.push(['src', attrs.src]);
      if (attrs.srcset) srcsetUrls(attrs.srcset).forEach((u) => urls.push(['srcset', u]));
      if (name === 'video' && attrs.poster) urls.push(['poster', attrs.poster]);
    }
    const isTwinLink = name === 'link' && relTokens(attrs).includes('alternate') && (attrs.type ?? '').toLowerCase() === 'text/markdown';
    for (const [attr, value] of urls) {
      const result = checkUrl(value, base);
      if (!result) continue;
      if (result.resolved && result.resolved.kind !== 'redirect') continue;
      if (result.resolved?.kind === 'redirect' && redirectWorks(result.resolved)) continue;
      report(isTwinLink ? 'agent/alternate' : 'links/internal', url, value.trim(), `${name}[${attr}] ${describe(result.resolved, result.path)}`, file);
    }
  }
}

// A redirect counts as a working link when its destination resolves (or is external).
function redirectWorks(resolved, depth = 0) {
  if (!resolved || resolved.kind !== 'redirect') return Boolean(resolved);
  if (!resolved.to) return true; // meta-refresh stub: the stub itself is served
  if (depth > 5) return false;
  if (/:\w|\*/.test(resolved.to)) return true; // unfilled placeholder: cannot verify
  const result = checkUrl(resolved.to, SITE.origin + '/');
  if (!result) return true; // external destination
  return redirectWorks(result.resolved, depth + 1);
}

function describe(resolved, path) {
  if (!resolved) return `-> nothing serves ${path ?? ''}`.trim();
  switch (resolved.kind) {
    case 'variant': return `-> page is served at ${fileUrl(resolved.rel)} (this form redirects)`;
    case 'redirect':
      if (!resolved.to) return '-> a meta-refresh redirect stub';
      return `-> redirects to ${resolved.to} (_redirects line ${resolved.rule.line})${redirectWorks(resolved) ? '' : ', which does not resolve'}`;
    case 'rewrite': return `-> a _redirects rewrite to ${resolved.to}, not a page`;
    case 'file': return '-> a file, not an HTML page';
    case 'route': return '-> a runtime route (extraRoutes), not a static page';
    default: return '';
  }
}

// --- redirects/target ----------------------------------------------------------------

for (const rule of redirects) {
  if (/:\w|\*/.test(rule.to)) continue; // destination built from the request: cannot verify statically
  const result = checkUrl(rule.to, SITE.origin + '/');
  if (!result) continue;
  if (result.resolved && (result.resolved.kind !== 'redirect' || redirectWorks(result.resolved))) continue;
  report('redirects/target', `_redirects line ${rule.line}`, `${rule.from} -> ${rule.to}`, describe(result.resolved, result.path), fileRef('_redirects'));
}

// --- Agent layer ---------------------------------------------------------------------

function textUrls(text) {
  const out = new Set();
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) out.add(m[1]);
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`()[\]{}|\\^]+/gi)) {
    out.add(m[0].replace(/[.,;:!?*_~]+$/, ''));
  }
  return [...out];
}

const llmsFiles = ['llms.txt', 'llms-full.txt'].filter((name) => files.has(name));
if (config.requireLlmsTxt && !files.has('llms.txt')) report('agent/llms', 'llms.txt', 'llms.txt is missing', 'requireLlmsTxt is on');
for (const name of llmsFiles) {
  for (const value of textUrls(read(name))) {
    if (!/^(https?:\/\/|\/)/i.test(value)) continue; // relative words in prose are not links
    const result = checkUrl(value, SITE.origin + '/');
    if (!result) continue;
    if (result.resolved && (result.resolved.kind !== 'redirect' || redirectWorks(result.resolved))) continue;
    report('agent/llms', name, value, describe(result.resolved, result.path), fileRef(name));
  }
}

// Twins: Markdown copies of pages. sibling: /x/ <-> /x.md, index: /x/ <-> /x/index.md; / <-> /index.md in both.
function twinOf(url) {
  if (url === '/') return 'index.md';
  if (url.endsWith('/')) return TWINS === 'index' ? `${url.slice(1)}index.md` : `${url.slice(1, -1)}.md`;
  return `${url.slice(1)}.md`;
}
function pageOfTwin(mdRel) {
  if (mdRel === 'index.md') return ['/'];
  if (TWINS === 'index') {
    if (mdRel.endsWith('/index.md')) return [`/${mdRel.slice(0, -8)}`];
    return [`/${mdRel.slice(0, -3)}`]; // flat page /x <-> x.md
  }
  const stem = `/${mdRel.slice(0, -3)}`;
  return [`${stem}/`, stem];
}
let twinCount = 0;
if (TWINS !== 'none') {
  for (const rel of [...files].filter((f) => f.endsWith('.md')).sort()) {
    if (IGNORE_MD.some((re) => re.test(`/${rel}`))) continue;
    twinCount++;
    const owners = pageOfTwin(rel);
    if (!owners.some((u) => pages.has(u) && !pages.get(u).stub)) {
      report('agent/twin-orphan', `/${rel}`, `no page at ${owners[0]}`, '', fileRef(rel));
    }
  }
  for (const page of parsed) {
    if (page.noindex) continue;
    const twin = twinOf(page.url);
    if (!files.has(twin)) report('agent/twin-missing', page.url, `/${twin}`, 'indexable page has no Markdown twin', fileRef(page.rel));
  }
}

// --- Sitemaps ------------------------------------------------------------------------

const sitemapFiles = [...files].filter((f) => /^sitemap([-_][^/]*)?\.xml$/i.test(f) || f === 'sitemap-index.xml').sort();
let sitemapUrls = 0;
for (const name of sitemapFiles) {
  const xml = read(name);
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/gi)].map((m) => ['loc', decodeEntities(m[1].trim())]);
  const links = [...xml.matchAll(/<xhtml:link\b[^>]*?\bhref\s*=\s*["']([^"']+)["']/gi)].map((m) => ['xhtml:link', decodeEntities(m[1].trim())]);
  for (const [where, value] of [...locs, ...links]) {
    sitemapUrls++;
    const result = checkUrl(value, SITE.origin + '/');
    if (!result) continue;
    const kind = result.resolved?.kind;
    if (isIndex) {
      if (kind !== 'file' && kind !== 'ignored') report('sitemap/url', name, value, `sitemap index entry ${describe(result.resolved, result.path)}`, fileRef(name));
      continue;
    }
    if (kind === 'ignored' || kind === 'file') continue; // a non-HTML file (PDF, .md) may be listed
    if (kind !== 'page') {
      report('sitemap/url', name, value, `${where} ${describe(result.resolved, result.path)}`, fileRef(name));
      continue;
    }
    if (where === 'loc' && pages.get(fileUrl(result.resolved.rel))?.noindex) {
      report('sitemap/noindex', name, value, 'the page is noindex', fileRef(name));
    }
  }
}

// --- Output --------------------------------------------------------------------------

const elapsed = Math.round(performance.now() - started);
const CAP = 200;
let failCount = 0;
let warnCount = 0;
const lines = [];
lines.push(`site-check: ${relative(process.cwd(), DIR) || '.'} (${SITE.origin}${ORIGINS.size > 1 ? ` + ${ORIGINS.size - 1} alt origin(s)` : ''})`);
lines.push(
  `  ${parsed.length} pages checked; skipped ${skippedStubs} redirect stub(s), ${skipped404} 404 page(s), ${skippedIgnored} ignored; ` +
    `${redirects.length} _redirects rule(s); ${llmsFiles.length ? llmsFiles.join(', ') : 'no llms.txt'}; ` +
    `${sitemapFiles.length} sitemap file(s), ${sitemapUrls} URL(s); ${internalRefs} internal reference(s) resolved; twins: ${TWINS}${TWINS !== 'none' ? ` (${twinCount} .md)` : ''}`,
);
for (const [rule, items] of findings) {
  if (!items.length) continue;
  const level = RULES[rule];
  if (level === 'fail') failCount += items.length;
  else warnCount += items.length;
  lines.push('');
  lines.push(`${level === 'fail' ? 'FAIL' : 'WARN'} ${rule} (${items.length})`);
  const byWhere = new Map();
  for (const item of items.slice(0, CAP)) {
    if (!byWhere.has(item.where)) byWhere.set(item.where, []);
    byWhere.get(item.where).push(item);
  }
  for (const [where, group] of byWhere) {
    lines.push(`  ${where}`);
    for (const item of group) lines.push(`    ${item.target}${item.detail ? `  ${item.detail}` : ''}`);
  }
  if (items.length > CAP) lines.push(`  +${items.length - CAP} more`);
}
lines.push('');
lines.push(`${failCount ? 'FAILED' : 'PASSED'}: ${failCount} failure(s), ${warnCount} warning(s) in ${elapsed} ms`);
console.log(lines.join('\n'));

if (process.env.GITHUB_ACTIONS) {
  const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
  const caps = { fail: 0, warn: 0 };
  for (const [rule, items] of findings) {
    const level = RULES[rule];
    for (const item of items) {
      if (caps[level]++ >= 50) break;
      const props = [item.file ? `file=${escProp(item.file)}` : '', `title=${escProp(rule)}`].filter(Boolean).join(',');
      console.log(`::${level === 'fail' ? 'error' : 'warning'} ${props}::${esc(`${item.where}: ${item.target}${item.detail ? ` ${item.detail}` : ''}`)}`);
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [];
    const cell = (s) =>
      String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    md.push(`### Site checks: ${failCount ? `failed (${failCount})` : 'passed'}`);
    md.push('');
    md.push(`${parsed.length} pages checked in ${elapsed} ms, ${failCount} failure(s), ${warnCount} warning(s).`);
    md.push('');
    md.push('| Rule | Level | Count |');
    md.push('| --- | --- | ---: |');
    for (const [rule, items] of findings) md.push(`| \`${rule}\` | ${RULES[rule]} | ${items.length} |`);
    for (const [rule, items] of findings) {
      if (!items.length) continue;
      md.push('');
      md.push(`<details><summary><code>${rule}</code> (${items.length})</summary>`);
      md.push('');
      md.push('| Where | Target | Detail |');
      md.push('| --- | --- | --- |');
      for (const item of items.slice(0, 50)) md.push(`| ${cell(item.where)} | ${cell(item.target)} | ${cell(item.detail)} |`);
      if (items.length > 50) md.push(`| +${items.length - 50} more | | |`);
      md.push('');
      md.push('</details>');
    }
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md.join('\n')}\n`);
  }
}

process.exit(failCount ? 1 : 0);
