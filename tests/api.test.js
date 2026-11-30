import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import article from '../api/fetch-article.js';
import proxy from '../api/proxy-image.js';
import upload from '../api/upload-image.js';
import searchTitles, { searchProvider } from '../api/title-search.js';
import { matchSources, normalize, queryVariants, wsaConfidence } from '../js/title-search-match.js';
import { runSearch } from '../js/title-search-run.js';
import { parseTitles } from '../js/title-search-input.js';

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
assert.equal((await callSearch(wsaInput)).code, 400);
const searchWsa = () => searchProvider(wsaInput.provider, wsaInput.query, wsaInput.credentials);
const searchTavily = () => searchProvider(tavilyInput.provider, tavilyInput.query, tavilyInput.credentials);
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
  const first = await searchWsa();
  assert.deepEqual(first, { results: [{ url: row.url, title: row.title, snippet: '摘要', site: row.site, score: 0.7 }] });
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, 'https://api.tavily.com/search');
    assert.equal(opts.headers.Authorization, 'Bearer fake-tavily');
    assert.deepEqual(JSON.parse(opts.body), { query: '电池工艺', max_results: 10, search_depth: 'basic' });
    return Response.json({ results: [{ ...row, content: '文'.repeat(250) }] });
  };
  const second = await searchTavily();
  assert.equal(second.results[0].snippet.length, 200);
  assert.equal(second.results[0].site, '');
  globalThis.fetch = async () => Response.json({ Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: 'fake-secret' } } });
  assert.deepEqual(await searchWsa(), { error: 'auth' });
  globalThis.fetch = async () => new Response('', { status: 429 });
  assert.deepEqual(await searchTavily(), { error: 'rate_limit' });
  for (const status of [432, 433]) {
    globalThis.fetch = async () => new Response('', { status });
    assert.deepEqual(await searchTavily(), { error: 'quota' });
  }
  globalThis.fetch = async () => Response.json({ Response: { Error: { Code: 'RequestLimitExceeded' } } });
  assert.deepEqual(await searchWsa(), { error: 'rate_limit' });
  globalThis.fetch = async () => Response.json({ Response: { Error: { Code: 'ResourceInsufficient' } } });
  assert.deepEqual(await searchWsa(), { error: 'quota' });
  globalThis.fetch = async () => { throw new DOMException('fake-tavily', 'TimeoutError'); };
  assert.deepEqual(await searchTavily(), { error: 'timeout' });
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
  doc('https://wsa.tencentcloudapi.com/search', title),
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

const reportedTitle = '卖马桶的、卖味精的、卖香皂的，正在给全球AI芯片供货';
const punctuationVariant = '卖马桶的､卖味精的､卖香皂的,正在给全球AI芯片供货';
const marsbitArticle = doc('https://news.marsbit.co/20261117214509496164.html', punctuationVariant, '江苏反诈网');
const guanchaArticle = doc('https://user.guancha.cn/main/content?id=1773511', reportedTitle + '_风闻');
const marsbitProfile = doc('https://www.marsbit.co/userCenter/63477abfe0e44b0e9467ef080b37c98e', '半导体产业纵横', '火星财经', reportedTitle);
const reportedArticles = [
  [doc('https://news.qq.com/rain/a/20261117A0BOLI00', punctuationVariant), '腾讯新闻'],
  [doc('https://m.21jingji.com/article/20261118/herald/7917903633c7770129b16457abcc023e.html', punctuationVariant), '21财经'],
  [doc('https://www.163.com/dy/article/LBV5VAVV0552OH9Y.html', punctuationVariant), '网易'],
  [doc('https://www.cevsn.com/zjpl/d/12896.html', punctuationVariant, '中经视野'), '中经视野'],
  [marsbitArticle, '火星财经'],
  [doc('https://www.36kr.com/p/4073675553920135', reportedTitle), '36氪'],
  [guanchaArticle, '观察者网'],
  [doc('https://www.xueqiu.com/3261990793/417266012', punctuationVariant + ' 近日,TOTO宣布在福冈县丰前市新建一座半导体制造装置核心部件的量产工厂,投资约600亿日元,加上大分县中津市两座工厂约...'), '雪球'],
  [doc('https://caifuhao.eastmoney.com/news/20261117185303929851340', reportedTitle + ' - 财富号', '财富号'), '东方财富']
];
const expectedSites = Object.fromEntries(reportedArticles.map(([article, site]) => [article.url, site]));
const articles = reportedArticles.map(([article]) => article);
for (const useWsa of [true, false]) {
  const candidates = [marsbitProfile, ...articles];
  const sources = matchSources(reportedTitle, useWsa ? candidates : [], useWsa ? [] : candidates);
  assert.deepEqual(Object.fromEntries(sources.map(source => [source.url, source.site])), expectedSites);
}
assert.equal(wsaConfidence(reportedTitle, [marsbitProfile]), 0, 'A profile snippet must not suppress query refinement');
const nonArticles = [
  doc('https://example.com/author/123', reportedTitle),
  doc('https://example.com/columns/ai', reportedTitle),
  doc('https://example.com/category?name=chips', reportedTitle)
];
assert.deepEqual(matchSources(reportedTitle, nonArticles, nonArticles), []);
const articleWithListingSlug = doc('https://example.com/p/channels', reportedTitle);
assert.deepEqual(matchSources(reportedTitle, [articleWithListingSlug], [articleWithListingSlug]).map(hit => hit.url),
  [articleWithListingSlug.url], 'A listing keyword in an article slug is not a listing route');
const rewrittenArticle = doc('https://example.com/article/1', '半导体产业纵横', '', reportedTitle);
assert.deepEqual(matchSources(reportedTitle, [], [rewrittenArticle]).map(hit => hit.url), [rewrittenArticle.url],
  'The original title in a snippet should still match a rewritten article');
assert.equal(wsaConfidence('AI：甲，乙，丙，丁，戊，己，庚', [
  doc('https://example.com/article/2', 'AI 速度质量流程标准发布')
]), 0.5, 'The short-word fallback should apply even with low title similarity');
assert.equal(matchSources(title, [doc('https://news.example.org/story', title, '江苏反诈网')], [])[0].site, 'news.example.org');
assert.equal(matchSources(title, [doc('https://example.org/story', title, 'Example News')], [])[0].site, 'Example News');
const shopSources = [
  doc('https://item.jd.com/123.html', reportedTitle, '京东'),
  doc('https://unknown.example.org/product', reportedTitle, '京东')
];
const unlabeledProducts = [
  doc('https://item.jd.com/123.html', reportedTitle),
  doc('https://detail.tmall.com/item.htm?id=123', reportedTitle)
];
assert.deepEqual(matchSources(reportedTitle, shopSources, unlabeledProducts), [],
  'Shopping sources are excluded by original site name or URL even when the display name differs');
console.log('PASS: reported articles use domain-based media labels; profiles and category pages are excluded without losing article relevance fallbacks');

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
assert.deepEqual(calls.filter(call => call.provider === 'wsa').slice(0, 4).map(call => call.query), titles.slice(0, 4));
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

const firstAttempt = Promise.withResolvers();
let secondStarted = false;
const budgetReport = runSearch([titles[0]], { wsa: {}, tavily: {} }, () => {}, async (provider, query) => {
  if (provider === 'wsa') return firstAttempt.promise;
  secondStarted = true;
  return { results: [doc('https://example.com/second-interface', query)] };
}, async () => {});
const startedWhileFirstPending = secondStarted;
firstAttempt.resolve({ error: 'timeout' });
const [budgetResult] = await budgetReport;
assert.ok(startedWhileFirstPending, 'T must start while Y is still waiting, before Y can exhaust the batch budget');
assert.deepEqual(budgetResult.warnings, { wsa: 'timeout' });
assert.equal(budgetResult.sources[0].url, 'https://example.com/second-interface');
console.log('PASS: T search starts before Y finishes and retains results when Y exhausts its retries');

const redisEnv = ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];
const priorEnv = Object.fromEntries(redisEnv.map(name => [name, process.env[name]]));
const batchInput = { action: 'search', titles: ['电池工艺'], credentials: { y: { id: 'fake-id', key: 'fake-secret' }, t: { key: 'fake-tavily' } } };
const testY = { action: 'test', provider: 'y', credentials: batchInput.credentials.y, titles: ['never forward'] };
const testT = { action: 'test', provider: 't', credentials: batchInput.credentials.t };
try {
  for (const name of redisEnv) delete process.env[name];
  assert.equal((await callSearch({ action: 'quota' })).code, 400);
  assert.equal((await callSearch({ ...batchInput, titles: [' '] })).code, 400);
  assert.equal((await callSearch({ ...batchInput, credentials: {} })).code, 400);
  assert.equal((await callSearch({ ...batchInput, titles: ['a', 'b', 'c', 'd', 'e'] })).code, 400);
  assert.equal((await callSearch({ ...testY, credentials: { key: 'fake-secret' } })).code, 400);
  assert.equal((await callSearch({ ...testT, provider: 'other' })).code, 400);
  assert.equal((await callSearch(testT, { origin: 'https://elsewhere.example' })).code, 403);
  const providerCalls = [], rateBuckets = new Map();
  globalThis.fetch = async (url, options) => {
    const data = JSON.parse(options.body);
    if (url === 'https://limiter.example/') {
      const [command, lua, keys, bucket] = data;
      assert.equal(options.headers.Authorization, 'Bearer fixture-redis-token');
      assert.equal(command, 'EVAL');
      assert.equal(keys, '1');
      assert.match(lua, /count >= 10[\s\S]*INCR[\s\S]*EXPIRE', KEYS\[1\], 60/);
      assert.match(bucket, /^title-search:connection:[a-f\d]{64}$/);
      assert.doesNotMatch(options.body, /fake-secret|fake-tavily|192\.0\.2/);
      const count = rateBuckets.get(bucket) || 0;
      if (count === 10) return Response.json({ result: 1 });
      rateBuckets.set(bucket, count + 1);
      return Response.json({ result: 0 });
    }
    providerCalls.push({ url, data });
    if (url === 'https://wsa.tencentcloudapi.com/') {
      return Response.json({ Response: { Pages: [JSON.stringify({ url: 'https://example.com/article', title: data.Query })] } });
    }
    assert.equal(url, 'https://api.tavily.com/search');
    assert.equal(options.headers.Authorization, 'Bearer fake-tavily');
    return new Response('private upstream details', { status: 432 });
  };
  const accepted = await callSearch({ ...batchInput, titles: [' 电池工艺 ', '电池工艺'] });
  assert.equal(accepted.code, 200);
  assert.equal(accepted.headers['Cache-Control'], 'no-store');
  assert.deepEqual(accepted.data, {
    results: [{ title: '电池工艺', sources: [{ title: '电池工艺', url: 'https://example.com/article', site: 'example.com' }], warnings: { t: 'quota' } }]
  });
  assert.equal(providerCalls.length, 2);
  const finalTitle = await callSearch({ ...batchInput, unavailable: { y: 'rate_limit', t: 'quota' } });
  assert.deepEqual(finalTitle.data.results[0].warnings, { t: 'quota' });
  assert.equal(providerCalls.length, 3, 'Later batches skip an exhausted provider, not a temporarily rate-limited one');
  const connection = await callSearch(testY);
  assert.equal(connection.headers['Cache-Control'], 'no-store');
  assert.deepEqual(connection.data, { ok: true });
  assert.deepEqual(await callSearch(testT).then(result => result.data), { error: 'quota' });
  assert.deepEqual(providerCalls.slice(3).map(({ data }) => data), [{ Query: '天气', Mode: 0 }, { query: '天气', max_results: 1, search_depth: 'basic' }]);
  process.env.KV_REST_API_URL = 'https://limiter.example/';
  process.env.KV_REST_API_TOKEN = 'fixture-redis-token';
  const firstIP = { 'x-forwarded-for': '192.0.2.1' };
  const checks = await Promise.all(Array.from({ length: 11 }, () => callSearch(testY, firstIP)));
  assert.equal(checks.filter(result => result.code === 200).length, 10);
  assert.equal(checks.filter(result => result.code === 429).length, 1);
  assert.deepEqual((await callSearch(testY, { 'x-forwarded-for': '192.0.2.1, 192.0.2.2' })).data, { error: 'test_limited' });
  assert.equal((await callSearch(testY, { 'x-forwarded-for': '192.0.2.2' })).code, 200);
  assert.equal((await callSearch(batchInput, firstIP)).code, 200, 'Connection rate limits must not affect search');
} finally {
  for (const name of redisEnv) {
    if (priorEnv[name] === undefined) delete process.env[name];
    else process.env[name] = priorEnv[name];
  }
  globalThis.fetch = originalFetch;
}
console.log('PASS: title search needs no access code or Redis; connection checks call only the selected provider and are optionally rate-limited');
