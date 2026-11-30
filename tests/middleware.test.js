import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import middleware, { toolboxGate } from '../middleware.js';

const origin = 'https://toolbox.example';
const env = { TOOLBOX_ACCESS_CODE: 'fixture-toolbox', TOOLBOX_COOKIE_SECRET: 'fixture-signing-key' };
const request = (path, options) => new Request(origin + path, options);
const gate = (path, options, config = env) => toolboxGate(request(path, options), config);
const pass = response => response.headers.get('x-middleware-next') === '1';
const unlock = (code, originHeader = origin, config = env) => gate('/toolbox-unlock', {
  method: 'POST', headers: { origin: originHeader }, body: new URLSearchParams({ code })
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
assert.equal((await unlock('wrong')).status, 401);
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
