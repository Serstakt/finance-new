// Тест тепловой карты «Главная» (js/heatmap.js).
// Прогоняет РЕАЛЬНЫЕ api.js + heatmap.js через node:vm с самописной
// DOM-эмуляцией и проверяет:
//   * squarified treemap ЗОН: покрытие ≈ 100%, без пересечений, aspect ratio ограничен;
//   * сетку плиток hmTileLayout: покрытие, порядок чтения во всех зонах одинаковый,
//     остаток ряда РАСПРЕДЕЛЯЕТСЯ по рядам (без плиток-переростков);
//   * classifyAssetType (зеркало классификации бэкенда);
//   * цветовую шкалу hmColor (нейтраль/знак/clamp/размах периода);
//   * загрузку состава всех списков (дедуп тикеров) и источники данных
//     по периодам: «день» → /api/prices/batch c фолбэком последней сессии
//     (/api/heatmap/changes?period=day) + бейдж «Рынки закрыты»,
//     «неделя» → /api/heatmap/changes?period=week;
//   * рендер зон/плиток (лаконичные подписи USIDX и крипты), пороги
//     читаемости, пометку partial;
//   * клик-роутинг symbol → список (тот же путь, что клик по строке watchlist).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

// ---------- Мини-DOM (минимум для heatmap.js) ----------
class Node {
  constructor(tag) {
    this.tagName = (tag || '').toUpperCase();
    this._kids = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this._classes = new Set();
    this.listeners = {};
    this._text = '';
    this._html = '';
    this.id = '';
    this.offsetWidth = 120;   // для расчёта позиции тултипа
    this.offsetHeight = 60;
    this.clientWidth = 600;   // дефолт для зон групп (тест перезадаёт area явно)
    this.clientHeight = 380;
  }
  get children() { return this._kids; }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  classList = {
    add: (...c) => c.forEach(x => this._classes.add(x)),
    remove: (...c) => c.forEach(x => this._classes.delete(x)),
    toggle: (c, force) => { const on = force === undefined ? !this._classes.has(c) : !!force; on ? this._classes.add(c) : this._classes.delete(c); return on; },
    contains: (c) => this._classes.has(c),
  };
  get textContent() { return this._text || (this._html ? this._html.replace(/<[^>]*>/g, '') : ''); }
  set textContent(v) { this._kids = []; this._text = String(v); this._html = ''; }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._kids = []; this._html = String(v); this._text = ''; }
  appendChild(n) {
    if (n.parentNode) n.remove();
    n.parentNode = this;
    this._kids.push(n);
    return n;
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode._kids.indexOf(this);
    if (i >= 0) this.parentNode._kids.splice(i, 1);
    this.parentNode = null;
  }
  setAttribute(k, v) { if (k === 'class') this.className = v; if (k === 'id') this.id = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  closest(sel) {
    const cls = sel.replace(/^\./, '');
    let n = this;
    while (n) { if (n._classes.has(cls)) return n; n = n.parentNode; }
    return null;
  }
  _descendants(out) { for (const c of this._kids) { out.push(c); c._descendants(out); } return out; }
  querySelector(sel) {
    if (!sel.startsWith('.')) return null;
    const cls = sel.slice(1);
    return this._descendants([]).find(n => n._classes.has(cls)) || null;
  }
}

// ---------- Окружение ----------
const nodesById = {};
function makeEl(id, tag) { const e = new Node(tag); e.id = id; nodesById[id] = e; return e; }
const area = makeEl('watchlist-heatmap', 'div');
area.clientWidth = 800;
area.clientHeight = 400;
const tooltip = makeEl('heatmap-tooltip', 'div');
const sessionBadge = makeEl('heatmap-session-badge', 'span');

// Кнопки периода и сортировки — document.querySelectorAll(...) возвращает их
const periodBtns = ['day', 'week', 'month'].map(p => {
  const b = new Node('button');
  b.className = p === 'day' ? 'hm-period-btn active' : 'hm-period-btn';
  b.dataset.period = p;
  return b;
});
const sortBtns = ['list', 'gainers', 'losers'].map(s => {
  const b = new Node('button');
  b.className = s === 'list' ? 'hm-sort-btn active' : 'hm-sort-btn';
  b.dataset.sort = s;
  return b;
});

const storage = {};
const sandbox = {
  console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); }, removeItem: (k) => { delete storage[k]; } },
  sessionStorage: { getItem: () => 'home', setItem() {}, removeItem() {} },
  document: {
    hidden: false,
    getElementById: (id) => nodesById[id] || null,
    createElement: (tag) => new Node(tag),
    querySelectorAll: (sel) => {
      if (sel === '.hm-period-btn') return periodBtns;
      if (sel === '.hm-sort-btn') return sortBtns;
      return [];
    },
    addEventListener() {},
    body: new Node('body'),
    head: new Node('head'),
  },
  location: { protocol: 'http:', port: '8000' },
  // heatmap.js читает мобильный tier и touch-only режим через matchMedia
  matchMedia: (q) => ({
    matches: false,
    media: String(q),
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {},
  }),
  innerWidth: 1200, innerHeight: 800,
  addEventListener() {}, // window.addEventListener('resize') в bindHeatmapEvents
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
  Date, Math, JSON, Promise, encodeURIComponent, Map, Set, String, Number, Object, Array, RegExp, Infinity,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// заглушки приложений вокруг карты
vm.runInContext(`
  window.appState = {
    activeListId: 'default',
    lists: {
      default: { name: 'Основной', tickers: ['MOEX:SBER', 'MOEX:IMOEX'], activeSymbol: 'MOEX:SBER', collapsedSections: [] },
      crypto: { name: 'Крипта', tickers: ['BINANCE:BTCUSDT'], activeSymbol: '', collapsedSections: [] },
    },
    favorites: {}, notes: {},
  };
  window.getCurrentList = () => appState.lists[appState.activeListId];
  window.navigateTo = (page) => navCalls.push(page);
  window.switchList = (id) => switchCalls.push(id);
  window.syncListWithDb = async () => {};
  window.setActiveSymbolInDb = (listId, sym, immediate) => { activeSymCalls.push([listId, sym, !!immediate]); return true; };
  window.createChart = (sym) => { createChartCalls.push(sym); };
  window.findListWithTicker = () => null;
  window.log = () => {};
  window.navCalls = []; window.switchCalls = []; window.activeSymCalls = []; window.createChartCalls = [];
`, sandbox);

// Ответы «сети»: тест кладёт payload в очередь по подстроке URL.
const urlLog = [];
const responses = [
  { match: 'watchlists/symbols', body: { symbols_by_list: {
    default: ['MOEX:GAZP', 'MOEX:SBER', 'MOEX:IMOEX', 'USIDX:^GSPC', 'MOEX:BYNRUB_TOM'], // GAZP в списке ПЕРВЫЙ —
    // важно для сортировки: порядок «по списку» [GAZP, SBER] отличим от «роста»
    crypto: ['BINANCE:BTCUSDT', 'MOEX:SBER'], // SBER в двух списках — проверка дедупа
  } } },
  { match: 'prices/batch', body: { prices: {
    // Live changeDay есть только у SBER — остальные тикеры «вне торгов»:
    // их окраску «День» берёт из фолбэка последней сессии (period=day ниже)
    'MOEX:GAZP': { symbol: 'MOEX:GAZP', price: 120.4, changeDay: null, changeValue: -3.7 },
    'MOEX:SBER': { symbol: 'MOEX:SBER', price: 254.5, changeDay: 1.5, changeValue: 3.8 },
    'MOEX:IMOEX': { symbol: 'MOEX:IMOEX', price: 3200, changeDay: null, changeValue: -19 },
    'USIDX:^GSPC': { symbol: 'USIDX:^GSPC', price: 6800, changeDay: null, changeValue: 27 },
    'BINANCE:BTCUSDT': { symbol: 'BINANCE:BTCUSDT', price: 96000, changeDay: null, changeValue: 190 },
    'MOEX:BYNRUB_TOM': { symbol: 'MOEX:BYNRUB_TOM', price: 27.5, changeDay: null, changeValue: 0.1 },
  } } },
  { match: 'period=day', body: { changes: {
    // Свечной расчёт последней сессии — фолбэк для тикеров без changeDay
    'MOEX:GAZP': { changePct: -5, partial: false },
    'MOEX:SBER': { changePct: 2, partial: false },   // есть live — не используется
    'MOEX:IMOEX': { changePct: -1, partial: false },
    'USIDX:^GSPC': { changePct: 1.2, partial: false },
    'BINANCE:BTCUSDT': { changePct: 0.5, partial: false },
    'MOEX:BYNRUB_TOM': { changePct: 0.37, partial: false },
  } } },
  { match: 'period=week', body: { changes: {
    'MOEX:GAZP': { changePct: -30, partial: false },
    'MOEX:SBER': { changePct: 5, partial: true },
    'MOEX:IMOEX': { changePct: -2, partial: false },
    'USIDX:^GSPC': { changePct: 3, partial: false },
    'BINANCE:BTCUSDT': { changePct: -12.5, partial: false },
    'MOEX:BYNRUB_TOM': { changePct: 1.1, partial: false },
  } } },
];
sandbox.fetch = async (url) => {
  urlLog.push(String(url));
  const hit = responses.find(r => String(url).includes(r.match));
  return { ok: !!hit, status: hit ? 200 : 404, json: async () => (hit ? hit.body : {}) };
};

// реальные исходники
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'heatmap.js'), 'utf8'), sandbox);

// алиас для вызовов window.* из этого файла (sandbox.window === sandbox)
const window = sandbox.window;

// ---------- 1. SQUARIFIED TREEMAP (чистая математика, без DOM) ----------
{
  const entries = Array.from({ length: 24 }, (_, i) => ({ key: 'k' + i, weight: 1 }));
  const rects = window.hmSquarify(entries, { x: 0, y: 0, w: 800, h: 400 });
  assert(rects.length === 24, 'squarify: все элементы размещены');
  const total = rects.reduce((s, r) => s + r.w * r.h, 0);
  assert(Math.abs(total - 800 * 400) / (800 * 400) < 0.01, 'squarify: покрытие ≈ 100%');
  let overlap = false, maxRatio = 0;
  for (let i = 0; i < rects.length; i++) {
    const a = rects[i];
    for (let j = i + 1; j < rects.length; j++) {
      const b = rects[j];
      if (a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6 &&
          a.y < b.y + b.h - 1e-6 && b.y < a.y + a.h - 1e-6) overlap = true;
    }
    maxRatio = Math.max(maxRatio, a.w / a.h, a.h / a.w);
  }
  assert(!overlap, 'squarify: нет пересечений');
  assert(maxRatio <= 8, `squarify: aspect ratio ограничен (max ${maxRatio.toFixed(2)} <= 8)`);
  const weights = [{ key: 'a', weight: 4 }, { key: 'b', weight: 1 }];
  const rw = window.hmSquarify(weights, { x: 0, y: 0, w: 400, h: 200 });
  const big = rw.find(r => r.key === 'a'), small = rw.find(r => r.key === 'b');
  assert(big && small && Math.abs(big.w * big.h / (small.w * small.h) - 4) < 0.05,
    'squarify: площади пропорциональны весам (4:1)');

  // preserveOrder: порядок entries задаёт порядок раскладки без пересортировки
  // по весу — первый (мелкий) элемент занимает левый край карты, зоны карты
  // кладутся в заданном GROUP_ORDER
  const ordered = window.hmSquarify(
    [{ key: 'first', weight: 1 }, { key: 'second', weight: 4 }],
    { x: 0, y: 0, w: 400, h: 200 }, { preserveOrder: true });
  const first = ordered.find(r => r.key === 'first'), second = ordered.find(r => r.key === 'second');
  assert(first && first.x === 0 && first.y === 0 && second && second.x >= first.x + first.w - 0.01,
    'squarify: preserveOrder держит порядок entries (первый — левый край)');
  const oTotal = ordered.reduce((s, r) => s + r.w * r.h, 0);
  assert(Math.abs(oTotal - 400 * 200) / (400 * 200) < 0.01,
    'squarify: preserveOrder — покрытие ≈ 100%');
}

// ---------- 1.5 РАСКЛАДКА ПЛИТОК ЗОНЫ (hmTileLayout, равные площади) ----------
// Плитки раскладываются сеткой, а не squarify: направление чтения должно быть
// ОДИНАКОВЫМ во всех зонах (слева направо, сверху вниз) — иначе сортировка
// «Рост/Падение» в зонах RUS и USA выглядела по-разному.
{
  const syms = Array.from({ length: 7 }, (_, i) => 'S' + i);
  const rects = window.hmTileLayout(syms, { x: 0, y: 0, w: 700, h: 350 });
  assert(rects.length === 7, 'сетка: все плитки размещены');
  const total = rects.reduce((s, r) => s + r.w * r.h, 0);
  assert(Math.abs(total - 700 * 350) / (700 * 350) < 0.01, 'сетка: покрытие ≈ 100%');
  let overlap = false;
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6 &&
          a.y < b.y + b.h - 1e-6 && b.y < a.y + a.h - 1e-6) overlap = true;
    }
  }
  assert(!overlap, 'сетка: нет пересечений');
  // 7 плиток в 700×350 → 4 колонки × 2 ряда; порядок чтения — как текст
  const byKey = Object.fromEntries(rects.map(r => [r.key, r]));
  const row0 = ['S0', 'S1', 'S2', 'S3'], row1 = ['S4', 'S5', 'S6'];
  const sameY = (k1, k2) => Math.abs(byKey[k1].y - byKey[k2].y) < 1e-6;
  const xAsc = (k1, k2) => byKey[k1].x < byKey[k2].x;
  assert(row0.every((k, i) => i === 0 || (sameY(row0[i - 1], k) && xAsc(row0[i - 1], k))),
    'сетка: первый ряд читается слева направо');
  assert(row1.every((k, i) => i === 0 || (sameY(row1[i - 1], k) && xAsc(row1[i - 1], k)))
         && byKey.S4.y > byKey.S0.y && xAsc('S3', 'S4') === false,
    'сетка: второй ряд ниже первого — чтение сверху вниз');
  assert(byKey.S6.x + byKey.S6.w > 700 - 1e-6,
    'сетка: последний неполный ряд растянут на всю ширину (без пустот)');
  // Пропорциональная зона (высокая и узкая) — тот же порядок чтения
  const tall = window.hmTileLayout(Array.from({ length: 13 }, (_, i) => 'T' + i),
    { x: 0, y: 0, w: 300, h: 550 });
  const tallByKey = Object.fromEntries(tall.map(r => [r.key, r]));
  assert(tallByKey.T0.x < tallByKey.T1.x && Math.abs(tallByKey.T0.y - tallByKey.T1.y) < 1e-6
         && tallByKey.T3.y > tallByKey.T0.y,
    'сетка: в узкой высокой зоне порядок тот же (слева направо, сверху вниз)');
  // Одиночная плитка занимает всю зону
  const one = window.hmTileLayout(['X'], { x: 0, y: 0, w: 500, h: 100 });
  assert(one.length === 1 && Math.abs(one[0].w - 500) < 1e-6 && Math.abs(one[0].h - 100) < 1e-6,
    'сетка: одиночная плитка занимает всю зону');
  // Остаток РАСПРЕДЕЛЯЕТСЯ по рядам: 6 плиток в 600×200 (4 колонки по старой
  // формуле) -> два ряда по 3, плитки равные; раньше нижний ряд съёживался до
  // двух плиток двойной ширины
  const rem = window.hmTileLayout(['R0', 'R1', 'R2', 'R3', 'R4', 'R5'],
    { x: 0, y: 0, w: 600, h: 200 });
  const remRow = (k) => rem.find(r => r.key === k);
  assert(rem.length === 6, 'сетка-остаток: все плитки размещены');
  assert(Math.abs(remRow('R0').w - 200) < 1e-6 && Math.abs(remRow('R3').w - 200) < 1e-6,
    `сетка-остаток: ряды выровнены (3+3), без переростков (ширины ${remRow('R0').w} / ${remRow('R3').w})`);
  assert(Math.abs(remRow('R0').y - remRow('R1').y) < 1e-6
         && remRow('R3').y > remRow('R0').y,
    'сетка-остаток: чтение слева направо, ряды сверху вниз');
  const remCoverage = rem.reduce((s, r) => s + r.w * r.h, 0);
  assert(Math.abs(remCoverage - 600 * 200) / (600 * 200) < 1e-6,
    'сетка-остаток: покрытие зоны 100% (без пустот)');
}

// ---------- 2. ТИП АКТИВА ----------
assert(window.classifyAssetType('BINANCE:BTCUSDT') === 'crypto', 'тип: BINANCE: -> крипта');
assert(window.classifyAssetType('MOEX:IMOEX') === 'index', 'тип: IMOEX -> индекс');
assert(window.classifyAssetType('IMOEX') === 'index', 'тип: индекс без префикса');
assert(window.classifyAssetType('USD000UTSTOM') === 'currency', 'тип: валютная пара');
assert(window.classifyAssetType('MOEX:CNYRUB') === 'currency', 'тип: *RUB -> валюта');
assert(window.classifyAssetType('MOEX:SBER') === 'stock', 'тип: SBER -> акция');
// RUS и USA в РАЗНЫХ зонах: US:-префикс — своя зона «us-stock» (раньше
// складывался в общую с MOEX-акциями зону «stock» и списки перемешивались)
assert(window.classifyAssetType('US:MSFT') === 'us-stock', 'тип: US:MSFT -> акция США (отдельная зона)');
assert(window.classifyAssetType('MOEX:SBER') !== window.classifyAssetType('US:MSFT'),
  'тип: MOEX- и US-акции не попадают в одну зону');

// ---------- 3. ЦВЕТ hmColor ----------
assert(window.hmColor(null, 'day') === '#454b59', 'цвет: нет данных — нейтральный серый');
assert(window.hmColor(0, 'day') === 'rgb(62, 67, 79)', 'цвет: 0 — нейтральный базовый');
const up = window.hmColor(2, 'day'), down = window.hmColor(-2, 'day');
// Максимум шкалы смягчён (soften 0.07 к нейтрали базы): не чистые #26a69a/#ef5350,
// но насыщеннее прежнего 0.15 — слабые движения заметнее
assert(up.startsWith('rgb(40'), 'цвет: +lim — смягчённый зелёный rgb(40,159,149)');
assert(down.startsWith('rgb(227'), 'цвет: -lim — смягчённый красный rgb(227,82,80)');
assert(window.hmColor(99, 'day') === window.hmColor(2, 'day'), 'цвет: clamp по размаху периода');
assert(window.hmColor(2, 'week') !== window.hmColor(2, 'day'), 'цвет: размах зависит от периода');

// ---------- 4. ЗАГРУЗКА СОСТАВА СПИСКОВ (дедуп) ----------
(async () => {
  await window.loadHeatmap();
  assert(urlLog.some(u => u.includes('/api/watchlists/symbols')), 'загрузка: GET /api/watchlists/symbols уходит');
  const syms = window.collectHeatmapSymbols ? await window.collectHeatmapSymbols() : [];
  // collectHeatmapSymbols возвращает массив {symbol, lists}; после loadHeatmap он уже собран
  assert(syms.length === 6, `дедуп: SBER в двух списках не задваивается (6 уникальных, получено ${syms.length})`);
  const sber = syms.find(s => s.symbol === 'MOEX:SBER');
  assert(sber && sber.lists.length === 2, 'дедуп: SBER знает оба списка');

  // ---------- 5. РЕНДЕР: ЗОНЫ И ПЛИТКИ ----------
  // let: после сортировочных пересборок (6.5) ссылки обновляются на живые узлы
  let groups = area.children.filter(c => c._classes.has('hm-group'));
  // Типы в тестовых данных: stock (GAZP+SBER), index (IMOEX+^GSPC),
  // crypto (BTCUSDT), currency (BYNRUB_TOM)
  assert(groups.length === 4, `рендер: четыре зоны по типам активов (получено ${groups.length})`);
  let allTiles = [];
  const areaProblems = [];
  for (const g of groups) {
    const inner = g.querySelector('.hm-group-area');
    const tiles = inner.children.filter(c => c._classes.has('hm-tile'));
    allTiles.push(...tiles);
    const sum = tiles.reduce((s, t) => s + parseFloat(t.style.width) * parseFloat(t.style.height), 0);
    const box = inner.clientWidth * inner.clientHeight;
    if (Math.abs(sum - box) / box > 0.01) areaProblems.push(box);
  }
  assert(allTiles.length === 6, `рендер: 6 плиток (получено ${allTiles.length})`);
  assert(areaProblems.length === 0, 'рендер: плитки зоны покрывают её без пустот');
  const labels = groups.map(g => g.querySelector('.hm-group-label').textContent);
  assert(labels.some(l => l.startsWith('Крипта')), 'рендер: зона «Крипта» подписана');
  assert(labels.some(l => /Акции|Индексы/.test(l)), 'рендер: зоны акций/индексов подписаны');

  // Подписи плиток — те же лаконичные названия, что в строках Watchlist
  // (словарь USIDX_DISPLAY в api.js): код Yahoo '^GSPC' не показывается
  const spxTile = allTiles.find(t => t.dataset.symbol === 'USIDX:^GSPC');
  assert(!!spxTile && spxTile.querySelector('.hm-ticker').textContent === 'SPX',
    `рендер: плитка USIDX:^GSPC подписана «SPX» (получено «${spxTile && spxTile.querySelector('.hm-ticker').textContent}»)`);
  const imoexTile = allTiles.find(t => t.dataset.symbol === 'MOEX:IMOEX');
  assert(!!imoexTile && imoexTile.querySelector('.hm-ticker').textContent === 'IMOEX',
    `рендер: MOEX-индекс остаётся как есть (получено «${imoexTile && imoexTile.querySelector('.hm-ticker').textContent}»)`);
  const sberTileLbl = allTiles.find(t => t.dataset.symbol === 'MOEX:SBER');
  assert(!!sberTileLbl && sberTileLbl.querySelector('.hm-ticker').textContent === 'SBER',
    'рендер: MOEX-акция остаётся как есть (SBER)');
  const btcTileLbl = allTiles.find(t => t.dataset.symbol === 'BINANCE:BTCUSDT');
  assert(!!btcTileLbl && btcTileLbl.querySelector('.hm-ticker').textContent === 'BTC',
    `рендер: криптопара без суффикса USDT (получено «${btcTileLbl && btcTileLbl.querySelector('.hm-ticker').textContent}»)`);
  assert(labels.some(l => l.startsWith('Валюты')), 'рендер: зона «Валюты» подписана');
  // MOEX-пара: settlement-суффикс на плитке не показывается — код пары как в TV
  const bynTile = allTiles.find(t => t.dataset.symbol === 'MOEX:BYNRUB_TOM');
  assert(!!bynTile && bynTile.querySelector('.hm-ticker').textContent === 'BYNRUB',
    `рендер: MOEX:BYNRUB_TOM подписан «BYNRUB» (получено «${bynTile && bynTile.querySelector('.hm-ticker').textContent}»)`);
  // Тултип: заголовок — код пары, подзаголовок — 'BYN/RUB' и сырой тикер
  window.showHeatmapTooltip('MOEX:BYNRUB_TOM', 10, 10);
  const fxTipHtml = tooltip._html || '';
  assert(fxTipHtml.includes('>BYNRUB<') && fxTipHtml.includes('BYN/RUB') && fxTipHtml.includes('BYNRUB_TOM'),
    'тултип: MOEX-пара — заголовок «BYNRUB», подзаголовок «BYN/RUB · BYNRUB_TOM»');
  // Минимальный вес зоны: на тестовых данных зоны крошечные (2/2/1 тикера) —
  // все подняты до MIN_ZONE_WEIGHT, раскладка по-прежнему без пустот
  assert(areaProblems.length === 0, 'рендер: минимальный вес зон не ломает покрытие');

  // ---------- 6. ПЕРИОД «ДЕНЬ»: цены из /api/prices/batch + фолбэк сессии ----------
  assert(urlLog.some(u => u.includes('/api/prices/batch')), 'день: цены из /api/prices/batch');
  assert(urlLog.some(u => u.includes('period=day')),
    'день: фолбэк последней сессии — GET /api/heatmap/changes?period=day');
  assert(window.hmPeriodChangeOf('MOEX:SBER') === 1.5,
    'день: live changeDay приоритетнее фолбэка');
  assert(window.hmPeriodChangeOf('MOEX:GAZP') === -5,
    `день: без changeDay цвет от последней сессии (получено ${window.hmPeriodChangeOf('MOEX:GAZP')})`);
  assert(window.hmPeriodChangeOf('BINANCE:BTCUSDT') === 0.5,
    'день: крипта вне торгов — от последней сессии');
  let sberTile = allTiles.find(t => t.dataset.symbol === 'MOEX:SBER');
  assert(sberTile.style.background === window.hmColor(1.5, 'day'), 'день: плитка окрашена hmColor(changeDay)');
  const gazpTile = allTiles.find(t => t.dataset.symbol === 'MOEX:GAZP');
  assert(gazpTile.style.background === window.hmColor(-5, 'day'),
    'день: плитка без changeDay окрашена значением сессии');
  assert(!sberTile._classes.has('hm-partial'), 'день: пометки partial нет');

  // Бейдж «Рынки закрыты»: большинство тикеров в фолбэке — плашка видна
  assert(!sessionBadge.hidden && sessionBadge.textContent.includes('Часть рынков закрыта'),
    `день: бейдж «часть рынков закрыта» (hidden=${sessionBadge.hidden}, «${sessionBadge.textContent}»)`);
  // ... а при live-торгах у большинства — скрыт (проверяется ниже на неделе)

  // Тултип «Дня»: тикер на фолбэке помечен «по последней сессии», live — без пометки
  window.showHeatmapTooltip('MOEX:GAZP', 100, 100);
  assert((tooltip.innerHTML || '').includes('последнюю торговую сессию'),
    'tooltip: плитка на фолбэке помечена «вне торгов»');
  window.hideHeatmapTooltip();
  window.showHeatmapTooltip('MOEX:SBER', 100, 100);
  assert(!((tooltip.innerHTML || '').includes('последнюю торговую сессию')),
    'tooltip: live-тикер без пометки «вне торгов»');
  window.hideHeatmapTooltip();

  // Текущая цена на плитке (правый нижний угол, .hm-price)
  const sberPriceEl = sberTile.querySelector('.hm-price');
  assert(!!sberPriceEl && sberPriceEl.textContent.includes('254,5'),
    `день: цена на плитке SBER (получено «${sberPriceEl && sberPriceEl.textContent}»)`);
  const btcPriceEl = allTiles.find(t => t.dataset.symbol === 'BINANCE:BTCUSDT').querySelector('.hm-price');
  assert(!!btcPriceEl && btcPriceEl.textContent.includes('96'),
    'день: цена крипты на плитке BTCUSDT');

  // ---------- 6.5 СОРТИРОВКА ПЛИТОК (внутри зоны «Акции»: GAZP -5, SBER +1.5) ----------
  // Порядок читаем каждый раз ЗАНОВО из area: renderHeatmap пересобирает
  // DOM, старые ссылки на группы/плитки открепляются (как в реальном браузере).
  const stockOrder = () => {
    const g = area.children.filter(c => c._classes.has('hm-group'))
      .find(gr => gr.querySelector('.hm-group-area').children
        .some(c => c.dataset.symbol === 'MOEX:SBER'));
    return g.querySelector('.hm-group-area').children
      .filter(c => c._classes.has('hm-tile')).map(c => c.dataset.symbol);
  };

  assert(JSON.stringify(stockOrder()) === JSON.stringify(['MOEX:GAZP', 'MOEX:SBER']),
    `сортировка «По списку»: как в watchlist — GAZP первый (получено ${stockOrder()})`);

  window.setHeatmapSort('gainers');
  assert(JSON.stringify(stockOrder()) === JSON.stringify(['MOEX:SBER', 'MOEX:GAZP']),
    `сортировка «Рост ↓»: SBER (+1,5%) перед GAZP (-5%) (получено ${stockOrder()})`);
  assert(storage['heatmap_sort'] === 'gainers', 'сортировка: режим сохранён в localStorage');
  assert(sortBtns.find(b => b.dataset.sort === 'gainers')._classes.has('active'),
    'сортировка: кнопка «Рост ↓» активна');

  window.setHeatmapSort('losers');
  assert(JSON.stringify(stockOrder()) === JSON.stringify(['MOEX:GAZP', 'MOEX:SBER']),
    `сортировка «Падение ↑»: GAZP (-5%) перед SBER (+1,5%) (получено ${stockOrder()})`);

  window.setHeatmapSort('list');
  assert(JSON.stringify(stockOrder()) === JSON.stringify(['MOEX:GAZP', 'MOEX:SBER']),
    'сортировка: возврат к «По списку» восстанавливает порядок списков');

  // Серия пересборок карты позади — обновляем ссылки на живые узлы для секций ниже
  groups = area.children.filter(c => c._classes.has('hm-group'));
  allTiles = [];
  for (const g of groups) {
    const inner = g.querySelector('.hm-group-area');
    allTiles.push(...inner.children.filter(c => c._classes.has('hm-tile')));
  }
  sberTile = allTiles.find(t => t.dataset.symbol === 'MOEX:SBER');

  // ---------- 7. ПЕРИОД «НЕДЕЛЯ»: /api/heatmap/changes ----------
  urlLog.length = 0;
  window.setHeatmapPeriod('week');
  await Promise.resolve(); await Promise.resolve(); await new Promise(r => setTimeout(r, 0));
  assert(storage['heatmap_period'] === 'week', 'период: выбор сохранён в localStorage');
  assert(urlLog.some(u => u.includes('/api/heatmap/changes') && u.includes('period=week')),
    'неделя: GET /api/heatmap/changes?period=week уходит');
  assert(urlLog.some(u => u.includes('/api/prices/batch')),
    'неделя: цены тоже обновляются (плитка показывает текущую цену во всех периодах)');
  assert(window.hmPeriodChangeOf('MOEX:SBER') === 5, 'неделя: значение из свечного расчёта');
  assert(sberTile._classes.has('hm-partial'), 'неделя: partial-плитка помечена пунктиром');
  assert(sberTile.style.background === window.hmColor(5, 'week'), 'неделя: плитка перекрашена по новой шкале');
  const btcTile = allTiles.find(t => t.dataset.symbol === 'BINANCE:BTCUSDT');
  assert(btcTile.style.background === window.hmColor(-12.5, 'week'), 'неделя: clamp -12.5 на шкале ±7 — как -7');
  assert(periodBtns.find(b => b.dataset.period === 'week')._classes.has('active'), 'период: кнопка «Неделя» активна');
  assert(!periodBtns.find(b => b.dataset.period === 'day')._classes.has('active'), 'период: кнопка «День» неактивна');

  // ---------- 8. ПОРОГИ ЧИТАЕМОСТИ ----------
  // 48×56: меньше порогов цены (70×48) и % (62×42), больше порога тикера (42×26)
  sberTile.style.width = '48px'; sberTile.style.height = '56px';
  window.updateHeatmapColors();
  assert(sberTile._classes.has('no-change') && sberTile._classes.has('no-price')
    && !sberTile._classes.has('no-label'),
    'пороги: узкая плитка прячет % и цену, но держит тикер');
  sberTile.style.width = '20px'; sberTile.style.height = '12px';
  window.updateHeatmapColors();
  assert(sberTile._classes.has('no-label'), 'пороги: мелкая плитка без подписей (только цвет)');

  // ---------- 9. TOOLTIP ----------
  window.showHeatmapTooltip('MOEX:SBER', 100, 100);
  const tipHtml = tooltip.innerHTML || '';
  assert(tipHtml.includes('SBER'), 'tooltip: тикер показан');
  assert(tipHtml.includes('За неделю'), 'tooltip: подпись периода');
  assert(tipHtml.includes('частичный'), 'tooltip: пометка частичного расчёта');
  window.hideHeatmapTooltip();
  assert(tooltip.style.display === 'none', 'tooltip: скрывается по mouseleave');

  // Тултип USIDX-индекса: короткое имя как на плитке + полное название
  // инструмента и сырой тикер в подзаголовке (по нему ищут на Yahoo/TV)
  window.showHeatmapTooltip('USIDX:^GSPC', 100, 100);
  const spxTip = tooltip.innerHTML || '';
  assert(spxTip.includes('SPX'), 'tooltip: USIDX:^GSPC показан как «SPX»');
  // Полное имя экранируется (escapeHtml из js/utils.js, как в браузере):
  // «S&P» в innerHTML хранится как «S&amp;P»
  assert(spxTip.includes('S&amp;P 500 Index'), 'tooltip: полное имя инструмента');
  assert(spxTip.includes('^GSPC'), 'tooltip: сырой код Yahoo — в подзаголовке');
  window.hideHeatmapTooltip();

  // Смена периода «неделя» скрывает бейдж «Рынки закрыты» (он только у «Дня»)
  assert(sessionBadge.hidden, 'бейдж сессии: скрыт вне периода «День»');

  // ---------- 10. КЛИК ПО ПЛИТКЕ -> WATCHLIST ----------
  // (а) тикер уже в активном списке
  window.openHeatmapSymbol('MOEX:SBER');
  assert(window.navCalls.includes('watchlist'), 'клик: переход на Watchlist');
  assert(window.createChartCalls.includes('MOEX:SBER'), 'клик: график открывается');
  assert(window.activeSymCalls.some(c => c[0] === 'default' && c[1] === 'MOEX:SBER'),
    'клик: активный тикер сохраняется в БД');

  // (б) тикер из другого списка — переключение списка
  window.navCalls.length = 0; window.switchCalls.length = 0;
  window.openHeatmapSymbol('BINANCE:BTCUSDT');
  assert(window.navCalls.includes('watchlist'), 'клик (чужой список): переход на Watchlist');
  assert(window.switchCalls.includes('crypto'), `клик (чужой список): switchList('crypto') уходит`);
  assert(window.activeSymCalls.some(c => c[0] === 'crypto' && c[1] === 'BINANCE:BTCUSDT'),
    'клик (чужой список): активный тикер пишется в тот же список');

  if (failures) { console.error(`\n${failures} TEST(S) FAILED`); process.exit(1); }
  console.log('\nALL TESTS PASSED');
  process.exit(0);
})().catch(e => { console.error('CRASH:', e); process.exit(1); });
