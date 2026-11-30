import { matchSources, queryVariants, wsaConfidence } from './title-search-match.js';

export const LIMIT = 50;
export const MAX_TITLE_LENGTH = 300;
export const PROVIDERS = { wsa: '元宝搜索', tavily: 'Tavily' };
const UNAVAILABLE = new Set(['auth', 'quota', 'input']);
const sleep = delay => new Promise(resolve => setTimeout(resolve, delay));

export function parseTitles(text) {
  return [...new Set(text.split(/\r\n|\r|\n/).map(title => title.trim()).filter(Boolean))];
}

async function searchProvider(provider, query, credentials) {
  try {
    const response = await fetch('/api/title-search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, query, credentials })
    });
    const data = await response.json();
    if (response.ok && Array.isArray(data.results)) return { results: data.results };
    return { error: ['auth', 'quota', 'rate_limit', 'input', 'timeout'].includes(data.error) ? data.error : 'upstream' };
  } catch {
    return { error: 'upstream' };
  }
}

export async function runSearch(titles, credentials, onProgress, search = searchProvider, wait = sleep) {
  const unavailable = new Map();
  const report = [];
  let completed = 0;
  async function query(provider, title) {
    let response;
    for (const delay of [0, 1500, 3000]) {
      if (delay) await wait(delay);
      if (unavailable.has(provider)) return { error: unavailable.get(provider) };
      response = await search(provider, title, credentials[provider]);
      if (UNAVAILABLE.has(response.error)) unavailable.set(provider, response.error);
      if (!response.error || UNAVAILABLE.has(response.error)) break;
    }
    return response;
  }
  for (let offset = 0; offset < titles.length; offset += 4) {
    const batch = await Promise.all(titles.slice(offset, offset + 4).map(async title => {
      const warnings = {};
      const first = await query('wsa', title);
      const wsa = first.results || [];
      if (first.error) warnings.wsa = first.error;
      else if (wsaConfidence(title, wsa) < 0.6) {
        for (const variant of queryVariants(title)) {
          const extra = await query('wsa', variant);
          if (extra.error) {
            warnings.wsa = extra.error;
            if (UNAVAILABLE.has(extra.error)) break;
          } else wsa.push(...extra.results);
        }
      }
      const second = await query('tavily', title);
      if (second.error) warnings.tavily = second.error;
      const result = { title, sources: matchSources(title, wsa, second.results || []), warnings };
      onProgress(++completed);
      return result;
    }));
    report.push(...batch);
  }
  return report;
}
