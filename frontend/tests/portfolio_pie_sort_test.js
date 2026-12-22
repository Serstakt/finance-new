// Регрессионный тест: порядок сегментов круговой диаграммы распределения
// портфеля. Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm:
// сегменты кольца Chart.js идут по часовой стрелке от 12 часов в порядке
// данных, поэтому renderPieChart обязан отдавать их от большей доли к
// меньшей — и в режиме «По тикерам», и в режиме «По секторам». Равные
// доли сохраняют порядок источника (стабильная сортировка), нулевые
// уходят в конец, легенда наследует тот же порядок.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Заглушки окружения ----------
// Холст: getContext нужен только фактом существования (Chart.js стаб)
const canvasStub = { getContext: () => ({}) };

// Chart-стаб: запоминает конфиг последнего построения (реальный Chart.js
// тянет canvas API и измерения — в node:vm не нужен)
const chartConfigs = [];
function ChartStub(ctx, config) {
  this.config = config;
  chartConfigs.push(config);
}
ChartStub.prototype.destroy = function() {};

const documentStub = {
  getElementById: (id) => (id === 'portfolio-pie-chart' ? canvasStub : null),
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
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);

function lastPie() {
  return chartConfigs[chartConfigs.length - 1].data;
}

// --- Фикстура: намеренно НЕ по убыванию. ZERO — нулевая стоимость
// (quantity×price=0), два «равных» по 3000 проверяют стабильность ---
const POSITIONS = [
  { symbol: 'SBER', quantity: 10, current_price: 300, sector: 'Финансы' },    // 3000
  { symbol: 'GAZP', quantity: 5, current_price: 100, sector: 'Энергетика' },  //  500
  { symbol: 'LKOH', quantity: 1, current_price: 6000, sector: 'Энергетика' }, // 6000
  { symbol: 'MTSS', quantity: 30, current_price: 100, sector: 'Другое' },     // 3000 (равный SBER)
  { symbol: 'ZERO', quantity: 3, current_price: 0, sector: 'Другое' },        //    0
];
sandbox.lastPortfolioData = { positions: POSITIONS };

// --- 1) Режим «По тикерам»: от большей доли к меньшей ---
sandbox.renderPieChart(POSITIONS);
assert(lastPie().labels.join(',') === 'LKOH,SBER,MTSS,GAZP,ZERO',
  'тикеры: сегменты по убыванию стоимости (6000 → 3000 → 3000 → 500 → 0)');
assert(lastPie().datasets[0].data.join(',') === '6000,3000,3000,500,0',
  'тикеры: данные параллельны подписям');
// Равные доли сохраняют порядок источника (SBER раньше MTSS в фиксстуре)
assert(lastPie().labels.indexOf('SBER') < lastPie().labels.indexOf('MTSS'),
  'равные доли: стабильная сортировка, порядок источника сохранён');
assert(lastPie().labels[lastPie().labels.length - 1] === 'ZERO',
  'нулевая стоимость — в конце кольца');
// Легенда Chart.js строится из тех же labels — порядок совпадает с кольцом
assert(lastPie().datasets[0].backgroundColor.length === lastPie().labels.length,
  'цвета сегментов идут параллельно отсортированным подписям');

// --- 2) Пересортировка при обновлении долей: порядок следует за новыми
//        стоимостями (пересборка диаграммы на тике авт refresh) ---
sandbox.renderPieChart([{ symbol: 'SBER', quantity: 10, current_price: 3000 }]); // 30000 — теперь SBER первый
assert(lastPie().labels[0] === 'SBER', 'обновление долей: новый лидер — первым сегментом');

// --- 3) Режим «По секторам»: агрегация + тот же порядок по убыванию.
//        Энергетика = GAZP 500 + LKOH 6000 = 6500, Финансы/Другое — по 3000
//        (равные: Финансы встретилась в данных раньше — остаётся впереди) ---
sandbox.setChartMode('sector');
const sectorData = lastPie();
assert(sectorData.labels.join(',') === 'Энергетика,Финансы,Другое',
  'секторы: сегменты по убыванию суммарной стоимости');
assert(sectorData.datasets[0].data.join(',') === '6500,3000,3000',
  'секторы: суммы склеены по сектору и отсортированы');

// --- 4) Возврат в «По тикерам» — порядок от большей доли сохраняется ---
sandbox.setChartMode('ticker');
assert(lastPie().labels.join(',') === 'LKOH,SBER,MTSS,GAZP,ZERO',
  'возврат в тикеры: сортировка от большей доли сохраняется');

console.log();
if (failures) {
  console.error(`❌ Провалено проверок: ${failures}`);
  process.exit(1);
}
console.log('✅ Все проверки сортировки сегментов диаграммы (frontend) пройдены');
