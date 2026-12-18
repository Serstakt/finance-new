// Тест читаемых названий USIDX (USIDX_DISPLAY в api.js) — сравнение с
// TradingView: '^GSPC' -> 'SPX', 'RUB=X' -> 'USDRUB', 'GC=F' -> 'GC1!',
// 'DX-Y.NYB' -> 'DXY'. Названия — ТОЛЬКО для отображения (подпись строки,
// меню, статусы графика): тикер в данных/ссылках и виджет TradingView
// (usidxTvSymbolOf) работают по сырому тикеру и не зависят от словаря.
// Прогоняет РЕАЛЬНЫЙ api.js через node:vm (без сети).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

const sandbox = {
  console, setTimeout, clearTimeout,
  localStorage: (() => {
    const m = {};
    return {
      getItem: (k) => (k in m ? m[k] : null),
      setItem: (k, v) => { m[k] = String(v); },
      removeItem: (k) => { delete m[k]; },
    };
  })(),
  location: { protocol: 'http:', port: '8000' },
  document: {
    getElementById: () => null,
    head: { appendChild() {} },
    // api.js при загрузке вешает делегированный guard на a.news-link
    addEventListener() {},
    createElement: () => ({ set style(v) {}, set textContent(v) {}, set id(v) {} }),
  },
  fetch: async () => ({ ok: false, status: 500 }),
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8'), sandbox);

const run = (expr) => vm.runInContext(expr, sandbox);

// --- 1. Основные сопоставления (тикеры списка «Индексы») ----------------------
assert(run(`JSON.stringify(getUsidxDisplay('^GSPC'))`) ===
  JSON.stringify({ label: 'SPX', name: 'S&P 500 Index' }),
  "^GSPC -> SPX (S&P 500 Index), как на TradingView");
assert(run(`getUsidxDisplay('RUB=X').label`) === 'USDRUB', 'RUB=X -> USDRUB');
assert(run(`getUsidxDisplay('GC=F').label`) === 'GC1!', 'GC=F -> GC1! (непрерывный фьючерс, как в TV)');
assert(run(`getUsidxDisplay('DX-Y.NYB').label`) === 'DXY', 'DX-Y.NYB -> DXY');
assert(run(`getUsidxDisplay('ZW=F').label`) === 'ZW1!', 'ZW=F -> ZW1!');
assert(run(`getUsidxDisplay('BZ=F').label`) === 'BZ1!', 'BZ=F -> BZ1!');

// --- 2. displayTicker: с префиксом и без, остальные тикеры не трогает --------
assert(run(`displayTicker('USIDX:^GSPC')`) === 'SPX', 'displayTicker("USIDX:^GSPC") -> SPX');
assert(run(`displayTicker('^GSPC')`) === 'SPX', 'displayTicker("^GSPC") -> SPX');
assert(run(`displayTicker('IMOEX')`) === 'IMOEX', 'displayTicker("IMOEX") — без изменений');
assert(run(`displayTicker('US:TLT')`) === 'US:TLT', 'displayTicker("US:TLT") — без изменений');
assert(run(`displayTicker('BINANCE:BTCUSDT')`) === 'BINANCE:BTCUSDT',
  'displayTicker("BINANCE:BTCUSDT") — без изменений');
assert(run(`displayTicker('')`) === '', 'displayTicker("") — пустая строка без исключения');

// --- 3. Словарь только для отображения: логотипы/виджет не изменились --------
// Логотип ^GSPC строится по сырому тикеру и остаётся логотипом S&P 500
const html = run(`buildLogoHtml('USIDX:^GSPC', '^GSPC', null)`);
assert(html.includes('s3-symbol-logo.tradingview.com/indices/s-and-p-500.svg'),
  'buildLogoHtml("^GSPC") — прежний логотип S&P 500');
// Каталог покрывает списки без пропусков известных групп: у форекса и
// фьючерсов записи есть у всех тикеров каталога этих типов
assert(run(`getUsidxDisplay('USDKZT=X').label`) === 'USDKZT', 'USDKZT=X -> USDKZT');
assert(run(`getUsidxDisplay('ZN=F').label`) === 'ZN1!', 'ZN=F -> ZN1!');

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
