// Тест логотипов US-тикеров (NYSE/NASDAQ) в buildLogoHtml (api.js).
// До фикса логотип брали только из словаря доменов getCompanyDomain —
// у большинства тикеров США вместо логотипа рисовалась буква-заглушка.
// Прогоняет РЕАЛЬНЫЙ api.js через node:vm (без сети) и проверяет цепочку
// приоритетов: словарь favicon -> логотип по тикеру (FMP) -> заглушка.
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

const build = (sym, ticker, data) => vm.runInContext(
  `buildLogoHtml(${JSON.stringify(sym)}, ${JSON.stringify(ticker)}, `
  + `${data === undefined ? 'undefined' : JSON.stringify(data)})`, sandbox);

const FMP = (t) => `https://financialmodelingprep.com/image-stock/${t}.png`;

// --- 1. US-тикер без словарного домена: логотип по тикеру (FMP) ---------------
let html = build('US:XOM', 'XOM', null);
assert(html.includes('class="ticker-logo"') && html.includes(FMP('XOM')),
  `US:XOM вне словаря — логотип FMP вместо заглушки: ${html}`);

// --- 2. Словарный домен приоритетнее (прежнее поведение не менялось) ----------
html = build('US:AAPL', 'AAPL', null);
assert(html.includes('google.com/s2/favicons?domain=apple.com'),
  'US:AAPL из словаря — favicon apple.com, как раньше');

// --- 3. Класс-акции: точка нормализуется в тире (BRK.B -> BRK-B) --------------
html = build('US:BRK.B', 'BRK.B', null);
assert(html.includes(FMP('BRK-B')),
  `US:BRK.B — тире в URL логотипа (форма свечей v8): ${html}`);

// --- 4. Голый тикер с запомненной US-биржей тоже узнаётся ---------------------
vm.runInContext(`rememberUsExchange('UBER', 'NYSE')`, sandbox);
html = build('UBER', 'UBER', null);
assert(html.includes(FMP('UBER')),
  'Голый UBER с биржей NYSE из памяти бирж — логотип FMP');

// --- 5. Не-US вне словаря — по-прежнему заглушка (фолбэк только для US) -------
html = build('MOEX:ZZZZ', 'ZZZZ', null);
assert(html.includes('ticker-logo-fallback') && html.includes('>ZZ<'),
  'MOEX:ZZZZ вне словаря — двухбуквенная заглушка');

// --- 6. Крипта не изменилась: переданный logo приоритетен ---------------------
html = build('BINANCE:BTCUSDT', 'BTCUSDT', { logo: 'https://example.com/btc.png' });
assert(html.includes('https://example.com/btc.png'),
  'Крипта: переданный логотип используется, как раньше');

// --- 7. Крипта без данных — прежний путь (кэш -> словарь) ---------------------
html = build('BINANCE:ETHUSDT', 'ETHUSDT', null);
assert(html.includes('google.com/s2/favicons?domain=ethereum.org'),
  'Крипта без данных — favicon из словаря, как раньше');

// --- 8. Индексы/фьючерсы: символ-логотип TradingView приоритетнее favicon -----
// USIDX:^GSPC — favicon spglobal.com из словаря больше не должен использоваться:
// логотип тот же, что на tradingview.com (S&P 500).
html = build('USIDX:^GSPC', '^GSPC', null);
assert(html.includes('s3-symbol-logo.tradingview.com/indices/s-and-p-500.svg'),
  `USIDX:^GSPC — логотип TradingView вместо favicon оператора: ${html}`);
html = build('USIDX:ZW=F', 'ZW=F', null);
assert(html.includes('s3-symbol-logo.tradingview.com/commodity/wheat.svg'),
  'USIDX:ZW=F — логотип базового актива (пшеница), как на TradingView');
html = build('MOEX:IMOEX', 'IMOEX', null);
assert(html.includes('s3-symbol-logo.tradingview.com/country/RU.svg'),
  'MOEX:IMOEX — флаг России, как на TradingView');

// --- 9. Валютная пара: два флага TV (базовая валюта + котировка) ---------------
html = build('USIDX:RUB=X', 'RUB=X', null);
assert(html.includes('country/US.svg') && html.includes('country/RU.svg')
  && html.includes('ticker-logo-fx-quote'),
  `USIDX:RUB=X (USD/RUB) — два флага TV: ${html}`);
html = build('USIDX:EURUSD=X', 'EURUSD=X', null);
assert(html.includes('country/EU.svg') && html.includes('country/US.svg'),
  'USIDX:EURUSD=X — EUR базовый, USD котировка');

// --- 10. Обычные акции не задеты: TV-карта их не перехватывает -----------------
html = build('US:AAPL', 'AAPL', null);
assert(!html.includes('s3-symbol-logo.tradingview.com'),
  'US:AAPL — без TradingView-логотипа (favicon, как раньше)');

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
