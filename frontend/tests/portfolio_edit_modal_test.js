// Регрессионный тест: модалка «Изменить позицию» и добавление позиции
// раздела ПОРТФЕЛЬ. Средняя цена приходит из усреднения сделок с «хвостом»
// вещественного деления (2423.7142857143) и раньше попадала в поле как
// есть. Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm:
// openEditPositionModal показывает в поле edit-position-avg-price 2 знака
// после точки без хвостовых нулей (2423.71; 2423.00002 → 2423; целое —
// без дробной части). Второй сценарий — дубли написания в savePosition:
// добавление MOEX:SBER при живой SBER спрашивает confirm и объединяется
// бэкендом (merged_from в ответе — в лог идёт «Объединено»), отказ
// отменяет POST, то же написание уходит без диалога.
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
  addSymbol: makeEl(),
  addQuantity: makeEl(),
  addAvgPrice: makeEl(),
  addSector: makeEl(),
};
const alerts = [];
const confirms = [];
const httpCalls = [];
const logs = [];
let confirmAnswer = true;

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
      'position-symbol': els.addSymbol,
      'position-quantity': els.addQuantity,
      'position-avg-price': els.addAvgPrice,
      'position-sector': els.addSector,
    }[id] || null),
  },
  API_BASE: '',
  log: (msg, kind) => logs.push({ msg: String(msg), kind }),
  alert: (msg) => alerts.push(msg),
  confirm: (msg) => { confirms.push(msg); return confirmAnswer; },
  closeModal: () => {},
  wirePortfolioModalForms: () => {},
  openModal: () => {},
  Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
// js/utils.js — общий каркас дропдаунов (makeDropdownController): portfolio.js
// строит на нём дропдаун уточнения при загрузке (в index.html utils.js идёт
// раньше)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);
// loadPortfolio перезаписывается portfolio.js — подменяем после загрузки:
// для теста сохранения перечитывать раздел не нужно
sandbox.loadPortfolio = async () => {};
sandbox.fetchWithTimeout = async (url, opts) => {
  httpCalls.push({ url: String(url), method: (opts && opts.method) || 'GET', body: opts && opts.body });
  if (url.includes('/api/portfolio-symbols')) {
    return { ok: true, json: async () => ({ symbols: sandbox.portfolioSymbols }) };
  }
  if (url.includes('/api/portfolio') && (opts && opts.method) === 'POST') {
    // Как бэкенд: merged_from в ответе только при другом написании дубля
    const body = JSON.parse(opts.body);
    const base = sandbox.portfolioBaseTicker(body.symbol);
    const hasDup = (sandbox.portfolioSymbols || [])
      .some(s => s !== body.symbol && sandbox.portfolioBaseTicker(s) === base);
    return hasDup
      ? { ok: true, json: async () => ({ status: 'ok', symbol: 'SBER', merged_from: 'MOEX:SBER' }) }
      : { ok: true, json: async () => ({ status: 'ok', symbol: body.symbol }) };
  }
  return { ok: true, json: async () => ({ status: 'ok', symbol: 'SBER', merged_from: 'MOEX:SBER' }) };
};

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

// --- 6) savePosition: дубли написания (SBER уже есть, добавляют MOEX:SBER) ---
// (нужен await — весь блок в async IIFE, падение ловится в catch)
async function runSavePosition() {
  confirms.length = 0; httpCalls.length = 0; logs.length = 0;
  els.addSymbol.value = 'MOEX:SBER';
  els.addQuantity.value = '2';
  els.addAvgPrice.value = '250';
  els.addSector.value = 'Не указан';
  await sandbox.savePosition();
}

(async () => {
// 6.1. Дубль есть, пользователь согласился: confirm с существующим
//      написанием, POST уходит, в лог — «Объединено».
sandbox.portfolioSymbols = ['SBER', 'GAZP'];
sandbox.portfolioSymbolsLoaded = true;
confirmAnswer = true;
await runSavePosition();
assert(confirms.length === 1
      && confirms[0].includes('MOEX:SBER уже есть в портфеле как SBER')
      && confirms[0].includes('останется написание SBER'),
  `confirm: предупреждение с обоими написаниями («${confirms[0] || ''}»)`);
const post = httpCalls.find(c => c.method === 'POST' && c.url.includes('/api/portfolio'));
assert(!!post, 'согласие: POST /api/portfolio ушёл');
assert(post && JSON.parse(post.body).symbol === 'MOEX:SBER',
  'POST: тело с введённым символом');
assert(logs.some(l => l.msg.includes('Объединено: MOEX:SBER → SBER')),
  'успех: в лог «Объединено: MOEX:SBER → SBER (средняя пересчитана)»');

// 6.2. Дубль есть, пользователь отказался: POST не уходит.
httpCalls.length = 0; logs.length = 0;
confirmAnswer = false;
await runSavePosition();
assert(confirms.length === 1, 'отказ: confirm показан');
assert(!httpCalls.some(c => c.method === 'POST'),
  'отказ: POST не отправляется, добавление отменено');

// 6.3. Дубля нет (кеш пуст) — без confirm, обычный лог добавления.
sandbox.portfolioSymbols = [];
confirmAnswer = true;
await runSavePosition();
assert(confirms.length === 0, 'без дубля: confirm не показывается');
assert(logs.some(l => l.msg === 'Добавлена позиция: MOEX:SBER'),
  'без дубля: обычный лог «Добавлена позиция»');

// 6.4. То же написание (символ совпадает точно) — тоже без confirm:
//      это штатная доливка по средневзвешенной.
sandbox.portfolioSymbols = ['MOEX:SBER'];
httpCalls.length = 0;
els.addSymbol.value = 'MOEX:SBER';
await sandbox.savePosition();
assert(confirms.length === 0, 'то же написание: без confirm (штатная доливка)');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки модалки «Изменить позицию» и добавления позиции (frontend) пройдены');
})().catch(e => { console.error('CRASH:', e); process.exit(1); });
