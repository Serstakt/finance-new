// Регрессионный тест: средняя цена позиции — максимум 2 знака после
// разделителя. Прогоняет РЕАЛЬНЫЕ frontend/js/utils.js и frontend/js/
// portfolio.js через node:vm:
//   • formatAvgPrice округляет «хвост» средневзвешенного деления
//     (2423,7142857) и 4-знаковые облигационные котировки (99,1234)
//     до копеек;
//   • цены дешевле полкопейки (< 0,005 — дешёвая крипта) не трогаются:
//     округление до 2 знаков дало бы «0,00 ₽», остаётся адаптивная
//     точность formatPriceAuto;
//   • нечисловое значение — прочерк «—»;
//   • ячейка «Средняя» таблицы позиций (renderPortfolio) печатает 2 знака.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM ----------
function makeEl(tag) {
  return {
    tagName: (tag || 'div').toUpperCase(),
    dataset: {},
    listeners: {},
    _html: '',
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {},
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    appendChild(c) { return c; },
    set innerHTML(v) { this._html = String(v); },
    get innerHTML() { return this._html; },
  };
}

const tbody = makeEl('tbody');
const documentStub = {
  addEventListener() {},
  getElementById: (id) => (id === 'portfolio-tbody' ? tbody : null),
  querySelectorAll: () => [],
  createElement: (tag) => makeEl(tag),
};

// ---------- Окружение ----------
// formatPriceAuto НЕ перезаписываем заглушкой: проверяем реальное
// ru-форматирование из utils.js (запятая, разделители разрядов,
// срез хвостовых нулей) — то же, что печатает таблица
const sandbox = {
  console,
  document: documentStub,
  API_BASE: '',
  log: () => {},
  // Заглушка рендера строки: реальная живёт в ui.js и тянет DOM
  buildLogoHtml: (_sym, base) => `<span>${base}</span>`,
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);

const f = sandbox.formatAvgPrice;
assert(typeof f === 'function', 'formatAvgPrice определён в portfolio.js');

// --- 1) «Хвост» средневзвешенного деления — до 2 знаков ---
assert(f(2423.7142857142857).endsWith('423,71'),
  `2423,7142857 → «…423,71» (получено «${f(2423.7142857142857)}»)`);
assert(!/,\d{3,}/.test(f(2423.7142857142857)),
  'после разделителя не больше 2 знаков');

// --- 2) 4-знаковые облигационные котировки — до 2 знаков ---
assert(f(99.1234).endsWith('99,12'),
  `99,1234 → «…99,12» (получено «${f(99.1234)}»)`);
assert(f(230.333333).endsWith('230,33'),
  `230,333333 → «…230,33» (получено «${f(230.333333)}»)`);
// Ровно 2 знака не ломаются
assert(f(99.12).endsWith('99,12'), '99,12 остаётся «99,12»');

// --- 3) Целые и обычные цены — без хвостовых нулей, как раньше ---
assert(f(308) === '308', `308 → «308» без хвостовых нулей (получено «${f(308)}»)`);
assert(f(100.5).endsWith('100,5'), '100,5 остаётся «100,5» (один знак)');
// Разделитель разрядов у ru-локали — неразрывный пробел (U+00A0)
assert(/2[\u00A0 ]500$/.test(f(2500)), 'разделители разрядов сохраняются');

// --- 4) Дешёвая крипта (< 0,005) — адаптивная точность, не «0» ---
assert(f(0.0007).includes('0,0007'),
  `0,0007 не округляется до «0» (получено «${f(0.0007)}»)`);
assert(f(0.004).includes('0,004'),
  `0,004 не округляется до «0» (получено «${f(0.004)}»)`);
// Полкопейки и дороже — уже 2 знака
assert(f(0.005).endsWith('0,01'), '0,005 округляется до «0,01» (граница включена)');

// --- 5) Нечисловое значение — прочерк ---
assert(f(null) === '—' && f(undefined) === '—' && f(NaN) === '—',
  'null/undefined/NaN — прочерк «—»');

// --- 6) Ячейка «Средняя» таблицы позиций печатает 2 знака ---
sandbox.lastPortfolioData = {
  positions: [{
    symbol: 'MOEX:SBER', quantity: 10,
    avg_price: 2423.7142857142857, current_price: 2500,
    pnl: 762.86, pnl_pct: 30.51, weight_pct: 100, sector: 'Финансовый сектор',
  }],
};
sandbox.renderPortfolio(sandbox.lastPortfolioData);
const avgCell = tbody.innerHTML.split('data-label="Средняя"')[1].split('</td>')[0] || '';
assert(avgCell.includes('423,71'), `ячейка «Средняя» — 2 знака («${avgCell.trim()}»)`);
assert(!/,\d{3,}/.test(avgCell), 'в ячейке «Средняя» нет длинного «хвоста»');
// Текущая цена — по-прежнему адаптивная точность (formatPriceAuto)
assert(tbody.innerHTML.includes('data-label="Текущая"'),
  'колонка «Текущая цена» не тронута');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки формата средней цены (frontend) пройдены');
