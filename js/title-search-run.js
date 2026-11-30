import { matchSources, queryVariants, wsaConfidence } from './title-search-match.js';
import { BATCH_SIZE, UNAVAILABLE } from './title-search-input.js';

const sleep = delay => new Promise(resolve => setTimeout(resolve, delay));

export async function runSearch(titles, credentials, onProgress, search, wait = sleep) {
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
  async function queryWsa(title) {
    const first = await query('wsa', title);
    const results = first.results || [];
    let error = first.error;
    if (!error && wsaConfidence(title, results) < 0.6) {
      for (const variant of queryVariants(title)) {
        const extra = await query('wsa', variant);
        if (extra.error) {
          error = extra.error;
          if (UNAVAILABLE.has(error)) break;
        } else results.push(...extra.results);
      }
    }
    return { results, error };
  }
  for (let offset = 0; offset < titles.length; offset += BATCH_SIZE) {
    const batch = await Promise.all(titles.slice(offset, offset + BATCH_SIZE).map(async title => {
      const [first, second] = await Promise.all([queryWsa(title), query('tavily', title)]);
      const warnings = {};
      if (first.error) warnings.wsa = first.error;
      if (second.error) warnings.tavily = second.error;
      const result = { title, sources: matchSources(title, first.results, second.results || []), warnings };
      onProgress(++completed);
      return result;
    }));
    report.push(...batch);
  }
  return report;
}
