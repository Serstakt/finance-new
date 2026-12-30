// Тест раздела «Отчетность» (js/reports.js): чистые функции форматирования
// и расчёта изменений. Загружает реальный reports.js в node:vm — функции
// рендера не вызываются, поэтому document/fetch не нужны.
//
// Проверяем:
//   * форматирование млрд ₽ / процентов / мультипликаторов / ₽ на акцию;
//   * пустые значения и отрицательные числа;
//   * «Изм. %» — сравнение с предыдущим периодом ТОГО ЖЕ типа;
//   * доступность режима изменений только при двух периодах одного типа;
//   * порядок колонок «старые → новые» (нормализация ответа бэкенда);
//   * окно периодов: последние 6 кварталов / 5 лет, сдвиг стрелками,
//     неактивность на границах истории.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

const sandbox = {
  window: {},
  console,
  Intl,
  Math,
  Date,
  Number,
  String,
  Array,
  Object,
  JSON,
  Promise,
  File,
  FormData,
  Blob,
  isFinite,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  sessionStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
};
sandbox.window.API_BASE = '';
vm.createContext(sandbox);
// utils.js — общий escapeHtml/форматирование (reports.js рассчитывает на них)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
// reports.js зовёт escapeHtml голым идентификатором: в vm он резолвится
// по контексту, а utils.js кладёт функции на window (отдельное свойство)
sandbox.escapeHtml = sandbox.window.escapeHtml;
const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'reports.js'), 'utf8');
vm.runInContext(code, sandbox, { filename: 'reports.js' });
const R = sandbox.window;

// === 1. Форматирование ===
assert(R.reportsFormatCell(2059.279, 'money', 'bn').replace(/\u00a0/g, ' ') === '2 059,3',
  'выручка: млрд ₽ с одним знаком после запятой');
assert(R.reportsFormatCell(318.7, 'money', 'bn') === '318,7',
  'долг: млрд ₽');
assert(R.reportsFormatCell(734.23, 'share', 'share') === '734,23 ₽',
  'EPS: рубли на акцию');
assert(R.reportsFormatCell(39.5936, 'pct', 'pct') === '39,6%',
  'рентабельность: процент');
assert(R.reportsFormatCell(0.3909, 'x', 'x') === '0,39×',
  'мультипликатор: ×');
assert(R.reportsFormatCell(null, 'money', 'bn') === '—',
  'пустое значение — прочерк');
assert(R.reportsFormatChange(8) === '+8%', 'рост со знаком +');
assert(R.reportsFormatChange(-12.34) === '-12,3%', 'падение со знаком −');
assert(R.reportsFormatChange(null) === '—', 'нет данных — прочерк');

// === 1b. Форматирование USA-отчётности (Yahoo, formatUsCell) ===
assert(R.reportsFormatUsCell(478834000000, 'money') === '478,8',
  'US деньги: млрд $ с одним знаком после запятой');
assert(R.reportsFormatUsCell(7.5e9, 'money') === '7,5',
  'US деньги < 10 млрд: точность до млн');
assert(R.reportsFormatUsCell(9.01, 'eps') === '9,01',
  'US EPS: доллары с копейками');
assert(R.reportsFormatUsCell(15744231000, 'shares') === '15,74',
  'US акции: млрд шт с двумя знаками');
assert(R.reportsFormatUsCell(-320000000, 'money') === '-0,32',
  'US отрицательные значения — с минусом');
assert(R.reportsFormatUsCell(null, 'money') === '—',
  'US пустое значение — прочерк');

// === 2. Изменение к предыдущему периоду того же типа ===
// Колонки в порядке таблицы — от старых к новым (последний период справа).
const columns = [
  { kind: 'year', values: { revenue: { v: 4420.565, u: 'bn' } } },  // 2024
  { kind: 'half', values: { revenue: { v: 1907.603, u: 'bn' } } },  // 2025 1п
  { kind: 'year', values: { revenue: { v: 3767.768, u: 'bn' } } },  // 2025
  { kind: 'half', values: { revenue: { v: 2059.279, u: 'bn' } } },  // 2026 1п
];
const halfChange = R.reportsChangeFor('revenue', 3, columns);
assert(Math.abs(halfChange - ((2059.279 - 1907.603) / 1907.603) * 100) < 1e-9,
  'полугодие 2026 сравнивается с полугодием 2025, а не с годом');
const yearChange = R.reportsChangeFor('revenue', 2, columns);
assert(Math.abs(yearChange - ((3767.768 - 4420.565) / 4420.565) * 100) < 1e-9,
  'год 2025 сравнивается с 2024');
assert(R.reportsChangeFor('revenue', 1, columns) === null,
  'у полугодия 2025 нет предыдущего полугодия — прочерк');

// Накопленные кварталы сравниваются только с той же накопленностью:
// 6 месяцев 2026 (months=6) не сравниваются с годом 2025 (months=12),
// но сравниваются с 6 месяцами 2025.
const cumulativeColumns = [
  { kind: 'quarter', months: 12, values: { revenue: { v: 3767.768, u: 'bn' } } }, // 2025Q4 (год)
  { kind: 'quarter', months: 6, values: { revenue: { v: 2059.279, u: 'bn' } } },  // 2026Q2 (6 мес)
];
assert(R.reportsChangeFor('revenue', 1, cumulativeColumns) === null,
  'накопленный 2 квартал не сравнивается с накопленным годом');
const cumColumnsWithPeer = [
  { kind: 'quarter', months: 6, values: { revenue: { v: 1907.603, u: 'bn' } } }, // 2025Q2 (6 мес)
  { kind: 'quarter', months: 6, values: { revenue: { v: 2059.279, u: 'bn' } } }, // 2026Q2 (6 мес)
];
const cumPeerChange = R.reportsChangeFor('revenue', 1, cumColumnsWithPeer);
assert(Math.abs(cumPeerChange - ((2059.279 - 1907.603) / 1907.603) * 100) < 1e-9,
  'накопленный 2 квартал 2026 сравнивается с 6 месяцами 2025');
assert(R.reportsChangeFor('revenue', 0, columns) === null,
  'у года 2024 нет предыдущего года — прочерк');
assert(R.reportsChangeFor('missing', 3, columns) === null,
  'отсутствующий показатель не даёт изменения');

assert(R.reportsCanChangeView(columns) === true,
  'два полугодия и два года — режим изменений доступен');
assert(R.reportsCanChangeView([
  { kind: 'half', values: {} }, { kind: 'year', values: {} },
]) === false, 'разные типы периодов без пары — режим изменений недоступен');

// Квартальные позиции накопленных периодов (бэкенд, months — длина потока):
// шапка колонки помечает нестандартную длину потока, чистый квартал — без
// пометки (2025Q4 ЛУКОЙЛа = потоки за 6 месяцев, год минус полугодие).
assert(R.reportsPeriodKindLabel({ kind: 'quarter', months: 6 })
  === 'квартал · (6 мес.)',
  'квартальная позиция полугодия помечается длиной потока (6 мес.)');
assert(R.reportsPeriodKindLabel({ kind: 'quarter', months: 12 })
  === 'квартал · (12 мес.)',
  'год в позиции 4 квартала помечается длиной потока (12 мес.)');
assert(R.reportsPeriodKindLabel({ kind: 'quarter', months: 3 }) === 'квартал',
  'чистый квартал (3 мес.) без пометки');
assert(R.reportsPeriodKindLabel({ kind: 'quarter' }) === 'квартал',
  'квартал без months — без пометки');
assert(R.reportsPeriodKindLabel({ kind: 'year', months: 12 }) === 'год',
  'годовая колонка без пометки длины');

// === 3. Мультипликаторы по текущей капитализации (reportsMarketCell) ===
// Сбербанк-подобные данные: капитализация 6 230 млрд ₽.
const CAP = 6230e9;
const qColumn = {
  kind: 'quarter',
  values: {
    net_profit: { v: 100, u: 'bn' },
    equity: { v: 7000, u: 'bn' },
    ebitda: { v: 2000, u: 'bn' },
    net_debt: { v: -500, u: 'bn' },
    revenue: { v: 2000, u: 'bn' },
  },
};
const peQ = R.reportsMarketCell('pe', qColumn, CAP);
assert(Math.abs(peQ.v - 6230 / (100 * 4)) < 1e-9 && peQ.u === 'x',
  'P/E квартала: капитализация / (прибыль × 4)');
const psQ = R.reportsMarketCell('ps', qColumn, CAP);
assert(Math.abs(psQ.v - 6230 / (2000 * 4)) < 1e-9,
  'P/S квартала приводится к году');
const pbQ = R.reportsMarketCell('pb', qColumn, CAP);
assert(Math.abs(pbQ.v - 6230 / 7000) < 1e-9, 'P/B: капитализация / капитал');
const evQ = R.reportsMarketCell('ev_ebitda', qColumn, CAP);
assert(Math.abs(evQ.v - (6230 - 500) / 2000) < 1e-9,
  'EV/EBITDA: чистая денежная позиция уменьшает EV');
const evNoDebt = R.reportsMarketCell('ev_ebitda', { kind: 'year', values: { ebitda: { v: 2000, u: 'bn' } } }, CAP);
assert(Math.abs(evNoDebt.v - 6230 / 2000) < 1e-9,
  'EV/EBITDA без строки долга: EV ≈ капитализация');
const peHalf = R.reportsMarketCell('pe', { kind: 'half', values: { net_profit: { v: 100, u: 'bn' } } }, CAP);
assert(Math.abs(peHalf.v - 6230 / 200) < 1e-9, 'P/E полугодия: ×2');
// Накопленный квартал («нарастающим итогом», months задает бэкенд):
// полугодие в колонке 2 квартала — фактор ×2, а не квартальный ×4.
const peCumQ = R.reportsMarketCell('pe', {
  kind: 'quarter', months: 6, values: { net_profit: { v: 100, u: 'bn' } },
}, CAP);
assert(Math.abs(peCumQ.v - 6230 / 200) < 1e-9,
  'P/E накопленного квартала (months=6): ×2, а не ×4');
const peCumQ4 = R.reportsMarketCell('pe', {
  kind: 'quarter', months: 12, values: { net_profit: { v: 100, u: 'bn' } },
}, CAP);
assert(Math.abs(peCumQ4.v - 6230 / 100) < 1e-9,
  'P/E накопленного 4 квартала (months=12): годовой фактор ×1');
assert(R.reportsMarketCell('pe', { kind: 'quarter', values: { net_profit: { v: 100, u: 'raw' } } }, CAP) === null,
  'статья «как в отчёте» без единиц не годится для рыночного расчёта');
assert(R.reportsMarketCell('pe', qColumn, null) === null,
  'нет капитализации — мультипликатор не выдумывается');
assert(R.reportsMarketCell('pe', { kind: 'quarter', values: {} }, CAP) === null,
  'нет статьи прибыли — мультипликатор не выдумывается');
const peNeg = R.reportsMarketCell('pe', { kind: 'year', values: { net_profit: { v: -100, u: 'bn' } } }, CAP);
assert(peNeg !== null && peNeg.v < 0, 'отрицательная прибыль — отрицательный P/E');
const peBank = R.reportsMarketCell('pe', {
  kind: 'quarter',
  values: {
    net_profit_shareholders: { v: 200, u: 'bn' },
    net_profit_total: { v: 210, u: 'bn' },
    net_profit: { v: 100, u: 'bn' },
  },
}, CAP);
assert(Math.abs(peBank.v - 6230 / (200 * 4)) < 1e-9,
  'у банка P/E считается от прибыли акционерам');

// Энергетика: P/FCF и доходность FCF — от годового FCF, как P/S от выручки.
const fcfColumn = { kind: 'quarter', values: { fcf: { v: 500, u: 'bn' } } };
const pFcfQ = R.reportsMarketCell('p_fcf', fcfColumn, CAP);
assert(Math.abs(pFcfQ.v - 6230 / (500 * 4)) < 1e-9 && pFcfQ.u === 'x',
  'P/FCF квартала: капитализация / (FCF × 4)');
const fcfYieldQ = R.reportsMarketCell('fcf_yield', fcfColumn, CAP);
assert(Math.abs(fcfYieldQ.v - (500 * 4) / 6230 * 100) < 1e-9 && fcfYieldQ.u === 'pct',
  'доходность FCF: годовой FCF / капитализация × 100');
assert(R.reportsMarketCell('p_fcf', { kind: 'quarter', values: {} }, CAP) === null,
  'нет FCF — P/FCF не выдумывается');
assert(R.reportsMarketCell('fcf_yield', { kind: 'quarter', values: {} }, CAP) === null,
  'нет FCF — доходность FCF не выдумывается');

// === 4. Строка «Капитализация» (живое значение во всех колонках) ===
const col2026 = { kind: 'quarter', values: { net_profit: { v: 100, u: 'bn' } } };
const col2025 = { kind: 'quarter', values: { net_profit: { v: 90, u: 'bn' } } };
R.reportsSetMarketCap(6230e9, '23:49:55');
const capCell = R.reportsCellForMetric('market_cap', col2026);
assert(capCell && capCell.v === 6230 && capCell.u === 'bn',
  'живая капитализация в млрд ₽');
assert(R.reportsCellForMetric('market_cap', col2025) !== null,
  'капитализация показывается в каждой колонке, не только в свежей');
const storedCap = R.reportsCellForMetric('market_cap', { kind: 'year', values: { market_cap: { v: 5000, u: 'bn' } } });
assert(storedCap && storedCap.v === 5000,
  'капитализация из отчёта приоритетнее живой');
R.reportsSetMarketCap(null, '');
assert(R.reportsCellForMetric('market_cap', col2026) === null,
  'нет живой капитализации — прочерк, число не выдумывается');

// === 4b. Порядок колонок «старые → новые» и окно периодов ===
// Бэкенд отдаёт колонки от новых к старым — нормализация сортирует по
// sort (YYYYMMDD конца периода) для показа последним периодом справа.
const backendOrder = [
  { key: 'q3', sort: 20260930, label: '3 кв 2026' },
  { key: 'y1', sort: 20251231, label: '2025' },
  { key: 'q1', sort: 20250331, label: '1 кв 2025' },
];
const normalized = R.reportsNormalizeColumnOrder(backendOrder);
assert(normalized.map((c) => c.key).join(',') === 'q1,y1,q3',
  'колонки нормализуются к порядку «старые → новые»');
assert(normalized !== backendOrder && backendOrder[0].key === 'q3',
  'нормализация не мутирует входной массив');
assert(R.reportsNormalizeColumnOrder([{ key: 'a' }, { key: 'b' }]).map((c) => c.key).join(',') === 'a,b',
  'колонки без sort сохраняют порядок (устойчивая сортировка)');

// Окно по умолчанию: 10 кварталов — видны последние 6, окно прижато
// к свежему краю («вперёд» неактивна, «назад» активна).
R.reportsSetWindowOffset('quarter', 0);
const winFresh = R.reportsWindowRange(10, 'quarter');
assert(winFresh.start === 4 && winFresh.end === 10,
  `окно кварталов по умолчанию — последние 6 (${winFresh.start}…${winFresh.end})`);
const navFresh = R.reportsWindowNavState(10, 'quarter');
assert(navFresh.forwardDisabled === true && navFresh.backDisabled === false,
  'у свежего края «вперёд» неактивна, «назад» активна');

// Клик «назад»: сдвиг окна на квартал — раскрыт 1 более старый,
// скрыт 1 самый последний.
R.reportsSetWindowOffset('quarter', 1);
const winShift = R.reportsWindowRange(10, 'quarter');
assert(winShift.start === 3 && winShift.end === 9,
  `сдвиг назад: 1 старее раскрыт, 1 свежий скрыт (${winShift.start}…${winShift.end})`);
const navShift = R.reportsWindowNavState(10, 'quarter');
assert(navShift.forwardDisabled === false && navShift.backDisabled === false,
  'в середине истории активны обе стрелки');

// Граница истории: окно у самых старых периодов — «назад» неактивна.
R.reportsSetWindowOffset('quarter', 4);
const winOldest = R.reportsWindowRange(10, 'quarter');
assert(winOldest.start === 0 && winOldest.end === 6,
  `сдвиг до конца истории показывает 4 самых старых (${winOldest.start}…${winOldest.end})`);
const navOldest = R.reportsWindowNavState(10, 'quarter');
assert(navOldest.backDisabled === true && navOldest.forwardDisabled === false,
  'у старого края «назад» неактивна, «вперёд» активна');

// Сдвиг больше возможного обрезается по границе истории.
R.reportsSetWindowOffset('quarter', 99);
assert(R.reportsWindowRange(10, 'quarter').start === 0,
  'завышенный сдвиг обрезается — окно не уезжает за историю');
R.reportsSetWindowOffset('quarter', 0);

// Периодов меньше размера окна — видно всё, обе стрелки неактивны.
const win3 = R.reportsWindowRange(3, 'quarter');
assert(win3.start === 0 && win3.end === 3, 'меньше 6 кварталов — видны все');
const nav3 = R.reportsWindowNavState(3, 'quarter');
assert(nav3.backDisabled === true && nav3.forwardDisabled === true,
  'обе стрелки неактивны, когда всё и так видно');

// Годы: окно 5 последних лет.
R.reportsSetWindowOffset('year', 0);
const winYears = R.reportsWindowRange(8, 'year');
assert(winYears.start === 3 && winYears.end === 8,
  `окно годов по умолчанию — последние 5 (${winYears.start}…${winYears.end})`);

// Фильтры таблицы — только кварталы и годы: полугодия и 9 месяцев видны
// квартальными позициями «нарастающим итогом», своих чипов у них нет.
assert(R.reportsDefaultFilter([{ kind: 'year' }, { kind: 'half' }]) === 'year',
  'полугодия без кварталов — фильтр по умолчанию «годы»');
assert(R.reportsDefaultFilter([{ kind: 'half' }, { kind: 'quarter' }, { kind: 'year' }]) === 'quarter',
  'есть кварталы — фильтр по умолчанию «кварталы»');
assert(R.reportsDefaultFilter([{ kind: 'year' }]) === 'year',
  'только годы — фильтр по умолчанию «годы»');
assert(R.reportsDefaultFilter([]) === 'year',
  'колонок нет — кварталов нет, фильтр по умолчанию «годы» (как раньше)');

// === 5. Множественная загрузка файлов (uploadFiles) ===
// Фейковый document: кнопки и поля ввода раздела — плоские объекты.
const elements = {};
function fakeElement(id) {
  if (!elements[id]) {
    elements[id] = {
      id,
      value: '',
      disabled: false,
      hidden: false,
      max: 1,
      textContent: '',
      innerHTML: '',
      files: [],
      classList: { add() {}, remove() {} },
      addEventListener() {},
      removeAttribute() {},
      setAttribute() {},
      querySelector: (selector) => (selector === 'span'
        ? { get textContent() { return elements[id].textContent; }, set textContent(v) { elements[id].textContent = v; } }
        : null),
    };
  }
  return elements[id];
}
sandbox.document = { getElementById: (id) => fakeElement(id) };

const toasts = [];
sandbox.window.showToast = (message, type) => toasts.push([message, type]);

const uploadCalls = [];
const companyFetches = [];
const midFlight = {};
sandbox.window.fetchWithTimeout = async (url, options = {}) => {
  if (url.endsWith('/api/reports/upload') && options.method === 'POST') {
    const form = options.body;
    const file = form.get('file');
    const ticker = form.get('ticker');
    uploadCalls.push({ name: file.name, ticker });
    if (uploadCalls.length === 1) {
      const button = fakeElement('reports-add-column');
      // P9: прогресс переехал с кнопки на <progress> + подпись рядом с ней.
      midFlight.disabled = button.disabled;
      midFlight.boxHidden = fakeElement('reports-upload-progress').hidden;
      midFlight.label = fakeElement('reports-upload-label').textContent;
      midFlight.barMax = fakeElement('reports-upload-bar').max;
      midFlight.barValue = fakeElement('reports-upload-bar').value;
    }
    if (String(file.name).startsWith('bad')) {
      return { ok: false, status: 400, json: async () => ({ detail: 'Таблицы не распознаны: тест' }) };
    }
    return { ok: true, json: async () => ({ columns: [{ key: 'k', label: '2026Q3' }] }) };
  }
  if (url.endsWith('/api/reports/companies')) {
    return { ok: true, json: async () => ({ companies: [{
      ticker: 'MOEX:MOEX', code: 'MOEX', exchange: 'MOEX',
      sector: 'exchange', documents: 0, periods: 1, in_watchlist: true,
    }] }) };
  }
  if (url.includes('/api/reports/company?')) {
    companyFetches.push(url);
    return { ok: true, json: async () => ({
      ticker: 'MOEX:MOEX', code: 'MOEX', exchange: 'MOEX', sector: 'exchange',
      columns: [{ key: 'k', label: '2026Q3', kind: 'quarter', values: {} }],
      metrics: [], has_columns: true,
      documents: [
        { id: 101, filename: 'a-1q.pdf', period_labels: ['2026Q1'], column_count: 1, pages: 5, uploaded_at: '', has_file: true },
        { id: 102, filename: 'b-2q.pdf', period_labels: ['2026Q2'], column_count: 1, pages: 6, uploaded_at: '', has_file: true },
        { id: 103, filename: 'c-3q.pdf', period_labels: ['2026Q3'], column_count: 1, pages: 7, uploaded_at: '' },
      ],
    }) };
  }
  if (options.method === 'DELETE') {
    const id = url.split('/').pop();
    if (id === '103') {
      return { ok: false, status: 404, json: async () => ({ detail: 'Отчёт не найден' }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  }
  if (url.endsWith('/api/reports/delete-batch') && options.method === 'POST') {
    const ids = JSON.parse(options.body).ids;
    // id 103 сервер не удаляет — помечает как отсутствующий.
    const missing = ids.filter((id) => Number(id) === 103);
    return {
      ok: true,
      json: async () => ({ deleted: ids.length - missing.length, missing }),
    };
  }
  if (url.endsWith('/api/reports/101/file') || url.endsWith('/api/reports/102/file')) {
    return {
      ok: true,
      headers: { get: () => "attachment; filename=\"a.pdf\"; filename*=UTF-8''a.pdf" },
      blob: async () => new Blob(['%PDF-1.4']),
    };
  }
  if (url.includes('/api/prices/')) {
    return { ok: true, json: async () => ({}) };
  }
  return { ok: false, status: 404, json: async () => ({ detail: `неизвестный URL ${url}` }) };
};

const mkFile = (name) => new File(['%PDF-1.4 test'], name, { type: 'application/pdf' });

(async () => {
  await R.loadReportsPage();
  assert(R.reportsFormatCell && R.uploadReportFile,
    'reports.js загружен в песочнице, uploadReportFile доступен');
  assert(elements['reports-add-column'] && !elements['reports-add-column'].disabled,
    'после загрузки страницы кнопка загрузки активна');

  const huge = mkFile('huge.pdf');
  Object.defineProperty(huge, 'size', { value: 31 * 1024 * 1024 });

  await R.uploadReportFile([
    mkFile('1q2026.pdf'),
    mkFile('2q2026.pdf'),
    mkFile('bad-report.pdf'),
    mkFile('notes.txt'),
    huge,
  ]);

  // В очередь попадают три файла: notes.txt и huge.pdf отсеяны до отправки,
  // bad-report.pdf уходит на сервер и отклоняется им.
  assert(uploadCalls.length === 3, 'отправлены три файла из пяти (два отсеяны до отправки)');
  assert(uploadCalls.every((call) => call.ticker === 'MOEX:MOEX'),
    'все файлы пачки ушли в выбранную компанию');
  assert(midFlight.disabled === true, 'кнопка заблокирована во время загрузки пачки');
  // P9: прогресс — <progress> рядом с кнопкой, а не текст на ней.
  assert(midFlight.boxHidden === false, 'прогресс-бар виден во время загрузки пачки');
  assert(midFlight.label === 'Распознаём 1/3…',
    `подпись прогресса показывает счёт файлов (было: ${midFlight.label})`);
  assert(midFlight.barMax === 3 && midFlight.barValue === 1,
    `<progress> детерминат между файлами (max=${midFlight.barMax}, value=${midFlight.barValue})`);
  assert(!elements['reports-file-input'].value,
    'выбор файлов сброшен после загрузки');
  assert(elements['reports-upload-progress'].hidden === true,
    'после пачки прогресс-бар скрыт');
  assert(elements['reports-add-column'].disabled === false,
    'после пачки кнопка загрузки снова активна');
  // Загрузка страницы дала один запрос company; пачка из двух успешных
  // файлов — ровно ещё один (обновление в конце пачки, а не после файла).
  assert(companyFetches.length === 2,
    `таблица обновилась один раз в конце пачки (company-запросов: ${companyFetches.length})`);

  const summary = toasts.find(([message]) => message.startsWith('Загружено файлов'));
  assert(summary && summary[0].startsWith('Загружено файлов: 2'),
    `итоговый тост считает успешные файлы (${summary && summary[0]})`);
  // Первый по порядку отказ — notes.txt (не PDF), ещё два: huge.pdf и битый.
  const failure = toasts.find(([, type]) => type === 'error');
  assert(failure && failure[0].includes('notes.txt') && failure[0].includes('(и ещё 2)'),
    `тост ошибки называет файл и число остальных (${failure && failure[0]})`);

  // Одиночный битый файл: тост называет причину разбора.
  toasts.length = 0;
  await R.uploadReportFile(mkFile('bad-solo.pdf'));
  const soloFailure = toasts.find(([, type]) => type === 'error');
  assert(soloFailure && soloFailure[0].includes('bad-solo.pdf')
    && soloFailure[0].includes('Таблицы не распознаны'),
    `ошибка одиночного файла называет причину (${soloFailure && soloFailure[0]})`);

  // Повторная пачка после завершения работает.
  const before = uploadCalls.length;
  await R.uploadReportFile([mkFile('another.pdf')]);
  assert(uploadCalls.length === before + 1,
    'после завершения пачки новая загрузка работает');

  // === 6. Выделение документов и пачка удаления ===
  const mainHtml = elements['reports-main'] ? elements['reports-main'].innerHTML : '';
  // Стрелки окна периодов рендерятся рядом с «Значения»; у фикстуры один
  // квартал — обе стрелки неактивны (сдвигать нечего).
  assert(mainHtml.includes('data-window-nav="back" disabled')
    && mainHtml.includes('data-window-nav="forward" disabled'),
    'стрелки окна в тулбаре, при единственном периоде обе неактивны');
  assert(mainHtml.includes('data-doc-check="101"') && mainHtml.includes('data-doc-check="103"'),
    'в списке документов есть чекбоксы выделения');
  assert(mainHtml.includes('data-docs-select-all'),
    'в шапке списка есть переключатель «Все»');

  const S = R.reportsDocSelection;
  S.toggle(101);
  S.toggle(102);
  assert(JSON.stringify(S.selected()) === '[101,102]',
    'отмеченные документы собираются в пачку');

  sandbox.window.confirm = () => false;
  await S.remove([101, 102]);
  assert(JSON.stringify(S.selected()) === '[101,102]',
    'отказ от подтверждения не удаляет и не сбрасывает выделение');

  sandbox.window.confirm = () => true;
  let deleteCalls = 0;
  const prevFetch = sandbox.window.fetchWithTimeout;
  sandbox.window.fetchWithTimeout = async (url, options = {}) => {
    if (url.endsWith('/api/reports/delete-batch')) {
      deleteCalls += 1;
    }
    return prevFetch(url, options);
  };
  await S.remove([101, 102]);
  assert(deleteCalls === 1, 'пачка удаляется одним batch-запросом');
  assert(S.selected().length === 0, 'выделение сброшено после удаления');
  const summaryToast = toasts.find(([m]) => m.startsWith('Удалено загрузок'));
  assert(summaryToast && summaryToast[0] === 'Удалено загрузок: 2',
    `тост об успешной пачке (${summaryToast && summaryToast[0]})`);

  // Частичный провал: 103 сервер не находит (missing в ответе batch).
  toasts.length = 0;
  await S.remove([103]);
  const partialToast = toasts.find(([, type]) => type === 'error');
  assert(partialToast && partialToast[0].includes('не найден'),
    `провал удаления доходит до тоста (${partialToast && partialToast[0]})`);
  assert(S.selected().length === 0, 'выделение сброшено даже при провале');

  // «Все» + одиночное удаление: after refreshAll the doc list re-renders.
  S.toggleAll();
  assert(S.selected().length === 3, '«Все» отмечает все документы');
  S.toggleAll();
  assert(S.selected().length === 0, 'повторное «Все» снимает выделение');
  S.toggle(102);
  S.clear();
  assert(S.selected().length === 0, 'снятие выделения очищает пачку');

  // === 7. Выделение текста строки показателя (копирование) ===
  // Drag по ячейкам таблицы — это выделение текста, а не клик «показать
  // диаграмму»: перерисовка по клику сбрасывала браузерное выделение.
  const hasSelection = R.reportsHasActiveSelection;
  sandbox.window.getSelection = () => null;
  assert(hasSelection() === false,
    'нет window.getSelection — выделения нет (клик переключает диаграмму)');
  sandbox.window.getSelection = () => ({ toString: () => '' });
  assert(hasSelection() === false,
    'свернутое выделение — не активное (клик переключает диаграмму)');
  sandbox.window.getSelection = () => ({ toString: () => 'Выручка 17 703' });
  assert(hasSelection() === true,
    'выделенный текст строки блокирует переключение диаграммы');
  delete sandbox.window.getSelection;
})().catch((err) => {
  failures += 1;
  console.error('FAIL:', err);
}).finally(() => {
  console.log();
  if (failures) {
    console.error(`❌ Провалено проверок: ${failures}`);
    process.exit(1);
  }
  console.log('✅ Все проверки раздела «Отчетность» (фронтенд) пройдены');
});
