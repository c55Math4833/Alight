// Turns what the user typed into the address bar into a URL to load.
// Anything that does not look like a URL becomes a search query.

export const SEARCH_ENGINES = {
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  google: 'https://www.google.com/search?q=%s',
  bing: 'https://www.bing.com/search?q=%s',
};

const HOST_RE = /^(localhost|\[[0-9a-f:]+\]|(\d{1,3}\.){3}\d{1,3}|([\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})(:\d{1,5})?$/iu;

export function toUrl(input, searchTemplate = SEARCH_ENGINES.duckduckgo) {
  const text = input.trim();
  if (!text) return null;

  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]+:\d/.test(text)) {
    try {
      const url = new URL(text);
      if (['http:', 'https:'].includes(url.protocol)) return url.href;
    } catch {
      // fall through to search
    }
    return searchUrl(text, searchTemplate);
  }

  if (!/\s/.test(text)) {
    const host = text.split(/[/?#]/)[0];
    if (HOST_RE.test(host)) {
      try {
        return new URL(`https://${text}`).href;
      } catch {
        // fall through to search
      }
    }
  }
  return searchUrl(text, searchTemplate);
}

function searchUrl(query, template) {
  return template.replace('%s', encodeURIComponent(query));
}
