// Регрессионный тест: сортировка колонок таблицы позиций раздела ПОРТФЕЛЬ.
// Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm с мини-DOM:
// initPortfolioTableSort оборачивает th[data-sort] в .column-header со
// стрелками, клик по заголовку переключает asc/desc, строки tbody
// пересортировываются, сортировка переживает перерисовку (renderPortfolio),
// позиция без цены уходит в конец asc-сортировки. Подсветка заголовков
// скоупится таблицей портфеля и не должна трясти чужие .column-header.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM (достаточный для кода сортировки) ----------
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    dataset: {},
    listeners: {},
    kids: [],
    _classes: new Set(),
    _html: '',
    _text: '',
    get className() { return [...this._classes].join(' '); },
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
    classList: {
      add(...c) { c.forEach(x => el._classes.add(x)); },
      remove(...c) { c.forEach(x => el._classes.delete(x)); },
      toggle(c, force) {
        const on = force === undefined ? !el._classes.has(c) : !!force;
        on ? el._classes.add(c) : el._classes.delete(c);
        return on;
      },
      contains(c) { return el._classes.has(c); },
    },
    set innerHTML(v) { this._html = String(v); this._text = ''; },
    get innerHTML() { return this._html; },
    set textContent(v) { this._text = String(v); this._html = ''; },
    get textContent() { return this._text || this._html.replace(/<[^>]*>/g, ''); },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    appendChild(c) { this.kids.push(c); return c; },
    click() { (this.listeners.click || []).forEach(fn => fn()); },
  };
  return el;
}

// Заголовки таблицы портфеля — как в index.html (текст + data-sort)
const theads = [
  ['Тикер', 'ticker'], ['Количество', 'quantity'], ['Средняя цена', 'avg_price'],
  ['Текущая цена', 'current_price'], ['Стоимость', 'value'], ['% от портфеля', 'weight_pct'],
  ['P&L', 'pnl'], ['P&L %', 'pnl_pct'],
].map(([label, field]) => {
  const th = makeEl('th');
  th.textContent = label;
  th.dataset.sort = field;
  return th;
});
// Чужой .column-header вне таблицы портфеля (watchlist) — сортировка
// портфеля не должна трогать его подсветку
const foreignHeader = makeEl('div');
foreignHeader.className = 'column-header active';
foreignHeader.dataset.sort = 'price';
foreignHeader.dataset.dir = 'desc';

const tbody = makeEl('tbody');

const documentStub = {
  addEventListener() {},
  getElementById: (id) => (id === 'portfolio-tbody' ? tbody : null),
  querySelectorAll: (sel) => {
    if (sel.includes('portfolio-table')) {
      return sel.includes('column-header')
        ? theads.map(th => th.kids[0])                            // подсветка заголовков портфеля
        : theads;                                                 // th[data-sort] при инициализации
    }
    // Чужие .column-header (watchlist) отдаём только на запросы подсветки —
    // служебные селекторы (пилюли фильтра бумаг, input[data-decimal]) их не видят
    if (sel.includes('column-header')) return [foreignHeader];
    return [];
  },
  createElement: (tag) => makeEl(tag),
};

// ---------- Окружение ----------
const sandbox = {
  console,
  document: documentStub,
  API_BASE: '',
  log: () => {},
  // Заглушки рендера строки (реальные живут в ui.js/api.js и тянут DOM)
  formatPriceAuto: (v) => String(v),
  // formatQuantity/formatPctRu (js/portfolio.js) срезают хвостовые нули им
  trimTrailingZeros: (s) => s,
  buildLogoHtml: (_sym, base) => `<span>${base}</span>`,
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);

// --- Фикстура: намеренно НЕ отсортированные позиции ---
// NOPRICE без current_price — проверка ухода в конец asc-сортировки
const POSITIONS = [
  { symbol: 'MOEX:SBER', quantity: 10, avg_price: 250, current_price: 300,
    pnl: 500, pnl_pct: 20, weight_pct: 60, sector: 'Финансовый сектор' },
  { symbol: 'MOEX:GAZP', quantity: 5, avg_price: 120, current_price: 100,
    pnl: -100, pnl_pct: -16.67, weight_pct: 10, sector: 'Энергетика' },
  { symbol: 'BINANCE:BTCUSDT', quantity: 1, avg_price: 1000, current_price: 1500,
    pnl: 500, pnl_pct: 50, weight_pct: 30, sector: 'Другое' },
  { symbol: 'MOEX:RTKM', quantity: 7, avg_price: 50, current_price: 50,
    pnl: 0, pnl_pct: 0, weight_pct: 0, sector: 'Телекоммуникации' },
  { symbol: 'MOEX:NOPRICE', quantity: 3, avg_price: 40,
    pnl: 0, pnl_pct: 0, weight_pct: 0, sector: 'Другое' },
];
const lastData = { positions: POSITIONS, total_value: 5000 };

function rowOrder() {
  // Только атрибут строки <tr data-symbol>: у колокольчика алерта
  // в ячейке действий свой data-symbol с тем же значением
  return [...tbody.innerHTML.matchAll(/<tr data-symbol="([^"]+)"/g)].map(m => m[1]);
}
function headerByField(field) {
  const th = theads.find(t => t.dataset.sort === field);
  return th && th.kids[0];
}

// --- 1) Инициализация: заголовки получили .column-header со стрелками ---
assert(theads.every(th => th.kids.length === 1 && th.kids[0].classList.contains('column-header')),
  'initPortfolioTableSort: каждый th[data-sort] обёрнут в .column-header');
assert(theads.every(th => th.kids[0].dataset.sort === th.dataset.sort),
  'initPortfolioTableSort: data-sort перенесён на .column-header');
assert(headerByField('ticker').innerHTML.includes('sort-icon-dir-neutral')
  && headerByField('ticker').innerHTML.includes('sort-icon-dir-up')
  && headerByField('ticker').innerHTML.includes('sort-icon-dir-down'),
  'initPortfolioTableSort: стрелки neutral/up/down в разметке заголовка');
assert(headerByField('ticker').textContent.includes('Тикер'),
  'initPortfolioTableSort: текст заголовка сохранён');

// --- 2) Без сортировки: исходный порядок позиций ---
sandbox.lastPortfolioData = lastData;
sandbox.renderPortfolio(lastData);
assert(rowOrder().join(',') === 'MOEX:SBER,MOEX:GAZP,BINANCE:BTCUSDT,MOEX:RTKM,MOEX:NOPRICE',
  'без сортировки порядок как пришёл с бэкенда');

// --- 2.1) Форматы строки: ноль P&L нейтральный, количество без хвостовых нулей ---
const rowHtmlBySymbol = (sym) => (tbody.innerHTML.split('<tr data-symbol=')
  .find(chunk => chunk.startsWith(`"${sym}"`)) || '');
const zeroRow = rowHtmlBySymbol('MOEX:RTKM'); // pnl: 0, pnl_pct: 0
assert(zeroRow.includes('class="pos-pnl text-muted"') && zeroRow.includes('class="pos-pnl-pct text-muted"'),
  'ноль P&L: нейтральный text-muted, а не зелёный «прибыль»');
assert(zeroRow.includes('>0 ₽<') && !zeroRow.includes('+0 ₽'),
  'ноль P&L: без знака «+»');
assert(zeroRow.includes('data-label="Кол-во">7</td>'),
  'количество: целые лоты без хвостовых нулей («7», не «7.00»)');
const gainRow = rowHtmlBySymbol('MOEX:SBER');
assert(gainRow.includes('class="pos-pnl text-green"'),
  'прибыль: зелёная, как раньше');
const lossRow = rowHtmlBySymbol('MOEX:GAZP');
assert(lossRow.includes('class="pos-pnl text-red"'),
  'убыток: красный, как раньше');

// --- 2.2) Кросс-ссылки в строке: клик по тикеру открывает график ---
// Кнопки алертов в портфеле нет: алерты живут в колонке «Алерты» watchlist
const sberRow2 = rowHtmlBySymbol('MOEX:SBER');
assert(sberRow2.includes(`onclick="openPortfolioTickerInWatchlist('MOEX:SBER')"`),
  'тикер-ячейка кликабельна: openPortfolioTickerInWatchlist');
assert(sberRow2.includes('title="Открыть график в Watchlist"'),
  'тикер-ячейка: подсказка «Открыть график в Watchlist»');
assert(!sberRow2.includes('openAlertModal'),
  'кнопки алерта в строке портфеля нет (алерты — только в watchlist)');

// --- 3) Клик по P&L: asc, подсветка на своей колонке ---
headerByField('pnl').click();
assert(rowOrder().join(',') === 'MOEX:GAZP,MOEX:RTKM,MOEX:NOPRICE,MOEX:SBER,BINANCE:BTCUSDT',
  'клик P&L: сортировка по возрастанию (-100 → 0 → 500), равные сохраняют порядок');
assert(headerByField('pnl').classList.contains('active')
  && headerByField('pnl').dataset.dir === 'asc',
  'клик P&L: заголовок активен, dir=asc');
assert(theads.filter(th => th.kids[0] && th.kids[0].classList.contains('active')).length === 1,
  'клик P&L: активна ровно одна колонка');
assert(foreignHeader.classList.contains('active') && foreignHeader.dataset.dir === 'desc',
  'клик P&L: чужой .column-header (watchlist) не тронут');

// --- 4) Повторный клик по P&L: desc ---
headerByField('pnl').click();
assert(rowOrder().join(',') === 'MOEX:SBER,BINANCE:BTCUSDT,MOEX:RTKM,MOEX:NOPRICE,MOEX:GAZP',
  'повторный клик P&L: по убыванию (500 → 0 → -100)');
assert(headerByField('pnl').dataset.dir === 'desc', 'повторный клик P&L: dir=desc');

// --- 5) Текущая цена: позиция без цены в конце при любом направлении ---
headerByField('current_price').click();
assert(rowOrder().join(',') === 'MOEX:RTKM,MOEX:GAZP,MOEX:SBER,BINANCE:BTCUSDT,MOEX:NOPRICE',
  'текущая цена asc: 50 → 100 → 300 → 1500, без цены последняя');
headerByField('current_price').click();
assert(rowOrder().join(',') === 'BINANCE:BTCUSDT,MOEX:SBER,MOEX:GAZP,MOEX:RTKM,MOEX:NOPRICE',
  'текущая цена desc: 1500 → 300 → 100 → 50, без цены по-прежнему последняя');

// --- 6) Тикер: по базовому тикеру без префикса источника ---
headerByField('ticker').click();
assert(rowOrder().join(',') === 'BINANCE:BTCUSDT,MOEX:GAZP,MOEX:NOPRICE,MOEX:RTKM,MOEX:SBER',
  'тикер asc: алфавит по базовому тикеру (префиксы MOEX:/BINANCE: отброшены)');

// --- 7) Перерисовка (обновление цен/сделок) не сбивает сортировку ---
sandbox.renderPortfolio({ positions: [...POSITIONS].reverse(), total_value: 5000 });
assert(rowOrder().join(',') === 'BINANCE:BTCUSDT,MOEX:GAZP,MOEX:NOPRICE,MOEX:RTKM,MOEX:SBER',
  'renderPortfolio после обновления данных: сортировка по тикеру сохранена');

// --- 8) Пустой портфель: empty-state с colspan=9 ---
sandbox.renderPortfolio({ positions: [] });
assert(tbody.innerHTML.includes('colspan="9"') && tbody.innerHTML.includes('Портфель пуст'),
  'пустой портфель: empty-state на все 9 колонок');

// --- 9) Кросс-ссылка: клик по тикеру открывает график в watchlist ---
// Паттерн openHeatmapSymbol: переход, поиск списка по базовому тикеру
// (портфель хранит 'SBER', watchlist — 'MOEX:SBER'), immediate-выбор.
const navCalls = [], chartCalls = [], activeCalls = [], switchCalls = [], linkLogs = [];
sandbox.appState = {
  activeListId: 'default',
  lists: {
    default: { tickers: ['MOEX:GAZP', 'MOEX:RTKM'] },
    second: { tickers: ['MOEX:SBER'] },
    fav_red: { tickers: ['MOEX:SBER'] }, // виртуальный список — не кандидат
  },
};
sandbox.navigateTo = (p) => navCalls.push(p);
sandbox.switchList = (id) => { switchCalls.push(id); sandbox.appState.activeListId = id; };
sandbox.syncListWithDb = async () => {};
sandbox.setActiveSymbolInDb = (listId, sym, immediate) => {
  activeCalls.push([listId, sym, !!immediate]);
  return Promise.resolve(true);
};
sandbox.createChart = (sym) => chartCalls.push(sym);
sandbox.log = (msg) => linkLogs.push(String(msg));

// 9.1. Тикера нет в активном списке — ищем по базовому тикеру в других
//      (fav_-списки пропускаются), график открывается по написанию списка
sandbox.openPortfolioTickerInWatchlist('SBER');
assert(navCalls.includes('watchlist'), 'клик по тикеру: переход на watchlist');
assert(switchCalls.includes('second'), 'клик по тикеру: переключение на список с тикером');
assert(chartCalls.includes('MOEX:SBER'),
  'клик по тикеру: график открыт по написанию списка (MOEX:SBER, не SBER)');
assert(activeCalls.some(c => c[0] === 'second' && c[1] === 'MOEX:SBER' && c[2] === true),
  'клик по тикеру: activeSymbol сохранён immediate=true (без дебаунса)');
assert(!linkLogs.some(m => m.includes('не найден')), 'клик по тикеру: без ложной ошибки');

// 9.2. Тикер в активном списке — без переключения
navCalls.length = 0; chartCalls.length = 0; activeCalls.length = 0; switchCalls.length = 0;
sandbox.appState.activeListId = 'default';
sandbox.appState.lists.default.tickers = ['MOEX:SBER', 'MOEX:GAZP'];
sandbox.openPortfolioTickerInWatchlist('MOEX:SBER');
assert(!switchCalls.length, 'тикер в активном списке: без switchList');
assert(chartCalls.includes('MOEX:SBER'), 'тикер в активном списке: график открыт');

// 9.3. Тикер только в fav_-списке — не кандидат, «не найден»
navCalls.length = 0; chartCalls.length = 0; linkLogs.length = 0;
sandbox.appState.lists = { default: { tickers: ['MOEX:LKOH'] }, fav_red: { tickers: ['MOEX:SBER'] } };
sandbox.appState.activeListId = 'default';
sandbox.openPortfolioTickerInWatchlist('SBER');
assert(navCalls.includes('watchlist') && !chartCalls.length,
  'только fav_-список: переход есть, график не открывается');
assert(linkLogs.some(m => m.includes('SBER не найден в списках')),
  'только fav_-список: сообщение «не найден» в журнале');

// --- 10) Кросс-ссылка: клик по облигации открывает раздел «Облигации» ---
// В таблице облигация подписана именем ISS (pos.name), клик ведёт в
// карточку бумаги раздела «Облигации» (js/bonds.js openBondsForSecid) —
// по SECID без префикса источника
const bondsCalls = [];
sandbox.openBondsForSecid = (secid) => bondsCalls.push(secid);
sandbox.renderPortfolio({ positions: [
  { symbol: 'MOEX:SU26238RMFS4', name: 'ОФЗ 26238', quantity: 10, avg_price: 920,
    current_price: 940, pnl: 200, pnl_pct: 21.7, weight_pct: 100 },
] });
const bondRow = rowHtmlBySymbol('MOEX:SU26238RMFS4');
assert(bondRow.includes(`onclick="openPortfolioBondInBonds('MOEX:SU26238RMFS4')"`),
  'облигация в строке: кликабельна (openPortfolioBondInBonds)');
assert(bondRow.includes('>ОФЗ 26238<') && bondRow.includes('role="button"'),
  'облигация в строке: подпись — имя ISS, ячейка как кнопка');
sandbox.openPortfolioBondInBonds('MOEX:SU26238RMFS4');
assert(bondsCalls.includes('SU26238RMFS4'),
  'клик по облигации: переход в «Облигации» по базовому SECID (без MOEX:)');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки сортировки портфеля (frontend) пройдены');
