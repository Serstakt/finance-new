// Регрессионный тест раздела ОБЛИГАЦИИ (frontend/js/bonds.js). Прогоняет
// РЕАЛЬНЫЙ модуль через node:vm с мини-DOM: загрузка рынка (стаб
// fetchWithTimeout), сортировка по умолчанию по обороту, фильтр типа,
// фильтр «Выплат в год» (числовой от–до по частоте из периода купона),
// поиск с дебаунсом,
// сортировка кликом по заголовку (туда-обратно), пустые значения внизу,
// экранирование HTML в названиях, кнопка копирования названия, карточка
// облигации (шапка из строки таблицы + купонный график/оферты), переход
// из портфеля (openBondsForSecid -> pendingSecid).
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
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    dataset: {},
    listeners: {},
    kids: [],
    _classes: new Set(),
    _html: '',
    _text: '',
    hidden: true,
    value: '',
    get className() { return [...this._classes].join(' '); },
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
    classList: {
      add(...c) { c.forEach(x => el._classes.add(x)); },
      remove(...c) { c.forEach(x => el._classes.delete(x)); },
      toggle(c, force) {
        const on = force === undefined ? !el._classes.has(c) : !!force;
        on ? el._classes.add(c) : el._classes.delete(c);
        return on;
      },
      contains(c) { return el._classes.has(c); },
    },
    set innerHTML(v) { this._html = String(v); this._text = ''; },
    get innerHTML() { return this._html; },
    set textContent(v) { this._text = String(v); this._html = ''; },
    get textContent() { return this._text || this._html.replace(/<[^>]*>/g, ''); },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    appendChild(c) { this.kids.push(c); return c; },
    getContext: () => ({}),
    // Атрибуты (bondsCopyName — readonly у textarea, dohod-ссылка — href)
    attributes: {},
    setAttribute(name, v) { this.attributes[String(name)] = String(v); },
    getAttribute(name) { return (name in this.attributes) ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
  };
  return el;
}

const stubEls = {};
const byIdStub = (id) => (stubEls[id] = stubEls[id] || makeEl('div'));

const bondsMain = byIdStub('bonds-main');
const bondsMeta = byIdStub('bonds-meta');

const documentStub = {
  addEventListener() {},
  getElementById: byIdStub,
  // '.bonds-menu.open' (закрытие дропдаунов) — из реестра стабов: в
  // мини-DOM стаб меню не знает про свой класс (он живёт в innerHTML
  // тулбара), а класс 'open' в разделе бывает только у меню
  querySelectorAll: (sel) => {
    if (sel === '.bonds-menu.open') {
      return Object.values(stubEls).filter((el) => el.classList.contains('open'));
    }
    return [];
  },
  createElement: (tag) => makeEl(tag),
  head: makeEl('head'),
  // Fallback-путь копирования (execCommand) — в тестах не используется,
  // но пусть окружение совпадает с браузером
  body: makeEl('body'),
  execCommand: () => true,
};

// ---------- Окружение ----------
const sandbox = {
  console,
  document: documentStub,
  API_BASE: '',
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  localStorage: { getItem: () => null, setItem: () => {} },
  navigator: { clipboard: { writeText: async () => {} } },
  // Тосты записываются: копирование и «бумага не найдена» сообщают через них
  showToast: undefined,  // (заполняется ниже, вместе с реестром toasts)
  openModal: () => {},
  closeModal: () => {},
  // Chart.js стаб: конструктор запоминает конфиг, destroy — пустой
  Chart: Object.assign(function ChartStub() { this.destroy = () => {}; }, {}),
  setTimeout, clearTimeout, setImmediate,
  JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Infinity, Set, Map,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'bonds.js'), 'utf8'), sandbox);

// --- Фикстура рынка: две ОФЗ + корпоративная + бумага с пустыми полями и
// HTML-символами в названии (экранирование). Порядок в массиве намеренно
// не по обороту; поля купона/ликвидности/даты — для фильтров-дропдаунов ---
const BONDS = [
  { secid: 'SU26238RMFS4', board: 'TQOB', type: 'gov', typeLabel: 'Гос (ОФЗ)',
    shortname: 'ОФЗ 26238', name: 'ОФЗ-ПД 26238', isin: 'RU000A0JX0LE',
    price: 92.1, ytm: 14.2, couponPercent: 7.7, couponValue: 38.37,
    couponPeriod: 182, nextCoupon: '2026-06-10', maturityDate: '2041-05-15',
    offerDate: null, accruedInt: 120.5, faceValue: 1000, faceUnit: 'RUB',
    duration: 5430, volumeToday: 5000000,
    couponType: 'fix', listLevel: 1, numTrades: 345, changePct: -0.8, yieldToOffer: null,
    rating: 'AAA', ratingAgency: 'АКРА', ratingScore: 21 },
  { secid: 'RU000A10DS74', board: 'TQCB', type: 'corp', typeLabel: 'Корпоративные',
    shortname: 'Сбер Sb51R', name: 'Сбербанк ПАО 001Р-SBER51', isin: 'RU000A10DS74',
    price: 99.8, ytm: 16.5, couponPercent: 16.5, couponValue: 41.25,
    couponPeriod: 91, nextCoupon: '2026-03-10', maturityDate: '2028-03-10',
    offerDate: '2026-03-10', accruedInt: 20.1, faceValue: 1000, faceUnit: 'RUB',
    duration: 420, volumeToday: 800000000,
    couponType: 'float', listLevel: 1, numTrades: 210, changePct: 0.35, yieldToOffer: 16.4,
    rating: 'AA-', ratingAgency: 'Эксперт РА', ratingScore: 18 },
  { secid: 'RU000A10DQA8', board: 'TQOB', type: 'gov', typeLabel: 'Гос (ОФЗ)',
    shortname: 'ОФЗ 33 CNY', name: 'ОФЗ-ПД 12156121V', isin: 'RU000A10DQA8',
    price: 94.25, ytm: 8.05, couponPercent: 7.0, couponValue: 349.04,
    couponPeriod: 182, nextCoupon: '2026-06-10', maturityDate: '2033-06-01',
    offerDate: null, accruedInt: 613.05, faceValue: 10000, faceUnit: 'CNY',
    duration: 2530, volumeToday: 90000000,
    couponType: 'fix', listLevel: 1, numTrades: 85, changePct: 0.1, yieldToOffer: null,
    rating: 'AAA', ratingAgency: 'АКРА', ratingScore: 21 },
  { secid: 'RU000TEST01', board: 'TQCB', type: 'corp', typeLabel: 'Корпоративные',
    shortname: 'Тест <b>', name: 'ООО «Тест» <i>', isin: null,
    price: null, ytm: null, couponPercent: null, couponValue: null,
    // погашение через ~11 месяцев — для формата «11 м» (< года)
    maturityDate: new Date(Date.now() + 330 * 864e5).toISOString().slice(0, 10),
    offerDate: null, accruedInt: null, faceValue: 1000, faceUnit: 'RUB',
    duration: null, volumeToday: null,
    couponType: 'other', listLevel: null, numTrades: null, changePct: null, yieldToOffer: null,
    rating: null, ratingAgency: null, ratingScore: null },
];

const COUPONS = [
  { date: '2027-06-09', value: 349.04, valuePrc: 7.0, faceValue: 10000, faceUnit: 'CNY' },
  { date: '2026-06-10', value: 352.88, valuePrc: 7.0, faceValue: 10000, faceUnit: 'CNY' },
];
const OFFERS = [{ date: '2027-03-03', price: 100.0, type: 'put' }];

// Стаб fetchWithTimeout: список и карточка по форме URL
let listRequests = 0;
sandbox.fetchWithTimeout = async (url) => ({
  ok: true,
  json: async () => {
    if (String(url).includes('/api/bonds/')) {
      return { secid: 'RU000A10DQA8', coupons: COUPONS, amortizations: [], offers: OFFERS };
    }
    listRequests++;
    return { bonds: BONDS, updatedAt: '2026-12-30T18:44:12', failedBoards: ['TQOE'] };
  },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rowPos = (html, secid) => html.indexOf(`data-secid="${secid}"`);
// строки таблицы (без модалки: карточка в тестах открывается позже)
const document_rows = () => bondsMain.innerHTML.match(/data-secid="/g)?.length || 0;

// Реестр тостов: bondsCopyName («Скопировано: …» / ошибка буфера) и
// openBondsForSecid («бумага не найдена») сообщают результат через тост
const toasts = [];
sandbox.showToast = (msg, type) => { toasts.push({ msg, type }); };
const lastToast = () => toasts[toasts.length - 1] || {};

(async function main() {
  // --- 1. Загрузка раздела: таблица, сортировка по обороту, мета ----------
  sandbox.window.loadBondsPage();
  await sleep(20);
  const html = bondsMain.innerHTML;
  assert(listRequests === 1, 'вход в раздел: один запрос /api/bonds');
  assert(html.includes('bonds-table'), 'вход: таблица отрисована');
  assert(rowPos(html, 'RU000A10DS74') < rowPos(html, 'RU000A10DQA8')
    && rowPos(html, 'RU000A10DQA8') < rowPos(html, 'SU26238RMFS4'),
    'сортировка по умолчанию: по обороту за день по убыванию');
  assert(rowPos(html, 'SU26238RMFS4') < rowPos(html, 'RU000TEST01'),
    'пустой оборот — всегда внизу таблицы');
  assert(html.includes('&lt;b&gt;') && !html.includes('<b>'),
    'название с HTML-символами экранируется');
  assert(html.includes('bonds-copy-btn') && html.includes('bondsCopyName'),
    'название: кнопка копирования в ячейке «Облигация»');
  assert(html.includes('₽'),
    'валюта номинала RUB показывается как ₽ (маппинг UNIT_LABELS)');
  assert(html.includes('2041'), 'даты погашения в таблице');
  assert(html.includes('bonds-rating--aaa') && html.includes('>AAA<'),
    'колонка «Рейтинг»: бейдж AAA у бумаг из справочника');
  assert(!html.includes('bonds-rating--low'),
    'колонка «Рейтинг»: бумага без рейтинга — бейджа нет');
  assert(String(bondsMeta.innerHTML).includes('4') && bondsMeta.hidden === false,
    'мета: число облигаций');
  assert(String(bondsMeta.innerHTML).includes('данные на 18:44 МСК'),
    'мета: метка времени МСК');
  assert(String(bondsMeta.innerHTML).includes('TQOE'),
    'мета: пометка о недоступной доске');

  // --- 2. Фильтры-дропдауны ------------------------------------------------
  const filtersHtml = byIdStub('bonds-filters').innerHTML;
  assert((filtersHtml.match(/id="bonds-filter-btn-/g) || []).length === 14,
    'фильтры: ряд из 14 дропдаунов построен');
  assert(filtersHtml.includes('bonds-menu-item') && filtersHtml.includes('bonds-menu-count'),
    'фильтры: меню с опциями и счётчиками');
  assert(filtersHtml.includes('Флоатер'), 'фильтр «Купон»: опции собираются из данных');
  assert(byIdStub('bonds-filters-reset') !== undefined,
    'фильтры: кнопка «Сбросить» всегда на месте');

  // Дропдаун открывается и закрывается повторным кликом
  sandbox.window.bondsToggleFilter('type');
  assert(byIdStub('bonds-menu-type').classList.contains('open'),
    'фильтр «Тип»: клик открывает дропдаун');
  sandbox.window.bondsToggleFilter('type');
  assert(!byIdStub('bonds-menu-type').classList.contains('open'),
    'фильтр «Тип»: повторный клик закрывает дропдаун');

  // Тип = ОФЗ
  sandbox.window.bondsSetFilter('type', 'gov');
  assert(byIdStub('bonds-filter-value-type').textContent === 'ОФЗ (гос)',
    'фильтр «Тип»: подпись на кнопке обновилась');
  assert(byIdStub('bonds-filter-btn-type').classList.contains('active'),
    'фильтр «Тип»: кнопка подсвечена');
  assert(bondsMain.innerHTML.includes('SU26238RMFS4')
    && bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('RU000A10DS74'),
    'фильтр «Тип=ОФЗ»: корпоративные скрыты');

  // Валюта = CNY поверх типа: пересечение фильтров
  sandbox.window.bondsSetFilter('currency', 'CNY');
  assert(byIdStub('bonds-filter-value-currency').textContent === 'CNY',
    'фильтр «Валюта»: подпись CNY');
  assert(bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтры вместе «ОФЗ + CNY»: только юаневая ОФЗ');
  assert(byIdStub('bonds-filters-reset').classList.contains('is-idle') === false,
    'активные фильтры: «Сбросить» активна (не приглушена)');

  // Мультивыбор типа: добавить «Корпоративные» к отмеченным «ОФЗ»
  // (валюта CNY ещё активна с предыдущего кейса — снимаем её)
  sandbox.window.bondsSetFilter('currency', 'all');
  sandbox.window.bondsSetFilter('type', 'corp');
  assert(document_rows() === 4,
    'мультивыбор «Тип»: gov+corp — весь рынок (4 бумаги)');
  assert(byIdStub('bonds-filter-value-type').textContent === 'ОФЗ (гос), Корпоративные',
    'мультивыбор: подпись двух значений через запятую');
  sandbox.window.bondsSetFilter('type', 'corp');
  assert(document_rows() === 2,
    'мультивыбор: повторный клик по той же опции снимает галочку');

  // Купон = флоатер (сначала снимаем тип и валюту)
  sandbox.window.bondsSetFilter('type', 'all');
  sandbox.window.bondsSetFilter('currency', 'all');
  sandbox.window.bondsSetFilter('couponType', 'float');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Купон=флоатер»: только флоатерная бумага');
  sandbox.window.bondsSetFilter('couponType', 'all');

  // Выплат в год — числовой «от–до» по частоте из периода купона
  // (182 дн. -> 2, 91 -> 4; без периода -> 0)
  byIdStub('bonds-couponsYear-min').value = '3';
  byIdStub('bonds-couponsYear-max').value = '4';
  sandbox.window.bondsApplyRange('couponsYear');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && !bondsMain.innerHTML.includes('SU26238RMFS4')
    && !bondsMain.innerHTML.includes('RU000A10DQA8'),
    'фильтр «Выплат в год 3–4»: только квартальные купоны (91 дн.)');
  assert(byIdStub('bonds-filter-value-couponsYear').textContent === '3–4',
    'фильтр «Выплат в год»: подпись диапазона на кнопке без суффикса');
  byIdStub('bonds-couponsYear-min').value = '2';
  byIdStub('bonds-couponsYear-max').value = '';
  sandbox.window.bondsApplyRange('couponsYear');
  assert(document_rows() === 3
    && bondsMain.innerHTML.includes('SU26238RMFS4')
    && bondsMain.innerHTML.includes('RU000A10DQA8'),
    'фильтр «Выплат в год от 2»: полугодовые и квартальные');
  assert(byIdStub('bonds-filter-value-couponsYear').textContent === 'от 2',
    'фильтр «Выплат в год»: подпись «от N»');
  byIdStub('bonds-couponsYear-min').value = '0';
  sandbox.window.bondsApplyRange('couponsYear');
  assert(document_rows() === 4
    && bondsMain.innerHTML.includes('RU000TEST01'),
    'фильтр «Выплат в год от 0»: бумаги без купона включаются (частота 0)');
  sandbox.window.bondsApplyRange('couponsYear', true);
  assert(document_rows() === 4
    && byIdStub('bonds-filter-value-couponsYear').textContent === 'Все',
    'фильтр «Выплат в год»: сброс диапазона');

  // Ликвидность = есть сделки: бумага без торгов скрыта
  sandbox.window.bondsSetFilter('couponType', 'all');
  sandbox.window.bondsSetFilter('liquidity', 'traded');
  assert(!bondsMain.innerHTML.includes('RU000TEST01')
    && bondsMain.innerHTML.includes('RU000A10DS74'),
    'фильтр «Ликвидность»: бумаги без сделок скрыты');

  // Погашение по бакетам лет: 2033 (~6,4 г) — в 5–10; 2041 — в 10+
  sandbox.window.bondsSetFilter('liquidity', 'all');
  sandbox.window.bondsSetFilter('maturity', 'y5_10');
  assert(bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('RU000A10DS74'),
    'фильтр «Погашение 5–10 лет»: юаневая ОФЗ 2033 подходит');
  sandbox.window.bondsSetFilter('maturity', 'all'); // мультивыбор: снять 5–10
  sandbox.window.bondsSetFilter('maturity', 'y10p');
  assert(bondsMain.innerHTML.includes('SU26238RMFS4')
    && !bondsMain.innerHTML.includes('RU000A10DQA8'),
    'фильтр «Погашение 10+ лет»: ОФЗ 2041 подходит');
  sandbox.window.bondsSetFilter('maturity', 'all');

  // Оферта = есть
  sandbox.window.bondsSetFilter('offer', 'has');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Оферта=есть»: только бумага с офертой');
  sandbox.window.bondsSetFilter('offer', 'all');

  // Рейтинг: ТОЧНОЕ совпадение метки (не «не ниже»), опции из данных
  sandbox.window.bondsSetFilter('rating', 'AAA');
  assert(bondsMain.innerHTML.includes('SU26238RMFS4')
    && bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('RU000A10DS74'),
    'фильтр «Рейтинг AAA»: только бумаги ровно с AAA (AA- скрыта)');
  assert(byIdStub('bonds-filter-value-rating').textContent === 'AAA',
    'фильтр «Рейтинг»: подпись на кнопке');
  sandbox.window.bondsSetFilter('rating', 'all');
  sandbox.window.bondsSetFilter('rating', 'AA-');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Рейтинг AA-»: точное совпадение метки');
  sandbox.window.bondsSetFilter('rating', 'all');
  sandbox.window.bondsSetFilter('rating', 'nr');
  assert(bondsMain.innerHTML.includes('RU000TEST01')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Без рейтинга»: только бумаги вне справочника');

  // Мультивыбор рейтинга: «AAA» + «Без рейтинга» одновременно
  sandbox.window.bondsSetFilter('rating', 'AAA');
  assert(document_rows() === 3,
    'мультивыбор «Рейтинг»: AAA + без рейтинга — 3 бумаги');
  assert(byIdStub('bonds-filter-value-rating').textContent === 'Без рейтинга, AAA',
    'мультивыбор: подпись двух значений в порядке отметки');
  sandbox.window.bondsSetFilter('rating', 'all');

  // Сортировка по рейтингу: desc — 21-е сверху (при равном score порядок
  // исходного массива сохраняется), без рейтинга внизу
  sandbox.window.bondsSort('ratingScore');
  let rh = bondsMain.innerHTML;
  assert(rowPos(rh, 'SU26238RMFS4') < rowPos(rh, 'RU000A10DQA8')
    && rowPos(rh, 'RU000A10DQA8') < rowPos(rh, 'RU000A10DS74')
    && rh.lastIndexOf('data-secid="RU000TEST01"') > rh.lastIndexOf('data-secid="RU000A10DS74"'),
    'сортировка по рейтингу: desc, пустые значения внизу');
  sandbox.window.bondsSort('volumeToday'); // вернуть сортировку по умолчанию

  // --- Пагинация: 30 по умолчанию (влезают все), ручной размер 2 ----------
  assert(bondsMain.innerHTML.includes('Показаны 1–4 из 4'),
    'пагинация: при 30 на странице — все бумаги одной страницей');
  sandbox.window.bondsSetPageSize(2);
  assert(document_rows() === 2 && bondsMain.innerHTML.includes('Показаны 1–2 из 4'),
    'пагинация: 2 строки на первой странице из 4');
  assert(bondsMain.innerHTML.includes('bonds-pager-page'),
    'пагинация: кнопки страниц отрисованы');
  sandbox.window.bondsGoToPage(2);
  assert(document_rows() === 2 && bondsMain.innerHTML.includes('Показаны 3–4 из 4'),
    'пагинация: вторая страница — оставшиеся 2 строки');
  sandbox.window.bondsGoToPage(99);
  assert(bondsMain.innerHTML.includes('Показаны 3–4 из 4'),
    'пагинация: переход за последнюю страницу ограничивается');
  // Смена фильтра сбрасывает на первую страницу
  sandbox.window.bondsSetFilter('type', 'gov');
  assert(bondsMain.innerHTML.includes('Показаны 1–2 из 2'),
    'пагинация: смена фильтра возвращает на первую страницу');
  sandbox.window.bondsSetPageSize(0);
  assert(document_rows() === 2, 'пагинация: размер «Все» — все отфильтрованные строки');
  sandbox.window.bondsSetFilter('type', 'all');
  sandbox.window.bondsSetPageSize(30);
  assert(document_rows() === 4, 'пагинация: возврат к 30 строкам — все 4 бумаги');

  // Изменение за день = растут
  sandbox.window.bondsSetFilter('offer', 'all');
  sandbox.window.bondsSetFilter('change', 'up');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Изм. за день=растут»: по changePct');

  // YTM диапазон «от–до» + парсинг запятой
  sandbox.window.bondsSetFilter('change', 'all');
  byIdStub('bonds-ytm-min').value = '10';
  byIdStub('bonds-ytm-max').value = '20';
  sandbox.window.bondsApplyRange('ytm');
  assert(bondsMain.innerHTML.includes('SU26238RMFS4')
    && bondsMain.innerHTML.includes('RU000A10DS74')
    && !bondsMain.innerHTML.includes('RU000A10DQA8'),
    'фильтр «YTM 10–20%»: границы включительно');
  assert(byIdStub('bonds-filter-value-ytm').textContent === '10–20%',
    'фильтр «YTM»: подпись диапазона на кнопке');
  byIdStub('bonds-ytm-min').value = '8,0';
  byIdStub('bonds-ytm-max').value = '';
  sandbox.window.bondsApplyRange('ytm');
  assert(bondsMain.innerHTML.includes('RU000A10DQA8'),
    'фильтр «YTM от 8,0»: запятая парсится как 8');
  sandbox.window.bondsApplyRange('ytm', true);

  // Текущая доходность (купон к цене): ОФЗ 33 CNY 7.0/94.25 ≈ 7,43%
  byIdStub('bonds-cy-min').value = '7';
  byIdStub('bonds-cy-max').value = '8';
  sandbox.window.bondsApplyRange('cy');
  assert(bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Тек. доходность 7–8%»: расчёт купон/цена');
  sandbox.window.bondsApplyRange('cy', true);

  // Цена от–до: 90–100% (ОФЗ 26238 92.1 не проходит — 92.1 > 90, входит;
  // Сбер 99.8 и ОФЗ CNY 94.25 входят, TEST без цены исключён)
  byIdStub('bonds-price-min').value = '93';
  byIdStub('bonds-price-max').value = '100';
  sandbox.window.bondsApplyRange('price');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('SU26238RMFS4')
    && !bondsMain.innerHTML.includes('RU000TEST01'),
    'фильтр «Цена 93–100%»: диапазон и пустые значения отсечены');
  sandbox.window.bondsApplyRange('price', true);

  // Дюрация от–до: 400–3000 дн. — Сбер (420) и ОФЗ CNY (2530), ОФЗ 2041 (5430) мимо
  byIdStub('bonds-dur-min').value = '400';
  byIdStub('bonds-dur-max').value = '3000';
  sandbox.window.bondsApplyRange('dur');
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && bondsMain.innerHTML.includes('RU000A10DQA8')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'фильтр «Дюрация 400–3000 дн.»: границы включительно');
  assert(byIdStub('bonds-filter-value-dur').textContent === '400–3000 дн.',
    'фильтр «Дюрация»: подпись с суффиксом «дн.»');
  sandbox.window.bondsApplyRange('dur', true);

  // Сброс всех фильтров разом
  sandbox.window.bondsResetFilters();
  assert(bondsMain.innerHTML.includes('RU000TEST01')
    && bondsMain.innerHTML.includes('SU26238RMFS4'),
    'сброс: таблица снова полная');
  assert(byIdStub('bonds-filter-value-type').textContent === 'Все'
    && byIdStub('bonds-filter-value-ytm').textContent === 'Все',
    'сброс: подписи фильтров вернулись к «Все»');
  assert(byIdStub('bonds-filters-reset').classList.contains('is-idle') === true,
    'сброс: кнопка «Сбросить» приглушена (сбрасывать нечего)');

  // --- 3. Поиск с дебаунсом ------------------------------------------------
  const search = byIdStub('bonds-search');
  search.value = 'Сбер';
  search.listeners.input[0]({});
  await sleep(350);
  assert(bondsMain.innerHTML.includes('RU000A10DS74')
    && !bondsMain.innerHTML.includes('SU26238RMFS4'),
    'поиск «Сбер»: одна бумага');
  search.value = '';
  search.listeners.input[0]({});
  await sleep(350);

  // --- 4. Сортировка кликом по заголовку (YTM): desc -> asc ----------------
  sandbox.window.bondsSort('ytm');
  let h = bondsMain.innerHTML;
  assert(rowPos(h, 'RU000A10DS74') < rowPos(h, 'SU26238RMFS4')
    && rowPos(h, 'SU26238RMFS4') < rowPos(h, 'RU000A10DQA8'),
    'сортировка YTM по первому клику: по убыванию (defaultDir)');
  assert(h.includes('bonds-sort-desc'), 'заголовок помечен направлением сортировки');
  sandbox.window.bondsSort('ytm');
  h = bondsMain.innerHTML;
  assert(rowPos(h, 'RU000A10DQA8') < rowPos(h, 'SU26238RMFS4')
    && rowPos(h, 'SU26238RMFS4') < rowPos(h, 'RU000A10DS74'),
    'повторный клик по YTM: направление переключилось');
  // Пустые значения и при сортировке остаются внизу
  assert(h.lastIndexOf('data-secid="RU000TEST01"') > h.lastIndexOf('data-secid="SU26238RMFS4"'),
    'сортировка: пустой YTM внизу');

  // --- 5. Карточка облигации -----------------------------------------------
  await sandbox.window.openBondDetail('RU000A10DQA8');
  const nameEl = byIdStub('bond-detail-name');
  const badgeEl = byIdStub('bond-detail-badge');
  const summaryEl = byIdStub('bond-detail-summary');
  const sectionsEl = byIdStub('bond-detail-sections');
  const chartWrap = byIdStub('bond-detail-chart-wrap');
  assert(String(nameEl.textContent).includes('ОФЗ 33 CNY'),
    'карточка: заголовок из строки таблицы');
  assert(String(badgeEl.textContent).includes('Гос (ОФЗ)'),
    'карточка: бейдж типа');
  assert(String(byIdStub('bond-detail-sub').textContent).includes('ISIN RU000A10DQA8'),
    'карточка: подзаголовок с ISIN');
  assert(String(summaryEl.innerHTML).includes('YTM, % год.')
    && String(summaryEl.innerHTML).includes('8,05'),
    'карточка: сводка с YTM (ru-формат)');
  assert(chartWrap.hidden === false, 'карточка: график купонов показан');
  assert(String(sectionsEl.innerHTML).includes('10.06.2026')
    && String(sectionsEl.innerHTML).includes('352,88'),
    'карточка: купонный график с датами и суммами');
  assert(String(sectionsEl.innerHTML).includes('Пут-оферта'),
    'карточка: оферты со своим типом');
  assert(!String(sectionsEl.innerHTML).includes('Амортизация'),
    'карточка: пустая амортизация — секция не рисуется');
  // Ссылка «Открыть на dohod.ru»: адрес по ISIN (заглавными), видна
  const dohod = byIdStub('bond-detail-dohod');
  assert(dohod.hidden === false && dohod.href === 'https://analytics.dohod.ru/bond/RU000A10DQA8',
    'карточка: ссылка на dohod.ru построена из ISIN');
  // Бумага без ISIN — ссылка скрыта (dohod.ru ищет только по ISIN)
  await sandbox.window.openBondDetail('RU000TEST01');
  assert(byIdStub('bond-detail-dohod').hidden === true,
    'карточка: без ISIN ссылка на dohod.ru скрыта');
  assert(String(byIdStub('bond-detail-name').textContent).includes('Тест'),
    'карточка: бумага без ISIN открыта');
  // Ошибка bondization -> строка ошибки, не падение
  sandbox.fetchWithTimeout = async () => ({ ok: false, status: 502 });
  await sandbox.window.openBondDetail('RU000A10DQA8');
  assert(byIdStub('bond-detail-error').hidden === false,
    'карточка: сетевая ошибка видна в блоке ошибки');

  // --- 6. Копирование названия (кнопка в ячейке «Облигация») ---------------
  // stopPropagation: клик по кнопке не должен открыть карточку строки
  let propagationStopped = false;
  const copyEvent = {
    stopPropagation: () => { propagationStopped = true; },
    target: { closest: () => null },
  };
  await sandbox.window.bondsCopyName('SU26238RMFS4', copyEvent);
  assert(propagationStopped, 'копирование: всплытие клика погашено (карточка не открывается)');
  assert(String(lastToast().msg) === 'Скопировано: ОФЗ 26238' && lastToast().type === 'success',
    'копирование: тост с коротким именем бумаги');
  // Копия кривого secid (бумаги нет в кеше) — имя секидом, без падения
  await sandbox.window.bondsCopyName('NOPE000NOPE', copyEvent);
  assert(String(lastToast().msg) === 'Скопировано: NOPE000NOPE',
    'копирование: неизвестный secid — копируется сам секид');

  // --- 7. Переход из портфеля (openBondsForSecid -> pendingSecid) ----------
  // navigateTo в песочнице нет — openBondsForSecid зовёт loadBondsPage сам:
  // рынок свеж (не stale), карточка запрошенной бумаги открывается сразу
  sandbox.window.openBondsForSecid('SU26238RMFS4');
  assert(String(byIdStub('bond-detail-name').textContent).includes('ОФЗ 26238'),
    'переход из портфеля: карточка SU26238RMFS4 открыта');
  // Плюс запасной матчинг по ISIN: ОФЗ 26238 — secid SU26238RMFS4,
  // isin RU000A0JX0LE (различаются — матч по secid не сработает)
  sandbox.window.openBondsForSecid('RU000A0JX0LE');
  assert(String(byIdStub('bond-detail-sub').textContent).includes('RU000A0JX0LE'),
    'переход из портфеля: карточка по ISIN открыта');
  // Неизвестная бумага — тост, раздел не падает
  sandbox.window.openBondsForSecid('NOPE000NOPE');
  assert(String(lastToast().msg).includes('NOPE000NOPE не найдена') && lastToast().type === 'info',
    'переход из портфеля: неизвестная бумага — тост «не найдена»');

  process.exitCode = failures ? 1 : 0;
  console.log(failures ? `\nИТОГ: ${failures} провал(ов)` : '\nИТОГ: все проверки пройдены');
})().catch((e) => { console.error('FAIL: тест упал с исключением:', e); process.exit(1); });
