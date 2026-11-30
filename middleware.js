import { next } from '@vercel/functions';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { redisCommand } from './lib/redis-rest.js';

const PUBLIC = new Set([
  '/title-search', '/title-search.html', '/api/title-search',
  '/bxooo-privacy', '/bxooo-privacy.html', '/favicon.svg', '/favicon.png',
  '/workspace.css', '/title-search.css', '/fonts/AlloVariableFriendly.woff2',
  '/js/nav.js', '/js/playful.js', '/js/dependencies.js', '/js/title-search.js', '/js/title-search-input.js'
]);
const COOKIE = '__Host-luyu-toolbox';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const UNLOCK = '/toolbox-unlock';
const THROTTLE = `local failures = tonumber(redis.call('GET', KEYS[1]) or '0')
if failures >= 10 then return 1 end
if ARGV[1] == '0' and redis.call('INCR', KEYS[1]) == 1 then
  redis.call('EXPIRE', KEYS[1], 900)
end
return 0`;
const encoder = new TextEncoder();
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' };
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));

const loginKey = (secret, code) => crypto.subtle.importKey('raw', encoder.encode(secret || code),
  { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const sign = (key, value) => crypto.subtle.sign('HMAC', key, encoder.encode(value));
const verify = (key, signature, value) => crypto.subtle.verify('HMAC', key, signature, encoder.encode(value));
const signatureInput = (payload, code) => 'toolbox-session-v1:' + payload + ':' + code;

async function unlockBlocked(request, valid, env) {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || '';
  const ip = isIP(forwarded) ? forwarded : 'unknown';
  try {
    const fingerprint = encode(await crypto.subtle.digest('SHA-256', encoder.encode(ip)));
    const blocked = await redisCommand(['EVAL', THROTTLE, '1', 'toolbox:unlock:' + fingerprint, valid ? '1' : '0'], env);
    if (blocked !== 0 && blocked !== 1) throw new Error('redis_unavailable');
    return blocked === 1;
  } catch {
    if (!valid) await delay(500);
    return false;
  }
}

async function validSession(request, key, code) {
  const cookie = request.headers.get('cookie')?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(COOKIE + '='));
  const value = cookie?.slice(COOKIE.length + 1) || '';
  const [, expires, nonce, signature] = value.match(/^(\d{1,12})\.([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/) || [];
  if (!signature || Number(expires) <= Math.floor(Date.now() / 1000)) return false;
  return verify(key, decode(signature), signatureInput(expires + '.' + nonce, code));
}

function gatePage(status, message = '', head = false) {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><link rel="icon" href="/favicon.svg">
<title>访问验证</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:20px;background:radial-gradient(ellipse at 28% 8%,#e4eee6,transparent 55%),#f7f8f5;color:#22362d;font:15px/1.65 system-ui,sans-serif}
main{width:min(100%,440px);padding:clamp(24px,6vw,38px);border:1px solid #e0e8e0;border-radius:27px;background:#fff;box-shadow:0 24px 70px #25463116}
.mark{display:grid;place-items:center;width:52px;height:52px;border-radius:16px;background:#e5f1e8;color:#28634e}.mark svg{width:27px;height:27px}
.tag{margin:18px 0 2px;color:#35644f;font:700 12px/1.3 system-ui,sans-serif;letter-spacing:.08em}
h1{margin:0;font-size:clamp(29px,7vw,36px);line-height:1.25}p{margin:10px 0 0;color:#52675c}
form{margin-top:24px;display:grid;gap:8px}label{font-weight:700}input,button{min-width:0;min-height:45px;border-radius:11px;font:inherit}
input{width:100%;padding:9px 12px;border:1px solid #cbd9cf;background:#f7faf7;color:#22362d}button{margin-top:4px;border:0;background:#28634e;color:#fff;font-weight:750;cursor:pointer}button:hover{background:#1e4e3e}
:focus-visible{outline:2px solid #28634e;outline-offset:3px}.error{padding:9px 11px;background:#fdf0ee;border-radius:10px;color:#862e26;font-size:13px}
</style></head><body><main>
<div class="mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4m-5 4v3"/></svg></div>
<p class="tag">私用入口</p><h1>访问验证</h1><p>输对口令，这台浏览器 30 天内不用再敲门。</p>
${message ? '<p class="error" role="alert">' + message + '</p>' : ''}
${status === 503 ? '' : '<form method="post" action="/toolbox-unlock" autocomplete="off"><label for="toolbox-code">访问口令</label><input id="toolbox-code" name="code" type="password" maxlength="256" required><button type="submit">解锁</button></form>'}
</main></body></html>`;
  return new Response(head ? null : html, { status, headers: {
    ...privateHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
  } });
}

export default function middleware(request) {
  return toolboxGate(request, process.env);
}

export async function toolboxGate(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '') || '/';
  if (PUBLIC.has(path)) return next();

  const code = env.TOOLBOX_ACCESS_CODE;
  const head = request.method === 'HEAD';
  if (!code?.trim() || code.length > 256) return gatePage(503, '工具箱口令尚未正确配置，请联系管理员。', head);
  const key = await loginKey(env.TOOLBOX_COOKIE_SECRET, code);
  if (path === UNLOCK) {
    if (request.method !== 'POST') return gatePage(401, '', head);
    if (request.headers.get('origin') !== url.origin) return gatePage(403, '请从本页提交访问口令。');
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
      return gatePage(400, '无法读取提交内容，请重试。');
    }
    if (Number(request.headers.get('content-length')) > 4096) return gatePage(400, '无法读取提交内容，请重试。');
    const body = await request.text().catch(() => '');
    if (body.length > 4096) return gatePage(400, '无法读取提交内容，请重试。');
    const submitted = new URLSearchParams(body).get('code') || '';
    const valid = submitted.length > 0 && submitted.length <= 256 && await verify(key, await sign(key, code), submitted);
    if (await unlockBlocked(request, valid, env)) return gatePage(429, '口令尝试次数过多，请 15 分钟后再试。');
    if (!valid) {
      return gatePage(401, '口令不正确，请再试一次。');
    }
    const payload = (Math.floor(Date.now() / 1000) + SESSION_SECONDS) + '.' + crypto.randomUUID();
    const value = payload + '.' + encode(await sign(key, signatureInput(payload, code)));
    return new Response(null, { status: 303, headers: {
      ...privateHeaders, Location: '/',
      'Set-Cookie': COOKIE + '=' + value + '; Path=/; Max-Age=' + SESSION_SECONDS + '; HttpOnly; Secure; SameSite=Lax'
    } });
  }
  if (await validSession(request, key, code)) return next({ headers: privateHeaders });
  if (path.startsWith('/api/')) return Response.json({ error: '需要工具箱访问口令' }, { status: 401, headers: privateHeaders });
  return gatePage(401, '', head);
}
