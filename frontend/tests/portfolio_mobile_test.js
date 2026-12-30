// Регрессионный тест: мобильный слой раздела ПОРТФЕЛЬ (≤768px).
// Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm с мини-DOM и
// проверяет ту половину слоя, которую ведёт JS (раскладку страницы ведёт
// CSS — раздел «21. Мобильная адаптация» styles.css):
//   * сортировка на телефоне — <select> поля + кнопка направления: варианты
//     строятся из заголовков таблицы, состояние общее с кликом по заголовку
//     (заголовок, select и кнопка синхронизированы), «По порядку» сбрасывает
//     сортировку;
//   * диаграммы — на телефоне легенда круговой переносится под кольцо,
//     столбцы P&L набок (indexAxis 'y') с высотой по числу позиций и
//     подсказкой по parsed.x; на десктопе конфигурация прежняя;
//   * пересечение брейкпоинта при открытом портфеле пересобирает диаграммы,
//     скрытый раздел не трогает;
//   * разметка строки — классы колонок .pos-* и data-label для карточек.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

const MODULE_SRC = fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8');

// ---------- Мини-DOM (сортировка, контролы, обёртка холста) ----------
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    dataset: {},
    listeners: {},
    kids: [],
    attrs: {},
    options: [],
    style: {},
    parentElement: null,
    disabled: false,
    title: '',
    value: '',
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
    fire(type) { (this.listeners[type] || []).forEach(fn => fn()); },
    click() { this.fire('click'); },
    appendChild(c) { this.kids.push(c); return c; },
    setAttribute(name, v) { this.attrs[name] = String(v); },
    add(opt) { this.options.push(opt); },
    getContext() { return '2d'; },
  };
  return el;
}

// Заголовки таблицы портфеля — как в index.html (текст + data-sort)
const THEAD_DEFS = [
  ['Тикер', 'ticker'], ['Количество', 'quantity'], ['Средняя цена', 'avg_price'],
  ['Текущая цена', 'current_price'], ['Стоимость', 'value'], ['% от портфеля', 'weight_pct'],
  ['P&L', 'pnl'], ['P&L %', 'pnl_pct'],
];
const THEAD_LABELS = THEAD_DEFS.map(([label]) => label);
const THEADS = THEAD_DEFS.map(([label, field]) => {
  const th = makeEl('th');
  th.textContent = label;
  th.dataset.sort = field;
  return th;
});
const headerByField = (field) => {
  const th = THEADS.find(t => t.dataset.sort === field);
  return th && th.kids[0];
};

const tbody = makeEl('tbody');
const page = makeEl('div');                                   // #portfolio-page (не активен)
const sortSelect = makeEl('select');                          // #portfolio-sort-select
// Стартовый вариант — статичная разметка index.html, JS его не добавляет
sortSelect.options.push({ text: 'По порядку', value: '' });
const sortDirBtn = makeEl('button');                          // #portfolio-sort-dir
const barWrapper = makeEl('div');                             // .chart-wrapper столбцов P&L
const pieCanvas = makeEl('canvas');
const barCanvas = makeEl('canvas');
barCanvas.parentElement = barWrapper;

const ELEMENTS = {
  'portfolio-tbody': tbody,
  'portfolio-page': page,
  'portfolio-sort-select': sortSelect,
  'portfolio-sort-dir': sortDirBtn,
  'portfolio-pie-chart': pieCanvas,
  'portfolio-bar-chart': barCanvas,
};

const documentStub = {
  addEventListener() {},
  getElementById: (id) => ELEMENTS[id] || null,
  querySelectorAll: (sel) => {
    if (!sel.includes('portfolio-table')) return [];
    return sel.includes('column-header')
      ? THEADS.map(th => th.kids[0])                          // подсветка заголовков
      : THEADS;                                               // th[data-sort] при инициализации
  },
  createElement: (tag) => makeEl(tag),
};

// ---------- Заглушка Chart.js: запоминает конфигурацию каждой диаграммы ----------
const charts = [];
class FakeChart {
  constructor(ctx, config) {
    this.ctx = ctx;                 // '2d' — различаем только по холсту через порядок создания
    this.config = config;
    this.options = config.options;
    this.destroyed = false;
    charts.push(this);
  }
  destroy() { this.destroyed = true; }
}
FakeChart.defaults = { font: {} };

// ---------- Media query мобильного слоя ----------
const mql = {
  query: null, matches: false, listeners: [],
  addEventListener(type, fn) { if (type === 'change') this.listeners.push(fn); },
};

const logs = [];
const sandbox = {
  console: { log() {}, warn() {}, error: console.error, table() {} },
  document: documentStub,
  API_BASE: '',
  log: (msg) => logs.push(String(msg)),
  // Заглушки рендера строки (реальные живут в ui.js/api.js и тянут DOM);
  // '#' отличает вызов форматтера в подписях оси от «сырого» значения Chart.js
  formatPriceAuto: (v) => '#' + v,
  // formatQuantity/formatPctRu (js/portfolio.js) срезают хвостовые нули им
  trimTrailingZeros: (s) => s,
  buildLogoHtml: (_sym, base) => `<span>${base}</span>`,
  getComputedStyle: () => ({ fontFamily: 'Inter' }),
  Chart: FakeChart,
  Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  matchMedia: (q) => { mql.query = q; return mql; },
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
// utils.js — общий escapeHtml/formatQuantityRu/formatPctRu/trimTrailingZeros
// (раньше это были локальные функции portfolio.js)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
// Реальный utils.js перезаписал заглушку форматтера — возвращаем тестовую:
// '#' отличает вызов форматтера в подписях диаграмм от «сырого» значения
sandbox.formatPriceAuto = (v) => '#' + v;
vm.runInContext(MODULE_SRC, sandbox);

// --- Фикстура: 4 позиции с известным P&L + 10 «доборных» (итого 14 — для высоты
// горизонтальной диаграммы: 14 × 30 + 56 = 476px) ---
const FILLER = Array.from({ length: 10 }, (_, i) => ({
  symbol: `MOEX:P${String(i + 5).padStart(2, '0')}`, quantity: 1, avg_price: 100, current_price: 100 + i + 1,
  pnl: i + 1, pnl_pct: i + 1, weight_pct: 1, sector: 'Другое',
}));
const POSITIONS = [
  { symbol: 'MOEX:SBER', quantity: 10, avg_price: 250, current_price: 300, pnl: 500, pnl_pct: 20, weight_pct: 60, sector: 'Финансовый сектор' },
  { symbol: 'MOEX:GAZP', quantity: 5, avg_price: 120, current_price: 100, pnl: -100, pnl_pct: -16.67, weight_pct: 10, sector: 'Энергетика' },
  { symbol: 'BINANCE:BTCUSDT', quantity: 1, avg_price: 1000, current_price: 1500, pnl: 500, pnl_pct: 50, weight_pct: 30, sector: 'Другое' },
  { symbol: 'MOEX:RTKM', quantity: 7, avg_price: 50, current_price: 50, pnl: 0, pnl_pct: 0, weight_pct: 0, sector: 'Телекоммуникации' },
  ...FILLER,
];
const lastData = { positions: POSITIONS, total_value: 5000 };
sandbox.lastPortfolioData = lastData;

const FILLERS_ASC = FILLER.map(p => p.symbol).join(',');
const FILLERS_DESC = [...FILLER].reverse().map(p => p.symbol).join(',');
const AS_INPUT = POSITIONS.map(p => p.symbol).join(',');
const PNL_ASC = `MOEX:GAZP,MOEX:RTKM,${FILLERS_ASC},MOEX:SBER,BINANCE:BTCUSDT`;
const PNL_DESC = `MOEX:SBER,BINANCE:BTCUSDT,${FILLERS_DESC},MOEX:RTKM,MOEX:GAZP`;
const TICKER_ASC = `BINANCE:BTCUSDT,MOEX:GAZP,${FILLERS_ASC},MOEX:RTKM,MOEX:SBER`;

// Только атрибут строки <tr data-symbol>: у колокольчика алерта
// в ячейке действий свой data-symbol с тем же значением
const rowOrder = () => [...tbody.innerHTML.matchAll(/<tr data-symbol="([^"]+)"/g)].map(m => m[1]).join(',');
const isMobile = () => vm.runInContext('isPortfolioMobile()', sandbox);
const lastTwoCharts = () => charts.slice(-2);                 // [круговая, столбцы] после renderPortfolioCharts
const fireTierChange = () => mql.listeners.slice().forEach(fn => fn());

// ==========================================================================
// 1. Мобильная сортировка
// ==========================================================================
assert(mql.query === '(max-width: 768px)',
  'media query модуля — тот же брейкпоинт, что в CSS (≤768px)');
assert(mql.listeners.length === 1,
  'на media query подписан один слушатель смены режима');

// --- 1.1. Исходное состояние контролов ---
assert(sortDirBtn.disabled === true && sortDirBtn.dataset.dir === 'none',
  'без сортировки: кнопка направления погашена, стрелка нейтральная (data-dir=none)');
assert(sortSelect.value === '',
  'без сортировки: select на «По порядку» (пустое значение)');

// --- 1.2. Варианты select — из заголовков таблицы ---
assert(sortSelect.options.map(o => o.value).join(',') === ',ticker,quantity,avg_price,current_price,value,weight_pct,pnl,pnl_pct',
  'варианты select: «По порядку» + поля из th[data-sort] в порядке шапки');
assert(sortSelect.options.slice(1).map(o => o.text).join(',') === THEAD_LABELS.join(','),
  'подписи вариантов — текст заголовков таблицы');
assert(sortSelect.dataset.sortWired === '1' && (sortSelect.listeners.change || []).length === 1,
  'change select подключён один раз');
assert(sortDirBtn.dataset.sortWired === '1' && (sortDirBtn.listeners.click || []).length === 1,
  'click кнопки направления подключён один раз');

sandbox.renderPortfolio(lastData);
assert(rowOrder() === AS_INPUT, 'исходно строки в порядке бэкенда');

// --- 1.3. Выбор поля в select: по возрастанию, контролы и заголовки в тон ---
sortSelect.value = 'pnl';
sortSelect.fire('change');
assert(rowOrder() === PNL_ASC, 'select «P&L»: сортировка по возрастанию (первый выбор — asc, как клик по заголовку)');
assert(sortSelect.value === 'pnl' && !sortDirBtn.disabled && sortDirBtn.dataset.dir === 'asc',
  'select «P&L»: кнопка направления активна, data-dir=asc');
assert(sortDirBtn.title.includes('по возрастанию') && sortDirBtn.attrs['aria-label'] === sortDirBtn.title,
  'кнопка направления: title и aria-label называют текущее направление');
assert(headerByField('pnl').classList.contains('active') && headerByField('pnl').dataset.dir === 'asc',
  'select «P&L»: заголовок таблицы подсвечен как на десктопе (единое состояние)');
assert(logs[logs.length - 1].includes('Сортировка портфеля: pnl (по возрастанию)'),
  'select «P&L»: запись в журнал как у клика по заголовку');

// --- 1.4. Кнопка направления разворачивает ---
sortDirBtn.fire('click');
assert(rowOrder() === PNL_DESC && sortDirBtn.dataset.dir === 'desc',
  'кнопка направления: по убыванию, data-dir=desc');
assert(headerByField('pnl').dataset.dir === 'desc', 'кнопка направления: заголовок таблицы тоже desc');

// --- 1.5. Клик по заголовку (десктопный путь) синхронизирует мобильные контролы ---
headerByField('ticker').click();
assert(rowOrder() === TICKER_ASC && sortSelect.value === 'ticker' && sortDirBtn.dataset.dir === 'asc',
  'клик по заголовку «Тикер»: select показывает ticker, кнопка — asc');

// --- 1.6. «По порядку» сбрасывает сортировку ---
sortSelect.value = '';
sortSelect.fire('change');
assert(rowOrder() === AS_INPUT, '«По порядку»: исходный порядок бэкенда');
assert(sortDirBtn.disabled === true && sortDirBtn.dataset.dir === 'none',
  '«По порядку»: кнопка направления погашена, стрелка нейтральная');
assert(THEADS.every(th => !th.kids[0].classList.contains('active') && th.kids[0].dataset.dir === undefined),
  '«По порядку»: подсветка заголовков снята');
assert(logs[logs.length - 1].includes('Сортировка портфеля сброшена'), '«По порядку»: запись в журнале о сбросе');

// --- 1.7. То же поле повторно состояние не трогает ---
const logsBefore = logs.length;
sortSelect.value = 'value';
sortSelect.fire('change');
assert(sortDirBtn.dataset.dir === 'asc', 'другое поле из select: снова по возрастанию');
sortDirBtn.fire('click');
sortSelect.value = 'value';
sortSelect.fire('change');
assert(sortDirBtn.dataset.dir === 'desc' && logs.length === logsBefore + 2,
  'повторный выбор того же поля не сбрасывает направление и не пишет в журнал лишний раз');

// ==========================================================================
// 2. Разметка строки: классы колонок и подписи для карточек
// ==========================================================================
assert(/<td class="pos-qty" data-label="Кол-во">/.test(tbody.innerHTML)
  && /<td class="pos-avg" data-label="Средняя">/.test(tbody.innerHTML)
  && /<td class="pos-price" data-label="Текущая">/.test(tbody.innerHTML)
  && /<td class="pos-value" data-label="Стоимость">/.test(tbody.innerHTML)
  && /<td class="pos-weight" data-label="Доля">/.test(tbody.innerHTML),
  'строка: у показателей классы .pos-* и data-label для карточки');
assert(/<td class="pos-ticker">/.test(tbody.innerHTML) && /<td class="pos-actions">/.test(tbody.innerHTML),
  'строка: тикер и действия получили классы колонок');
assert((tbody.innerHTML.match(/class="visually-hidden">Прибыль\/убыток/g) || []).length === POSITIONS.length * 2,
  'строка: P&L без видимой подписи снабжён подписью для скринридеров (сумма и процент)');

// ==========================================================================
// 3. Диаграммы: десктопный режим (matchMedia не совпадает)
// ==========================================================================
sandbox.renderPortfolioCharts(lastData);
let [pie, bar] = lastTwoCharts();
assert(isMobile() === false, 'matchMedia вне телефона: мобильная ветка выключена');
assert(pie.options.plugins.legend.position === 'right'
  && pie.options.plugins.legend.labels.padding === 15
  && pie.options.cutout === undefined,
  'десктоп: круговая — легенда справа, отступ 15, пропорции дефолтные');
assert(bar.options.indexAxis === undefined && bar.options.interaction === undefined
  && bar.options.plugins.legend.display === false,
  'десктоп: столбцы вертикальные, легенда скрыта (дублирует заголовок карточки), взаимодействие дефолтное');
assert(barWrapper.style.height === '',
  'десктоп: inline-высота обёртки снята — действует CSS (.chart-wrapper)');
assert(bar.options.scales.x.ticks.callback === undefined,
  'десктоп: подписи оси без форматтера (как раньше)');
assert(bar.options.plugins.tooltip.callbacks.label({ parsed: { x: 0, y: -100 } }) === '#-100 ₽',
  'десктоп: подсказка столбцов читает parsed.y');

// ==========================================================================
// 4. Пересечение брейкпоинта
// ==========================================================================
mql.matches = true;
const chartsBefore = charts.length;
fireTierChange();
assert(charts.length === chartsBefore,
  'смена режима при скрытом портфеле: диаграммы не пересобираются');

page.classList.add('active');
fireTierChange();
assert(charts.length === chartsBefore + 2,
  'смена режима при открытом портфеле: пересобраны обе диаграммы');
assert(charts[chartsBefore - 2].destroyed && charts[chartsBefore - 1].destroyed,
  'прежние экземпляры диаграмм уничтожены (destroy)');

// ==========================================================================
// 5. Диаграммы: мобильный режим
// ==========================================================================
[pie, bar] = lastTwoCharts();
assert(isMobile() === true, 'matchMedia в телефоне: мобильная ветка включена');
assert(pie.options.plugins.legend.position === 'bottom'
  && pie.options.plugins.legend.labels.padding === 12,
  'телефон: круговая — легенда под диаграммой, компактные отступы');
assert(pie.options.plugins.legend.labels.usePointStyle === true
  && pie.options.plugins.legend.labels.boxWidth === 8,
  'телефон: маркеры легенды — точки');
assert(pie.options.cutout === undefined,
  'телефон: пропорции кольца (кут-аут) не переопределяются — как на десктопе');

assert(bar.options.indexAxis === 'y', 'телефон: столбцы P&L набок (indexAxis=y)');
assert(JSON.stringify(bar.options.interaction) === '{"mode":"index","intersect":false}',
  'телефон: подсказка ловится по всей строке позиции');
assert(bar.options.plugins.legend.display === false, 'телефон: легенда столбцов скрыта');
assert(barWrapper.style.height === '476px', 'телефон: высота по числу позиций (14 × 30 + 56 = 476px)');
assert(bar.config.data.datasets[0].maxBarThickness === 28, 'телефон: столбцы не толще 28px');
assert(bar.options.plugins.tooltip.callbacks.label({ parsed: { x: 1234.5, y: 0 } }) === '+#1234.5 ₽',
  'телефон: подсказка читает parsed.x');
assert(bar.options.scales.x.ticks.callback(1500) === '#1500',
  'телефон: подписи оси значений форматируются (разделители разрядов)');
assert(bar.options.scales.y.grid.display === false && bar.options.scales.x.grid.display !== false,
  'телефон: сетка перенесена на ось значений');

// --- 5.1. Границы высоты ---
assert(vm.runInContext('mobileBarChartHeight(1)', sandbox) === 220
  && vm.runInContext('mobileBarChartHeight(100)', sandbox) === 560
  && vm.runInContext('mobileBarChartHeight(3)', sandbox) === 220,
  'высота горизонтальной диаграммы: минимум 220px, максимум 560px');

// --- 5.2. Обратно в десктоп ---
mql.matches = false;
fireTierChange();
[pie, bar] = lastTwoCharts();
assert(pie.options.plugins.legend.position === 'right' && bar.options.indexAxis === undefined
  && barWrapper.style.height === '' && bar.options.plugins.legend.display === false,
  'возврат в десктоп: конфигурация диаграмм и высота обёртки как до мобильного режима (легенда скрыта на всех брейкпоинтах)');

// ==========================================================================
// 6. Без matchMedia (node:vm без заглушки — как остальные тесты портфеля)
// ==========================================================================
const bare = {
  console: sandbox.console,
  document: {   // без таблицы заголовков и без мобильных контролов — только tbody
    addEventListener() {},
    getElementById: (id) => (id === 'portfolio-tbody' ? tbody : null),
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
  },
  API_BASE: '',
  log: () => {}, formatPriceAuto: (v) => String(v), buildLogoHtml: (_s, b) => `<span>${b}</span>`,
  setTimeout, clearTimeout, JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
bare.window = bare;
bare.globalThis = bare;
vm.createContext(bare);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), bare);
vm.runInContext(MODULE_SRC, bare);
assert(vm.runInContext('isPortfolioMobile()', bare) === false,
  'без window.matchMedia модуль загружается и остаётся в десктопном режиме');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки мобильного слоя портфеля (frontend) пройдены');
