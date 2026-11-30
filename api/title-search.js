import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { redisCommand } from '../lib/redis-rest.js';
import { BATCH_SIZE, MAX_TITLE_LENGTH, UNAVAILABLE } from '../js/title-search-input.js';
import { runSearch } from '../js/title-search-run.js';

const WSA_HOST = 'wsa.tencentcloudapi.com';
const CONTENT_TYPE = 'application/json; charset=utf-8';
const RATE_LIMIT = /^RequestLimitExceeded(?:\.|$)|throttl|rate.?limit|too.?many.?requests/i;
const QUOTA = /^LimitExceeded(?:\.|$)|quota|balance|arrears|resourceinsufficient|resourcesoldout/i;
const AUTH = /auth|signature|credential|secret|unauthorized|permission/i;
const CONNECTION_QUERY = '天气';
const CHECK_LIMIT = `local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= 10 then return 1 end
if redis.call('INCR', KEYS[1]) == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return 0`;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
const input = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const key = value => input(value, 256) && /^[\w-]+$/.test(value);

function wsaRequest(query, { secretId, secretKey }, now = Date.now()) {
  const body = JSON.stringify({ Query: query, Mode: 0 });
  const timestamp = Math.floor(now / 1000);
  const date = new Date(now).toISOString().slice(0, 10);
  const scope = date + '/wsa/tc3_request';
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalHeaders = 'content-type:' + CONTENT_TYPE + '\nhost:' + WSA_HOST + '\nx-tc-action:searchpro\n';
  const canonical = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256(body)].join('\n');
  const toSign = ['TC3-HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac('TC3' + secretKey, date), 'wsa'), 'tc3_request');
  const signature = hmac(signingKey, toSign).toString('hex');
  return {
    body,
    headers: {
      'Content-Type': CONTENT_TYPE,
      'X-TC-Action': 'SearchPro',
      'X-TC-Version': '2025-05-08',
      'X-TC-Timestamp': String(timestamp),
      Authorization: 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature
    }
  };
}

function classify(status, code = '') {
  if (status === 429 || RATE_LIMIT.test(code)) return 'rate_limit';
  if (status === 432 || status === 433 || QUOTA.test(code)) return 'quota';
  if (status === 401 || status === 403 || AUTH.test(code)) return 'auth';
  return 'upstream';
}

function candidate(row, provider) {
  if (!input(row?.url, 4096) || !input(row.title, 2000)) return null;
  const passage = provider === 'wsa' ? row.passage ?? row.content : row.content;
  return {
    url: row.url,
    title: row.title.slice(0, 400),
    snippet: typeof passage === 'string' ? passage.slice(0, provider === 'wsa' ? 1000 : 200) : '',
    site: provider === 'wsa' && typeof row.site === 'string' ? row.site.slice(0, 100) : '',
    score: Number.isFinite(row.score) ? Math.max(0, Math.min(1, row.score)) : 0
  };
}

export async function searchProvider(provider, query, credentials, deadline, maxResults = 10) {
  const wsa = provider === 'wsa';
  const options = wsa ? wsaRequest(query, credentials) : {
    headers: { 'Content-Type': CONTENT_TYPE, Authorization: 'Bearer ' + credentials.apiKey },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: 'basic' })
  };
  try {
    const timeout = AbortSignal.timeout(8000);
    const upstream = await fetch(wsa ? 'https://' + WSA_HOST + '/' : 'https://api.tavily.com/search', {
      ...options, method: 'POST', redirect: 'error', signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout
    });
    if (!upstream.ok) return { error: classify(upstream.status) };
    const payload = await upstream.json();
    const wsaError = payload?.Response?.Error;
    if (wsa && wsaError) return { error: classify(200, wsaError.Code) };
    const rows = wsa ? payload?.Response?.Pages : payload?.results;
    if (!Array.isArray(rows)) return { error: 'upstream' };
    const results = rows.slice(0, wsa ? 50 : 10).map(row => {
      if (wsa && typeof row === 'string') {
        try { row = JSON.parse(row); } catch { return null; }
      }
      return candidate(row, provider);
    }).filter(Boolean);
    return { results };
  } catch (error) {
    return { error: error.name === 'TimeoutError' ? 'timeout' : 'upstream' };
  }
}

async function connectionLimited(headers) {
  const forwarded = headers['x-forwarded-for']?.split(',')[0].trim() || '';
  const ip = isIP(forwarded) ? forwarded : 'unknown';
  try {
    return await redisCommand(['EVAL', CHECK_LIMIT, '1', 'title-search:connection:' + sha256(ip)]) === 1;
  } catch {
    return false;
  }
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const fail = (status, error) => response.status(status).json({ error });
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return fail(405, 'method');
  }
  const { host, origin, 'x-forwarded-proto': protocol = 'https', 'content-type': type = '' } = request.headers;
  if (origin !== protocol + '://' + host) return fail(403, 'origin');
  if (!/^application\/json(?:\s*;|$)/i.test(type)) return fail(415, 'input');
  const { action, provider, titles, credentials, unavailable } = request.body || {};
  if (action === 'test') {
    if ((provider !== 'y' && provider !== 't') || !key(credentials?.key) ||
        (provider === 'y' && !key(credentials?.id))) return fail(400, 'input');
    if (await connectionLimited(request.headers)) return fail(429, 'test_limited');
    const y = provider === 'y';
    const { error } = await searchProvider(y ? 'wsa' : 'tavily', CONNECTION_QUERY,
      y ? { secretId: credentials.id, secretKey: credentials.key } : { apiKey: credentials.key }, undefined, 1);
    return error ? fail(502, error) : response.status(200).json({ ok: true });
  }
  if (action !== 'search' || !Array.isArray(titles) || !titles.length || titles.length > BATCH_SIZE ||
      !titles.every(title => input(title, MAX_TITLE_LENGTH) && title.trim() && !/[\r\n]/.test(title)) ||
      !key(credentials?.y?.id) || !key(credentials?.y?.key) || !key(credentials?.t?.key)) return fail(400, 'input');
  const queries = [...new Set(titles.map(title => title.trim()))];

  const auth = { wsa: { secretId: credentials.y.id, secretKey: credentials.y.key }, tavily: { apiKey: credentials.t.key } };
  const skipped = { wsa: unavailable?.y, tavily: unavailable?.t };
  const deadline = AbortSignal.timeout(45000);
  const report = await runSearch(queries, auth, () => {}, (provider, title, secrets) => {
    if (UNAVAILABLE.has(skipped[provider])) return { error: skipped[provider] };
    return deadline.aborted ? { error: 'timeout' } : searchProvider(provider, title, secrets, deadline);
  },
    wait => delay(wait, null, { signal: deadline }).catch(() => {}));
  const results = report.map(({ title, sources, warnings }) => ({
    title, sources: sources.map(({ title, url, site }) => ({ title, url, site })),
    warnings: { ...(warnings.wsa && { y: warnings.wsa }), ...(warnings.tavily && { t: warnings.tavily }) }
  }));
  return response.status(200).json({ results });
}
