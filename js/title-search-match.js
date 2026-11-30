const MEDIA = {
  'laoyaoba.com': '集微网', '36kr.com': '36氪', 'thepaper.cn': '澎湃新闻', 'qq.com': '腾讯新闻',
  'mp.weixin.qq.com': '微信公众号', 'cnstock.com': '中国证券网', 'stcn.com': '证券时报',
  'eastmoney.com': '东方财富', 'sina.com.cn': '新浪财经', 'sina.cn': '新浪财经', 'ifeng.com': '凤凰网',
  'sohu.com': '搜狐', '163.com': '网易', 'baijiahao.baidu.com': '百家号', 'xinhuanet.com': '新华网',
  'news.cn': '新华网', 'people.com.cn': '人民网', 'cctv.com': '央视网', 'cnr.cn': '央广网',
  'chinanews.com.cn': '中国新闻网', 'chinanews.com': '中国新闻网', 'ce.cn': '中国经济网',
  'yicai.com': '第一财经', '21jingji.com': '21财经', 'caixin.com': '财新网', 'caijing.com.cn': '财经网',
  'cls.cn': '财联社', 'nbd.com.cn': '每日经济新闻', 'jjckb.cn': '经济参考报', 'eeo.com.cn': '经济观察网',
  'time-weekly.com': '时代周报', 'jiemian.com': '界面新闻', 'huxiu.com': '虎嗅', 'tmtpost.com': '钛媒体',
  'geekpark.net': '极客公园', 'ithome.com': 'IT之家', 'zol.com.cn': '中关村在线', 'pconline.com.cn': '太平洋科技',
  'mydrivers.com': '快科技', 'yesky.com': '天极网', 'leiphone.com': '雷峰网', 'pingwest.com': '品玩',
  'ifanr.com': '爱范儿', 'qbitai.com': '量子位', 'jiqizhixin.com': '机器之心', 'oschina.net': '开源中国',
  'infoq.cn': 'InfoQ', 'eet-china.com': '电子工程专辑', 'elecfans.com': '电子发烧友',
  'ofweek.com': 'OFweek', 'eeworld.com.cn': '电子工程世界', '21ic.com': '21ic电子网',
  'eechina.com': '电子技术应用', 'icsmart.cn': '芯智讯', 'semi.org': 'SEMI', 'semiengineering.com': 'Semiconductor Engineering',
  'digitimes.com': 'DIGITIMES', 'digitimes.com.tw': 'DIGITIMES', 'trendforce.com': 'TrendForce',
  'toutiao.com': '今日头条', 'bilibili.com': '哔哩哔哩', 'zhihu.com': '知乎', 'reuters.com': 'Reuters',
  'bloomberg.com': 'Bloomberg', 'techcrunch.com': 'TechCrunch', 'tomshardware.com': "Tom’s Hardware",
  'anandtech.com': 'AnandTech', 'theverge.com': 'The Verge',
  'marsbit.co': '火星财经', 'guancha.cn': '观察者网', 'cevsn.com': '中经视野', 'xueqiu.com': '雪球'
};
const DOMAINS = Object.keys(MEDIA).sort((a, b) => b.length - a.length);
const BLOCKED_DOMAINS = ['icviews.cn', 'baike.baidu.com', 'zhidao.baidu.com', 'wenku.baidu.com', 'so.html5.qq.com', 'tavily.com', 'wsa.tencentcloudapi.com', 'guba.eastmoney.com'];
const JUNK = /^(?:首页|公司新闻|新闻资讯|关于我们)(?:\s*[-–—_|：:]|$)|价格报价行情|京东|天猫|百度百科|校招面经|真题解析|早鸟票|展览会_|英为财情|提供者\s*Investing\.com|胡润百富|QQ浏览器|^股吧$/i;
const LISTING_PATH = /\/(?:usercenter|users?|profiles?|authors?|channels?|categor(?:y|ies)|columns?|tags?|topics?)(?:\/[^/]+)?\/?$/i;
const STOP = new Set(['什么', '如何', '怎么', '这个', '那个', '我们', '你们', '为何', '哪些', '一个', '以及', '可以', '不是', '已经']);
const matchesHost = (host, domain) => host === domain || host.endsWith('.' + domain);
const hostOf = url => url.hostname.replace(/^(?:(?:www|m)\.)+/, '');
export const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '');
const plain = text => text.replace(/<\/?(?:em|b|strong|mark)\b[^>]*>/gi, '').trim();

function sequenceRatio(a, b) {
  const positions = new Map();
  for (let j = 0; j < b.length; j++) {
    if (!positions.has(b[j])) positions.set(b[j], []);
    positions.get(b[j]).push(j);
  }
  if (b.length >= 200) for (const [char, indexes] of positions) {
    if (indexes.length > Math.floor(b.length / 100) + 1) positions.delete(char);
  }
  const ranges = [[0, a.length, 0, b.length]];
  let matched = 0;
  while (ranges.length) {
    const [iStart, iEnd, jStart, jEnd] = ranges.pop();
    let iBest = iStart, jBest = jStart, length = 0, previous = new Map();
    for (let i = iStart; i < iEnd; i++) {
      const next = new Map();
      for (const j of positions.get(a[i]) || []) {
        if (j < jStart) continue;
        if (j >= jEnd) break;
        const run = (previous.get(j - 1) || 0) + 1;
        next.set(j, run);
        if (run > length) { iBest = i - run + 1; jBest = j - run + 1; length = run; }
      }
      previous = next;
    }
    while (iBest > iStart && jBest > jStart && a[iBest - 1] === b[jBest - 1]) { iBest--; jBest--; length++; }
    while (iBest + length < iEnd && jBest + length < jEnd && a[iBest + length] === b[jBest + length]) length++;
    if (!length) continue;
    matched += length;
    if (iBest > iStart && jBest > jStart) ranges.push([iStart, iBest, jStart, jBest]);
    if (iBest + length < iEnd && jBest + length < jEnd) ranges.push([iBest + length, iEnd, jBest + length, jEnd]);
  }
  return 2 * matched / (a.length + b.length);
}

function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.9;
  return sequenceRatio(a, b);
}

function urlOf(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { return null; }
  return null;
}

function sourceKey(url, host) {
  const path = url.pathname.replace(/\/+$/, '');
  if (host === 'mp.weixin.qq.com' && path === '/s') {
    const biz = url.searchParams.get('__biz');
    const mid = url.searchParams.get('mid');
    if (biz && mid) return host + path + JSON.stringify([biz, mid, url.searchParams.get('idx')]);
  }
  return host + path;
}

function isNonArticle(url) {
  return LISTING_PATH.test(url.pathname) ||
    (url.pathname === '/' && !url.hash && [...url.searchParams.keys()].every(key => /^utm_/i.test(key)));
}

function mediaName(host, supplied) {
  const domain = DOMAINS.find(domain => matchesHost(host, domain));
  if (domain) return MEDIA[domain];
  const labels = host.split('.');
  const brand = labels.length === 2 ? labels[0] : '';
  if (brand && supplied.toLowerCase().match(/^[a-z0-9-]+/)?.[0] === brand) return supplied;
  return host;
}

function features(title) {
  const runs = title.match(/\p{Script=Han}+/gu) || [];
  const grams = length => runs.flatMap(run => {
    const chars = Array.from(run);
    return chars.slice(length - 1).map((_, i) => chars.slice(i, i + length).join(''));
  });
  return {
    bigrams: [...new Set(grams(2).filter(gram => !STOP.has(gram)))],
    core: [...new Set([...grams(4), ...(title.normalize('NFKC').toLowerCase().match(/[a-z][a-z0-9]{2,}|\d{4}/g) || [])])]
  };
}

function rankCandidates(title, docs, provider) {
  const target = normalize(title);
  const { bigrams, core } = features(title);
  const words = title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [];
  return docs.flatMap(doc => {
    const url = urlOf(doc.url);
    if (!url || isNonArticle(url)) return [];
    const host = hostOf(url);
    if (BLOCKED_DOMAINS.some(domain => matchesHost(host, domain)) || /zhanhome|wogoo|ttmblog/.test(host)) return [];
    const site = mediaName(host, plain(doc.site || ''));
    const rawTitle = plain(doc.title);
    if (JUNK.test(rawTitle) || JUNK.test(site)) return [];
    const suffix = rawTitle.endsWith(site) ? rawTitle.slice(0, -site.length).match(/^(.*?)\s*[-–—_|·]\s*$/) : null;
    const cleanTitle = suffix?.[1] || rawTitle;
    const normalized = normalize(cleanTitle);
    if (!normalized || !target) return [];
    const snippet = normalize(plain(doc.snippet || ''));
    const sim = similarity(target, normalized);
    const titleMatches = sim >= 0.30 || bigrams.some(term => normalized.includes(term)) || core.some(term => normalized.includes(term));
    const exactSnippet = target.length >= 8 && snippet.includes(target);
    if (!titleMatches && !(provider === 'wsa' && exactSnippet)) return [];
    let rank;
    if (provider === 'wsa') {
      let base = exactSnippet ? Math.max(sim, 0.86) : sim;
      if (base < 0.6 && words.length) base = Math.max(base, 0.5 * words.filter(word => normalized.includes(word)).length / words.length);
      rank = base - (/股吧|财富号|今日头条/.test(site) || matchesHost(host, 'caifuhao.eastmoney.com') ? 0.15 : 0);
      if (rank < 0.30) return [];
    } else {
      const has = term => normalized.includes(term) || snippet.includes(term);
      const coverage = bigrams.length ? bigrams.filter(has).length / bigrams.length : 0;
      if (coverage < 0.25 && !core.some(has) && sim < 0.42) return [];
      rank = sim * 0.45 + coverage * 0.25 + (doc.score || 0) * 0.30;
    }
    return [{ title: cleanTitle, url: url.href, site, rank, key: sourceKey(url, host) }];
  }).sort((a, b) => b.rank - a.rank);
}

export const wsaConfidence = (title, docs) => rankCandidates(title, docs, 'wsa')[0]?.rank ?? 0;

export function queryVariants(title) {
  const core = title.normalize('NFKC').replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...new Set([core, title.length <= 291 ? title + ' 半导体产业纵横' : '', Array.from(core).slice(0, 18).join('')])]
    .filter(query => query && query !== title);
}

export function matchSources(title, wsa, tavily) {
  const wsaKeys = new Set();
  const wsaSites = new Set();
  const first = rankCandidates(title, wsa, 'wsa').filter(result => {
    if (wsaKeys.has(result.key) || wsaSites.has(result.site)) return false;
    wsaKeys.add(result.key);
    wsaSites.add(result.site);
    return true;
  });
  const second = rankCandidates(title, tavily, 'tavily').filter(result => {
    if (wsaKeys.has(result.key)) return false;
    wsaKeys.add(result.key);
    return true;
  });
  return [...first, ...second].sort((a, b) => b.rank - a.rank).slice(0, 10);
}
