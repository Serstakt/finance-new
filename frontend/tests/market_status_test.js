// Тест чипа статуса биржи (#market-status-chart, js/market_status.js).
// Регрессия: при переключении между списками (RUS -> USA -> RUS) чип должен
// следовать за биржей ВЫБРАННОГО тикера без перезагрузки страницы. Раньше
// currentMode фиксировался только в start(), render() его не обновлял —
// localTick сравнивал актуальную биржу с устаревшим значением, и возврат
// на исходную биржу (US-список -> MOEX-список) не перерисовывал чип:
// «NYSE/NASDAQ» висела рядом с графиком SBER до планового опроса/Ф5.
//
// Прогоняет РЕАЛЬНЫЙ market_status.js через node:vm (без сети): IIFE на
// загрузке сам вызывает start(), заглушка setInterval захватывает localTick —
// тики гоним вручную, имитируя смену активного списка (getCurrentList).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

// ---------- Чип-заглушка (#market-status-chart) ----------
function makeChip() {
  return {
    dataset: {},
    hidden: true,
    title: '',
    _text: { textContent: '' },
    _timer: { textContent: '' },
    querySelector(sel) {
      if (sel === '.market-status-text') return this._text;
      if (sel === '.market-status-timer') return this._timer;
      return null;
    },
  };
}
const chip = makeChip();

// ---------- Сеть: /api/market/status всегда отвечает «MOEX открыта» ----------
let fetchCalls = 0;
const fetchWithTimeout = async () => {
  fetchCalls++;
  return {
    ok: true,
    status: 200,
    json: async () => ({
      status: 'open',
      label: 'Основная сессия',
      until: new Date(Date.now() + 3600e3).toISOString(),
    }),
  };
};

// ---------- Активный список терминала (переключаем сценарием) ----------
let activeSymbol = 'US:MSFT'; // стартуем на US-списке

const captured = [];
const sandbox = {
  console,
  // таймеры не запускаем — localTick дергаем вручную из сценария
  setInterval: (fn, ms) => { captured.push({ fn, ms }); return captured.length; },
  clearInterval() {},
  Date,
  Intl,
  Math,
  Number,
  String,
  document: {
    getElementById: (id) => (id === 'market-status-chart' ? chip : null),
  },
  fetchWithTimeout,
  API_BASE: '',
  getCurrentList: () => ({ activeSymbol }),
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'market_status.js'), 'utf8'), sandbox);

// localTick — колбэк с тиком 1000 мс (refresh — с REFRESH_MS = 5 мин)
const tick = captured.find(t => t.ms === 1000);
assert(tick && typeof tick.fn === 'function', 'localTick захвачен как тик 1000 мс');

const flush = () => new Promise(r => setTimeout(r, 0));

(async () => {
  await flush(); // стартовый refresh() успел отрисоваться
  assert(chip.dataset.exchange === 'us'
         && chip._text.textContent.startsWith('NYSE/NASDAQ'),
    `Старт на US-списке: чип показывает NYSE/NASDAQ (${chip._text.textContent.trim()})`);

  // --- USA -> RUS: активный тикер стал MOEX:SBER, чип должен переключиться сам
  activeSymbol = 'SBER';
  tick.fn();
  await flush();
  assert(chip.dataset.exchange === 'moex' && chip._text.textContent.includes('MOEX ·'),
    `USA -> RUS: чип переключился на MOEX без опроса (${chip._text.textContent.trim()})`);

  // --- RUS -> USA: обратно на US-тикер
  activeSymbol = 'US:AAPL';
  tick.fn();
  await flush();
  assert(chip.dataset.exchange === 'us' && chip._text.textContent.startsWith('NYSE/NASDAQ'),
    `RUS -> USA: чип вернулся на NYSE/NASDAQ (${chip._text.textContent.trim()})`);

  // --- ГЛАВНАЯ РЕГРЕССИЯ: повторный возврат на MOEX-список. До фикса
  // currentMode оставался «us» с момента start() — tick не перерисовывал чип.
  activeSymbol = 'SBER';
  tick.fn();
  await flush();
  assert(chip.dataset.exchange === 'moex' && chip._text.textContent.includes('MOEX ·'),
    `Повторный USA -> RUS: чип снова MOEX (раньше залипал на NYSE/NASDAQ: ${chip._text.textContent.trim()})`);

  // --- Крипта: BINANCE-тикер -> «Binance · 24/7»
  activeSymbol = 'BINANCE:BTCUSDT';
  tick.fn();
  await flush();
  assert(chip.dataset.exchange === 'binance' && chip._text.textContent.includes('Binance · 24/7'),
    'Крипта: чип показывает Binance · 24/7');

  // --- Смена MOEX-статуса приходит только с плановым опросом: refresh
  // перерисовывает чип по ответу бэкенда, localTick его не подменяет
  activeSymbol = 'SBER';
  tick.fn();
  const callsBefore = fetchCalls;
  const refresh = captured.find(t => t.ms === 5 * 60 * 1000);
  assert(refresh && typeof refresh.fn === 'function', 'refresh захвачен как тик 5 минут');
  refresh.fn();
  await flush();
  assert(fetchCalls > callsBefore && chip.dataset.exchange === 'moex'
         && chip._text.textContent.includes('MOEX · Открыта'),
    'Плановый опрос /api/market/status работает и сохраняет MOEX-режим');

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();
