import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import article from '../api/fetch-article.js';
import proxy from '../api/proxy-image.js';
import upload from '../api/upload-image.js';
import searchTitles from '../api/title-search.js';
import { matchSources, normalize, queryVariants, wsaConfidence } from '../js/title-search-match.js';
import { parseTitles, runSearch } from '../js/title-search-run.js';

const response = () => ({code: 200, headers: {}, ended: false, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; }, setHeader(name, value) { this.headers[name] = value; }, send(data) { this.data = data; return this; }, end() { this.ended = true; return this; }});
const call = async (handler, url, headers) => {
  const res = response();
  await handler({method: 'GET', query: {url}, headers: {host: 'tools.example', ...headers}}, res);
  return res;
};
const callUpload = async (body, headers = {}, method = 'POST') => {
  const res = response();
  await upload({method, body, headers: {host: 'tools.example', ...headers}}, res);
  return res;
};
assert.equal((await call(article, 'https://mp.weixin.qq.com/s/test', {origin: 'https://editor.example'})).code, 403);
assert.equal((await call(article, '', {origin: 'https://tools.example'})).code, 400);
assert.equal((await call(article, 'https://example.com/', {referer: 'https://tools.example/article-formatter'})).code, 400);
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async () => new Response('<div id="js_content">test</div>');
  const result = await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'});
  assert.equal(result.code, 200);
  assert.equal(result.data.html, '<div id="js_content">test</div>');
  globalThis.fetch = async () => new Response('<div id="js_content">test</div><script>large upstream script</script>');
  assert.equal((await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'})).data.html, '<div id="js_content">test</div>');
  for (const invalid of ['javascript://mp.weixin.qq.com/s/test', 'https://mp.weixin.qq.com.evil.test/s/test', 'https://user@mp.weixin.qq.com/s/test', 'https://mp.weixin.qq.com:444/s/test', 'https://mp.weixin.qq.com/']) {
    assert.equal((await call(article, invalid, {'sec-fetch-site': 'same-origin'})).code, 400);
  }
  globalThis.fetch = async () => new Response('<h2>环境异常</h2><p>完成验证后即可继续访问</p>');
  const captcha = await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'});
  assert.equal(captcha.code, 422);
  assert.match(captcha.data.error, /安全验证/);
  for (const body of ['', '<p>该内容已被发布者删除</p>']) {
    globalThis.fetch = async () => new Response(body);
    assert.equal((await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'})).code, 422);
  }
  for (const status of [302, 403, 500]) {
    globalThis.fetch = async () => new Response('', {status});
    assert.equal((await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'})).code, 502);
  }
  globalThis.fetch = async () => { throw new DOMException('timeout', 'TimeoutError'); };
  const timeout = await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'});
  assert.equal(timeout.code, 502);
  assert.match(timeout.data.error, /超时/);
  globalThis.fetch = async () => { throw new Error('network'); };
  assert.equal((await call(article, 'https://mp.weixin.qq.com/s/test', {'sec-fetch-site': 'same-origin'})).code, 502);
} finally { globalThis.fetch = originalFetch; }
console.log('PASS: article handler rejects cross-origin/missing/invalid URLs and accepts same-origin');
console.log('PASS: article handler reports verification, empty/deleted content, upstream errors and timeout in Chinese');

for (const url of ['', 'http://127.0.0.1/x', 'http://[::1]/', 'http://169.254.169.254/', 'http://localhost/', 'file:///etc/passwd', 'http://10.0.0.1/', 'http://2130706433/']) {
  assert.equal((await call(proxy, url, {origin: 'https://editor.example'})).code, 400);
}
const postProxyRes = response();
await proxy({method: 'POST', query: {url: 'https://8.8.8.8/image.png'}, headers: {host: 'tools.example'}}, postProxyRes);
assert.equal(postProxyRes.code, 405);

const originalGet = https.get;
try {
  let mockContentType = 'image/png';
  let mockContentLength;
  https.get = (_url, _options, callback) => {
    const upstream = new EventEmitter();
    upstream.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.destroy = () => {};
      res.statusCode = 200;
      res.headers = {'content-type': mockContentType};
      if (mockContentLength !== undefined) res.headers['content-length'] = String(mockContentLength);
      callback(res);
      res.emit('data', Buffer.from('test-image'));
      res.emit('end');
      upstream.emit('close');
    });
    return upstream;
  };
  const result = await call(proxy, 'https://8.8.8.8/image.png', {origin: 'https://editor.example'});
  assert.equal(result.code, 200);
  assert.equal(result.data.toString(), 'test-image');
  assert.equal(result.headers['Content-Type'], 'image/png');
  assert.match(result.headers['Cache-Control'], /s-maxage=86400/);
  assert.match(result.headers['Content-Security-Policy'], /sandbox/);

  mockContentType = 'image/svg+xml';
  assert.equal((await call(proxy, 'https://8.8.8.8/xss.svg', {origin: 'https://editor.example'})).code, 502);

  mockContentType = 'image/png';
  mockContentLength = 4 * 1024 * 1024 + 1;
  const oversize = await call(proxy, 'https://8.8.8.8/large.png', {origin: 'https://editor.example'});
  assert.equal(oversize.code, 502);
  assert.match(oversize.data.error, /4 MB/);
} finally { https.get = originalGet; }
console.log('PASS: image proxy enforces 4 MB limit, blocks SVG/private targets, and sets CDN s-maxage + sandbox CSP');

// Upload handler: same-origin, MIME whitelist, size limit, and Catbox response validation.
assert.equal((await callUpload({image: 'data:image/png;base64,AAAA'}, {origin: 'https://evil.example'})).code, 403);
assert.equal((await callUpload({image: 'data:image/png;base64,AAAA'}, {})).code, 403);
assert.equal((await callUpload({image: 'data:image/png;base64,AAAA'}, {'sec-fetch-site': 'same-origin'}, 'GET')).code, 405);
assert.equal((await callUpload({}, {'sec-fetch-site': 'same-origin'})).code, 400);
assert.equal((await callUpload({image: 'data:text/html;base64,PHNjcmlwdD4='}, {'sec-fetch-site': 'same-origin'})).code, 400);
assert.equal((await callUpload({image: 'data:image/svg+xml;base64,PHN2Zz4='}, {'sec-fetch-site': 'same-origin'})).code, 400);
assert.equal((await callUpload({image: 'data:image/png\r\nX-Inject: 1;base64,AAAA'}, {'sec-fetch-site': 'same-origin'})).code, 400);
assert.equal((await callUpload({image: 'data:image/png;base64,' + 'A'.repeat(4 * 1024 * 1024)}, {'sec-fetch-site': 'same-origin'})).code, 413);

const originalRequest = https.request;
try {
  let mockBody = 'https://files.catbox.moe/abc123.png';
  https.request = (_options, callback) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = err => req.emit('error', err);
    req.end = () => {
      queueMicrotask(() => {
        const res = new EventEmitter();
        callback(res);
        res.emit('data', mockBody);
        res.emit('end');
        req.emit('close');
      });
    };
    return req;
  };
  const ok = await callUpload({image: 'data:image/png;base64,AAAA'}, {'sec-fetch-site': 'same-origin'});
  assert.equal(ok.code, 200);
  assert.equal(ok.data.url, 'https://files.catbox.moe/abc123.png');
  assert.equal(ok.headers['Cache-Control'], 'no-store');

  mockBody = 'https://attacker.example/evil.png';
  assert.equal((await callUpload({image: 'data:image/png;base64,AAAA'}, {origin: 'https://tools.example'})).code, 502);
} finally { https.request = originalRequest; }
console.log('PASS: upload handler enforces same-origin, image MIME whitelist, 4 MB limit, and Catbox URL check');

const wsaInput = { provider: 'wsa', query: '电池工艺', credentials: { secretId: 'fake-id', secretKey: 'fake-secret' } };
const tavilyInput = { provider: 'tavily', query: '电池工艺', credentials: { apiKey: 'fake-tavily' } };
async function callSearch(body, headers = {}, method = 'POST') {
  const res = response();
  await searchTitles({ method, body, headers: { host: 'tools.example', origin: 'https://tools.example', 'content-type': 'application/json', ...headers } }, res);
  return res;
}
assert.equal((await callSearch(wsaInput, { origin: 'https://elsewhere.example' })).code, 403);
assert.equal((await callSearch(wsaInput, {}, 'GET')).code, 405);
assert.equal((await callSearch(wsaInput, { 'content-type': 'text/plain' })).code, 415);
assert.equal((await callSearch({ ...wsaInput, query: ' ' })).code, 400);
assert.equal((await callSearch({ ...wsaInput, credentials: { secretKey: 'fake-secret' } })).code, 400);
assert.equal((await callSearch({ ...wsaInput, provider: 'other' })).code, 400);
const originalNow = Date.now;
try {
  Date.now = () => 1767571200000;
  const row = { url: 'https://example.com/article', title: '电池工艺', passage: '摘要', site: '示例媒体', score: 0.7 };
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, 'https://wsa.tencentcloudapi.com/');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers['X-TC-Action'], 'SearchPro');
    assert.equal(opts.headers['X-TC-Version'], '2025-05-08');
    assert.equal(opts.headers['X-TC-Timestamp'], '1767571200');
    assert.equal(opts.headers.Authorization, 'TC3-HMAC-SHA256 Credential=fake-id/2026-01-05/wsa/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=fbb4d24280b67f11ce7a7bc475bb44ba74abde0645c21b35526081312780408d');
    assert.deepEqual(JSON.parse(opts.body), { Query: '电池工艺', Mode: 0 });
    return Response.json({ Response: { Pages: ['not-json', JSON.stringify(row)] } });
  };
  const first = await callSearch(wsaInput);
  assert.equal(first.code, 200);
  assert.equal(first.headers['Cache-Control'], 'no-store');
  assert.deepEqual(first.data, { results: [{ url: row.url, title: row.title, snippet: '摘要', site: row.site, score: 0.7 }] });
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, 'https://api.tavily.com/search');
    assert.equal(opts.headers.Authorization, 'Bearer fake-tavily');
    assert.deepEqual(JSON.parse(opts.body), { query: '电池工艺', max_results: 10, search_depth: 'basic' });
    return Response.json({ results: [{ ...row, content: '文'.repeat(250) }] });
  };
  const second = await callSearch(tavilyInput);
  assert.equal(second.code, 200);
  assert.equal(second.data.results[0].snippet.length, 200);
  assert.equal(second.data.results[0].site, '');
  globalThis.fetch = async () => Response.json({ Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: 'fake-secret' } } });
  assert.deepEqual((await callSearch(wsaInput)).data, { error: 'auth' });
  globalThis.fetch = async () => new Response('', { status: 429 });
  const limited = await callSearch(tavilyInput);
  assert.equal(limited.code, 429);
  assert.deepEqual(limited.data, { error: 'rate_limit' });
  for (const status of [432, 433]) {
    globalThis.fetch = async () => new Response('', { status });
    assert.deepEqual((await callSearch(tavilyInput)).data, { error: 'quota' });
  }
  globalThis.fetch = async () => Response.json({ Response: { Error: { Code: 'RequestLimitExceeded' } } });
  assert.deepEqual((await callSearch(wsaInput)).data, { error: 'rate_limit' });
  globalThis.fetch = async () => Response.json({ Response: { Error: { Code: 'ResourceInsufficient' } } });
  assert.deepEqual((await callSearch(wsaInput)).data, { error: 'quota' });
  globalThis.fetch = async () => { throw new DOMException('fake-tavily', 'TimeoutError'); };
  assert.deepEqual((await callSearch(tavilyInput)).data, { error: 'timeout' });
} finally {
  Date.now = originalNow;
  globalThis.fetch = originalFetch;
}
console.log('PASS: title search signs WSA SearchPro, projects Tavily results, and rejects unsafe requests without returning credentials');

const title = '固态硬盘为什么越做越小？';
const doc = (url, title, site = '', snippet = '', score = 1) => ({ url, title, site, snippet, score });
const wsa = [
  doc('https://m.ithome.com/a/?tracking=1', title + ' - IT之家', 'IT之家'),
  doc('https://www.ithome.com/b', title + '解读', 'IT之家'),
  doc('https://news.sina.com.cn/a', '一篇储存观察', '新浪财经', title),
  doc('https://icviews.cn/news/1', title, '已排除网站')
];
const tavily = [
  doc('https://www.ithome.com/a?tracking=2', title),
  doc('https://new.qq.com/rain/a', '新一代固态硬盘上市'),
  doc('https://thepaper.cn/news/1', '春天里的赏花地图'),
  doc('https://baike.baidu.com/item/1', title),
  doc('https://news.cn/1', '京东：' + title),
  doc('javascript:alert(1)', title)
];
assert.equal(normalize('  ＳＳＤ：读写速度？'), 'ssd读写速度');
assert.equal(wsaConfidence(title, wsa.slice(2, 3)), 0.86);
assert.deepEqual(queryVariants(title), ['固态硬盘为什么越做越小', title + ' 半导体产业纵横']);
assert.equal(wsaConfidence('甲乙丙丁戊', [doc('https://example.com/a', '甲乙和丙丁戊')]), 10 / 11);
const brandTitle = '某品牌推出固态硬盘新品';
const brandHome = doc('https://example.com/?utm_source=search', '某品牌');
assert.equal(wsaConfidence(brandTitle, [brandHome]), 0);
assert.deepEqual(matchSources(brandTitle, [], [brandHome]), []);
assert.equal(wsaConfidence(brandTitle, [doc('https://example.com/?p=123', '某品牌推出固态硬盘')]), 0.9);
assert.deepEqual(matchSources(title, wsa, tavily).map(hit => hit.site + '：' + hit.title), [
  'IT之家：' + title, '新浪财经：一篇储存观察', '腾讯新闻：新一代固态硬盘上市'
]);
const wechat = query => doc('https://mp.weixin.qq.com/s?' + query, title);
assert.deepEqual(matchSources(title, [wechat('__biz=publisher&mid=one&idx=1')], [
  wechat('from=feed&idx=1&mid=one&__biz=publisher'),
  wechat('__biz=publisher&mid=two&idx=1'),
  wechat('__biz=publisher&mid=one&idx=2')
]).map(hit => new URL(hit.url).search), [
  '?__biz=publisher&mid=one&idx=1',
  '?__biz=publisher&mid=two&idx=1',
  '?__biz=publisher&mid=one&idx=2'
]);
assert.equal(matchSources(title, [], Array.from({ length: 12 }, (_, i) => doc('https://example.com/' + i, title))).length, 10);
assert.deepEqual(parseTitles(' 一条\r\n一条\n\n两条\r三条 '), ['一条', '两条', '三条']);
console.log('PASS: title matching normalizes text, refines queries, filters and ranks sources, de-duplicates URLs and caps results at 10');

const titles = Array.from({ length: 5 }, (_, i) => '标题检索验证 ' + i);
const calls = [], delays = [], progress = [];
const report = await runSearch(titles, { wsa: {}, tavily: {} }, count => progress.push(count), async (provider, query) => {
  const retry = !calls.some(call => call.provider === provider && call.query === query);
  calls.push({ provider, query });
  if (provider === 'wsa' && query === titles[0] && retry) return { error: 'upstream' };
  if (provider === 'tavily' && query === titles[0]) return { error: 'quota' };
  if (provider === 'wsa' && query === titles[1]) return { results: [] };
  return { results: [doc('https://example.com/article', query)] };
}, async delay => { delays.push(delay); });
assert.deepEqual(delays, [1500]);
assert.deepEqual(calls.slice(0, 4).map(call => call.query), titles.slice(0, 4));
assert.equal(calls.findIndex(call => call.query === titles[4]), calls.length - 1);
assert.ok(calls.some(call => call.provider === 'wsa' && call.query.startsWith(titles[1] + ' ')));
assert.deepEqual(progress, [1, 2, 3, 4, 5]);
assert.deepEqual(report.map(result => result.title), titles);
assert.equal(report[0].warnings.tavily, 'quota');
assert.equal(report[4].warnings.tavily, 'quota');
assert.equal(report[4].sources.length, 1);
console.log('PASS: title search runs in batches of four, backs off and refines, preserves order, and keeps available results');

const limitedQueries = [];
const limitedDelays = [];
const limitedReport = await runSearch(titles, { wsa: {}, tavily: {} }, () => {}, async (provider, query) => {
  if (provider === 'tavily') {
    limitedQueries.push(query);
    if (query === titles[0]) return { error: 'rate_limit' };
  }
  return { results: [doc('https://example.com/article', query)] };
}, async delay => { limitedDelays.push(delay); });
assert.deepEqual(limitedDelays, [1500, 3000]);
assert.equal(limitedQueries.filter(query => query === titles[0]).length, 3);
assert.ok(limitedQueries.includes(titles[4]));
assert.equal(limitedReport[0].warnings.tavily, 'rate_limit');
assert.equal(limitedReport[4].warnings.tavily, undefined);
console.log('PASS: transient rate limits retry twice without disabling later lookups; exhausted quotas stop the provider');
