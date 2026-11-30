import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import middleware, { toolboxGate } from '../middleware.js';

const origin = 'https://toolbox.example';
const env = { TOOLBOX_ACCESS_CODE: 'fixture-toolbox', TOOLBOX_COOKIE_SECRET: 'fixture-signing-key' };
const request = (path, options) => new Request(origin + path, options);
const gate = (path, options, config = env) => toolboxGate(request(path, options), config);
const pass = response => response.headers.get('x-middleware-next') === '1';
const unlock = (code, originHeader = origin, config = env, forwarded = '192.0.2.1') => gate('/toolbox-unlock', {
  method: 'POST', headers: { origin: originHeader, 'x-forwarded-for': forwarded }, body: new URLSearchParams({ code })
}, config);

const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url)));
assert.equal(vercel.proxy.entrypoint, 'middleware.js');
for (const path of ['/title-search', '/title-search.html', '/bxooo-privacy', '/bxooo-privacy.html',
  '/favicon.svg', '/favicon.png', '/workspace.css', '/title-search.css', '/fonts/AlloVariableFriendly.woff2',
  '/js/nav.js', '/js/playful.js', '/js/dependencies.js', '/js/title-search.js', '/js/title-search-input.js']) {
  assert.ok(pass(await gate(path, {}, {})), path + ' must be public even without owner config');
}
assert.ok(pass(await gate('/api/title-search', { method: 'POST' }, {})));
for (const path of ['/', '/index.html', '/site-nav.html', '/image-compress', '/404.html', '/unknown',
  '/api/parse-orc', '/api/proxy-image', '/title-search-not-public', '/title-search.css/not-public']) {
  const denied = await gate(path);
  assert.equal(denied.status, 401, path);
  assert.match(denied.headers.get('cache-control'), /no-store/);
  assert.doesNotMatch(await denied.text(), /fixture-toolbox|fixture-signing-key|image-compress|工具导航/);
}
const notConfigured = await gate('/', {}, {});
assert.equal(notConfigured.status, 503);
assert.match(await notConfigured.text(), /尚未正确配置/);
const started = performance.now();
assert.equal((await unlock('wrong')).status, 401);
assert.ok(performance.now() - started >= 490, 'Unconfigured Redis must delay a failed password check');
assert.equal((await unlock(env.TOOLBOX_ACCESS_CODE, 'https://foreign.example')).status, 403);
const success = await unlock(env.TOOLBOX_ACCESS_CODE);
assert.equal(success.status, 303);
assert.equal(success.headers.get('location'), '/');
const cookie = success.headers.get('set-cookie');
assert.match(cookie, /^__Host-luyu-toolbox=[\w.-]+; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
assert.doesNotMatch(cookie, /fixture-toolbox|fixture-signing-key/);
const session = cookie.split(';')[0];
const headers = { cookie: 'another=new; ' + session };
assert.ok(pass(await gate('/', { headers })));
assert.ok(pass(await gate('/api/parse-orc', { method: 'POST', headers })));
assert.equal((await gate('/', { headers: { cookie: session.replace(/=\d+/, '=1') } })).status, 401);
assert.equal((await gate('/', { headers }, { ...env, TOOLBOX_ACCESS_CODE: 'changed' })).status, 401);
assert.equal((await gate('/', { headers }, { ...env, TOOLBOX_COOKIE_SECRET: 'changed' })).status, 401);
const originalNow = Date.now;
try {
  Date.now = () => originalNow() + 31 * 86400000;
  assert.equal((await gate('/', { headers })).status, 401);
} finally {
  Date.now = originalNow;
}
assert.equal((await unlock(env.TOOLBOX_ACCESS_CODE, origin, { TOOLBOX_ACCESS_CODE: env.TOOLBOX_ACCESS_CODE })).status, 303);
const oldCode = process.env.TOOLBOX_ACCESS_CODE;
try {
  process.env.TOOLBOX_ACCESS_CODE = env.TOOLBOX_ACCESS_CODE;
  assert.equal((await middleware(request('/'), { waitUntil() {} })).status, 401);
} finally {
  if (oldCode === undefined) delete process.env.TOOLBOX_ACCESS_CODE;
  else process.env.TOOLBOX_ACCESS_CODE = oldCode;
}
console.log('PASS: toolbox gate protects pages and APIs, preserves public exceptions, and rejects invalid, expired, and rotated sessions');

const redisEnv = { ...env, UPSTASH_REDIS_REST_URL: 'https://fixture-redis.example', UPSTASH_REDIS_REST_TOKEN: 'fixture-token' };
const originalFetch = globalThis.fetch;
const failures = new Map();
let now = 0;
try {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://fixture-redis.example/');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    assert.doesNotMatch(options.body, /192\.0\.2|fixture-toolbox|wrong/);
    const [command, lua, keys, bucket, valid] = JSON.parse(options.body);
    assert.equal(command, 'EVAL');
    assert.equal(keys, '1');
    assert.match(lua, /failures >= 10[\s\S]*ARGV\[1\] == '0'[\s\S]*INCR[\s\S]*EXPIRE', KEYS\[1\], 900/);
    assert.match(bucket, /^toolbox:unlock:[\w-]{43}$/);
    if (failures.get(bucket)?.expires <= now) failures.delete(bucket);
    const state = failures.get(bucket) || { count: 0, expires: now + 900 };
    if (state.count >= 10) return Response.json({ result: 1 });
    if (valid === '0') failures.set(bucket, { ...state, count: state.count + 1 });
    return Response.json({ result: 0 });
  };
  const attempt = (code = 'wrong', forwarded) => unlock(code, origin, redisEnv, forwarded);
  assert.equal((await attempt(env.TOOLBOX_ACCESS_CODE)).status, 303);
  assert.equal(failures.size, 0);
  const responses = await Promise.all(Array.from({ length: 12 }, () => attempt()));
  assert.equal(responses.filter(response => response.status === 401).length, 10);
  assert.equal(responses.filter(response => response.status === 429).length, 2);
  assert.equal((await attempt('wrong', '192.0.2.1, 192.0.2.3')).status, 429);
  assert.equal((await attempt(env.TOOLBOX_ACCESS_CODE)).status, 429);
  assert.equal((await attempt('wrong', '192.0.2.2, 192.0.2.1')).status, 401);
  now = 900;
  assert.equal((await attempt(env.TOOLBOX_ACCESS_CODE)).status, 303);
  globalThis.fetch = async () => new Response('', { status: 503 });
  const unavailableSince = performance.now();
  assert.equal((await attempt()).status, 401);
  assert.ok(performance.now() - unavailableSince >= 490, 'An unavailable Redis service must delay failed password checks');
} finally {
  globalThis.fetch = originalFetch;
}
console.log('PASS: toolbox unlock counts only failures per first forwarded IP, limits concurrent guesses, expires the window, and delays failures without Redis');
