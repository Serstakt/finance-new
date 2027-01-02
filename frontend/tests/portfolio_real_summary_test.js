// Регрессионный тест: «реальный итог» раздела ПОРТФЕЛЬ — новые карточки
// сводки, таблица «История операций» и вкладка «Выплаты» модалки «История
// сделок». Прогоняет РЕАЛЬНЫЙ frontend/js/portfolio.js через node:vm:
//   • updatePortfolioSummary заполняет #total-income / #total-income-split /
//     #total-value-real / #total-pnl-real (знак и цвет по знаку результата);
//   • loadOpsHistory сливает журнал сделок и журнал выплат в одну таблицу
//     «новые сверху», фильтры типа/тикера работают (renderOpsList);
//   • дропдаун уточнения (#ops-subtype-menu): клик по «Сделки» / «Выплаты»
//     сразу открывает под пилюлей список (Покупка/Продажа, Дивиденд/Купон),
//     повторный клик по активной пилюле сворачивает/разворачивает его, «Все»
//     закрывает; выбор подписывается в пилюле («Сделки · Продажа»), выбор,
//     не относящийся к новому типу, сбрасывается; закрывают выбор пункта,
//     клик мимо и Escape (с возвратом фокуса пилюле); уточнение складывается
//     с фильтром тикера и сортировкой; пустой результат под фильтром —
//     отдельный empty-state, а не «журнал пуст»;
//   • таблица операций: колонки «операция / дата / тикер / количество / цена /
//     общая сумма / комментарий», у выплат в количестве и цене — прочерк, в
//     режиме «Выплаты» этих колонок нет; облигации подписаны именем ISS, как
//     в таблице позиций (journalSymbolLabel, запоминание имён для бумаг вне
//     позиций);
//   • комментарий сделки: поле в форме записи сделки (POST) и в модалке
//     правки (предзаполнение, PUT; пустое поле очищает);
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

// Рабочий classList по Set'у — элементам, чьё состояние «открыт/активен»
// проверяет код (дропдаун, пилюли фильтра)
function workingClassList(initial) {
  const set = new Set(initial || []);
  return {
    add: (...c) => c.forEach(x => set.add(x)),
    remove: (...c) => c.forEach(x => set.delete(x)),
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      on ? set.add(c) : set.delete(c);
      return on;
    },
    contains: (c) => set.has(c),
  };
}

const els = {};
const ids = [
  // Сводка
  'total-value', 'total-invested', 'total-pnl', 'total-pnl-pct',
  'total-income', 'total-income-split', 'total-value-real', 'total-pnl-real',
  'total-positions',
  // Лента операций
  'ops-list', 'ops-symbol-select', 'ops-sort-select', 'ops-subtype-menu',
  // Модалка сделок/выплат
  'deals-modal', 'deals-form', 'income-form', 'deals-tab-seg',
  'deals-symbol-name', 'deals-position-line', 'deal-side-seg', 'deal-side',
  'deal-quantity', 'deal-price', 'deal-date', 'deal-note', 'deals-error', 'deals-list',
  'income-kind-seg', 'income-kind', 'income-amount', 'income-date',
  'income-note', 'income-error', 'income-list',
  // Модалка правки сделки
  'txn-edit-modal', 'txn-edit-form', 'txn-edit-symbol-name',
  'txn-edit-side-seg', 'txn-edit-side', 'txn-edit-quantity',
  'txn-edit-price', 'txn-edit-date', 'txn-edit-note', 'txn-edit-error',
];
for (const id of ids) els[id] = makeEl({ id });
els.dealsModal = els['deals-modal'];
// Дропдаун уточнения: класс .open — состояние общего каркаса
// (makeDropdownController), читается через classList.contains
els['ops-subtype-menu'].classList = workingClassList();

// Пилюли фильтра типа — как в index.html #ops-type-switch: у «Сделки» и
// «Выплаты» внутри .ops-type-label (подпись с уточнением), aria-expanded
// ставит syncOpsSubtypeMenu; фокус после выбора пункта/Escape — на пилюлю
const focused = [];
const typeButtons = ['all', 'trade', 'income'].map((t) => {
  const label = makeEl({ _text: t === 'all' ? 'Все' : t === 'trade' ? 'Сделки' : 'Выплаты' });
  const attrs = {};
  const btn = {
    dataset: { opsType: t },
    classList: workingClassList(t === 'all' ? ['active'] : []),
    attrs,
    offsetLeft: { all: 3, trade: 50, income: 140 }[t],
    setAttribute: (k, v) => { attrs[k] = String(v); },
    focus: () => { focused.push(t); },
    querySelector: (sel) => (sel === '.ops-type-label' ? label : null),
  };
  btn.label = label;
  return btn;
});
const pill = (t) => typeButtons.find(b => b.dataset.opsType === t);

const alerts = [];
const confirms = [];
const httpCalls = [];
const logs = [];
let confirmAnswer = true;

// Лента для мока бэкенда: журнал сделок и журнал выплат (у продажи GAZP —
// комментарий «стоп», у покупки SBER его нет)
const mockTxns = [
  { id: 1, symbol: 'SBER', side: 'buy', quantity: 10, price: 100, traded_at: '2026-01-15T00:00:00', note: null },
  { id: 2, symbol: 'GAZP', side: 'sell', quantity: 5, price: 200, traded_at: '2026-03-01T00:00:00', note: 'стоп' },
];
const mockIncome = [
  { id: 10, symbol: 'SBER', kind: 'dividend', amount: 500, paid_at: '2026-05-10T00:00:00', note: 'за 1 кв' },
];

// Обработчики document (клик мимо дропдауна, Escape) — записываем, чтобы
// гнать их вручную (fireDoc)
const docListeners = {};
const fireDoc = (type, ev) => (docListeners[type] || []).forEach(fn => fn(ev));

const sandbox = {
  console,
  document: {
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    querySelectorAll: (selector) => {
      // Фильтр типа ленты: три кнопки-пилюли (typeButtons выше)
      if (String(selector).includes('#ops-type-switch')) return typeButtons;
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
  // localStorage (сортировка ленты, запомненные имена облигаций): Map-заглушка
  localStorage: {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
    setItem: (k, v) => { lsStore[k] = String(v); },
  },
};
const lsStore = {};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
// js/utils.js — общий каркас дропдаунов (makeDropdownController,
// bindDropdownOutsideClose): portfolio.js строит на нём дропдаун уточнения
// при загрузке. Формататоры utils.js затем подменяем простыми строками —
// проверки ниже считают на них (заглушки в литерале sandbox utils.js
// перезаписал бы настоящими реализациями)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
Object.assign(sandbox, {
  formatPriceAuto: (n) => String(n),
  formatQuantityRu: (n) => String(n),
  formatPctRu: (n) => String(n),
  escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
});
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
  assert((html.match(/class="ops-row"/g) || []).length === 3,
    'фильтр «Все»: все три операции');

  // --- 2b. Дропдаун уточнения (#ops-subtype-menu) ---
  // Клик по «Сделки» / «Выплаты» сразу открывает под пилюлей список под
  // текущий тип (направление сделки / вид выплаты); «Все» его закрывает.
  // Пункты — [значение, подпись], текущий отмечен классом и aria-checked
  const menu = els['ops-subtype-menu'];
  const rowCount = () => (els['ops-list'].innerHTML.match(/class="ops-row"/g) || []).length;
  const isOpen = () => menu.classList.contains('open');
  const items = () => [...menu.innerHTML.matchAll(/data-ops-subtype="([^"]*)"[^>]*>([^<]*)</g)]
    .map(m => [m[1], m[2]]);
  const picked = () => (menu.innerHTML.match(/class="ops-subtype-item selected" data-ops-subtype="([^"]*)"/) || [])[1];
  const expanded = (t) => pill(t).attrs['aria-expanded'];
  assert(!isOpen() && menu.innerHTML === ''
    && expanded('trade') === 'false' && expanded('income') === 'false',
    'режим «Все»: дропдаун закрыт и без пунктов, обе пилюли свёрнуты (aria-expanded=false)');
  // Клик по «Сделки» — дропдаун открыт сразу, под самой пилюлей
  sandbox.setOpsTypeFilter('trade');
  assert(isOpen() && rowCount() === 2,
    'клик по «Сделки»: дропдаун открыт сразу, в таблице обе сделки');
  assert(menu.style.left === '50px', `дропдаун стоит под активной пилюлей (left: ${menu.style.left})`);
  assert(expanded('trade') === 'true' && expanded('income') === 'false',
    'aria-expanded: у открытой пилюли true, у соседней false');
  assert(JSON.stringify(items()) === JSON.stringify([['', 'Все сделки'], ['buy', 'Покупка'], ['sell', 'Продажа']]),
    `пункты сделок: ${items().map(i => i[1]).join(' / ')}`);
  assert(picked() === '' && (menu.innerHTML.match(/aria-checked="true"/g) || []).length === 1
    && pill('trade').label.textContent === 'Сделки',
    'по умолчанию отмечен «Все сделки», пилюля без уточнения');
  // Повторный клик по активной пилюле сворачивает дропдаун, ещё один —
  // разворачивает; фильтр типа при этом на месте
  sandbox.setOpsTypeFilter('trade');
  assert(!isOpen() && rowCount() === 2 && expanded('trade') === 'false',
    'повторный клик по «Сделки»: дропдаун свёрнут, фильтр типа на месте');
  sandbox.setOpsTypeFilter('trade');
  assert(isOpen(), 'ещё один клик по «Сделки»: дропдаун развёрнут');
  // Выбор пункта: фильтр, закрытие, подпись в пилюле, фокус — пилюле
  sandbox.setOpsSubtypeFilter('sell');
  assert(rowCount() === 1 && els['ops-list'].innerHTML.includes('Продажа')
    && !els['ops-list'].innerHTML.includes('Покупка'),
    '«Сделки» + «Продажа»: только продажа GAZP');
  assert(!isOpen() && expanded('trade') === 'false', 'выбор пункта закрывает дропдаун');
  assert(pill('trade').label.textContent === 'Сделки · Продажа',
    `выбор подписан в пилюле («${pill('trade').label.textContent}»)`);
  assert(picked() === 'sell', 'в дропдауне отмечен «Продажа»');
  assert(focused[focused.length - 1] === 'trade', 'фокус возвращён пилюле «Сделки»');
  sandbox.setOpsSubtypeFilter('buy');
  assert(rowCount() === 1 && els['ops-list'].innerHTML.includes('Покупка')
    && !els['ops-list'].innerHTML.includes('Продажа')
    && pill('trade').label.textContent === 'Сделки · Покупка',
    '«Сделки» + «Покупка»: только покупка SBER, подпись пилюли обновлена');
  // Повтор того же пункта — только закрыть дропдаун; пункт чужого типа (вид
  // выплаты среди сделок — в дропдауне его нет) игнорируется: состояние
  // и журнал не меняются
  const logCountSub = logs.length;
  sandbox.setOpsSubtypeFilter('buy');
  sandbox.setOpsSubtypeFilter('dividend');
  sandbox.setOpsSubtypeFilter('nonsense');
  assert(rowCount() === 1 && els['ops-list'].innerHTML.includes('Покупка')
    && logs.length === logCountSub,
    'повторный выбор и пункт чужого типа игнорируются');
  assert(logs.some(l => l.msg === 'Фильтр истории операций: Продажа'),
    'выбор пункта пишется в журнал');
  // Клик мимо группы фильтра закрывает дропдаун (клик по самой группе —
  // пилюля, пункт — не доходит до закрытия); Escape закрывает и возвращает
  // фокус активной пилюле
  sandbox.setOpsTypeFilter('trade');
  assert(isOpen(), 'подготовка: дропдаун открыт');
  fireDoc('click', { target: { closest: (sel) => (sel === '.ops-type-filter' ? {} : null) } });
  assert(isOpen() && expanded('trade') === 'true', 'клик по группе фильтра: дропдаун остаётся открытым');
  fireDoc('click', { target: { closest: () => null } });
  assert(!isOpen() && expanded('trade') === 'false', 'клик мимо: дропдаун закрыт, aria-expanded сброшен');
  sandbox.setOpsTypeFilter('trade');
  assert(isOpen(), 'подготовка: дропдаун снова открыт');
  const focusedBeforeEsc = focused.length;
  fireDoc('keydown', { key: 'Escape' });
  assert(!isOpen() && expanded('trade') === 'false', 'Escape: дропдаун закрыт, aria-expanded сброшен');
  assert(focused.length === focusedBeforeEsc + 1 && focused[focused.length - 1] === 'trade',
    'Escape: фокус возвращён пилюле «Сделки»');
  fireDoc('keydown', { key: 'Escape' });
  assert(focused.length === focusedBeforeEsc + 1, 'Escape при закрытом дропдауне: без действий');
  // Смена типа сбрасывает уточнение: направление сделки к выплатам не
  // относится — иначе таблица осталась бы пустой; дропдаун переезжает
  // под новую пилюлю
  sandbox.setOpsSubtypeFilter('sell');
  sandbox.setOpsTypeFilter('income');
  assert(isOpen() && rowCount() === 1 && els['ops-list'].innerHTML.includes('Дивиденд')
    && pill('income').label.textContent === 'Выплаты' && pill('trade').label.textContent === 'Сделки',
    'переход к «Выплаты»: дропдаун открыт под новой пилюлей, уточнение сброшено, все выплаты');
  assert(menu.style.left === '140px' && expanded('income') === 'true' && expanded('trade') === 'false',
    'дропдаун переехал под «Выплаты», aria-expanded — за ним');
  assert(JSON.stringify(items()) === JSON.stringify([['', 'Все выплаты'], ['dividend', 'Дивиденд'], ['coupon', 'Купон']]),
    `пункты выплат: ${items().map(i => i[1]).join(' / ')}`);
  sandbox.setOpsSubtypeFilter('coupon');
  assert(rowCount() === 0
    && els['ops-list'].innerHTML.includes('Под фильтр не попала ни одна операция')
    && !els['ops-list'].innerHTML.includes('Операций пока нет'),
    '«Выплаты» + «Купон» (купона в журнале нет): empty-state «под фильтр», а не «журнал пуст»');
  assert(pill('income').label.textContent === 'Выплаты · Купон', 'пилюля подписана «Выплаты · Купон»');
  sandbox.setOpsSubtypeFilter('dividend');
  assert(rowCount() === 1 && els['ops-list'].innerHTML.includes('deleteIncome(10)'),
    '«Выплаты» + «Дивиденд»: выплата SBER');
  // Повторный клик по «Выплаты»: выбор сохранён, дропдаун снова открыт
  sandbox.setOpsTypeFilter('income');
  assert(isOpen() && picked() === 'dividend' && rowCount() === 1
    && pill('income').label.textContent === 'Выплаты · Дивиденд',
    'повторный клик по «Выплаты»: дропдаун открыт, выбор «Дивиденд» сохранён');
  // Пункт «Все выплаты» снимает уточнение
  sandbox.setOpsSubtypeFilter('');
  assert(rowCount() === 1 && picked() === '' && pill('income').label.textContent === 'Выплаты',
    'пункт «Все выплаты»: уточнение снято, пилюля без подписи');
  // Уточнение складывается с фильтром тикера: у GAZP покупок нет
  sandbox.setOpsTypeFilter('trade');
  sandbox.setOpsSubtypeFilter('buy');
  els['ops-symbol-select'].value = 'GAZP';
  sandbox.renderOpsList();
  assert(rowCount() === 0 && els['ops-list'].innerHTML.includes('Под фильтр не попала ни одна операция'),
    '«Покупка» + тикер GAZP (там только продажа): пусто под фильтрами');
  els['ops-symbol-select'].value = '';
  // Пустой журнал — приглашение записать операцию (не «под фильтр»)
  vm.runInContext('opsFeed = []', sandbox);
  sandbox.renderOpsList();
  assert(els['ops-list'].innerHTML.includes('Операций пока нет')
    && !els['ops-list'].innerHTML.includes('Под фильтр'),
    'пустой журнал: приглашение записать операцию, а не «под фильтр»');
  await sandbox.loadOpsHistory(); // журнал на месте — перечитываем из мока
  assert(rowCount() === 1 && els['ops-list'].innerHTML.includes('Покупка'),
    'перечитанный журнал: уточнение «Покупка» по-прежнему действует');
  // «Все»: дропдаун закрыт и без пунктов, пилюли свёрнуты, показано всё
  sandbox.setOpsTypeFilter('all');
  assert(!isOpen() && menu.innerHTML === '' && rowCount() === 3
    && expanded('trade') === 'false' && expanded('income') === 'false'
    && pill('trade').label.textContent === 'Сделки',
    'режим «Все»: дропдаун закрыт и пуст, обе пилюли свёрнуты, все три операции');

  // Фильтр тикера: только SBER (покупка + выплата, продажа GAZP скрыта)
  els['ops-symbol-select'].value = 'SBER';
  sandbox.renderOpsList();
  const htmlSber = els['ops-list'].innerHTML;
  assert(htmlSber.includes('SBER') && !htmlSber.includes('GAZP'),
    'фильтр тикера: остался только SBER');
  assert((htmlSber.match(/class="ops-row"/g) || []).length === 2,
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
  assert(els['deal-note'].value === '', 'открытие модалки: комментарий сделки сброшен');

  vm.runInContext('setDealsTab', sandbox)('income');
  assert(els['deals-form'].hidden === true && els['income-form'].hidden === false,
    'setDealsTab(income): формы переключились');

  // --- 3b) saveDeal: POST с введёнными полями, включая комментарий ---
  vm.runInContext('setDealsTab', sandbox)('trades');
  els['deal-quantity'].value = '5';
  els['deal-price'].value = '250,5';
  els['deal-date'].value = '2026-02-02';
  els['deal-note'].value = '  доливка  ';
  httpCalls.length = 0;
  await sandbox.saveDeal();
  const dealPost = httpCalls.find(c => c.method === 'POST' && c.url.includes('/api/portfolio/transactions'));
  assert(!!dealPost, 'POST /api/portfolio/transactions ушёл');
  const dealBody = dealPost ? JSON.parse(dealPost.body) : {};
  assert(dealBody.symbol === 'SBER' && dealBody.side === 'buy' && dealBody.quantity === 5
    && dealBody.price === 250.5 && dealBody.traded_at === '2026-02-02' && dealBody.note === 'доливка',
    `тело POST сделки с полем note (${JSON.stringify(dealBody)})`);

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
    && els['txn-edit-date'].value === '2026-03-01'
    && els['txn-edit-note'].value === 'стоп',
    `правка: поля предзаполнены (side=${els['txn-edit-side'].value}, `
    + `${els['txn-edit-quantity'].value}@${els['txn-edit-price'].value}, `
    + `${els['txn-edit-date'].value}, комментарий «${els['txn-edit-note'].value}»)`);

  // 7.3. Сохранение: PUT /api/portfolio/transactions/{id} с введёнными
  //      полями (запятая → число), комментарий уходит всегда (пустое поле
  //      очищает его на бэкенде), в лог «Сделка изменена»
  els['txn-edit-quantity'].value = '7,5';
  els['txn-edit-price'].value = '195,5';
  els['txn-edit-date'].value = '2026-03-05';
  els['txn-edit-note'].value = 'доливка';
  await sandbox.saveTxnEdit();
  const put = httpCalls.find(c => c.method === 'PUT' && String(c.url).includes('/api/portfolio/transactions/2'));
  assert(!!put, 'PUT /api/portfolio/transactions/{id} ушёл');
  const putBody = put ? JSON.parse(put.body) : {};
  assert(putBody.side === 'sell' && putBody.quantity === 7.5
    && putBody.price === 195.5 && putBody.traded_at === '2026-03-05'
    && putBody.note === 'доливка',
    `тело PUT с введёнными полями, включая note (${JSON.stringify(putBody)})`);
  assert(logs.some(l => l.msg.includes('Сделка изменена: продажа')),
    'успех: в лог «Сделка изменена: продажа»');
  // Очищенный комментарий — тоже уходит (пустой строкой)
  sandbox.openTxnEditModal(2);
  els['txn-edit-note'].value = '   ';
  httpCalls.length = 0;
  await sandbox.saveTxnEdit();
  const putClear = httpCalls.find(c => c.method === 'PUT' && String(c.url).includes('/api/portfolio/transactions/2'));
  assert(putClear && JSON.parse(putClear.body).note === '',
    'очищенный комментарий уходит пустой строкой (бэкенд снимает note)');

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
  const dates = () => [...els['ops-list'].innerHTML.matchAll(/ops-col-date">([\d.]+)</g)].map(m => m[1]);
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

  // --- 9) Таблица операций: колонки, прочерки у выплат, подписи облигаций ---
  // Фикстура: покупка SBER 10@100 (id 1, без комментария), продажа GAZP 5@200
  // (id 2, комментарий «стоп»), дивиденд SBER 500 ₽ (id 10, заметка «за 1 кв»),
  // купон SBER 1750,5 (id 11)
  const tableHtml = els['ops-list'].innerHTML;
  // 9.1. Шапка — колонки «операция / дата / тикер / количество / цена /
  //      общая сумма / комментарий» + столбец действий (подпись только для
  //      скринридера)
  const head = [...tableHtml.matchAll(/<th[^>]*>(.*?)<\/th>/g)]
    .map(m => m[1].replace(/<[^>]+>/g, '').trim());
  assert(JSON.stringify(head) === JSON.stringify(['Операция', 'Дата', 'Тикер', 'Количество', 'Цена', 'Общ. сумма', 'Комментарий', 'Действия']),
    `шапка таблицы: ${head.join(' / ')}`);
  // 9.2. Строка сделки: количество, цена и сумма — отдельными ячейками
  //      (форматеры мока печатают без разрядов: 10, 100 ₽, 1000 ₽);
  //      комментарий — своей колонкой (у SBER его нет — пустая ячейка)
  const rowWith = (marker) => tableHtml.match(new RegExp(`<tr class="ops-row">(?:(?!</tr>)[\\s\\S])*?${marker}(?:(?!</tr>)[\\s\\S])*?</tr>`))[0];
  const buyRow = rowWith('openTxnEditModal\\(1\\)');
  assert(/ops-col-qty"[^>]*>10</.test(buyRow) && /ops-col-price"[^>]*>100 ₽</.test(buyRow)
    && /ops-col-sum"[^>]*>1000 ₽</.test(buyRow),
    'сделка: количество 10, цена 100 ₽, общая сумма 1000 ₽ по колонкам');
  assert(!buyRow.includes('шт по'), 'сделка: прежнее «Nшт по X ₽» одной строкой ушло');
  assert(buyRow.includes('<td class="ops-col-comment"></td>'),
    'сделка без комментария: пустая ячейка (на телефоне — без подписи)');
  const sellRow = rowWith('openTxnEditModal\\(2\\)');
  assert(/ops-col-comment" data-label="Комментарий" title="стоп"><span class="ops-note">стоп<\/span>/.test(sellRow),
    'сделка с комментарием: «стоп» в колонке «Комментарий», полный текст — в title');
  // 9.3. Строка выплаты: в количестве и цене — прочерк (журнал хранит только
  //      сумму), комментарий — своей колонкой; правки нет
  const divRow = rowWith('deleteIncome\\(10\\)');
  assert(/ops-col-qty"[^>]*><span class="ops-dash">—<\/span><\/td>/.test(divRow)
    && /ops-col-price"[^>]*><span class="ops-dash">—<\/span><\/td>/.test(divRow)
    && /ops-col-sum"[^>]*>500 ₽</.test(divRow),
    'выплата: прочерк в количестве и цене, общая сумма 500 ₽');
  assert(/ops-col-comment" data-label="Комментарий" title="за 1 кв"><span class="ops-note">за 1 кв<\/span>/.test(divRow),
    'выплата: комментарий «за 1 кв» в своей колонке, полный текст — в title');
  assert(!divRow.includes('openTxnEditModal'), 'выплата: карандаша правки нет');
  // 9.4. data-label числовых ячеек — подписи карточки на телефоне
  //      (styles.css, раздел «21»)
  assert(/ops-col-qty" data-label="Количество"/.test(buyRow)
    && /ops-col-price" data-label="Цена"/.test(buyRow)
    && /ops-col-sum" data-label="Общ. сумма"/.test(buyRow),
    'data-label ячеек: подписи колонок в мобильной карточке');
  // 9.4b. Режим «Выплаты»: колонок «Количество» и «Цена» нет — у выплат там
  //       всегда прочерк; в строке 6 ячеек, модификатор .ops-table--income
  //       перестраивает мобильную сетку. «Сделки» и «Все» — как раньше
  sandbox.setOpsTypeFilter('income');
  const incomeHtml = els['ops-list'].innerHTML;
  const incomeHead = [...incomeHtml.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim());
  assert(JSON.stringify(incomeHead) === JSON.stringify(['Операция', 'Дата', 'Тикер', 'Общ. сумма', 'Комментарий', 'Действия'])
    && incomeHtml.includes('class="portfolio-table ops-table ops-table--income"'),
    `режим «Выплаты»: без колонок количества и цены (${incomeHead.join(' / ')})`);
  assert(!incomeHtml.includes('ops-col-qty') && !incomeHtml.includes('ops-col-price')
    && (incomeHtml.match(/<td /g) || []).length === 2 * 6,
    'режим «Выплаты»: две строки по 6 ячеек, без прочерков');
  assert(incomeHtml.includes('ops-col-sum" data-label="Общ. сумма">500 ₽'),
    'режим «Выплаты»: суммы и комментарии на месте');
  sandbox.setOpsTypeFilter('trade');
  assert(!els['ops-list'].innerHTML.includes('ops-table--income')
    && els['ops-list'].innerHTML.includes('<th scope="col" class="ops-col-num">Количество</th>'),
    'режим «Сделки»: колонки количества и цены вернулись');
  sandbox.setOpsTypeFilter('all');
  assert(!els['ops-list'].innerHTML.includes('ops-table--income'), 'режим «Все»: все колонки');

  // 9.5. Облигации подписаны именем ISS, как в таблице позиций: имя — из
  //      снимка портфеля (pos.name с бэкенда), SECID — в title; фильтр
  //      тикеров подписан так же, значение — SECID
  mockIncome.push({ id: 12, symbol: 'SU26249RMFS1', kind: 'coupon', amount: 219.4,
    paid_at: '2026-12-28T00:00:00', note: 'Купон №3' });
  sandbox.lastPortfolioData.positions.push({ symbol: 'SU26249RMFS1', quantity: 4, avg_price: 846.94, current_price: 830, name: 'ОФЗ 26249' });
  await sandbox.loadOpsHistory();
  const htmlBond = els['ops-list'].innerHTML;
  assert(htmlBond.includes('title="ОФЗ 26249 (SU26249RMFS1) — история сделок">ОФЗ 26249</button>'),
    'облигация в таблице — именем («ОФЗ 26249»), SECID — в title');
  assert(htmlBond.includes('title="SBER — история сделок">SBER</button>'),
    'акция в таблице — тикером (без дублирования в title)');
  assert(els['ops-symbol-select'].innerHTML.includes('<option value="SU26249RMFS1">ОФЗ 26249</option>'),
    'фильтр тикеров: вариант подписан именем, значение — SECID');
  els['ops-symbol-select'].value = 'SU26249RMFS1';
  sandbox.renderOpsList();
  assert((els['ops-list'].innerHTML.match(/class="ops-row"/g) || []).length === 1
    && els['ops-list'].innerHTML.includes('>ОФЗ 26249</button>'),
    'фильтр по облигации: одна строка купона, подпись — имя');
  els['ops-symbol-select'].value = '';
  await sandbox.openDealsModal('SU26249RMFS1');
  assert(els['deals-symbol-name'].textContent === 'ОФЗ 26249',
    `модалка сделки облигации: шапка именем («${els['deals-symbol-name'].textContent}»)`);

  // 9.6. Бумага продана (позиции нет): подпись — запомненное имя
  //      (rememberBondNames вызывается загрузкой портфеля и пишет в
  //      localStorage), а не SECID; без запомненного имени — SECID
  sandbox.lastPortfolioData.positions = sandbox.lastPortfolioData.positions
    .filter(p => p.symbol !== 'SU26249RMFS1');
  const labelOf = vm.runInContext('journalSymbolLabel', sandbox);
  assert(labelOf('SU26249RMFS1') === 'SU26249RMFS1',
    'вне позиций и без запомненного имени — SECID');
  vm.runInContext('rememberBondNames', sandbox)([{ symbol: 'SU26249RMFS1', name: 'ОФЗ 26249' }]);
  assert(lsStore.portfolioBondNames === JSON.stringify({ SU26249RMFS1: 'ОФЗ 26249' }),
    'имя облигации запомнено в localStorage (переживает перезагрузку)');
  assert(vm.runInContext('rememberBondNames', sandbox)([{ symbol: 'SU26249RMFS1', name: 'ОФЗ 26249' }]) === false,
    'повторное запоминание того же имени — без изменений (false)');
  assert(labelOf('SU26249RMFS1') === 'ОФЗ 26249' && labelOf('GAZP') === 'GAZP',
    'проданная облигация — запомненным именем, акция — тикером');
  await sandbox.loadOpsHistory();
  assert(els['ops-list'].innerHTML.includes('>ОФЗ 26249</button>'),
    'таблица: проданная облигация по-прежнему подписана именем');
  // Сортировка «по тикеру» идёт по подписи, как в колонке. ru-коллация:
  // кириллица раньше латиницы — облигации («ОФЗ 26249») впереди акций
  // (GAZP, SBER); внутри тикера — новые сверху
  sandbox.setOpsSort('symbol-asc');
  const labels = () => [...els['ops-list'].innerHTML.matchAll(/ops-symbol"[^>]*>([^<]+)<\/button>/g)].map(m => m[1]);
  assert(JSON.stringify(labels()) === JSON.stringify(['ОФЗ 26249', 'GAZP', 'SBER', 'SBER', 'SBER']),
    `сортировка по тикеру — по подписи (кириллица → латиница): ${labels().join(', ')}`);
  sandbox.setOpsSort('date-desc');

  // 9.7. Гонка первого входа в раздел: журналы читаются быстрее котировок —
  //      таблица отрисовалась без снимка портфеля (и без запомненного
  //      имени — SECID); пришёл снимок с облигацией (loadPortfolio →
  //      refreshOpsLabels) — таблица и фильтр переподписаны именем
  const savedSnapshot = sandbox.lastPortfolioData;
  vm.runInContext('bondNames', sandbox).SU26249RMFS1 = undefined;
  sandbox.lastPortfolioData = undefined;
  await sandbox.loadOpsHistory();
  assert(els['ops-list'].innerHTML.includes('>SU26249RMFS1</button>')
    && vm.runInContext('opsRenderedWithoutPortfolio', sandbox) === true,
    'без снимка портфеля: в таблице SECID, флаг «ждёт снимок» поднят');
  sandbox.lastPortfolioData = { positions: [{ symbol: 'SU26249RMFS1', name: 'ОФЗ 26249' }] };
  vm.runInContext('refreshOpsLabels', sandbox)();
  assert(els['ops-list'].innerHTML.includes('>ОФЗ 26249</button>')
    && vm.runInContext('opsRenderedWithoutPortfolio', sandbox) === false,
    'снимок пришёл после отрисовки: таблица переподписана именем');
  assert(els['ops-symbol-select'].innerHTML.includes('>ОФЗ 26249</option>'),
    'фильтр тикеров переподписан вместе с таблицей');
  sandbox.lastPortfolioData = savedSnapshot;
  mockIncome.pop();
  sandbox.lastPortfolioData.positions = sandbox.lastPortfolioData.positions
    .filter(p => p.symbol !== 'SU26249RMFS1');

  // --- 10) Разметка и стили шапки «История операций» ---
  // Пилюли «Сделки» / «Выплаты» — триггеры дропдауна (aria-haspopup,
  // aria-expanded, каретка, подпись .ops-type-label); сам дропдаун
  // #ops-subtype-menu — в группе фильтра за переключателем. Группа прижата
  // к заголовку: раньше переключатель вставал по центру строки
  // (space-between трёх детей). Карточки «Позиции» и «История операций»
  // разведены отступом — без него рамки стояли вплотную и читались как
  // одна панель
  const pageHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const opsHeaderAt = pageHtml.indexOf('id="ops-type-switch"');
  const groupOpen = pageHtml.lastIndexOf('<div class="ops-type-filter">', opsHeaderAt);
  const menuAt = pageHtml.indexOf('id="ops-subtype-menu"', opsHeaderAt);
  const actionsAt = pageHtml.indexOf('table-header-actions ops-header-actions', opsHeaderAt);
  assert(groupOpen !== -1 && groupOpen < opsHeaderAt && opsHeaderAt < menuAt && menuAt < actionsAt,
    'index.html: дропдаун — в группе фильтра, за переключателем, до селектов справа');
  const menuTag = menuAt !== -1 ? pageHtml.slice(pageHtml.lastIndexOf('<div', menuAt), pageHtml.indexOf('>', menuAt) + 1) : '';
  assert(menuTag.includes('class="ops-subtype-menu"') && menuTag.includes('role="menu"')
    && !menuTag.includes('open'),
    `index.html: дропдаун — меню (role=menu), в разметке закрыт («${menuTag.slice(0, 70)}…»)`);
  const pillTag = (type) => {
    const at = pageHtml.indexOf(`data-ops-type="${type}"`, opsHeaderAt);
    return at === -1 ? '' : pageHtml.slice(pageHtml.lastIndexOf('<button', at), pageHtml.indexOf('</button>', at));
  };
  for (const type of ['trade', 'income']) {
    const tag = pillTag(type);
    assert(tag.includes('aria-haspopup="menu"') && tag.includes('aria-expanded="false"')
      && tag.includes(`onclick="setOpsTypeFilter('${type}')"`)
      && tag.includes('<span class="ops-type-label">') && tag.includes('<span class="ops-type-caret" aria-hidden="true">▾</span>'),
      `index.html: пилюля «${type}» — триггер дропдауна (haspopup, aria-expanded, каретка, подпись)`);
  }
  assert(pillTag('all').includes(`onclick="setOpsTypeFilter('all')"`) && !pillTag('all').includes('aria-haspopup'),
    'index.html: «Все» — обычная пилюля, без дропдауна');
  assert(/<h3 class="table-title">История операций<\/h3>\s*(?:<!--[\s\S]*?-->\s*)*<div class="ops-type-filter">/.test(pageHtml),
    'index.html: группа фильтра идёт сразу за заголовком');
  const cssText = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  assert(/\.portfolio-kind-switch,\s*\.ops-type-filter\s*\{\s*margin-right:\s*auto;?\s*\}/.test(cssText),
    'styles.css: группа фильтра прижата к заголовку (margin-right: auto)');
  assert(/\.ops-type-filter\s*\{\s*position:\s*relative/.test(cssText),
    'styles.css: группа — positioned-родитель дропдауна (он открывается под пилюлей)');
  assert(/\.ops-subtype-menu\s*\{[^}]*display:\s*none;[^}]*position:\s*absolute/.test(cssText)
    && /\.ops-subtype-menu\.open\s*\{\s*display:\s*block/.test(cssText),
    'styles.css: дропдаун скрыт, класс .open показывает его (общий каркас дропдаунов)');
  assert(/\.ops-subtype-item\.selected::after\s*\{[^}]*background:\s*var\(--accent\)/.test(cssText),
    'styles.css: текущий пункт дропдауна отмечен галочкой акцентом');
  assert(/\.portfolio-table-container \+ \.portfolio-table-container\s*\{\s*margin-top:\s*var\(--space-8\);?\s*\}/.test(cssText),
    'styles.css: отступ между карточками «Позиции» и «История операций»');
  assert((cssText.match(/\.portfolio-table-container \+ \.portfolio-table-container\s*\{\s*margin-top:\s*var\(--space-4\)/g) || []).length === 1,
    'styles.css: на телефоне отступ между карточками — шаг мобильного слоя (16px)');
  assert(/\.ops-subtype-item\s*\{\s*min-height:\s*40px/.test(cssText),
    'styles.css: на телефоне пункты дропдауна — 40px тач-таргет');

  console.log();
  if (failures) {
    console.error(`❌ Провалено проверок: ${failures}`);
    process.exit(1);
  }
  console.log('✅ Все проверки «реального итога», таблицы операций и вкладки выплат (frontend) пройдены');
})().catch(e => { console.error('CRASH:', e); process.exit(1); });
