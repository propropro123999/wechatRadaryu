import { BATCH_SIZE, LIMIT, MAX_TITLE_LENGTH, UNAVAILABLE, parseTitles } from './title-search-input.js';

const $ = id => document.getElementById(id);
const titles = $('titles');
const sheet = $('sheet');
const column = $('column');
const skipHeader = $('skip-header');
const keyInputs = { y: { id: $('y-id'), key: $('y-key') }, t: { key: $('t-key') } };
const localKey = provider => 'title-search:credentials:' + provider;
const validKey = value => typeof value === 'string' && /^[\w-]{1,256}$/.test(value);
const importStatus = $('import-status');
const searchStatus = $('search-status');
const tables = $('report-tables');
const viewButtons = [...document.querySelectorAll('[data-view]')];
const ROW_LIMIT = 2000;
const COLUMN_LIMIT = 256;
const HEADER = /^(?:文章标题|内容标题|新闻标题|稿件标题|标题|标题名称|title|headline|article\s*title)$/i;
const PROVIDERS = { y: 'Y接口', t: 'T接口' };
const ERROR_TEXT = {
  auth: '鉴权失败，请检查秘钥和接口权限',
  quota: '接口额度不足，请检查账户额度',
  rate_limit: '请求过于频繁，重试后仍受限，请稍后再试',
  input: '秘钥格式无效',
  timeout: '请求超时',
  upstream: '接口暂不可用'
};
let workbook, parser, rows = [], loadingFile = false, running = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notice(node, text = '', isError = false) {
  node.textContent = text;
  node.classList.toggle('ts-error', isError);
}

function updateCount() {
  const count = parseTitles(titles.value).length;
  notice($('title-count'), count + ' / ' + LIMIT + ' 条', count > LIMIT);
}

async function requestSearch(action, payload) {
  const response = await fetch('/api/title-search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload })
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(), data);
  return data;
}

function readCredentials(provider, status) {
  const credentials = {};
  for (const [name, input] of Object.entries(keyInputs[provider])) {
    const value = input.value.trim();
    if (!validKey(value)) {
      notice(status, '请填写完整的' + PROVIDERS[provider] + '授权信息，请勿包含空格。', true);
      input.focus();
      return;
    }
    credentials[name] = value;
  }
  return credentials;
}

function loadCredentials(provider) {
  const inputs = keyInputs[provider];
  let saved;
  try { saved = JSON.parse(localStorage.getItem(localKey(provider))); } catch {}
  for (const [name, input] of Object.entries(inputs)) input.value = validKey(saved?.[name]) ? saved[name] : '';
}

function saveCredentials(provider) {
  const status = $('status-' + provider);
  const credentials = readCredentials(provider, status);
  if (!credentials) return;
  try {
    localStorage.setItem(localKey(provider), JSON.stringify(credentials));
    notice(status, '已保存到本机浏览器。');
  } catch {
    notice(status, '浏览器禁止本地保存。', true);
  }
}

async function testConnection(provider) {
  const status = $('status-' + provider);
  const credentials = readCredentials(provider, status);
  if (!credentials) return;
  const button = $('test-' + provider);
  const pending = '正在测试连接…';
  const showResult = (message, error) => {
    if (status.textContent === pending) notice(status, message, error);
  };
  button.disabled = true;
  notice(status, pending);
  try {
    await requestSearch('test', { provider, credentials });
    showResult('连接可用。');
  } catch (error) {
    showResult(error.error === 'test_limited' ? '测试次数过多，请稍后再试。' :
      Object.hasOwn(ERROR_TEXT, error.error) ? ERROR_TEXT[error.error] + '。' : '连接失败，请稍后重试。', true);
  } finally {
    button.disabled = false;
  }
}

function cellText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function selectSheet() {
  const data = workbook.Sheets[sheet.value];
  const range = data['!ref'] && parser.utils.decode_range(data['!ref']);
  rows = [];
  column.replaceChildren();
  $('add-column').disabled = true;
  skipHeader.checked = false;
  if (!range) return notice(importStatus, '这张工作表是空的，请换一张。', true);
  if (range.e.c - range.s.c >= COLUMN_LIMIT) return notice(importStatus, '这张工作表超过 256 列，请缩小表格后重试。', true);
  rows = parser.utils.sheet_to_json(data, { header: 1, raw: false, blankrows: false }).map(row => row.map(cellText));
  if (!rows.length) return notice(importStatus, '这张工作表是空的，请换一张。', true);
  const columns = Array.from({ length: range.e.c - range.s.c + 1 }, (_, i) => i)
    .filter(i => rows.some(row => row[i]));
  for (const i of columns) {
    const hint = rows.find(row => row[i])?.[i] || '';
    column.add(new Option(parser.utils.encode_col(range.s.c + i) + ' 列 · ' + hint.slice(0, 32), String(i)));
  }
  const headerColumn = columns.find(i => HEADER.test(rows[0][i]));
  if (headerColumn !== undefined) column.value = String(headerColumn);
  skipHeader.checked = headerColumn !== undefined;
  $('add-column').disabled = !columns.length;
  notice(importStatus, data['!fullref'] ? '当前只读取工作表前 2,000 行；可整理表格后再导入。' : '挑好标题列，点「加入标题列表」。');
}

async function importWorkbook(file) {
  if (!file) return;
  workbook = undefined;
  rows = [];
  $('workbook-controls').hidden = true;
  $('file-name').textContent = 'XLSX / XLS / CSV · 10 MB 以内';
  if (!/\.(?:xlsx|xls|csv)$/i.test(file.name) || file.size > 10 * 1024 * 1024) {
    return notice(importStatus, '请选择 10 MB 以内的 .xlsx、.xls 或 .csv 文件。', true);
  }
  loadingFile = true;
  $('pick-file').disabled = true;
  $('start-search').disabled = true;
  notice(importStatus, '正在读取表格…');
  try {
    [parser] = await window.ToolDependencies.load('xlsxTitleSearch');
    workbook = parser.read(await file.arrayBuffer(), { dense: true, sheetRows: ROW_LIMIT, codepage: 65001 });
    if (!workbook.SheetNames.length) throw new Error();
    sheet.replaceChildren(...workbook.SheetNames.map(name => new Option(name, name)));
    $('workbook-controls').hidden = false;
    $('file-name').textContent = file.name;
    selectSheet();
  } catch {
    notice(importStatus, '表格读取失败，请确认文件未加密、网络可用；CSV 请使用 UTF-8。', true);
  } finally {
    loadingFile = false;
    $('pick-file').disabled = false;
    $('start-search').disabled = false;
  }
}

function addColumn() {
  const chosen = rows.slice(skipHeader.checked ? 1 : 0).map(row => row[Number(column.value)] || '');
  const previous = parseTitles(titles.value);
  const combined = parseTitles(previous.concat(chosen).join('\n'));
  titles.value = combined.join('\n');
  updateCount();
  notice(importStatus, '已加入 ' + (combined.length - previous.length) + ' 条标题。' +
    (combined.length > LIMIT ? '请先删减至 ' + LIMIT + ' 条再搜索。' : ''));
}

function warningText(warnings) {
  return Object.entries(warnings).map(([provider, error]) => PROVIDERS[provider] + '：' + ERROR_TEXT[error]).join('；');
}

function sourceLink(source, text = source.site + '：' + source.title) {
  const link = element('a', text);
  link.href = source.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function buildTable(results, view) {
  const long = view === 'long';
  const table = element('table', '', 'ts-table');
  table.dataset.table = view;
  const header = table.createTHead().insertRow();
  for (const label of long ? ['原标题', '媒体与文章', '链接'] : ['原标题', '匹配来源']) {
    const th = element('th', label);
    th.scope = 'col';
    header.append(th);
  }
  const body = table.createTBody();
  for (const result of results) {
    const warning = warningText(result.warnings);
    const addTitle = row => {
      const cell = element('th', result.title);
      cell.scope = 'row';
      row.append(cell);
    };
    if (!long || !result.sources.length) {
      const row = body.insertRow();
      addTitle(row);
      const cell = row.insertCell();
      if (long) cell.colSpan = 2;
      if (result.sources.length) {
        const list = element('ul');
        for (const source of result.sources) {
          const item = element('li');
          item.append(sourceLink(source));
          list.append(item);
        }
        cell.append(list);
      } else {
        cell.append(element('p', warning ? '没有可显示的来源' : '未找到相关来源', 'ts-table-note'));
      }
      if (warning) cell.append(element('p', warning, 'ts-table-note ts-provider-warning'));
    } else {
      for (const [index, source] of result.sources.entries()) {
        const row = body.insertRow();
        addTitle(row);
        const cell = row.insertCell();
        cell.append(sourceLink(source));
        if (index === 0 && warning) cell.append(element('p', warning, 'ts-table-note ts-provider-warning'));
        row.insertCell().append(sourceLink(source, '打开 ↗'));
      }
    }
  }
  return table;
}

function setView(view) {
  for (const table of tables.children) table.hidden = table.dataset.table !== view;
  for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
}

function showReport(results, incomplete = false) {
  $('result-summary').textContent = results.length + ' 个标题 · ' + results.reduce((count, row) => count + row.sources.length, 0) + ' 条匹配来源';
  const warnings = results.filter(row => Object.keys(row.warnings).length).length;
  const warning = $('result-warning');
  warning.hidden = !warnings && !incomplete;
  notice(warning, [incomplete ? '部分标题未处理，报告仅包含已处理的标题。' : '',
    warnings ? warnings + ' 个标题的检索不完整，原因列在对应标题旁。' : ''].filter(Boolean).join(' '), !warning.hidden);
  tables.replaceChildren(buildTable(results, 'compact'), buildTable(results, 'long'));
  setView('compact');
  $('results').hidden = false;
}

function downloadReport() {
  const exported = tables.cloneNode(true);
  exported.querySelectorAll('.ts-provider-warning').forEach(node => node.remove());
  const warning = $('result-warning').hidden ? '' : '<p class="ts-table-note">部分检索未完成。</p>';
  const toggles = document.querySelector('.ts-views').cloneNode(true);
  toggles.children[0].setAttribute('aria-pressed', 'true');
  toggles.children[1].setAttribute('aria-pressed', 'false');
  exported.children[0].hidden = false;
  exported.children[1].hidden = true;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>标题检索结果 - Luyu的工具箱</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f8f7fb;color:#242137;font:15px/1.6 system-ui,sans-serif}
main{width:min(100% - 24px,1050px);margin:28px auto;padding:clamp(10px,4vw,30px);background:white;border:1px solid #e7e2ef;border-radius:16px}
h1{margin:4px 0;color:#33265a}p{margin:4px 0}.ts-table-note,header p{color:#625f74;font-size:13px}
.ts-views{display:inline-flex;gap:4px;background:#f1ecff;border-radius:10px;padding:4px;margin:12px 0}
button{padding:7px 12px;border:0;border-radius:7px;background:transparent;color:#493a6a;cursor:pointer;font:inherit}
button[aria-pressed="true"]{background:white;color:#5033ad;font-weight:bold}
table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{padding:8px;text-align:left;vertical-align:top;border-bottom:1px solid #e7e2ef;overflow-wrap:anywhere}
thead{background:#f5f2fa}th:first-child{width:34%}th:nth-child(3){width:85px}a{color:#5033ad}ul{margin:0;padding:0;list-style:none}
@media(max-width:460px){table{font-size:13px}th,td{padding:6px 4px}th:nth-child(3){width:45px}}
</style></head><body><main><header><p>Luyu的工具箱</p><h1>标题检索结果</h1><p>${$('result-summary').textContent}</p></header>
${warning}${toggles.outerHTML}${exported.outerHTML}</main>
<script>document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>{
document.querySelectorAll('[data-table]').forEach(table=>table.hidden=table.dataset.table!==button.dataset.view);
document.querySelectorAll('[data-view]').forEach(tab=>tab.setAttribute('aria-pressed',String(tab===button)));
}));</script></body></html>`;
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = '标题检索结果_去重_可点击.html';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function startSearch(event) {
  event.preventDefault();
  if (running || loadingFile) return;
  const queries = parseTitles(titles.value);
  if (!queries.length || queries.length > LIMIT || queries.some(title => title.length > MAX_TITLE_LENGTH)) {
    notice(searchStatus, '请准备 1–' + LIMIT + ' 条标题，每条最多 ' + MAX_TITLE_LENGTH + ' 字符。', true);
    titles.focus();
    return;
  }
  const credentials = {};
  for (const provider of Object.keys(PROVIDERS)) {
    credentials[provider] = readCredentials(provider, searchStatus);
    if (!credentials[provider]) return;
  }
  running = true;
  $('title-fields').disabled = $('key-fields').disabled = $('start-search').disabled = true;
  const progress = $('search-progress');
  const results = [];
  const unavailable = {};
  try {
    $('results').hidden = true;
    progress.max = queries.length;
    progress.value = 0;
    progress.hidden = false;
    notice(searchStatus, '开始分批检索 · 0 / ' + queries.length + ' 条');
    for (let offset = 0; offset < queries.length; offset += BATCH_SIZE) {
      const batch = await requestSearch('search', { titles: queries.slice(offset, offset + BATCH_SIZE), credentials, unavailable });
      results.push(...batch.results);
      for (const { warnings } of batch.results) {
        for (const provider of Object.keys(PROVIDERS)) {
          if (UNAVAILABLE.has(warnings[provider])) unavailable[provider] = warnings[provider];
        }
      }
      progress.value = results.length;
      if (results.length < queries.length && unavailable.y && unavailable.t) {
        showReport(results, true);
        notice(searchStatus, '两个接口均不可用，已停止检索。', true);
        return;
      }
      notice(searchStatus, '正在检索 · ' + results.length + ' / ' + queries.length + ' 条');
    }
    showReport(results);
    notice(searchStatus, '检索结束，报告就在下方。');
  } catch {
    notice(searchStatus, '检索未能完成，请稍后重试。', true);
    if (results.length) showReport(results, true);
  } finally {
    progress.hidden = true;
    running = false;
    $('title-fields').disabled = $('key-fields').disabled = $('start-search').disabled = false;
  }
}

document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = window.workspaceIcon(node.dataset.icon); });
titles.addEventListener('input', updateCount);
$('pick-file').addEventListener('click', () => $('workbook-file').click());
$('workbook-file').addEventListener('change', event => {
  importWorkbook(event.target.files[0]);
  event.target.value = '';
});
sheet.addEventListener('change', selectSheet);
$('add-column').addEventListener('click', addColumn);
$('clear-keys').addEventListener('click', () => {
  let cleared = true;
  for (const provider of Object.keys(PROVIDERS)) {
    for (const input of Object.values(keyInputs[provider])) input.value = '';
    try { localStorage.removeItem(localKey(provider)); } catch { cleared = false; }
    notice($('status-' + provider));
  }
  notice(searchStatus, cleared ? '已清空密钥及本机保存项。' : '已清空输入框，但无法清除本机保存项。', !cleared);
  keyInputs.y.id.focus();
});
for (const provider of Object.keys(PROVIDERS)) {
  loadCredentials(provider);
  $('save-' + provider).addEventListener('click', () => saveCredentials(provider));
  $('test-' + provider).addEventListener('click', () => testConnection(provider));
  for (const input of Object.values(keyInputs[provider])) input.addEventListener('input', () => notice($('status-' + provider)));
}
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  for (const provider of Object.keys(PROVIDERS)) {
    loadCredentials(provider);
    notice($('status-' + provider));
  }
});
$('search-form').addEventListener('submit', startSearch);
viewButtons.forEach(button => button.addEventListener('click', () => setView(button.dataset.view)));
$('download-report').addEventListener('click', downloadReport);
updateCount();
