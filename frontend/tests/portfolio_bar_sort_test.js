// Регрессионный тест: сортировка столбчатой диаграммы P&L раздела ПОРТФЕЛЬ.
// Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm: столбцы идут
// по убыванию P&L (прибыль слева/сверху, убытки в конце) независимо от
// порядка позиций бэкенда. Равные значения сохраняют порядок источника
// (стабильная сортировка), позиция без числа (pnl не конечен — цена не
// подтянулась) уходит в конец, как в sortPortfolioPositions; цвета
// (success/danger/muted) остаются параллельны значениям после сортировки,
// порядок следует за новыми P&L на тике авт refresh.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Заглушки окружения ----------
// Холсты: getContext нужен только фактом существования (Chart.js стаб);
// у столбчатой renderBarChart двигает высоту родительской обёртки
const canvasStub = { getContext: () => ({}), parentElement: { style: {} } };

// Chart-стаб: запоминает конфиг последнего построения (реальный Chart.js
// тянет canvas API и измерения — в node:vm не нужен)
const chartConfigs = [];
function ChartStub(ctx, config) {
  this.config = config;
  chartConfigs.push(config);
}
ChartStub.prototype.destroy = function() {};

const documentStub = {
  getElementById: (id) => (id === 'portfolio-pie-chart' || id === 'portfolio-bar-chart'
    ? canvasStub : null),
  querySelectorAll: () => [],
  createElement: () => ({}),
  addEventListener() {},  // подписки portfolio.js на themechange/resizes
};

const sandbox = {
  console,
  document: documentStub,
  API_BASE: '',
  log: () => {},
  Chart: ChartStub,
  // Рендер-хелперы тултипа (строки не строятся при построении конфига)
  formatPriceAuto: (v) => String(v),
  trimTrailingZeros: (s) => s,
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
// js/utils.js — общий каркас дропдаунов (makeDropdownController): portfolio.js
// строит на нём дропдаун уточнения при загрузке (в index.html utils.js идёт
// раньше). Реальный formatPriceAuto перезаписал заглушку — возвращаем тестовую
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
sandbox.formatPriceAuto = (v) => String(v);
sandbox.trimTrailingZeros = (s) => s;
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);

function lastBar() {
  return chartConfigs[chartConfigs.length - 1].data;
}

// --- Фикстура: намеренно НЕ по убыванию P&L (порядок бэкенда — по
//        добавлению позиций). SBER и BTC — равные +500 (проверка
//        стабильности), NOPRICE без цены — pnl не конечен ---
sandbox.renderBarChart([
  { symbol: 'SBER', quantity: 10, current_price: 300, pnl: 500 },
  { symbol: 'GAZP', quantity: 5, current_price: 100, pnl: -100 },
  { symbol: 'BTCUSDT', quantity: 1, current_price: 1500, pnl: 500 },
  { symbol: 'RTKM', quantity: 7, current_price: 50, pnl: 0 },
  { symbol: 'NOPRICE', quantity: 3, current_price: null, pnl: null },
]);

// --- 1) Столбцы по убыванию P&L: +500 → +500 → 0 → -100 → нет данных ---
const bar = lastBar();
assert(bar.labels.join(',') === 'SBER,BTCUSDT,RTKM,GAZP,NOPRICE',
  'столбцы по убыванию P&L (прибыль — первой, убытки — в конце)');
assert(bar.datasets[0].data.map(v => String(v)).join(',') === '500,500,0,-100,null',
  'значения параллельны подписям, pnl без данных — в конце');
// Равные значения сохраняют порядок источника (SBER раньше BTCUSDT)
assert(bar.labels.indexOf('SBER') < bar.labels.indexOf('BTCUSDT'),
  'равные P&L: стабильная сортировка, порядок источника сохранён');

// --- 2) Цвета остаются параллельны значениям: success у прибыли,
//        muted у нуля, danger у убытка (фолбэки chartTheme без темы) ---
const colors = bar.datasets[0].backgroundColor;
assert(colors.join(',') === ['#26a69a', '#26a69a', '#787b86', '#ef5350', '#787b86'].join(','),
  'цвета столбцов следуют за отсортированными значениями (зелёный/серый/красный)');

// --- 3) Порядок следует за новыми P&L (пересборка на тике авт refresh):
//        GAZP вырвался вперёд — первым столбцом ---
sandbox.renderBarChart([
  { symbol: 'SBER', pnl: 10 },
  { symbol: 'GAZP', pnl: 900 },
]);
assert(lastBar().labels.join(',') === 'GAZP,SBER',
  'обновление P&L: новый лидер — первым столбцом');

// --- 4) Один столбец — сортировка не ломается ---
sandbox.renderBarChart([{ symbol: 'SBER', pnl: 42 }]);
assert(lastBar().labels.join(',') === 'SBER' && lastBar().datasets[0].data.join(',') === '42',
  'единственная позиция — один столбец со своим значением');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки сортировки столбчатой диаграммы P&L (frontend) пройдены');
