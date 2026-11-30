import { createHash, createHmac } from 'node:crypto';

const WSA_HOST = 'wsa.tencentcloudapi.com';
const CONTENT_TYPE = 'application/json; charset=utf-8';
const RATE_LIMIT = /^RequestLimitExceeded(?:\.|$)|throttl|rate.?limit|too.?many.?requests/i;
const QUOTA = /^LimitExceeded(?:\.|$)|quota|balance|arrears|resourceinsufficient|resourcesoldout/i;
const AUTH = /auth|signature|credential|secret|unauthorized|permission/i;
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
  const { provider, query, credentials } = request.body || {};
  if (!input(query, 300) || !query.trim() ||
      !(provider === 'wsa' ? key(credentials?.secretId) && key(credentials?.secretKey) :
        provider === 'tavily' && key(credentials?.apiKey))) return fail(400, 'input');

  const wsa = provider === 'wsa';
  const options = wsa ? wsaRequest(query, credentials) : {
    headers: { 'Content-Type': CONTENT_TYPE, Authorization: 'Bearer ' + credentials.apiKey },
    body: JSON.stringify({ query, max_results: 10, search_depth: 'basic' })
  };
  try {
    const upstream = await fetch(wsa ? 'https://' + WSA_HOST + '/' : 'https://api.tavily.com/search', {
      ...options, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000)
    });
    const failProvider = error => fail(error === 'auth' ? 401 : ['quota', 'rate_limit'].includes(error) ? 429 : 502, error);
    if (!upstream.ok) return failProvider(classify(upstream.status));
    const payload = await upstream.json();
    const wsaError = payload?.Response?.Error;
    if (wsa && wsaError) return failProvider(classify(200, wsaError.Code));
    const rows = wsa ? payload?.Response?.Pages : payload?.results;
    if (!Array.isArray(rows)) return failProvider('upstream');
    const results = rows.slice(0, wsa ? 50 : 10).map(row => {
      if (wsa && typeof row === 'string') {
        try { row = JSON.parse(row); } catch { return null; }
      }
      return candidate(row, provider);
    }).filter(Boolean);
    return response.status(200).json({ results });
  } catch (error) {
    return fail(502, error.name === 'TimeoutError' ? 'timeout' : 'upstream');
  }
}
