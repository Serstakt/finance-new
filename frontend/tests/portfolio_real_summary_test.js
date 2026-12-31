// Регрессионный тест: «реальный итог» раздела ПОРТФЕЛЬ — новые карточки
// сводки, лента «История операций» и вкладка «Выплаты» модалки «История
// сделок». Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm:
//   • updatePortfolioSummary заполняет #total-income / #total-income-split /
//     #total-value-real / #total-pnl-real (знак и цвет по знаку результата);
//   • loadOpsHistory сливает журнал сделок и журнал выплат в одну ленту
//     «новые сверху», фильтры типа/тикера работают (renderOpsList);
//   • открытие модалки сбрасывает вкладку на «Сделки», строка позиции
//     показывает выплаты тикера; setDealsTab('income') переключает формы;
//   • saveIncome шлёт POST /api/portfolio/income с введёнными полями
//     (запятая в сумме → число) и перечитывает сводку/списки/ленту;
//     пустая сумма отсекается inline-ошибкой без POST;
//   • сортировка ленты (setOpsSort): дата ↓/↑, тикер, сумма, равные
//     значения — новые сверху, сортировка поверх фильтров.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM ----------
function makeEl(extra) {
  return Object.assign({
    value: '',
    _text: '',
    _html: '',
    className: '',
    hidden: false,
    style: {},
    dataset: {},
    options: [],
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    focus() {},
    add(opt) { this.options.push(opt); return opt; },
    querySelectorAll: () => [],
    addEventListener() {},
    set textContent(v) { this._text = String(v); },
    get textContent() { return this._text; },
    set innerHTML(v) { this._html = String(v); },
    get innerHTML() { return this._html; },
  }, extra);
}

const els = {};
const ids = [
  // Сводка
  'total-value', 'total-invested', 'total-pnl', 'total-pnl-pct',
  'total-income', 'total-income-split', 'total-value-real', 'total-pnl-real',
  'total-positions',
  // Лента операций
  'ops-list', 'ops-symbol-select', 'ops-sort-select',
  // Модалка сделок/выплат
  'deals-modal', 'deals-form', 'income-form', 'deals-tab-seg',
  'deals-symbol-name', 'deals-position-line', 'deal-side-seg', 'deal-side',
  'deal-quantity', 'deal-price', 'deal-date', 'deals-error', 'deals-list',
  'income-kind-seg', 'income-kind', 'income-amount', 'income-date',
  'income-note', 'income-error', 'income-list',
  // Модалка правки сделки
  'txn-edit-modal', 'txn-edit-form', 'txn-edit-symbol-name',
  'txn-edit-side-seg', 'txn-edit-side', 'txn-edit-quantity',
  'txn-edit-price', 'txn-edit-date', 'txn-edit-error',
];
for (const id of ids) els[id] = makeEl({ id });
els.dealsModal = els['deals-modal'];

const alerts = [];
const confirms = [];
const httpCalls = [];
const logs = [];
let confirmAnswer = true;

// Лента для мока бэкенда: журнал сделок и журнал выплат
const mockTxns = [
  { id: 1, symbol: 'SBER', side: 'buy', quantity: 10, price: 100, traded_at: '2026-01-15T00:00:00' },
  { id: 2, symbol: 'GAZP', side: 'sell', quantity: 5, price: 200, traded_at: '2026-03-01T00:00:00' },
];
const mockIncome = [
  { id: 10, symbol: 'SBER', kind: 'dividend', amount: 500, paid_at: '2026-05-10T00:00:00', note: 'за 1 кв' },
];

const sandbox = {
  console,
  document: {
    addEventListener() {},
    querySelectorAll: (selector) => {
      // Фильтр типа ленты: три кнопки-пилюли, как в разметке
      if (String(selector).includes('#ops-type-switch')) {
        return ['all', 'trade', 'income'].map(t => ({
          dataset: { opsType: t },
          classList: { toggle() {} },
        }));
      }
      return [];
    },
    getElementById: (id) => els[id] || null,
  },
  API_BASE: '',
  log: (msg, kind) => logs.push({ msg: String(msg), kind: kind || 'info' }),
  alert: (msg) => alerts.push(msg),
  confirm: (msg) => { confirms.push(msg); return confirmAnswer; },
  openModal: () => {}, closeModal: () => {}, isModalOpen: () => false,
  // Форматы из js/utils.js — для теста достаточно простых строк
  formatPriceAuto: (n) => String(n),
  formatQuantityRu: (n) => String(n),
  formatPctRu: (n) => String(n),
  escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
  buildLogoHtml: () => '',
  Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  setTimeout, clearTimeout,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'portfolio.js'), 'utf8'), sandbox);
// Перечитывание раздела для теста не нужно — подменяем после загрузки
sandbox.loadPortfolio = async () => {};
sandbox.loadPortfolioSymbols = async () => {};
sandbox.fetchWithTimeout = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  httpCalls.push({ url: String(url), method, body: opts && opts.body });
  if (String(url).includes('/api/portfolio/transactions')) {
    return { ok: true, json: async () => ({ transactions: mockTxns }) };
  }
  if (String(url).includes('/api/portfolio/income')) {
    if (method === 'POST') {
      const body = JSON.parse(opts.body);
      const row = { id: 11, ...body };
      mockIncome.push(row); // как бэкенд: запись попадает в журнал выплат
      return { ok: true, json: async () => row };
    }
    return { ok: true, json: async () => ({ income: mockIncome }) };
  }
  return { ok: true, json: async () => ({}) };
};

// --- Фикстура сводки: у пользователя есть закрытые сделки и выплаты ---
sandbox.lastPortfolioData = {
  positions: [
    { symbol: 'SBER', quantity: 15, avg_price: 268.5, current_price: 275, pnl: 97.5, pnl_pct: 2.4, weight_pct: 100, income: 545, sector: 'Финансовый сектор' },
  ],
  total_value: 4125,
  total_invested: 4027.5,
  total_pnl: 97.5,
  total_pnl_pct: 2.42,
  realized_pnl: 250,
  total_income: 545,
  income_dividends: 500,
  income_coupons: 45,
  total_pnl_real: 892.5,
  total_pnl_real_pct: 22.16,
  total_value_real: 4920,
};

// --- 1) Сводка: карточки выплат и «реального итога» ---
sandbox.updatePortfolioSummary(sandbox.lastPortfolioData);
assert(els['total-income'].textContent === '545 ₽'
  && els['total-income-split'].textContent === 'дивиденды 500 · купоны 45',
  `выплаты: сумма и разбивка («${els['total-income'].textContent}», «${els['total-income-split'].textContent}»)`);
assert(els['total-value-real'].textContent === '4920 ₽',
  `реальный итог: стоимость с кэшем («${els['total-value-real'].textContent}»)`);
assert(els['total-pnl-real'].textContent === 'результат +892.5 ₽ (+22.16%)',
  `подпись результата со знаком «+» («${els['total-pnl-real'].textContent}»)`);
assert(String(els['total-pnl-real'].className).includes('text-green'),
  'положительный результат — зелёным (text-green)');

// Нулевой результат — нейтральный, без знака «+» (ноль — не прибыль)
sandbox.updatePortfolioSummary(Object.assign({}, sandbox.lastPortfolioData, {
  total_pnl_real: 0, total_pnl_real_pct: 0, total_value_real: 4125,
}));
assert(els['total-pnl-real'].textContent === 'результат 0 ₽ (0%)',
  `нулевой результат без «+» («${els['total-pnl-real'].textContent}»)`);
assert(String(els['total-pnl-real'].className).includes('text-muted'),
  'нулевой результат — нейтральный (text-muted)');

// --- 2) Лента «История операций»: merge двух журналов, новые сверху ---
(async () => {
  await sandbox.loadOpsHistory();
  const html = els['ops-list'].innerHTML;
  const posDiv = html.indexOf('Дивиденд');
  const posSell = html.indexOf('Продажа');
  const posBuy = html.indexOf('Покупка');
  assert(posDiv !== -1 && posSell !== -1 && posBuy !== -1,
    'лента содержит и сделки, и выплаты');
  assert(posDiv < posSell && posSell < posBuy,
    'порядок «новые сверху»: выплата 10.05 → продажа 01.03 → покупка 15.01');
  assert(html.includes('10.05.2026') && html.includes('01.03.2026')
    && html.includes('15.01.2026'),
    'даты строк в формате ДД.ММ.ГГГГ');
  assert(html.includes('ops-symbol') && html.includes('openDealsModal'),
    'тикер кликабелен: openDealsModal по клику (история закрытых бумаг)');

  // Фильтр типа: «Выплаты» — одна строка, «Сделки» — две, «Все» — три
  sandbox.setOpsTypeFilter('income');
  assert(els['ops-list'].innerHTML.indexOf('Покупка') === -1
    && els['ops-list'].innerHTML.includes('Дивиденд'),
    'фильтр «Выплаты»: сделки скрыты');
  sandbox.setOpsTypeFilter('trade');
  assert(els['ops-list'].innerHTML.indexOf('Дивиденд') === -1
    && els['ops-list'].innerHTML.includes('Продажа'),
    'фильтр «Сделки»: выплаты скрыты');
  sandbox.setOpsTypeFilter('all');
  assert((els['ops-list'].innerHTML.match(/deals-row/g) || []).length === 3,
    'фильтр «Все»: все три операции');

  // Фильтр тикера: только SBER (покупка + выплата, продажа GAZP скрыта)
  els['ops-symbol-select'].value = 'SBER';
  sandbox.renderOpsList();
  const htmlSber = els['ops-list'].innerHTML;
  assert(htmlSber.includes('SBER') && !htmlSber.includes('GAZP'),
    'фильтр тикера: остался только SBER');
  assert((htmlSber.match(/deals-row/g) || []).length === 2,
    'фильтр тикера: 2 операции SBER');
  els['ops-symbol-select'].value = '';

  // --- 3) Модалка: открытие сбрасывает вкладку на «Сделки», строка
  //         позиции показывает выплаты тикера ---
  httpCalls.length = 0;
  await sandbox.openDealsModal('SBER');
  assert(els['deals-form'].hidden === false && els['income-form'].hidden === true,
    'открытие модалки: вкладка «Сделки» активна');
  assert(els['deals-position-line'].innerHTML.includes('выплаты')
    && els['deals-position-line'].innerHTML.includes('545'),
    `строка позиции несёт выплаты тикера («${els['deals-position-line'].innerHTML}»)`);
  assert(els['deal-quantity'].value === '' && els['income-amount'].value === ''
    && els['income-date'].value !== '' && els['income-note'].value === '',
    'поля обеих форм сброшены, даты — сегодня');

  vm.runInContext('setDealsTab', sandbox)('income');
  assert(els['deals-form'].hidden === true && els['income-form'].hidden === false,
    'setDealsTab(income): формы переключились');

  // --- 4) saveIncome: POST с введёнными полями, запятая → число ---
  els['income-kind'].value = 'coupon';
  els['income-amount'].value = '1750,50';
  els['income-date'].value = '2026-06-01';
  els['income-note'].value = 'за 2 кв';
  httpCalls.length = 0; logs.length = 0;
  await sandbox.saveIncome();
  const post = httpCalls.find(c => c.method === 'POST' && c.url.includes('/api/portfolio/income'));
  assert(!!post, 'POST /api/portfolio/income ушёл');
  const body = post ? JSON.parse(post.body) : {};
  assert(body.symbol === 'SBER' && body.kind === 'coupon'
    && body.amount === 1750.5 && body.paid_at === '2026-06-01'
    && body.note === 'за 2 кв' && body.portfolio_id === sandbox.activePortfolioId,
    `тело POST с введёнными полями (${JSON.stringify(body)})`);
  assert(logs.some(l => l.msg.includes('Выплата записана: купон')),
    'успех: в лог «Выплата записана: купон»');
  assert(httpCalls.some(c => c.url.includes('/api/portfolio/income')),
    'журнал выплат запрашивается (список вкладки и лента операций)');
  assert(els['income-list'].innerHTML.includes('Купон'),
    'список вкладки перечитан (Купон в журнале тикера)');

  // --- 5) Валидация: пустая сумма — inline-ошибка, POST не уходит ---
  els['income-amount'].value = '';
  els['income-error'].style.display = 'none';
  httpCalls.length = 0;
  await sandbox.saveIncome();
  assert(els['income-error'].style.display !== 'none'
    && els['income-error'].textContent.includes('сумму'),
    `пустая сумма: inline-ошибка («${els['income-error'].textContent}»)`);
  assert(!httpCalls.some(c => c.method === 'POST'),
    'невалидная форма: POST не отправляется');

  // --- 6) Журнал выплат недоступен — сделки остаются в ленте ---
  // (регресс: раньше сбой одного из двух журналов прятал всю ленту,
  //  и сделки «пропадали» из раздела при недоступном эндпоинте выплат)
  const originalFetch = sandbox.fetchWithTimeout;
  sandbox.fetchWithTimeout = async (url, opts) => {
    if (String(url).includes('/api/portfolio/income')) {
      return { ok: false, status: 405, json: async () => ({ detail: 'Method Not Allowed' }) };
    }
    return originalFetch(url, opts);
  };
  els['ops-list'].innerHTML = '';
  await sandbox.loadOpsHistory();
  const degraded = els['ops-list'].innerHTML;
  assert(degraded.includes('Покупка') && degraded.includes('Продажа')
    && !degraded.includes('Не удалось'),
    'выплаты недоступны: сделки всё равно в ленте, без заглушки ошибки');
  assert(!degraded.includes('Дивиденд'),
    'выплаты недоступны: строк выплат в ленте нет');
  sandbox.fetchWithTimeout = originalFetch;

  // --- 7) Правка сделки журнала (карандаш) ---
  // 7.1. Кнопки правки есть в обеих лентах: «История операций» и журнал
  //      вкладки «Сделки» модалки
  sandbox.setOpsTypeFilter('all');
  assert(els['ops-list'].innerHTML.includes('openTxnEditModal'),
    'в ленте операций у сделок есть карандаш правки');
  assert(els['deals-list'].innerHTML.includes('openTxnEditModal'),
    'в журнале вкладки «Сделки» есть карандаш правки');

  // 7.2. Открытие модалки: предзаполнение из записи журнала (продажа GAZP,
  //      id=2, из мока ленты), символ показан
  httpCalls.length = 0;
  sandbox.openTxnEditModal(2);
  assert(els['txn-edit-symbol-name'].textContent === 'GAZP',
    `правка: символ сделки в шапке («${els['txn-edit-symbol-name'].textContent}»)`);
  assert(els['txn-edit-side'].value === 'sell'
    && els['txn-edit-quantity'].value === '5'
    && els['txn-edit-price'].value === '200'
    && els['txn-edit-date'].value === '2026-03-01',
    `правка: поля предзаполнены (side=${els['txn-edit-side'].value}, `
    + `${els['txn-edit-quantity'].value}@${els['txn-edit-price'].value}, `
    + `${els['txn-edit-date'].value})`);

  // 7.3. Сохранение: PUT /api/portfolio/transactions/{id} с введёнными
  //      полями (запятая → число), в лог «Сделка изменена»
  els['txn-edit-quantity'].value = '7,5';
  els['txn-edit-price'].value = '195,5';
  els['txn-edit-date'].value = '2026-03-05';
  await sandbox.saveTxnEdit();
  const put = httpCalls.find(c => c.method === 'PUT' && String(c.url).includes('/api/portfolio/transactions/2'));
  assert(!!put, 'PUT /api/portfolio/transactions/{id} ушёл');
  const putBody = put ? JSON.parse(put.body) : {};
  assert(putBody.side === 'sell' && putBody.quantity === 7.5
    && putBody.price === 195.5 && putBody.traded_at === '2026-03-05',
    `тело PUT с введёнными полями (${JSON.stringify(putBody)})`);
  assert(logs.some(l => l.msg.includes('Сделка изменена: продажа')),
    'успех: в лог «Сделка изменена: продажа»');

  // 7.4. Валидация: пустая цена — inline-ошибка, PUT не уходит
  // (модалка переоткрывается: успешный saveTxnEdit её закрыл)
  sandbox.openTxnEditModal(2);
  els['txn-edit-price'].value = '';
  els['txn-edit-error'].style.display = 'none';
  httpCalls.length = 0;
  await sandbox.saveTxnEdit();
  assert(els['txn-edit-error'].style.display !== 'none'
    && els['txn-edit-error'].textContent.includes('цену'),
    `пустая цена: inline-ошибка («${els['txn-edit-error'].textContent}»)`);
  assert(!httpCalls.some(c => c.method === 'PUT'),
    'невалидная правка: PUT не отправляется');

  // 7.5. Неизвестный id — без модалки и запросов
  httpCalls.length = 0;
  sandbox.openTxnEditModal(424242);
  assert(logs.some(l => l.kind === 'error' && l.msg.includes('Сделка не найдена')),
    'неизвестный id: сообщение в лог, модалка не открылась');

  // --- 8) Сортировка ленты операций ---
  // Фикстура (все операции): покупка SBER 10@100 = 1000 ₽ (15.01), продажа
  // GAZP 5@200 = 1000 ₽ (01.03), дивиденд SBER 500 ₽ (10.05), купон SBER
  // 1750,5 ₽ (01.06, записан в сценарии 4). Порядок читаем из дат строк.
  sandbox.setOpsTypeFilter('all');
  els['ops-symbol-select'].value = '';
  sandbox.renderOpsList();
  const dates = () => [...els['ops-list'].innerHTML.matchAll(/deals-date">([\d.]+)</g)].map(m => m[1]);
  const symbols = () => [...els['ops-list'].innerHTML.matchAll(/ops-symbol"[^>]*>([A-Z0-9]+)</g)].map(m => m[1]);
  sandbox.setOpsSort('date-desc');
  assert(JSON.stringify(dates()) === JSON.stringify(['01.06.2026', '10.05.2026', '01.03.2026', '15.01.2026']),
    `по умолчанию «сначала новые»: ${dates().join(' → ')}`);
  sandbox.setOpsSort('date-asc');
  assert(JSON.stringify(dates()) === JSON.stringify(['15.01.2026', '01.03.2026', '10.05.2026', '01.06.2026']),
    `«сначала старые» — хронология для сверки: ${dates().join(' → ')}`);
  sandbox.setOpsSort('symbol-asc');
  assert(JSON.stringify(symbols()) === JSON.stringify(['GAZP', 'SBER', 'SBER', 'SBER'])
    && JSON.stringify(dates()) === JSON.stringify(['01.03.2026', '01.06.2026', '10.05.2026', '15.01.2026']),
    `по тикеру А→Я, внутри тикера новые сверху: ${symbols().join(', ')} / ${dates().join(' → ')}`);
  sandbox.setOpsSort('symbol-desc');
  assert(symbols()[0] === 'SBER' && symbols()[3] === 'GAZP',
    'по тикеру Я→А: SBER раньше GAZP');
  sandbox.setOpsSort('amount-desc');
  assert(JSON.stringify(dates()) === JSON.stringify(['01.06.2026', '01.03.2026', '15.01.2026', '10.05.2026']),
    `по сумме по убыванию (1750,5 → 1000 → 1000 → 500; равные — новые сверху): ${dates().join(' → ')}`);
  sandbox.setOpsSort('amount-asc');
  assert(JSON.stringify(dates()) === JSON.stringify(['10.05.2026', '01.03.2026', '15.01.2026', '01.06.2026']),
    `по сумме по возрастанию (500 → 1000 → 1000 → 1750,5): ${dates().join(' → ')}`);
  // Сортировка не мешает фильтрам: «Выплаты» + по сумме — две выплаты
  sandbox.setOpsTypeFilter('income');
  sandbox.setOpsSort('amount-asc');
  assert(JSON.stringify(dates()) === JSON.stringify(['10.05.2026', '01.06.2026'])
    && !els['ops-list'].innerHTML.includes('GAZP'),
    'сортировка поверх фильтра: только выплаты, по возрастанию суммы');
  // Неизвестное значение и повтор того же — состояние не меняют
  const before = JSON.stringify(dates());
  sandbox.setOpsSort('nonsense');
  assert(JSON.stringify(dates()) === before, 'неизвестное значение сортировки игнорируется');
  assert(logs.some(l => l.msg.includes('Сортировка истории операций: по сумме')),
    'смена сортировки пишется в журнал');
  sandbox.setOpsTypeFilter('all');
  sandbox.setOpsSort('date-desc');

  console.log();
  if (failures) {
    console.error(`❌ Провалено проверок: ${failures}`);
    process.exit(1);
  }
  console.log('✅ Все проверки «реального итога», ленты операций и вкладки выплат (frontend) пройдены');
})().catch(e => { console.error('CRASH:', e); process.exit(1); });
