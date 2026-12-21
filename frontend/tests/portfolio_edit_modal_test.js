// Регрессионный тест: модалка «Изменить позицию» раздела ПОРТФЕЛЬ.
// Средняя цена приходит из усреднения сделок с «хвостом» вещественного
// деления (2423.7142857143) и раньше попадала в поле как есть. Прогоняет
// РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm: openEditPositionModal
// показывает в поле edit-position-avg-price 2 знака после точки без
// хвостовых нулей (2423.71; 2423.00002 → 2423; целое — без дробной части).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM ----------
function makeEl() {
  return {
    _text: '',
    value: '',
    options: [],
    focused: false,
    set textContent(v) { this._text = String(v); },
    get textContent() { return this._text; },
    add(opt) { this.options.push(opt); return opt; },
    focus() { this.focused = true; },
  };
}

const els = {
  symbolName: makeEl(),
  quantity: makeEl(),
  avgPrice: makeEl(),
  sector: makeEl(),
  modal: makeEl(),
};
const alerts = [];

const sandbox = {
  console,
  document: {
    addEventListener() {},
    querySelectorAll: () => [], // initPortfolioTableSort — сортировку не тестируем
    getElementById: (id) => ({
      'edit-position-symbol-name': els.symbolName,
      'edit-position-quantity': els.quantity,
      'edit-position-avg-price': els.avgPrice,
      'edit-position-sector': els.sector,
      'edit-position-modal': els.modal,
    }[id] || null),
  },
  API_BASE: '',
  log: () => {},
  alert: (msg) => alerts.push(msg),
  wirePortfolioModalForms: () => {},
  openModal: () => {},
  Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);

// --- Фикстура: позиции с «хвостами» усреднения ---
sandbox.lastPortfolioData = {
  positions: [
    { symbol: 'MOEX:SBER', quantity: 7, avg_price: 2423.7142857142857, current_price: 2500, pnl: 0, pnl_pct: 0, weight_pct: 50, sector: 'Финансовый сектор' },
    { symbol: 'MOEX:GAZP', quantity: 5, avg_price: 2423.00002, current_price: 2500, pnl: 0, pnl_pct: 0, weight_pct: 50, sector: 'Энергетика' },
    { symbol: 'MOEX:VTBR', quantity: 1, avg_price: 1500, current_price: 1600, pnl: 0, pnl_pct: 0, weight_pct: 0, sector: 'Другое' },
  ],
  total_value: 5000,
};

// --- 1) Длинный «хвост» усреднения — 2 знака после запятой ---
// (поля модалок — текстовые с запятой как разделителем, js/portfolio.js)
sandbox.openEditPositionModal('MOEX:SBER');
assert(els.avgPrice.value === '2423,71',
  `открытие модалки SBER: в поле 2423,71, пришло «${els.avgPrice.value}»`);
assert(els.quantity.value === '7', 'количество подставляется как есть (строкой)');
assert(els.sector.value === 'Финансовый сектор', 'сектор подставляется из позиции');

// --- 2) Почти целое (2423.00002) — без дробной части ---
sandbox.openEditPositionModal('MOEX:GAZP');
assert(els.avgPrice.value === '2423',
  `открытие модалки GAZP: в поле 2423 без нулей, пришло «${els.avgPrice.value}»`);

// --- 3) Целая цена — остаётся целой ---
sandbox.openEditPositionModal('MOEX:VTBR');
assert(els.avgPrice.value === '1500',
  `открытие модалки VTBR: в поле 1500, пришло «${els.avgPrice.value}»`);

// --- 4) Позиция не найдена — alert без падения ---
alerts.length = 0;
sandbox.openEditPositionModal('MOEX:UNKNOWN');
assert(alerts.length === 1 && alerts[0].includes('Позиция не найдена'),
  'несуществующий символ: alert «Позиция не найдена»');

// --- 5) Санитайзер числовых полей: запятая единственная, мусора нет ---
const sanitize = (v) => vm.runInContext('sanitizeDecimalInput', sandbox)(v);
assert(sanitize('230.30') === '230,30', 'санитайзер: точка → запятая (230.30 → 230,30)');
assert(sanitize('230,30') === '230,30', 'санитайзер: запятая проходит как есть');
assert(sanitize('12,3,4') === '12,34', 'санитайзер: вторая запятая убирается');
assert(sanitize('1 2a3') === '123', 'санитайзер: буквы/пробелы выкидываются');
assert(sanitize('abc') === '', 'санитайзер: чистый мусор → пусто (required отсечёт)');
const parse = (v) => vm.runInContext('parseDecimalField', sandbox)(v);
assert(parse('230,30') === 230.3 && parse('230.30') === 230.3,
  'парсер: запятая и точка дают одно число (иначе parseFloat срезал бы дробную часть)');
assert(Number.isNaN(parse('abc')), 'парсер: мусор → NaN (проверка isNaN в save* отсечёт)');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки модалки «Изменить позицию» (frontend) пройдены');
