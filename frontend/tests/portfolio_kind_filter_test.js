// Регрессионный тест: фильтр бумаг «Все / Акции / Облигации» таблицы
// позиций раздела ПОРТФЕЛЬ. Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js
// через node:vm с мини-DOM: облигации распознаются по тикеру Мосбиржи
// (код выпуска кончается цифрой — ОФЗ SU26238RMFS4, корпоративные SBER03),
// фильтр «Акции» оставляет всё, что не облигация (в т.ч. крипту и бумаги
// США), фильтр переключает активную пилюлю, сортировка работает поверх
// фильтра, пустой результат даёт отдельный empty-state, смена портфеля
// сбрасывает фильтр на «Все».
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM (достаточный для кода сортировки/фильтра) ----------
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

// Заголовки таблицы портфеля — как в index.html (initPortfolioTableSort
// оборачивает их в .column-header при загрузке скрипта)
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

// Кнопки фильтра — как в index.html #portfolio-kind-switch
const kindButtons = ['all', 'stock', 'bond'].map(kind => {
  const b = makeEl('button');
  b.dataset.kind = kind;
  return b;
});

const tbody = makeEl('tbody');

// Холсты диаграмм: getContext нужен фактом существования (Chart.js стаб),
// parentElement у стб-холста undefined — ветка высоты P&L-диаграммы guarded
const canvasStub = { getContext: () => ({}) };
const documentStub = {
  addEventListener() {},
  getElementById: (id) => {
    if (id === 'portfolio-tbody') return tbody;
    // Карточки сводки (updatePortfolioSummary на тике loadPortfolio):
    // выплаты и «реальный итог» — новые карточки наряду с прежними
    if (['total-value', 'total-invested', 'total-pnl', 'total-pnl-pct',
         'total-income', 'total-income-split', 'total-value-real',
         'total-pnl-real', 'total-positions'].includes(id)) {
      stubEls[id] = stubEls[id] || makeEl('div');
      return stubEls[id];
    }
    if (id === 'portfolio-pie-chart' || id === 'portfolio-bar-chart') return canvasStub;
    return null;
  },
  querySelectorAll: (sel) => {
    if (sel.includes('column-header')) return theads.map(th => th.kids[0]).filter(Boolean);
    if (sel.includes('portfolio-table')) return theads;          // th[data-sort] при инициализации
    if (sel.includes('portfolio-kind-switch')) return kindButtons; // пилюли фильтра
    return [];                                                   // input[data-decimal] и прочие
  },
  createElement: (tag) => makeEl(tag),
};
const stubEls = {};

// ---------- Окружение ----------
const logs = [];
const sandbox = {
  console,
  document: documentStub,
  API_BASE: '',
  log: (msg) => logs.push(String(msg)),
  // Заглушки рендера строки (реальные живут в ui.js/api.js и тянут DOM)
  formatPriceAuto: (v) => String(v),
  trimTrailingZeros: (s) => s,
  buildLogoHtml: (_sym, base) => `<span>${base}</span>`,
  // Chart.js стаб: диаграммы строятся на тике loadPortfolio в шаге 8
  Chart: Object.assign(function() { this.destroy = () => {}; },
    { defaults: { font: { fontApplied: false } } }),
  getComputedStyle: () => ({ getPropertyValue: () => '', fontFamily: 'test' }),
  localStorage: { getItem: () => null, setItem: () => {} },
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);

// --- Фикстура: смешанный портфель — акции РФ, облигации (ОФЗ + корпоративная),
//     крипта, бумага США. Порядок намеренно не по алфавиту ---
const POSITIONS = [
  { symbol: 'SBER', quantity: 10, avg_price: 250, current_price: 300,
    pnl: 500, pnl_pct: 20, weight_pct: 40, sector: 'Финансовый сектор' },
  { symbol: 'SU26238RMFS4', quantity: 20, avg_price: 950, current_price: 1000,
    pnl: 1000, pnl_pct: 5.26, weight_pct: 30, sector: 'Не указан' },
  { symbol: 'BINANCE:BTCUSDT', quantity: 1, avg_price: 1000, current_price: 1500,
    pnl: 500, pnl_pct: 50, weight_pct: 20, sector: 'Другое' },
  { symbol: 'SBER03', quantity: 5, avg_price: 900, current_price: 940,
    pnl: 200, pnl_pct: 4.44, weight_pct: 7, sector: 'Не указан' },
  { symbol: 'US:AAPL', quantity: 2, avg_price: 180, current_price: 200,
    pnl: 40, pnl_pct: 11.1, weight_pct: 3, sector: 'Не указан' },
];
const lastData = { positions: POSITIONS, total_value: 8480 };

function rowOrder() {
  return [...tbody.innerHTML.matchAll(/<tr data-symbol="([^"]+)"/g)].map(m => m[1]);
}
function activeKind() {
  const hit = kindButtons.find(b => b.classList.contains('active'));
  return hit ? hit.dataset.kind : null;
}

(async () => {
// --- 1) Базовые написания: префиксы источников отбрасываются (фильтр
//        работает по базовому тикеру через portfolioBaseTicker) ---
assert(sandbox.portfolioBaseTicker('US:AAPL') === 'AAPL'
  && sandbox.portfolioBaseTicker('BINANCE:BTCUSDT') === 'BTCUSDT',
  'portfolioBaseTicker: префиксы US:/BINANCE: отброшены');

// --- 2) По умолчанию «Все»: все позиции на месте ---
sandbox.lastPortfolioData = lastData;
sandbox.renderPortfolio(lastData);
assert(rowOrder().length === 5, 'по умолчанию фильтр «Все»: показаны все 5 позиций');
assert(activeKind() === 'all', 'по умолчанию активна пилюля «Все»');

// --- 3) «Облигации»: только тикеры с кодом выпуска (цифра в конце) ---
sandbox.setPortfolioKindFilter('bond');
assert(rowOrder().join(',') === 'SU26238RMFS4,SBER03',
  'фильтр «Облигации»: ОФЗ и корпоративная, акции не прошли');
assert(activeKind() === 'bond', 'фильтр «Облигации»: активна пилюля «Облигации»');
assert(logs.some(m => m.includes('облигации')), 'переключение фильтра пишется в журнал');

// --- 4) «Акции»: всё, что не облигация — акции РФ и США, крипта ---
sandbox.setPortfolioKindFilter('stock');
assert(rowOrder().join(',') === 'SBER,BINANCE:BTCUSDT,US:AAPL',
  'фильтр «Акции»: акции РФ/США и крипта, облигации скрыты');
assert(activeKind() === 'stock', 'фильтр «Акции»: активна пилюля «Акции»');

// --- 5) Сортировка поверх фильтра: колонка P&L asc сортирует видимое ---
const pnlHeader = theads.find(t => t.dataset.sort === 'pnl').kids[0];
pnlHeader.click();
assert(rowOrder().join(',') === 'US:AAPL,SBER,BINANCE:BTCUSDT',
  'сортировка P&L asc внутри фильтра «Акции» (40 → 500 → 500)');

// --- 6) Хвостовые случаи isBondSymbol: валютные пары и фонды — не облигации
//        (USD000UTSTOM кончается «M», LQDT — буквами), бумага без цифры —
//        в «Акциях» даже с префиксом источника. Смену портфеля делаем как
//        приложение: обновляем lastPortfolioData, дальше renderPortfolio ---
sandbox.setPortfolioKindFilter('all');
sandbox.lastPortfolioData = {
  positions: [
    { symbol: 'USD000UTSTOM', quantity: 100, avg_price: 90, current_price: 100,
      pnl: 1000, pnl_pct: 11, weight_pct: 50, sector: 'Другое' },
    { symbol: 'LQDT', quantity: 10, avg_price: 1, current_price: 1,
      pnl: 0, pnl_pct: 0, weight_pct: 50, sector: 'Другое' },
  ],
  total_value: 10100,
};
sandbox.renderPortfolio(sandbox.lastPortfolioData);
sandbox.setPortfolioKindFilter('bond');
assert(tbody.innerHTML.includes('Под фильтр') && rowOrder().length === 0,
  'портфель без облигаций: отдельный empty-state, а не пустая таблица');
sandbox.setPortfolioKindFilter('stock');
// Сортировка pnl asc пережила смену данных (см. шаг 5): 0 → 1000
assert(rowOrder().join(',') === 'LQDT,USD000UTSTOM',
  'валютная пара и фонд не распознаются как облигации');
sandbox.setPortfolioKindFilter('all');
// Акция X5: короткий тикер с цифрой на конце — не облигация
sandbox.lastPortfolioData = {
  positions: [
    { symbol: 'X5', quantity: 2, avg_price: 2423, current_price: 1883,
      pnl: -1081, pnl_pct: -22, weight_pct: 50, sector: 'Потребительский' },
    { symbol: 'SU26238RMFS4', quantity: 4, avg_price: 847, current_price: 847,
      pnl: 0, pnl_pct: 0, weight_pct: 50, sector: 'Не указан' },
  ],
  total_value: 5154,
};
sandbox.renderPortfolio(sandbox.lastPortfolioData);
sandbox.setPortfolioKindFilter('bond');
assert(rowOrder().join(',') === 'SU26238RMFS4',
  'акция X5 (короче 4 символов) не попадает в «Облигации»');
sandbox.setPortfolioKindFilter('stock');
assert(rowOrder().join(',') === 'X5',
  'акция X5 остаётся во «Акциях»');
sandbox.setPortfolioKindFilter('all');

// --- 7) Тот же фильтр повторно и мусорное значение: без перерисовки и логов ---
const logCount = logs.length;
sandbox.setPortfolioKindFilter('all'); // тот же вид — no-op
sandbox.setPortfolioKindFilter('nope'); // неизвестный вид — игнорируется
assert(logs.length === logCount, 'повтор и неизвестный вид фильтра игнорируются');

// --- 8) Смена портфеля сбрасывает фильтр на «Все» ---
sandbox.setPortfolioKindFilter('bond');
assert(activeKind() === 'bond', 'подготовка: фильтр «Облигации» включён');
sandbox.fetchWithTimeout = async () => ({ ok: true, json: async () => lastData });
sandbox.switchPortfolio('pf_second');
await new Promise(r => setTimeout(r, 0)); // loadPortfolio — асинхронный
assert(activeKind() === 'all', 'смена портфеля: фильтр сброшен на «Все»');
assert(rowOrder().length === 5, 'смена портфеля: все позиции снова видны');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки фильтра бумаг портфеля (frontend) пройдены');
})().catch((e) => {
  console.error('FAIL: тест упал с ошибкой:', e);
  process.exit(1);
});
