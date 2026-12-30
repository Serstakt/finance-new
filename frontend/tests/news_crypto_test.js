// Интеграционный тест маршрутизации новостей для криптопар (BINANCE:...).
// Прогоняет РЕАЛЬНЫЙ frontend/js/api.js через node:vm с мини-DOM и проверяет:
//   • loadTickerNews('BINANCE:BTCUSDT') бьёт в НОВЫЙ эндпоинт
//     /api/news/crypto/BTCUSDT (а не в telegram/us, как раньше — crypto
//     ветка вообще не грузила ленту и всегда показывала «Нет новостей»);
//   • force_refresh пробрасывается в URL (?force_refresh=true);
//   • revalidating=true запускает scheduleNewsRefetch, который зовёт
//     /api/news/refresh/wait?ticker=BINANCE:BTCUSDT (префикс сохраняется —
//     по нему бэкенд маршрутизирует ключ в crypto_news_service) и
//     перезапрашивает ленту;
//   • пустая лента — «Нет новостей по тикеру»;
//   • флажок избранного в крипто-ленте шлёт POST /api/news/favorite с
//     ticker 'BINANCE:BTCUSDT' (префикс не-MOEX сохраняется, как у US);
//   • РЕГРЕССИЯ: MOEX (голый 'SBER') и US ('US:AAPL') маршрутизируются как
//     раньше, USIDX: по-прежнему без новостей.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

// ---------- Мини-DOM (достаточный для ленты новостей) ----------
class Node {
  constructor(tag) {
    this.tagName = (tag || '').toUpperCase();
    this._kids = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.className = '';
    this._html = '';
    this._renderFn = null;
  }
  get children() { return this._kids.filter(k => k.tagName !== '#TEXT'); }
  appendChild(n) { n.parentNode = this; this._kids.push(n); return n; }
  removeChild(n) { this._kids = this._kids.filter(k => k !== n); n.parentNode = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  set innerHTML(html) {
    this._html = html;
    if (this._renderFn) this._renderFn(html);
  }
  get innerHTML() { return this._html || ''; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const k of n._kids) {
        if (sel === '.news-item' && k.className === 'news-item') out.push(k);
        if (sel === 'button' && k._isFlagBtn) out.push(k);
        walk(k);
      }
    };
    walk(this);
    return out;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  closest(cls) {
    let n = this;
    while (n) { if (n.className === cls) return n; n = n.parentNode; }
    return null;
  }
}

const byId = {};
for (const id of ['news-panel', 'news-list', 'news-fav-list', 'notes-list']) byId[id] = new Node('div');

// Синхронный парсер отрисованного HTML: вытаскиваем блоки news-item
// с их data-link — этого достаточно тесту. Вызывается из сеттера innerHTML.
function renderNewsItems(node, html) {
  node._kids = [];
  const re = /<div class="news-item(?: is-fav)?" data-link="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) {
    const item = new Node('div');
    item.className = 'news-item';
    item.dataset.link = m[1];
    const btn = new Node('button');
    btn._isFlagBtn = true;
    const span = new Node('span');
    const svg = new Node('svg');
    span.appendChild(svg);
    btn.appendChild(span);
    btn.querySelector = (sel) => (sel === '.favorite-flag' ? span : (sel === 'svg' ? svg : null));
    item.appendChild(btn);
    const a = new Node('a');
    item.appendChild(a);
    node.appendChild(item);
  }
}
byId['news-list']._renderFn = (html) => renderNewsItems(byId['news-list'], html);

const cryptoPosts = [
  { title: 'Биткоин упал ниже $45 000', publisher: 'CCN', time: '01.10.2026 10:00', link: 'https://finance.yahoo.com/news/btc-1' },
  { title: 'ЧёрныйRock ETF: рекордный отток', publisher: 'BeInCrypto', time: '01.10.2026 09:30', link: 'https://finance.yahoo.com/news/btc-2' },
];
const usPosts = [
  { title: 'Apple hits record', publisher: 'Yahoo Finance', time: '01.10.2026 10:00', link: 'https://finance.yahoo.com/news/aapl-1' },
];

// ---------- Сеть ----------
let cryptoRevalidating = false;
const favoritesStore = {}; // link -> {ticker,title}
const fetchLog = [];
const fakeFetch = async (url, opts = {}) => {
  fetchLog.push({ url, method: opts.method || 'GET', body: opts.body });
  const u = String(url);
  if (u.includes('/api/news/crypto/')) {
    if (cryptoRevalidating) {
      // первый вызов: устаревшая лента + флаг revalidating
      cryptoRevalidating = false;
      return { ok: true, status: 200, json: async () => ({ symbol: 'BINANCE:BTCUSDT', news: [], revalidating: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ symbol: 'BINANCE:BTCUSDT', news: cryptoPosts, revalidating: false }) };
  }
  // Long-poll завершения фонового переобновления (маршрутизация по префиксу)
  if (u.includes('/api/news/refresh/wait')) {
    return { ok: true, status: 200, json: async () => ({ refreshed: true }) };
  }
  if (u.includes('/api/news/us/')) {
    return { ok: true, status: 200, json: async () => ({ symbol: 'US:AAPL', news: usPosts, revalidating: false }) };
  }
  if (u.includes('/api/news/telegram/')) {
    return { ok: true, status: 200, json: async () => ({ symbol: 'MOEX:SBER', news: [], revalidating: false }) };
  }
  if (u.includes('/api/news/favorites/list')) {
    return { ok: true, status: 200, json: async () => ({ news: [] }) };
  }
  if (u.includes('/api/news/favorites')) {
    return { ok: true, status: 200, json: async () => ({ favorites: { ...favoritesStore } }) };
  }
  if (u.includes('/api/news/favorite')) {
    const p = JSON.parse(opts.body);
    const norm = p.link.replace(/^http:\/\//, 'https://').replace(/\/+$/, '');
    if (p.favorite) favoritesStore[norm] = { ticker: p.ticker, title: p.title };
    else delete favoritesStore[norm];
    return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

// ---------- sandbox для api.js ----------
const sandbox = {
  console, setTimeout, clearTimeout, CSS: { escape: (s) => s },
  fetch: fakeFetch,
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  sessionStorage: { getItem: () => 'news', setItem: () => {} },
  document: {
    getElementById: (id) => byId[id] || null,
    createElement: (t) => new Node(t),
    querySelectorAll: (sel) => (byId['news-list'].querySelectorAll(sel)),
    addEventListener() {},
    head: { appendChild: () => {} },
  },
  location: { protocol: 'http:', port: '8000' },
  getCurrentList: () => ({ activeSymbol: 'BINANCE:BTCUSDT' }),
  switchBottomTab: () => {},
};
sandbox.window = sandbox;
vm.createContext(sandbox);
// state.js — РЕАЛЬНЫЙ и ПЕРВЫМ (как в index.html); свои getCurrentList/switchList
// state.js переопределяет — заглушку теста возвращаем после загрузки.
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'state.js'), 'utf8'), sandbox);
vm.runInContext(`window.getCurrentList = () => ({ activeSymbol: 'BINANCE:BTCUSDT' });`, sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8'), sandbox);

const cryptoCalls = () => fetchLog.filter(f => String(f.url).includes('/api/news/crypto/'));
const waitUntil = async (cond, tries = 50) => {
  for (let i = 0; i < tries && !cond(); i++) await new Promise(r => setTimeout(r, 10));
};

(async () => {
  // --- 1. Крипто-ветка: BINANCE:BTCUSDT -> /api/news/crypto/BTCUSDT
  await sandbox.window.loadTickerNews('BINANCE:BTCUSDT', false);
  await new Promise(r => setTimeout(r, 0));

  const calls1 = cryptoCalls();
  assert(calls1.length === 1
         && calls1[0].url.includes('/api/news/crypto/BTCUSDT')
         && calls1[0].url.includes('force_refresh=false'),
    `Крипто-лента запрослена у /api/news/crypto/BTCUSDT (force_refresh=false) — получено ${calls1.map(f => f.url)}`);
  assert(!fetchLog.some(f => String(f.url).includes('/api/news/telegram/')
                         || String(f.url).includes('/api/news/us/')),
    'Крипто-тикер НЕ идёт в telegram/us-эндпоинты (раньше ветка пропускалась совсем)');
  const items = byId['news-list'].querySelectorAll('.news-item');
  assert(items.length === 2, 'Обе крипто-новости отрисованы как .news-item');
  assert(byId['news-list'].innerHTML.includes('data-link="https://finance.yahoo.com/news/btc-1"'),
    'data-link первой новости канонизирован');

  // --- 2. force_refresh пробрасывается в URL
  await sandbox.window.loadTickerNews('BINANCE:BTCUSDT', true);
  assert(cryptoCalls().at(-1).url.includes('/api/news/crypto/BTCUSDT?force_refresh=true'),
    '«Обновить» (force_refresh=true) пробрасывается в крипто-URL');

  // --- 3. revalidating=true -> scheduleNewsRefetch -> refresh/wait с префиксом
  cryptoRevalidating = true;
  const cryptoCallsBefore = cryptoCalls().length;
  await sandbox.window.loadTickerNews('BINANCE:BTCUSDT', false);
  // scheduleNewsRefetch зову без await — ждём лонг-полл и повторный запрос ленты
  await waitUntil(() => cryptoCalls().length >= cryptoCallsBefore + 2);
  assert(fetchLog.some(f => String(f.url).includes('/api/news/refresh/wait?ticker=')
                         && decodeURIComponent(String(f.url)).includes('ticker=BINANCE:BTCUSDT')),
    'Лонг-полл /api/news/refresh/wait уходит с ПОЛНЫМ ключом BINANCE:BTCUSDT (маршрутизация на бэкенде)');
  assert(cryptoCalls().length >= cryptoCallsBefore + 2,
    'После завершения фонового фетча крипто-лента перезапрошена (без перезагрузки страницы)');
  await waitUntil(() => byId['news-list'].innerHTML.includes('data-link="https://finance.yahoo.com/news/btc-2"'));
  assert(byId['news-list'].innerHTML.includes('data-link="https://finance.yahoo.com/news/btc-2"'),
    'Перезапрошенная лента отрисована');

  // --- 4. Пустая крипто-лента -> дружелюбное пустое состояние
  cryptoPosts.length = 0;
  await sandbox.window.loadTickerNews('BINANCE:ETHUSDT', false);
  assert(byId['news-list'].innerHTML.includes('Нет новостей по тикеру'),
    'Пустая крипто-лента: «Нет новостей по тикеру»');
  assert(cryptoCalls().at(-1).url.includes('/api/news/crypto/ETHUSDT'),
    'Другая пара уходит в тот же эндпоинт (/api/news/crypto/ETHUSDT)');

  // --- 5. РЕГРЕССИЯ: MOEX/US маршрутизация не сломана; USIDX подключён к Yahoo
  await sandbox.window.loadTickerNews('SBER', false);  // голый MOEX-тикер (legacy-строки)
  assert(fetchLog.some(f => String(f.url).includes('/api/news/telegram/SBER')),
    'Голый MOEX-тикер по-прежнему идёт в /api/news/telegram/');
  await sandbox.window.loadTickerNews('US:AAPL', false);
  assert(fetchLog.some(f => String(f.url).includes('/api/news/us/AAPL')),
    'US:AAPL по-прежнему идёт в /api/news/us/');
  // USIDX (индексы/сырьё/валюта Yahoo) — тот же эндпоинт, что у US-акций,
  // символ кодируется для path: '^GSPC' -> %5EGSPC, 'GC=F' -> GC%3DF
  await sandbox.window.loadTickerNews('USIDX:^GSPC', false);
  assert(fetchLog.some(f => String(f.url).includes('/api/news/us/%5EGSPC')),
    'USIDX:^GSPC идёт в /api/news/us/ с закодированным символом (%5EGSPC)');
  await sandbox.window.loadTickerNews('USIDX:GC=F', true);
  assert(fetchLog.some(f => String(f.url).includes('/api/news/us/GC%3DF?force_refresh=true')),
    'USIDX:GC=F кодирует «=» (%3D), force_refresh пробрасывается');
  assert(byId['news-list'].innerHTML.includes('data-link="https://finance.yahoo.com/news/aapl-1"'),
    'Лента индекса отрисована (US-мок вернул новости)');
  // Голый индекс Мосбиржи (legacy-строка без префикса) — Telegram-ветка
  await sandbox.window.loadTickerNews('IMOEX', false);
  assert(fetchLog.some(f => String(f.url).includes('/api/news/telegram/IMOEX')),
    'IMOEX идёт в /api/news/telegram/ (лента @newssmartlab по алиасам «индекс Мосбиржи»)');

  // --- 6. Избранное в крипто-ленте: POST несёт ПОЛНЫЙ тикер 'BINANCE:BTCUSDT'
  cryptoPosts.push(
    { title: 'Биткоин упал ниже $45 000', publisher: 'CCN', time: '01.10.2026 10:00', link: 'https://finance.yahoo.com/news/btc-1' },
  );
  await sandbox.window.loadTickerNews('BINANCE:BTCUSDT', false);
  await new Promise(r => setTimeout(r, 0));
  const firstLink = 'https://finance.yahoo.com/news/btc-1';
  const firstItem = byId['news-list'].querySelectorAll('.news-item').find(i => i.dataset.link === firstLink);
  const btn = firstItem.children[0];
  await sandbox.window.toggleNewsFavorite(encodeURIComponent(firstLink), btn);
  const postCall = fetchLog.find(f => f.method === 'POST' && f.url.includes('/api/news/favorite'));
  const body = JSON.parse(postCall.body);
  assert(body.favorite === true && body.ticker === 'BINANCE:BTCUSDT',
    `POST /api/news/favorite содержит тикер BINANCE:BTCUSDT (получено ${body.ticker})`);
  assert(favoritesStore[firstLink] && favoritesStore[firstLink].ticker === 'BINANCE:BTCUSDT',
    'Избранное крипто-новости сохранено на сервере с полным тикером');

  console.log(failures ? `\n${failures} TEST(S) FAILED` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})();
