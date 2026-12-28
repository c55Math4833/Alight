// Routes every resource a mirrored page loads (images, stylesheets, fonts, media)
// through alight's /proxy, so the client only ever talks to alight. Shared by the client
// (rewriting rrweb events) and the server (rewriting proxied CSS).
//
// rrweb already makes URLs absolute when it serializes the page, so this only wraps
// absolute http(s) URLs and leaves data:, blob: and relative ones alone.

const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const CSS_IMPORT_RE = /@import\s+(['"])([^'"]+)\1/gi;

export function isHttp(url) {
  return /^https?:\/\//i.test(String(url).trim());
}

// Makes a URL from the page absolute, or returns null if it is not a fetchable http(s)
// resource. rrweb absolutizes most URLs, but not protocol-relative ones in every attribute
// (video poster) nor anything arriving through later mutations and CSS rule insertions;
// left alone, those would resolve against alight's own origin or go straight to the site.
export function absolutize(url, base = null) {
  const u = String(url).trim();
  if (isHttp(u)) return u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('#') || !u) return null;
  try {
    // Without a base only protocol-relative URLs can be resolved (the page is https or the
    // site would not be worth proxying; plain http sites fail the fetch and show broken).
    const abs = new URL(u, base ?? 'https://x.invalid/').href;
    return isHttp(abs) && (base || u.startsWith('//')) ? abs : null;
  } catch {
    return null;
  }
}

// url(#a) in CSS and #a in attributes refer to the page itself (SVG paint servers, masks).
// rrweb has made them absolute, against the page's URL at that moment, which can differ from
// the snapshot's after a client-side navigation. Fetching a page as an image just fails, so
// a fragment on anything that is not a file (no extension in the last path segment) is left
// alone. External sprites (icons.svg#home) keep going through the proxy.
function pointsIntoPage(abs, base) {
  if (!abs.includes('#')) return false;
  const [path, fragment] = abs.split('#');
  if (!fragment) return false;
  if (base && path === String(base).split('#')[0]) return true;
  return !/\.\w{1,6}(\?.*)?$/.test(path);
}

// kind: 'image' (may be resized / replaced by a placeholder), 'media' (streamed with
// Range support), or 'asset' (CSS, fonts, anything else: passed through).
export function proxyUrl(url, kind = 'asset', opts = {}) {
  const abs = absolutize(url, opts.base);
  if (!abs || pointsIntoPage(abs, opts.base)) return url;
  const q = new URLSearchParams({ u: abs });
  if (kind === 'media') q.set('m', '1');
  if (kind !== 'media') {
    // Assets carry them too: a stylesheet's own images (backgrounds) follow the same rules.
    if (opts.width) q.set('w', String(Math.round(opts.width)));
    // ds=1: big images become placeholders; ds=all: every image does.
    if (opts.blockAll) q.set('ds', 'all');
    else if (opts.dataSaver) q.set('ds', '1');
  }
  if (opts.tab != null) q.set('tab', String(opts.tab));
  return `/proxy?${q}`;
}

// The original URL behind a /proxy URL, or null.
export function unproxy(url) {
  try {
    const u = new URL(url, 'http://x');
    return u.pathname === '/proxy' ? u.searchParams.get('u') : null;
  } catch {
    return null;
  }
}

// `base` resolves relative URLs (used by the server for upstream CSS files).
export function rewriteCss(css, opts = {}, base = opts.base ?? null) {
  const abs = (u) => absolutize(u, base) ?? u;
  return String(css)
    .replace(CSS_URL_RE, (m, quote, u) => {
      const target = abs(u.trim());
      return isHttp(target) && !pointsIntoPage(target, base) ? `url("${proxyUrl(target, 'asset', { tab: opts.tab, width: opts.width, dataSaver: opts.dataSaver, blockAll: opts.blockAll })}")` : m;
    })
    .replace(CSS_IMPORT_RE, (m, quote, u) => {
      const target = abs(u.trim());
      return isHttp(target) ? `@import "${proxyUrl(target, 'asset', { tab: opts.tab, width: opts.width, dataSaver: opts.dataSaver, blockAll: opts.blockAll })}"` : m;
    });
}

export function rewriteSrcset(srcset, opts = {}) {
  return String(srcset)
    .split(/,(?=\s*\S+\s*(?:\d+[wx])?\s*(?:,|$))/)
    .map((part) => {
      const m = part.trim().match(/^(\S+)(\s+.+)?$/);
      if (!m) return part;
      return `${proxyUrl(m[1], 'image', opts)}${m[2] ?? ''}`;
    })
    .join(', ');
}

const MEDIA_TAGS = new Set(['video', 'audio', 'source', 'track']);

// Rewrites one attribute. `tag` may be unknown (attribute mutations do not carry it).
export function rewriteAttr(tag, name, value, opts = {}) {
  if (typeof value !== 'string' || !value) return value;
  const t = (tag ?? '').toLowerCase();
  switch (name) {
    case 'src':
      if (t === 'iframe' || t === 'script') return value;
      return proxyUrl(value, MEDIA_TAGS.has(t) && t !== 'source' ? 'media' : t === 'source' && opts.mediaParent ? 'media' : 'image', opts);
    case 'srcset':
      return rewriteSrcset(value, opts);
    case 'poster':
      return proxyUrl(value, 'image', opts);
    case 'href':
    case 'xlink:href':
      // Only resources: <link> (icons, preloads; stylesheets are usually inlined by rrweb)
      // and SVG <image>. Links in <a> keep pointing at the real site.
      if (t === 'link') return opts.linkIsResource ? proxyUrl(value, 'asset', opts) : value;
      // <use> mostly points at a fragment of the page itself (#icon), which is not a fetch.
      if (t === 'image' || t === 'feimage') return proxyUrl(value, 'image', opts);
      return value;
    case 'style':
    case '_cssText':
      return rewriteCss(value, opts);
    case 'data':
      if (t === 'object') return proxyUrl(value, 'asset', opts);
      return value;
    case 'background':
      return proxyUrl(value, 'image', opts);
    default:
      return value;
  }
}

// <link> elements that load a resource, as opposed to canonical/alternate/prefetch links to
// other documents (proxying those would just be refused).
function isResourceLink(attrs) {
  const rel = String(attrs.rel ?? '').toLowerCase();
  if (/\b(stylesheet|icon)\b/.test(rel)) return true;
  return /\bpreload\b/.test(rel) && /^(style|font|image)$/i.test(String(attrs.as ?? ''));
}

// --- rrweb events ---------------------------------------------------------

function rewriteSerialized(node, opts, parentTag = null) {
  if (!node) return;
  if (node.type === 2 && node.attributes) {
    const tag = node.tagName;
    const childOpts = MEDIA_TAGS.has(tag) ? { ...opts, mediaParent: true } : opts;
    const attrOpts = tag === 'source' ? (parentTag && MEDIA_TAGS.has(parentTag) ? { ...opts, mediaParent: true } : opts)
      : tag === 'link' ? { ...opts, linkIsResource: isResourceLink(node.attributes) }
      : opts;
    for (const [name, value] of Object.entries(node.attributes)) {
      node.attributes[name] = rewriteAttr(tag, name, value, attrOpts);
    }
    for (const child of node.childNodes ?? []) rewriteSerialized(child, childOpts, tag);
    return;
  }
  if (node.type === 3 && node.isStyle && typeof node.textContent === 'string') {
    node.textContent = rewriteCss(node.textContent, opts);
  }
  for (const child of node.childNodes ?? []) rewriteSerialized(child, opts, parentTag);
}

function rewriteRule(rule, opts) {
  return typeof rule === 'string' ? rewriteCss(rule, opts) : rule;
}

// Rewrites a list of rrweb events in place and returns it.
export function rewriteEvents(events, opts = {}) {
  for (const e of events) {
    if (e.type === 2) rewriteSerialized(e.data?.node, opts);
    if (e.type !== 3 || !e.data) continue;
    const d = e.data;
    switch (d.source) {
      case 0: // Mutation
        for (const add of d.adds ?? []) rewriteSerialized(add.node, opts);
        for (const attr of d.attributes ?? []) {
          for (const [name, value] of Object.entries(attr.attributes ?? {})) {
            if (name === 'style' && value && typeof value === 'object') {
              // Style diffs: { prop: value | [value, priority] | false }
              for (const [prop, v] of Object.entries(value)) {
                if (typeof v === 'string') value[prop] = rewriteCss(v, opts);
                else if (Array.isArray(v) && typeof v[0] === 'string') v[0] = rewriteCss(v[0], opts);
              }
            } else {
              attr.attributes[name] = rewriteAttr(null, name, value, opts);
            }
          }
        }
        break;
      case 8: // StyleSheetRule
        for (const add of d.adds ?? []) add.rule = rewriteRule(add.rule, opts);
        break;
      case 13: // StyleDeclaration
        if (d.set && typeof d.set.value === 'string') d.set.value = rewriteCss(d.set.value, opts);
        break;
      case 15: // AdoptedStyleSheet
        for (const style of d.styles ?? []) {
          for (const r of style.rules ?? []) r.rule = rewriteRule(r.rule, opts);
        }
        break;
    }
  }
  return events;
}
