// Тест логотипов бумаг Мосбиржи (доска TQBR) в buildLogoHtml (api.js).
// До фикса логотип российской акции брался только из словаря доменов
// getCompanyDomain (favicon Google s2): тикеры вне словаря (HYDR, FIXR, GLRX...)
// показывали букву-заглушку, а для части доменов из словаря (GAZP, VTBR, NLMK...)
// Google больше не отдаёт иконку. Теперь бумаги TQBR идут по символ-логотипам
// TradingView (TV_MOEX_LOGOS), а словарь доменов остаётся запасным путём.
// Прогоняет РЕАЛЬНЫЙ api.js через node:vm (без сети) и проверяет цепочку
// приоритетов: логотип TradingView по тикеру -> словарь доменов -> заглушка.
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

const TV = (id) => `https://s3-symbol-logo.tradingview.com/${id}.svg`;
const GOOGLE = 'google.com/s2/favicons';

// --- 1. Тикер вне словаря доменов: логотип TradingView вместо заглушки --------
// (заглушка в разметке остаётся — она скрыта и показывается только по onerror)
let html = build('HYDR', 'HYDR', null);
assert(html.includes('class="ticker-logo"') && html.includes(TV('rushydro')) &&
  html.includes('class="ticker-logo-fallback" style="display: none;"'),
  `HYDR вне словаря доменов — логотип TradingView: ${html}`);

// --- 2. Префикс биржи не мешает: ключ словаря — тикер без 'MOEX:' ------------
html = build('MOEX:FIXR', 'FIXR', null);
assert(html.includes(TV('fix-price-pjsc')), 'MOEX:FIXR — тот же логотип, что у голого тикера');

// --- 3. Домен в словаре есть, но favicon Google не отдаёт: TradingView первее
html = build('GAZP', 'GAZP', null);
assert(html.includes(TV('gazprom')) && !html.includes(GOOGLE),
  `GAZP — логотип TradingView приоритетнее favicon gazprom.ru: ${html}`);
html = build('MOEX:VTBR', 'VTBR', null);
assert(html.includes(TV('vtbr')) && !html.includes(GOOGLE), 'MOEX:VTBR — логотип TradingView');

// --- 4. Привилегированные акции — логотип эмитента тот же -------------------
html = build('MOEX:SNGSP', 'SNGSP', null);
assert(html.includes(TV('surgutneftegas')), 'MOEX:SNGSP — логотип Сургутнефтегаза, как у SNGS');

// --- 5. Словарь TradingView не бесконечен: без записи работает словарь доменов
// YNDX — старый тикер Яндекса (в TV_MOEX_LOGOS его нет, в словаре доменов есть)
html = build('MOEX:YNDX', 'YNDX', null);
assert(html.includes(GOOGLE) && html.includes('domain=yandex.ru'),
  'MOEX:YNDX вне словаря TradingView — favicon из словаря доменов, как раньше');

// --- 6. Нет нигде — двухбуквенная заглушка (LQDT — фонд без логотипа в TV) ---
html = build('MOEX:LQDT', 'LQDT', null);
assert(html.includes('ticker-logo-fallback') && html.includes('>LQ<') && !html.includes('<img'),
  'MOEX:LQDT — нигде нет логотипа: заглушка без <img>');

// --- 7. US-тикер с тем же написанием, что бумага Мосбиржи: не перепутать -----
// AQUA на MOEX — «Инарктика», на NYSE был Evoqua: US-тикер идёт в FMP
html = build('US:AQUA', 'AQUA', null);
assert(html.includes('financialmodelingprep.com/image-stock/AQUA.png') && !html.includes(TV('russian-aquacultur')),
  `US:AQUA — логотип FMP, а не «Инарктики»: ${html}`);
vm.runInContext(`rememberUsExchange('AQUA', 'NYSE')`, sandbox);
html = build('AQUA', 'AQUA', null);
assert(html.includes('financialmodelingprep.com/image-stock/AQUA.png'),
  'Голый AQUA с запомненной биржей NYSE — логотип FMP, а не Мосбиржи');

// --- 8. Индексы/фьючерсы/валютные пары не задеты -----------------------------
html = build('MOEX:IMOEX', 'IMOEX', null);
assert(html.includes(TV('country/RU')), 'MOEX:IMOEX — по-прежнему флаг России');
html = build('USIDX:^GSPC', '^GSPC', null);
assert(html.includes(TV('indices/s-and-p-500')), 'USIDX:^GSPC — по-прежнему S&P 500');

// --- 9. Валютные пары Мосбиржи — два флага (база во весь круг, RUB меньше) ---
// getFxFlags распознаёт MOEX-имена CETS: BYNRUB_TOM ('<BASE>RUB…'),
// EUR_RUB__TOM ('BASE_RUB…') и историческое USD000UTSTOM — прежде пара
// проваливалась в заглушку-буквы (флаги собирались только с Yahoo-'=X')
html = build('MOEX:BYNRUB_TOM', 'BYNRUB_TOM', null);
assert(html.includes(TV('country/BY')) && html.includes(TV('country/RU')) &&
  html.includes('ticker-logo-fx-base') && html.includes('ticker-logo-fx-quote'),
  `MOEX:BYNRUB_TOM — флаги BY + RU: ${html}`);
html = build('MOEX:USD000UTSTOM', 'USD000UTSTOM', null);
assert(html.includes(TV('country/US')) && html.includes(TV('country/RU')),
  'MOEX:USD000UTSTOM — флаги US + RU');
html = build('MOEX:EUR_RUB__TOM', 'EUR_RUB__TOM', null);
assert(html.includes(TV('country/EU')) && html.includes(TV('country/RU')),
  'MOEX:EUR_RUB__TOM — флаги EU + RU');

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
