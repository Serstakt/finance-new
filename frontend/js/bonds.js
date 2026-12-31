// === ОБЛИГАЦИИ — РЫНОК ОБЛИГАЦИЙ MOEX И КУПОННЫЕ ГРАФИКИ ===
//
// Раздел слева от «Портфеля»: весь рынок облигаций MOEX в одной таблице —
// ОФЗ, корпоративные, субфедеральные и валютные выпуски (доски T+,
// см. bonds_service на бэкенде). По каждой бумаге — цена (% номинала),
// доходность (YTM), купон (ставка и сумма), НКД, следующий купон,
// погашение, дюрация и дневной оборот.
//
// API:
//   GET /api/bonds              -> снапшоты всех досок одним ответом
//                                  {'bonds', 'updatedAt' (МСК), 'failedBoards'}
//   GET /api/bonds/{secid}      -> купонный график бумаги (bondization ISS):
//                                  {'coupons', 'amortizations', 'offers'}
//
// Фильтр по типу и поиск — на клиенте: рынок приходит одним ответом и
// кэшируется бэкендом на 5 минут, кнопка «Обновить» шлёт force=true.
// Клик по строке открывает карточку: шапка заполняется из строки таблицы,
// купонный график догружается с бэкенда; выплаты по годам — Chart.js
// (ленивая загрузка, как в портфеле). При наведении на название в таблице
// видна кнопка копирования (bondsCopyName), из портфеля раздел открывает
// карточку запрошенной бумаги (openBondsForSecid — pendingSecid).
//
// Рендер в духе остального vanilla-JS проекта (ср. js/reports.js): разметка
// собирается строками, все тексты экранируются, состояние — модульный
// объект state, обработчики навешиваются один раз (state.bound).

(function () {
  'use strict';

  const API = (typeof window !== 'undefined' && window.API_BASE) || '';

  // Рынок считается свежим 5 минут — тот же TTL, что у кэша бэкенда;
  // повторный вход в раздел внутри окна перерисовывает без запроса.
  const STALE_MS = 5 * 60 * 1000;
  // Задержка отклика на ввод поиска: перерисовка всей таблицы на каждый
  // символ слишком дорога при ~3000 строк.
  const SEARCH_DEBOUNCE_MS = 200;

  const state = {
    bonds: [],
    fetchedAt: 0,        // Date.now() последней удачной загрузки
    updatedAt: '',       // метка МСК из ответа бэкенда («данные на …»)
    failedBoards: [],
    loading: false,
    error: '',
    // Фильтры: по умолчанию пустые массивы = «Все» (рынок целиком).
    // Списочные — мультивыбор «любое из отмеченных» (OR внутри фильтра,
    // AND между фильтрами). ytm/yto/cy/price/dur — пороги «от/до».
    filter: {
      type: [],            // ['gov', 'corp', 'sub'] — любые комбинации
      currency: [],        // ['SUR', 'CNY', 'USD', …]  (faceUnit)
      couponType: [],      // ['fix', 'float', …]
      rating: [],          // ['aaa', 'aa', …, 'nr'] — «не ниже» пороги
      liquidity: [],       // ['traded', 'vol10', 'vol100']
      ytmMin: null, ytmMax: null,     // доходность к погашению, % годовых
      ytoMin: null, ytoMax: null,     // доходность к оферте, % годовых
      cyMin: null, cyMax: null,       // текущая доходность (купон к цене), %
      couponsYearMin: null, couponsYearMax: null, // выплат купонов в год
      priceMin: null, priceMax: null, // цена, % от номинала
      durMin: null, durMax: null,     // дюрация, дней
      change: [],          // ['up', 'down']
      maturity: [],        // ['y1', 'y1_3', 'y3_5', 'y5_10', 'y10p']
      offer: [],           // ['has', 'none']
      search: '',
    },
    openMenu: null,      // ключ открытого дропдауна (одновременно один)
    page: 1,             // текущая страница таблицы
    pageSize: 30,        // строк на странице (0 — все)
    // По умолчанию — по обороту за день: наверху то, чем реально торгуют
    sort: { key: 'volumeToday', dir: 'desc' },
    detail: { secid: '', loading: false, error: '', data: null },
    detailSeq: 0,        // защита от гонки: открыли другую бумагу быстрее ответа
    chart: null,         // Chart.js выплат по годам (уничтожается при закрытии)
    bound: false,
    searchTimer: null,
  };

  // Колонки таблицы: key — поле облигации, numeric/isDate — семантика
  // сортировки и форматирования, defaultDir — направление при первом клике.
  const COLUMNS = [
    { key: 'shortname', label: 'Облигация', defaultDir: 'asc' },
    { key: 'typeLabel', label: 'Тип', defaultDir: 'asc' },
    { key: 'ratingScore', label: 'Рейтинг', defaultDir: 'desc' },
    { key: 'price', label: 'Цена, %', numeric: true, defaultDir: 'desc' },
    { key: 'ytm', label: 'YTM, %', numeric: true, defaultDir: 'desc' },
    { key: 'couponPercent', label: 'Купон, % год.', numeric: true, defaultDir: 'desc' },
    { key: 'couponValue', label: 'Купон', numeric: true, defaultDir: 'desc' },
    { key: 'accruedInt', label: 'НКД', numeric: true, defaultDir: 'desc' },
    { key: 'nextCoupon', label: 'След. купон', isDate: true, defaultDir: 'asc' },
    { key: 'maturityDate', label: 'Погашение', isDate: true, defaultDir: 'asc' },
    { key: 'duration', label: 'Дюрация, дн.', numeric: true, defaultDir: 'desc' },
    { key: 'volumeToday', label: 'Объём, млн ₽', numeric: true, defaultDir: 'desc' },
  ];

  // Подписи оферт: ISS отдаёт offertype ('put'/'call'), читаем по-русски.
  const OFFER_TYPES = { put: 'Пут-оферта', call: 'Колл-оферта' };

  // === ФИЛЬТРЫ (дропдауны в тулбаре) ===
  // Порядок кнопок в ряду; опции статичных фильтров заданы здесь, у
  // «Валюты» и «Купона» опции собираются из самих данных (dynamicOptions).
  // Числовые (numeric) — меню «от–до»: порог снимается с поля бумаги
  // через NUMERIC_FILTERS (текущая доходность считается на лету).
  const FILTERS = [
    { key: 'type', label: 'Тип' },
    { key: 'currency', label: 'Валюта' },
    { key: 'couponType', label: 'Купон' },
    { key: 'couponsYear', label: 'Выплат в год', numeric: true },
    { key: 'rating', label: 'Рейтинг' },
    { key: 'liquidity', label: 'Ликвидность' },
    { key: 'ytm', label: 'YTM', numeric: true },
    { key: 'yto', label: 'К оферте', numeric: true },
    { key: 'cy', label: 'Тек. доходн.', numeric: true },
    { key: 'price', label: 'Цена, %', numeric: true },
    { key: 'dur', label: 'Дюрация', numeric: true },
    { key: 'change', label: 'Изм. за день' },
    { key: 'maturity', label: 'Погашение' },
    { key: 'offer', label: 'Оферта' },
  ];

  const FILTER_OPTIONS = {
    type: [
      { value: 'all', label: 'Все' },
      { value: 'gov', label: 'ОФЗ (гос)' },
      { value: 'corp', label: 'Корпоративные' },
      { value: 'sub', label: 'Субфедеральные' },
    ],
    liquidity: [
      { value: 'all', label: 'Все' },
      { value: 'traded', label: 'Есть сделки сегодня' },
      { value: 'vol10', label: 'Оборот от 10 млн ₽' },
      { value: 'vol100', label: 'Оборот от 100 млн ₽' },
    ],
    change: [
      { value: 'all', label: 'Все' },
      { value: 'up', label: 'Растут' },
      { value: 'down', label: 'Падают' },
    ],
    maturity: [
      { value: 'all', label: 'Все' },
      { value: 'y1', label: 'До 1 года' },
      { value: 'y1_3', label: '1–3 года' },
      { value: 'y3_5', label: '3–5 лет' },
      { value: 'y5_10', label: '5–10 лет' },
      { value: 'y10p', label: 'Более 10 лет' },
    ],
    offer: [
      { value: 'all', label: 'Все' },
      { value: 'has', label: 'С офертой' },
      { value: 'none', label: 'Без оферты' },
    ],
  };

  // Свёртка BONDTYPE (couponType с бэкенда) -> подпись в дропдауне.
  const COUPON_TYPE_LABELS = {
    fix: 'Фикс. купон', float: 'Флоатер', struct: 'Структурная',
    discount: 'Дисконтная', convert: 'Конвертируемая', linker: 'Линкер',
    other: 'Прочие',
  };
  const COUPON_TYPE_ORDER = ['fix', 'float', 'struct', 'discount', 'convert', 'linker', 'other'];

  // Выплат купонов в год: период купона в днях -> округлённое число выплат
  // (182 дн. -> 2, 91 -> 4, 30 -> 12). Периода нет (бумаги без купона и
  // редкий мусор ISS без поля) — 0, в фильтр «от–до» попадает как ноль.
  function couponsPerYear(bond) {
    const period = Number(bond && bond.couponPeriod);
    return period > 0 ? Math.round(365.25 / period) : 0;
  }

  // Нормализованная шкала для сортировки опций фильтра «Рейтинг»
  // (те же значения, что на бэкенде: RATING_SCORES в bonds_service).
  const RATING_SCORES = {
    AAA: 21, 'AA+': 20, AA: 19, 'AA-': 18,
    'A+': 17, A: 16, 'A-': 15,
    'BBB+': 14, BBB: 13, 'BBB-': 12,
    'BB+': 11, BB: 10, 'BB-': 9,
    'B+': 8, B: 7, 'B-': 6,
    'CCC+': 5, CCC: 4, 'CCC-': 3,
    CC: 2, C: 1, D: 0,
  };

  // Диапазоны лет до погашения для фильтра «Погашение».
  const MATURITY_BUCKETS = {
    y1: (y) => y < 1,
    y1_3: (y) => y >= 1 && y < 3,
    y3_5: (y) => y >= 3 && y < 5,
    y5_10: (y) => y >= 5 && y < 10,
    y10p: (y) => y >= 10,
  };

  // Числовые фильтры «от–до» (по аналогии со скринером «Дохода»):
  // getter достаёт значение с бумаги (текущая доходность считается
  // на лету — купон к чистой цене, как «простая» доходность купона).
  const NUMERIC_FILTERS = {
    ytm: (b) => b.ytm,
    yto: (b) => b.yieldToOffer,
    cy: (b) => (b.couponPercent != null && b.price > 0
      ? (b.couponPercent / b.price) * 100 : null),
    couponsYear: (b) => couponsPerYear(b),
    price: (b) => b.price,
    dur: (b) => b.duration,
  };
  const NUMERIC_TITLES = {
    ytm: 'Доходность к погашению, % год.',
    yto: 'Доходность к оферте, % год.',
    cy: 'Текущая доходность (купон к цене), % год.',
    couponsYear: 'Выплат купонов в год (из периода купона)',
    price: 'Цена, % от номинала',
    dur: 'Дюрация, дней',
  };
  const NUMERIC_SUFFIX = { dur: ' дн.', couponsYear: '' };

  // «12,5» -> 12.5; мусор -> null.
  function parseNum(value) {
    const n = parseFloat(String(value ?? '').trim().replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  // Варианты «строк на странице» (0 — показать все).
  const PAGE_SIZES = [
    { value: 30, label: '30' },
    { value: 50, label: '50' },
    { value: 100, label: '100' },
    { value: 0, label: 'Все' },
  ];

  // Валюта номинала: MOEX кодирует рубль как «SUR» (устаревший ISO-код) —
  // показываем ₽; прочие коды (CNY/USD/…) оставляем как есть.
  const UNIT_LABELS = { SUR: '₽', RUB: '₽' };
  function unitLabel(unit) {
    return UNIT_LABELS[unit] || unit || '';
  }

  // --- Вспомогательное ------------------------------------------------------

  function byId(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return window.escapeHtml(value);
  }

  // «2026-06-10» -> «10.06.2026»; пустое/кривое — «—».
  function formatRuDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? `${m[3]}.${m[2]}.${m[1]}` : '—';
  }

  // Сколько осталось до даты: «13,8 г» (десятые доли года), меньше года —
  // месяцы («11 м»); прошедшие даты (редкий мусор ISS) не подписываем.
  function yearsUntil(iso) {
    const t = Date.parse(String(iso || ''));
    if (!t) return null;
    const years = (t - Date.now()) / (365.25 * 24 * 3600 * 1000);
    if (years <= 0) return '';
    if (years < 1) {
      const months = Math.max(1, Math.round(years * 12));
      return `${months} м`;
    }
    const whole = Math.floor(years);
    const tenth = Math.round((years - whole) * 10);
    if (tenth >= 10) return `${whole + 1} г`;
    return tenth ? `${whole},${tenth} г` : `${whole} г`;
  }

  // «1 облигация / 2 облигации / 5 облигаций» — для строки-меты.
  function pluralBonds(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'облигация';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'облигации';
    return 'облигаций';
  }

  function num(value, decimals) {
    return window.formatNumber(value, decimals);
  }

  // --- Загрузка рынка -------------------------------------------------------

  async function fetchBonds(force) {
    if (state.loading) return;
    state.loading = true;
    state.error = '';
    renderMain();
    setRefreshLoading(true);
    try {
      const resp = await window.fetchWithTimeout(`${API}/api/bonds${force ? '?force=true' : ''}`);
      if (!resp.ok) throw new Error(`Сервер вернул ${resp.status}`);
      const data = await resp.json();
      if (data.error) throw new Error(data.error);
      state.bonds = Array.isArray(data.bonds) ? data.bonds : [];
      state.updatedAt = data.updatedAt || '';
      state.failedBoards = Array.isArray(data.failedBoards) ? data.failedBoards : [];
      state.fetchedAt = Date.now();
      if (!state.bonds.length) state.error = 'MOEX не вернул ни одной облигации';
      // Опции «Валюты»/«Купона» и счётчики в дропдаунах зависят от рынка —
      // пересобираем ряд фильтров по свежим данным.
      renderFilters();
    } catch (e) {
      state.error = `Не удалось загрузить облигации: ${e && e.message ? e.message : e}`;
      // Тост — только для повторного обновления: при первом входе ошибка
      // и так показана на месте таблицы.
      if (state.bonds.length) window.showToast(state.error, 'error');
    } finally {
      state.loading = false;
      setRefreshLoading(false);
      renderAll();
      // Запрос «открыть облигацию X» из портфеля: рынок догрузился — зовём.
      openPendingSecid();
    }
  }

  function setRefreshLoading(loading) {
    const btn = byId('bonds-refresh');
    if (btn) btn.classList.toggle('loading', loading);
  }

  function isStale() {
    return !state.fetchedAt || Date.now() - state.fetchedAt > STALE_MS;
  }

  // --- Фильтр / поиск / сортировка -----------------------------------------

  function isEmptyValue(value) {
    return value === null || value === undefined || value === '';
  }

  // Предикаты списочных фильтров: значение опции -> подходит ли бумага.
  // Мультивыбор: бумага проходит, если подошла ХОТЯ БЫ одна отмеченная
  // опция (OR внутри фильтра), между разными фильтрами — AND.
  const LIST_MATCHERS = {
    type: (b, v) => b.type === v,
    currency: (b, v) => (b.faceUnit || '') === v,
    couponType: (b, v) => (b.couponType || 'other') === v,
    rating: (b, v) => (v === 'nr'
      ? b.ratingScore == null
      : String(b.rating || '').toUpperCase() === v.toUpperCase()),
    liquidity: (b, v) => (v === 'traded'
      ? b.numTrades > 0
      : (b.volumeToday || 0) >= (v === 'vol10' ? 10e6 : 100e6)),
    change: (b, v) => (v === 'up' ? b.changePct > 0 : b.changePct < 0),
    maturity: (b, v) => {
      const years = maturityYears(b);
      return years != null && MATURITY_BUCKETS[v](years);
    },
    offer: (b, v) => (v === 'has' ? !!b.offerDate : !b.offerDate),
  };

  function matchesFilter(bond) {
    const f = state.filter;
    // Списочные фильтры-мультивыборы: пустой список = «Все».
    for (const [key, test] of Object.entries(LIST_MATCHERS)) {
      const selected = f[key];
      if (selected.length && !selected.some((value) => test(bond, value))) return false;
    }
    // Числовые фильтры «от–до» (YTM, к оферте, текущая доходность, цена,
    // дюрация): бумага без значения по фильтруемому полю исключается.
    for (const [key, getValue] of Object.entries(NUMERIC_FILTERS)) {
      const min = f[`${key}Min`];
      const max = f[`${key}Max`];
      if (min == null && max == null) continue;
      const value = getValue(bond);
      if (value == null) return false;
      if (min != null && value < min) return false;
      if (max != null && value > max) return false;
    }
    const q = f.search.trim().toLowerCase();
    if (!q) return true;
    // Ищем по короткому и полному имени, ISIN и тикеру.
    return [bond.shortname, bond.name, bond.isin, bond.secid]
      .some((field) => String(field || '').toLowerCase().includes(q));
  }

  // Лет до погашения (число) или null, если дата кривая/отсутствует.
  function maturityYears(bond) {
    const t = Date.parse(String(bond.maturityDate || ''));
    if (!t) return null;
    return (t - Date.now()) / (365.25 * 24 * 3600 * 1000);
  }

  // Есть ли хоть один активный фильтр (для подписи «Сбросить»).
  function hasActiveFilters() {
    const f = state.filter;
    const listActive = Object.keys(LIST_MATCHERS).some((key) => f[key].length > 0);
    const numericActive = Object.keys(NUMERIC_FILTERS)
      .some((key) => f[`${key}Min`] != null || f[`${key}Max`] != null);
    return listActive || numericActive || f.search.trim() !== '';
  }

  function sortedBonds() {
    const list = state.bonds.filter(matchesFilter);
    const { key, dir } = state.sort;
    list.sort((a, b) => {
      // Пустые значения всегда внизу, независимо от направления сортировки.
      const aEmpty = isEmptyValue(a[key]);
      const bEmpty = isEmptyValue(b[key]);
      if (aEmpty || bEmpty) return aEmpty && bEmpty ? 0 : (aEmpty ? 1 : -1);
      const va = a[key];
      const vb = b[key];
      const base = typeof va === 'number' && typeof vb === 'number'
        ? va - vb
        : String(va).localeCompare(String(vb), 'ru');
      return dir === 'asc' ? base : -base;
    });
    return list;
  }

  // --- Рендер ---------------------------------------------------------------

  function renderAll() {
    renderMeta();
    renderMain();
    updateFilterLabels();
  }

  // Строка-мета над таблицей: сколько бумаг, метка времени МСК, пометка о
  // недоступных досках и об отсеве фильтром.
  function renderMeta() {
    const meta = byId('bonds-meta');
    if (!meta) return;
    if (!state.bonds.length && !state.updatedAt) {
      meta.hidden = true;
      return;
    }
    const time = state.updatedAt ? state.updatedAt.slice(11, 16) : '—';
    const shown = sortedBonds().length;
    const total = state.bonds.length;
    const parts = [`${num(total, 0)} ${pluralBonds(total)}`];
    if (state.updatedAt) parts.push(`данные на ${esc(time)} МСК`);
    if (shown !== total) parts.push(`показано ${num(shown, 0)} после фильтра`);
    let html = parts.map(esc).join(' · ');
    if (state.failedBoards.length) {
      html += ` <span class="bonds-meta-warn">доски недоступны: ${esc(state.failedBoards.join(', '))}</span>`;
    }
    meta.innerHTML = html;
    meta.hidden = false;
  }

  // Основной блок: состояние (загрузка/ошибка/пусто) или таблица.
  function renderMain() {
    const main = byId('bonds-main');
    if (!main) return;

    if (state.loading && !state.bonds.length) {
      main.innerHTML = emptyStateHtml('Загружаем рынок облигаций…',
        'Снапшоты досок T+ MOEX: ОФЗ, корпоративные, субфедеральные и валютные выпуски.');
      return;
    }
    if (state.error && !state.bonds.length) {
      main.innerHTML = emptyStateHtml('Не удалось загрузить данные',
        state.error + '. Попробуйте ещё раз — кнопка «Обновить» выше.', true);
      return;
    }
    if (!state.bonds.length) {
      main.innerHTML = emptyStateHtml('Нет данных', 'Рынок облигаций пока пуст.');
      return;
    }

    const bonds = sortedBonds();
    if (!bonds.length) {
      main.innerHTML = emptyStateHtml('Ничего не найдено',
        'По текущему фильтру и поиску облигаций нет — сбросьте условия.');
      return;
    }
    // Пагинация: после смены фильтра/данных страница могла выйти за пределы.
    const pages = state.pageSize ? Math.max(1, Math.ceil(bonds.length / state.pageSize)) : 1;
    if (state.page > pages) state.page = pages;
    const slice = state.pageSize
      ? bonds.slice((state.page - 1) * state.pageSize, state.page * state.pageSize)
      : bonds;
    main.innerHTML = tableHtml(slice) + pagerHtml(bonds.length);
  }

  function emptyStateHtml(title, hint, isError) {
    const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" x2="21" y1="22" y2="22"/><line x1="6" x2="6" y1="18" y2="11"/><line x1="10" x2="10" y1="18" y2="11"/><line x1="14" x2="14" y1="18" y2="11"/><line x1="18" x2="18" y1="18" y2="11"/><polygon points="12 2 20 7 4 7"/></svg>';
    return `<div class="reports-empty${isError ? ' error' : ''}">`
      + `<span class="reports-empty-icon">${icon}</span>`
      + `<div class="reports-empty-title">${esc(title)}</div>`
      + `<div class="reports-empty-hint">${esc(hint)}</div></div>`;
  }

  function tableHtml(bonds) {
    const head = '<tr>' + COLUMNS.map((column) => {
      const active = state.sort.key === column.key;
      return `<th class="bonds-th${column.numeric ? ' num' : ''}${active ? ` bonds-sort-${state.sort.dir}` : ''}">`
        + `<button type="button" class="bonds-th-btn" onclick="window.bondsSort('${column.key}')"`
        + ` title="Сортировать по «${esc(column.label)}»">${esc(column.label)}</button></th>`;
    }).join('') + '</tr>';

    const rows = bonds.map((bond) => `<tr class="bonds-row" data-secid="${esc(bond.secid)}" tabindex="0"`
      + ` onclick="window.openBondDetail('${esc(bond.secid)}')">`
      + COLUMNS.map((column) => cellHtml(bond, column)).join('')
      + '</tr>').join('');

    return '<div class="bonds-table-wrap" id="bonds-table-wrap"><table class="bonds-table">'
      + `<thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  }

  // Пейджер под таблицей: «показаны …», номера страниц и размер страницы.
  function pagerHtml(total) {
    const size = state.pageSize;
    const pages = size ? Math.max(1, Math.ceil(total / size)) : 1;
    const from = total === 0 ? 0 : (state.page - 1) * (size || total) + 1;
    const to = size ? Math.min(total, state.page * size) : total;
    const info = total ? `Показаны ${num(from, 0)}–${num(to, 0)} из ${num(total, 0)}` : 'Пусто';

    let pageButtons = '';
    if (pages > 1) {
      const current = state.page;
      const windowRange = [];
      for (let p = Math.max(1, current - 2); p <= Math.min(pages, current + 2); p++) {
        windowRange.push(p);
      }
      const seq = [];
      if (windowRange[0] > 1) {
        seq.push(1);
        if (windowRange[0] > 2) seq.push('…');
      }
      seq.push(...windowRange);
      const lastInWindow = windowRange[windowRange.length - 1];
      if (lastInWindow < pages) {
        if (lastInWindow < pages - 1) seq.push('…');
        seq.push(pages);
      }
      pageButtons = `<button type="button" class="bonds-pager-page"`
        + ` onclick="window.bondsGoToPage(${current - 1})"${current <= 1 ? ' disabled' : ''}`
        + ` title="Предыдущая страница">‹</button>`
        + seq.map((p) => p === '…'
          ? '<span class="bonds-pager-gap">…</span>'
          : `<button type="button" class="bonds-pager-page${p === current ? ' current' : ''}"`
            + `${p === current ? ' disabled' : ''}`
            + ` onclick="window.bondsGoToPage(${p})">${num(p, 0)}</button>`).join('')
        + `<button type="button" class="bonds-pager-page"`
          + ` onclick="window.bondsGoToPage(${current + 1})"${current >= pages ? ' disabled' : ''}`
          + ` title="Следующая страница">›</button>`;
    }

    const sizes = PAGE_SIZES.map((option) => '<button type="button" class="bonds-menu-item"'
      + ` onclick="window.bondsSetPageSize(${option.value})"><span>${option.label}</span></button>`).join('');
    return '<div class="bonds-pager">'
      + `<div class="bonds-pager-info">${esc(info)}</div>`
      + (pageButtons ? `<div class="bonds-pager-pages">${pageButtons}</div>` : '')
      + '<div class="bonds-filter bonds-pager-size">'
      + '<button type="button" class="bonds-filter-btn" id="bonds-filter-btn-pagesize"'
      + ` onclick="window.bondsToggleFilter('pagesize')"><span class="bonds-filter-name">Строк:</span> `
      + '<span class="bonds-filter-value" id="bonds-filter-value-pagesize">'
      + `${esc(state.pageSize ? String(state.pageSize) : 'Все')}</span>`
      + '<span class="bonds-filter-caret" aria-hidden="true">▾</span></button>'
      + `<div class="bonds-menu bonds-menu--up" id="bonds-menu-pagesize">${sizes}</div></div>`
      + '</div>';
  }

  function cellHtml(bond, column) {
    const numeric = column.numeric ? ' num' : '';
    switch (column.key) {
      case 'shortname': {
        const sub = bond.name || bond.isin || '';
        const name = bond.shortname || bond.secid;
        return `<td class="bonds-col-name"><span class="bonds-name-row">`
          + `<span class="bonds-name">${esc(name)}</span>`
          // Кнопка «копировать» видна при наведении на ячейку названия
          // (bonds-name-row); клик копирует имя и НЕ открывает карточку
          // (stopPropagation в bondsCopyName — строка вокруг кликабельна).
          + `<button type="button" class="bonds-copy-btn" title="Скопировать название"`
          + ` onclick="window.bondsCopyName('${esc(bond.secid)}', event)">`
          + '<svg class="ic-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
          + '<svg class="ic-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
          + '</button></span>'
          + (sub ? `<span class="bonds-name-sub" title="${esc(sub)}">${esc(sub)}</span>` : '')
          + '</td>';
      }
      case 'typeLabel':
        return `<td><span class="bonds-badge bonds-badge--${esc(bond.type)}" title="${esc(bond.board)}">${esc(bond.typeLabel)}</span></td>`;
      case 'ratingScore': {
        const score = bond.ratingScore;
        if (score == null) return '<td>—</td>';
        const grade = score >= 18 ? 'aaa' : score >= 15 ? 'a'
          : score >= 12 ? 'bbb' : score >= 6 ? 'spec' : 'low';
        return `<td><span class="bonds-badge bonds-rating--${grade}"`
          + ` title="${esc(bond.ratingAgency || 'Кредитный рейтинг эмитента')}">${esc(bond.rating)}</span></td>`;
      }
      case 'price':
        return `<td class="num">${num(bond.price, 2)}</td>`;
      case 'ytm':
        return `<td class="num">${num(bond.ytm, 2)}</td>`;
      case 'couponPercent':
        return `<td class="num">${num(bond.couponPercent, 2)}</td>`;
      case 'couponValue':
        return `<td class="num">${num(bond.couponValue, 2)}`
          + `<span class="bonds-unit"> ${esc(unitLabel(bond.faceUnit))}</span></td>`;
      case 'accruedInt':
        return `<td class="num">${num(bond.accruedInt, 2)}</td>`;
      case 'nextCoupon':
        return `<td>${esc(formatRuDate(bond.nextCoupon))}</td>`;
      case 'maturityDate': {
        const years = yearsUntil(bond.maturityDate);
        return `<td>${esc(formatRuDate(bond.maturityDate))}`
          + (years ? `<span class="bonds-unit"> ${esc(years)}</span>` : '')
          + '</td>';
      }
      case 'duration':
        return `<td class="num">${bond.duration != null ? num(bond.duration, 0) : '—'}</td>`;
      case 'volumeToday': {
        const v = bond.volumeToday;
        return `<td class="num">${v != null ? num(v / 1e6, 1) : '—'}</td>`;
      }
      default:
        return `<td class="num">—</td>`;
    }
  }

  // --- Фильтры: ряд дропдаунов в тулбаре ------------------------------------

  // Опции «Валюты», «Купона» и «Рейтинга» собираются из самих данных:
  // значение -> подпись + число бумаг. Рейтинг — точные метки по убыванию
  // надёжности шкалы + «Без рейтинга» (точное совпадение, не «не ниже»).
  function dynamicOptions(key) {
    if (key === 'currency') {
      const counts = new Map();
      for (const b of state.bonds) {
        const unit = b.faceUnit || '';
        counts.set(unit, (counts.get(unit) || 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([unit, count]) => ({
          value: unit, label: unit ? unitLabel(unit) : 'Без валюты', count,
        }));
    }
    if (key === 'couponType') {
      const counts = new Map();
      for (const b of state.bonds) {
        const k = b.couponType || 'other';
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      return COUPON_TYPE_ORDER
        .filter((k) => counts.has(k))
        .map((k) => ({ value: k, label: COUPON_TYPE_LABELS[k], count: counts.get(k) }));
    }
    if (key === 'rating') {
      const counts = new Map();
      let none = 0;
      for (const b of state.bonds) {
        const label = String(b.rating || '').toUpperCase();
        if (label) counts.set(label, (counts.get(label) || 0) + 1);
        else none += 1;
      }
      const options = [...counts.entries()]
        .map(([label, count]) => ({
          value: label, label, count, score: RATING_SCORES[label] ?? -1,
        }))
        .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
      if (none) options.push({ value: 'nr', label: 'Без рейтинга', count: none });
      return options;
    }
    return null;
  }

  // Счётчик попаданий для опции: подменяем одно измерение фильтра массивом
  // из этой опции и считаем (дёшево, список локальный). try/finally
  // обязателен: matchesFilter мог упасть — поле должно восстановиться.
  function countMatches(key, value) {
    const saved = state.filter[key];
    state.filter[key] = [value];
    try {
      return state.bonds.filter(matchesFilter).length;
    } finally {
      state.filter[key] = saved;
    }
  }

  function optionsFor(key) {
    return (FILTER_OPTIONS[key] || []).map((option) => ({
      ...option,
      count: option.value === 'all'
        ? state.bonds.length
        : countMatches(key, option.value),
    }));
  }

  // Одноразовая сборка ряда фильтров: кнопка + дропдаун на каждый.
  // Перестраивается при загрузке/обновлении данных (опции валют/купона и
  // счётчики зависят от рынка); клики вне меню закрывают их (bindHandlers).
  function renderFilters() {
    const box = byId('bonds-filters');
    if (!box) return;
    box.innerHTML = FILTERS.map((filter) => {
      const menu = filter.numeric ? numericMenuHtml(filter) : listMenuHtml(filter);
      return `<div class="bonds-filter" data-key="${esc(filter.key)}">`
        + `<button type="button" class="bonds-filter-btn" id="bonds-filter-btn-${esc(filter.key)}"`
        + ` onclick="window.bondsToggleFilter('${esc(filter.key)}')" title="${esc(filter.label)}">`
        + `<span class="bonds-filter-name">${esc(filter.label)}:</span> `
        + `<span class="bonds-filter-value" id="bonds-filter-value-${esc(filter.key)}">Все</span>`
        + '<span class="bonds-filter-caret" aria-hidden="true">▾</span></button>'
        + menu + '</div>';
    }).join('')
    + `<button type="button" class="bonds-filters-reset" id="bonds-filters-reset"`
    + ` onclick="window.bondsResetFilters()" title="Сбросить все фильтры и поиск">Сбросить</button>`;
    updateFilterLabels();
  }

  function listMenuHtml(filter) {
    const options = dynamicOptions(filter.key) || optionsFor(filter.key);
    const selected = state.filter[filter.key] || [];
    const items = options.map((option) => '<button type="button" class="bonds-menu-item'
      + (selected.includes(option.value) ? ' selected' : '') + '"'
      + ` data-value="${esc(option.value)}"`
      + ` onclick="window.bondsSetFilter('${esc(filter.key)}','${esc(option.value)}')">`
      + `<span>${esc(option.label)}</span>`
      + `<span class="bonds-menu-count">${num(option.count, 0)}</span></button>`).join('');
    return `<div class="bonds-menu" id="bonds-menu-${esc(filter.key)}">${items}</div>`;
  }

  function numericMenuHtml(filter) {
    const key = filter.key;
    const title = NUMERIC_TITLES[key] || filter.label;
    return `<div class="bonds-menu bonds-menu--num" id="bonds-menu-${esc(key)}">`
      + `<div class="bonds-menu-title">${esc(title)}</div>`
      + '<div class="bonds-menu-inputs">'
      + `<label class="bonds-menu-field">от <input type="text" inputmode="decimal" id="bonds-${esc(key)}-min" placeholder="0"></label>`
      + `<label class="bonds-menu-field">до <input type="text" inputmode="decimal" id="bonds-${esc(key)}-max" placeholder="100"></label>`
      + '</div>'
      + '<div class="bonds-menu-actions">'
      + `<button type="button" class="bonds-menu-apply" onclick="window.bondsApplyRange('${esc(key)}')">Применить</button>`
      + `<button type="button" class="bonds-menu-clear" onclick="window.bondsApplyRange('${esc(key)}', true)">Сброс</button>`
      + '</div></div>';
  }

  // Подпись значения опции на кнопке фильтра.
  function labelForOption(key, value) {
    if (key === 'currency') return unitLabel(value);
    if (key === 'rating') return value === 'nr' ? 'Без рейтинга' : value;
    if (key === 'couponType') return COUPON_TYPE_LABELS[value] || value;
    const option = (dynamicOptions(key) || FILTER_OPTIONS[key] || [])
      .find((o) => o.value === value);
    return option ? option.label : value;
  }

  // Подпись выбранного на кнопке фильтра: одно значение — текстом,
  // два — через запятую, больше — количеством.
  function filterValueLabel(key) {
    const f = state.filter;
    if (NUMERIC_FILTERS[key]) {
      const min = f[`${key}Min`];
      const max = f[`${key}Max`];
      if (min == null && max == null) return 'Все';
      // Суффикс на кнопке: « дн.» у дюрации, пусто у «Выплат в год»,
      // у остальных «%» (ключ не в NUMERIC_SUFFIX — суффикс по умолчанию).
      const suffix = key in NUMERIC_SUFFIX ? NUMERIC_SUFFIX[key] : '%';
      if (min != null && max != null) return `${trimNum(min)}–${trimNum(max)}${suffix}`;
      if (min != null) return `от ${trimNum(min)}${suffix}`;
      return `до ${trimNum(max)}${suffix}`;
    }
    const selected = f[key] || [];
    if (!selected.length) return 'Все';
    const labels = selected.map((value) => labelForOption(key, value));
    if (labels.length <= 2) return labels.join(', ');
    return `${labels.length} выбрано`;
  }

  function trimNum(n) {
    return String(n).replace('.', ',');
  }

  // Подписи на кнопках фильтров + состояние «Сбросить» (приглушена, когда
  // сбрасывать нечего; без пересборки меню).
  function updateFilterLabels() {
    for (const filter of FILTERS) {
      const label = byId(`bonds-filter-value-${filter.key}`);
      const btn = byId(`bonds-filter-btn-${filter.key}`);
      if (!label || !btn) continue;
      label.textContent = filterValueLabel(filter.key);
      btn.classList.toggle('active', label.textContent !== 'Все');
    }
    const reset = byId('bonds-filters-reset');
    if (reset) reset.classList.toggle('is-idle', !hasActiveFilters());
  }

  function closeAllMenus() {
    document.querySelectorAll('.bonds-menu.open').forEach((menu) => menu.classList.remove('open'));
    state.openMenu = null;
  }

  window.bondsToggleFilter = function (key) {
    const menu = byId(`bonds-menu-${key}`);
    if (!menu) return;
    const wasOpen = menu.classList.contains('open');
    closeAllMenus();
    if (!wasOpen) {
      menu.classList.add('open');
      state.openMenu = key;
      // В числовом меню сразу ставим фокус в «от» — можно печатать.
      const firstInput = typeof menu.querySelector === 'function'
        ? menu.querySelector('input') : null;
      if (firstInput && typeof firstInput.focus === 'function') firstInput.focus();
    }
  };

  // Переключение опции списочного фильтра (мультивыбор): клик по пункту
  // меню ставит/снимает галочку и НЕ закрывает меню — закрывают клик мимо,
  // Esc и повторный клик по кнопке. 'all' — сброс фильтра («Все»).
  window.bondsSetFilter = function (key, value) {
    if (!(key in state.filter) || !Array.isArray(state.filter[key])) return;
    const selected = state.filter[key];
    if (value === 'all') {
      selected.length = 0;
    } else {
      const i = selected.indexOf(value);
      if (i >= 0) selected.splice(i, 1); else selected.push(value);
    }
    state.page = 1; // фильтр сменился — с первой страницы
    renderMeta();
    renderMain();
    updateFilterLabels();
    syncMenuItems(key);
  };

  // Отметки «выбрано» на пунктах открытого меню (без пересборки разметки).
  function syncMenuItems(key) {
    const menu = byId(`bonds-menu-${key}`);
    if (!menu || typeof menu.querySelectorAll !== 'function') return;
    const selected = state.filter[key];
    menu.querySelectorAll('.bonds-menu-item').forEach((item) => {
      const value = item.dataset && item.dataset.value;
      if (value != null) item.classList.toggle('selected', selected.includes(value));
    });
  }

  // Применить/сбросить числовой диапазон (YTM, к оферте, тек. доходность,
  // цена, дюрация).
  window.bondsApplyRange = function (key, clear) {
    if (!NUMERIC_FILTERS[key]) return;
    state.page = 1;
    if (clear) {
      state.filter[`${key}Min`] = null;
      state.filter[`${key}Max`] = null;
      const min = byId(`bonds-${key}-min`);
      const max = byId(`bonds-${key}-max`);
      if (min) min.value = '';
      if (max) max.value = '';
    } else {
      state.filter[`${key}Min`] = parseNum(byId(`bonds-${key}-min`)?.value);
      state.filter[`${key}Max`] = parseNum(byId(`bonds-${key}-max`)?.value);
    }
    closeAllMenus();
    renderMeta();
    renderMain();
    updateFilterLabels();
  };

  // Переход по страницам таблицы (+ мягкий подскролл к таблице).
  window.bondsGoToPage = function (page) {
    state.page = Math.max(1, Math.floor(Number(page) || 1));
    renderMain();
    const wrap = byId('bonds-table-wrap');
    if (wrap && typeof wrap.scrollIntoView === 'function') {
      try { wrap.scrollIntoView({ block: 'nearest' }); } catch (e) { /* опции не поддержаны — просто страница переключилась */ }
    }
  };

  // Размер страницы (0 — все); меню под кнопкой «Строк: 30».
  window.bondsSetPageSize = function (size) {
    state.pageSize = Number(size) > 0 ? Number(size) : 0;
    state.page = 1;
    closeAllMenus();
    renderMain();
  };

  window.bondsResetFilters = function () {
    const reset = { search: '' };
    for (const key of Object.keys(LIST_MATCHERS)) reset[key] = [];
    for (const key of Object.keys(NUMERIC_FILTERS)) {
      reset[`${key}Min`] = null;
      reset[`${key}Max`] = null;
    }
    state.filter = reset;
    state.page = 1;
    const search = byId('bonds-search');
    if (search) search.value = '';
    closeAllMenus();
    renderMeta();
    renderMain();
    updateFilterLabels();
  };

  // --- Копирование названия (кнопка в ячейке «Облигация») -------------------

  // В буфер: Clipboard API (https/localhost) с откатом на execCommand —
  // терминал может открываться по http с IP, где API недоступен.
  async function copyTextToClipboard(text) {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      try {
        await nav.clipboard.writeText(text);
        return true;
      } catch (e) { /* отказ/неудача — пробуем fallback ниже */ }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  let copyTimer = null;
  // Клик по кнопке в строке: копируем короткое имя и гасим всплытие — строка
  // вокруг кликабельна (открывает карточку), копирование не должно её звать.
  // Всплытие гасит и закрытие дропдаунов «клик мимо», поэтому зовём его сами.
  window.bondsCopyName = async function (secid, event) {
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    closeAllMenus();
    const bond = state.bonds.find((b) => b.secid === secid);
    const name = (bond && (bond.shortname || bond.name)) || secid;
    const ok = await copyTextToClipboard(name);
    if (!ok) {
      window.showToast('Не удалось скопировать название — буфер обмена недоступен', 'error');
      return;
    }
    window.showToast(`Скопировано: ${name}`, 'success', 2000);
    // Кнопка на секунду показывает галочку — копирование произошло.
    const btn = event && event.target && typeof event.target.closest === 'function'
      ? event.target.closest('.bonds-copy-btn') : null;
    if (btn) {
      btn.classList.add('copied');
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => btn.classList.remove('copied'), 1200);
    }
  };

  // --- Переход из других разделов (портфель -> карточка облигации) ----------

  // Secid, который нужно открыть при следующем входе в раздел. Ставится
  // «openBondsForSecid» из портфеля (js/portfolio.js), снимается после
  // загрузки рынка: переход одноразовый, обычное открытие раздела из меню
  // навигации остаётся с сохранённым состоянием. Паттерн — pendingTicker
  // (js/reports.js).
  let pendingSecid = '';

  window.openBondsForSecid = function (secid) {
    const s = String(secid || '').trim().toUpperCase();
    if (!s) return;
    pendingSecid = s;
    if (typeof window.navigateTo === 'function') window.navigateTo('bonds');
    else window.loadBondsPage();
  };

  // Открыть карточку запрошенной бумаги (вызывается после того, как рынок
  // точно загружен — данные уже в state.bonds или не загрузились вовсе).
  function openPendingSecid() {
    const pending = pendingSecid;
    pendingSecid = '';
    if (!pending) return;
    const bond = state.bonds.find((b) => b.secid === pending)
      // Портфель хранит SECID, но подстрахуемся: совпадение по ISIN/имени.
      || state.bonds.find((b) => b.isin === pending
        || String(b.shortname || '').toUpperCase() === pending);
    if (bond) openBondDetail(bond.secid);
    else window.showToast(`Облигация ${pending} не найдена на рынке`, 'info');
  }

  // --- Карточка облигации ---------------------------------------------------

  async function openBondDetail(secid) {
    const bond = state.bonds.find((b) => b.secid === secid) || { secid };
    const seq = ++state.detailSeq;
    state.detail = { secid, loading: true, error: '', data: null };

    fillDetailHead(bond);
    renderDetailBody();
    const modal = byId('bond-detail-modal');
    if (modal && typeof window.openModal === 'function') window.openModal(modal);

    try {
      const resp = await window.fetchWithTimeout(`${API}/api/bonds/${encodeURIComponent(secid)}`);
      if (!resp.ok) throw new Error(`Сервер вернул ${resp.status}`);
      const data = await resp.json();
      // Открыли другую бумагу, пока грузилась эта, — ответ не рендерим.
      if (seq !== state.detailSeq) return;
      if (data.error) throw new Error(data.error);
      state.detail.data = data;
      state.detail.loading = false;
    } catch (e) {
      if (seq !== state.detailSeq) return;
      state.detail.loading = false;
      state.detail.error = `Не удалось загрузить купонный график: ${e && e.message ? e.message : e}`;
      window.showToast(state.detail.error, 'error');
    }
    renderDetailBody();
  }

  // Шапка карточки — сразу из строки таблицы, без сетевого запроса.
  function fillDetailHead(bond) {
    const name = byId('bond-detail-name');
    const badge = byId('bond-detail-badge');
    const sub = byId('bond-detail-sub');
    const dohod = byId('bond-detail-dohod');
    if (name) name.textContent = bond.shortname || bond.secid;
    if (badge) {
      badge.className = `bonds-badge bonds-badge--${esc(bond.type || 'other')}`;
      badge.textContent = bond.typeLabel || '';
      badge.title = bond.board || '';
      badge.hidden = !bond.typeLabel;
    }
    if (sub) {
      const bits = [];
      if (bond.name) bits.push(bond.name);
      if (bond.isin) bits.push(`ISIN ${bond.isin}`);
      bits.push(bond.secid);
      sub.textContent = bits.join(' · ');
    }
    // Ссылка на анализ бумаги на dohod.ru — только по ISIN (заглавными,
    // строчные отдают 404); без ISIN кнопка не показывается вовсе.
    if (dohod) {
      const isin = String(bond.isin || '').toUpperCase();
      if (isin) {
        dohod.href = `https://analytics.dohod.ru/bond/${encodeURIComponent(isin)}`;
        dohod.title = `Анализ облигации на dohod.ru (${isin})`;
        dohod.hidden = false;
      } else {
        dohod.removeAttribute('href');
        dohod.hidden = true;
      }
    }
    renderDetailSummary(bond);
  }

  function renderDetailSummary(bond) {
    const box = byId('bond-detail-summary');
    if (!box) return;
    const unit = unitLabel(bond.faceUnit);
    const items = [
      { label: 'Цена, % ном.', value: num(bond.price, 2) },
      { label: 'YTM, % год.', value: num(bond.ytm, 2) },
      { label: 'Рейтинг', value: bond.rating
        ? `${bond.rating}${bond.ratingAgency ? ' · ' + bond.ratingAgency : ''}` : '—' },
      { label: 'Купон, % год.', value: num(bond.couponPercent, 2) },
      { label: 'Купон', value: bond.couponValue != null ? `${num(bond.couponValue, 2)} ${unit}`.trim() : '—' },
      { label: 'НКД', value: bond.accruedInt != null ? `${num(bond.accruedInt, 2)} ${unit}`.trim() : '—' },
      { label: 'Номинал', value: bond.faceValue != null ? `${num(bond.faceValue, 0)} ${unit}`.trim() : '—' },
      { label: 'Период купона', value: bond.couponPeriod != null ? `${num(bond.couponPeriod, 0)} дн.` : '—' },
      { label: 'След. купон', value: formatRuDate(bond.nextCoupon) },
      { label: 'Погашение', value: formatRuDate(bond.maturityDate) },
      { label: 'Дюрация', value: bond.duration != null ? `${num(bond.duration, 0)} дн.` : '—' },
      { label: 'Оферта', value: formatRuDate(bond.offerDate) },
    ];
    box.innerHTML = items.map((item) => `
      <div class="bond-detail-item">
        <div class="bond-detail-item-label">${esc(item.label)}</div>
        <div class="bond-detail-item-value">${esc(item.value)}</div>
      </div>`).join('');
  }

  // Тело карточки под шапкой: загрузка/ошибка либо график + таблицы.
  function renderDetailBody() {
    const errorBox = byId('bond-detail-error');
    const chartWrap = byId('bond-detail-chart-wrap');
    const sections = byId('bond-detail-sections');
    if (!errorBox || !chartWrap || !sections) return;

    if (state.detail.loading) {
      errorBox.hidden = true;
      chartWrap.hidden = true;
      sections.innerHTML = emptyStateHtml('Загружаем купонный график…', 'Данные bondization MOEX ISS.');
      return;
    }
    if (state.detail.error) {
      errorBox.textContent = state.detail.error;
      errorBox.hidden = false;
      chartWrap.hidden = true;
      sections.innerHTML = '';
      return;
    }

    errorBox.hidden = true;
    const data = state.detail.data || {};
    const coupons = data.coupons || [];
    const amortizations = data.amortizations || [];
    const offers = data.offers || [];

    if (coupons.length) {
      chartWrap.hidden = false;
      renderCouponsChart(coupons);
    } else {
      chartWrap.hidden = true;
      destroyChart();
    }

    let html = '';
    if (coupons.length) {
      const unit = unitLabel(coupons[0] && coupons[0].faceUnit);
      html += sectionTableHtml('Купонный график', [
        { label: 'Дата', field: 'date' },
        { label: 'Ставка, % год.', numeric: true, field: 'valuePrc' },
        { label: `Сумма${unit ? ', ' + unit : ''}`, numeric: true, field: 'value' },
        { label: 'Номинал после', numeric: true, field: 'faceValue' },
      ], coupons);
    }
    if (amortizations.length) {
      const unit = unitLabel(amortizations[0] && amortizations[0].faceUnit);
      html += sectionTableHtml('Амортизация номинала', [
        { label: 'Дата', field: 'date' },
        { label: 'Доля номинала, %', numeric: true, field: 'valuePrc' },
        { label: `Сумма${unit ? ', ' + unit : ''}`, numeric: true, field: 'value' },
        { label: 'Номинал после', numeric: true, field: 'faceValue' },
      ], amortizations);
    }
    if (offers.length) {
      html += sectionTableHtml('Оферты', [
        { label: 'Дата', field: 'date' },
        { label: 'Тип', field: 'typeLabel' },
        { label: 'Цена, % ном.', numeric: true, field: 'price' },
      ], offers);
    }
    if (!html) {
      html = emptyStateHtml('Купонного графика нет',
        'MOEX не отдал ни купонов, ни оферт для этой бумаги.');
    }
    sections.innerHTML = html;
  }

  // Таблица секции карточки: rows — уже нормализованные строки бэкенда
  // ({date, value, valuePrc, ...}); прошедшие даты приглушаем.
  function sectionTableHtml(title, columns, rows) {
    const today = new Date().toISOString().slice(0, 10);
    const head = '<tr>' + columns.map((column) =>
      `<th class="${column.numeric ? 'num' : ''}">${esc(column.label)}</th>`).join('') + '</tr>';
    const body = rows.map((row) => {
      const cells = columns.map((column) => {
        let value = row[column.field];
        if (column.field === 'typeLabel') {
          value = OFFER_TYPES[row.type] || row.type || '—';
        } else if (column.numeric) {
          value = value != null ? num(value, 2) : '—';
        } else {
          value = formatRuDate(row.date);
        }
        return `<td class="${column.numeric ? 'num' : ''}">${esc(value)}</td>`;
      }).join('');
      const past = row.date < today ? ' is-past' : '';
      return `<tr class="bonds-row${past}">${cells}</tr>`;
    }).join('');
    return `<div class="bond-detail-section"><div class="bond-detail-section-title">${esc(title)}</div>`
      + '<div class="bonds-table-wrap"><table class="bonds-table bonds-table--detail">'
      + `<thead>${head}</thead><tbody>${body}</tbody></table></div></div>`;
  }

  // --- График выплат по годам (Chart.js, ленивая загрузка) ------------------

  let chartJsPromise = null;
  function ensureChartJs() {
    if (window.Chart) return Promise.resolve(true);
    if (chartJsPromise) return chartJsPromise;
    chartJsPromise = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = 'js/vendor/chart.umd.min.js';
      // Подвисший запрос не держит карточку «навсегда в ожидании».
      const timer = setTimeout(() => finish(false), 15000);
      const finish = (ok) => {
        clearTimeout(timer);
        chartJsPromise = null; // следующее открытие — новая попытка
        resolve(ok && !!window.Chart);
      };
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      document.head.appendChild(script);
    });
    return chartJsPromise;
  }

  function destroyChart() {
    if (state.chart) {
      state.chart.destroy();
      state.chart = null;
    }
  }

  // Бар-чарт «купоны по годам»: суммы выплат каждого года в валюте номинала.
  function renderCouponsChart(coupons) {
    destroyChart();
    ensureChartJs().then((ok) => {
      // Пока библиотека грузилась, карточку могли закрыть/сменить бумагу.
      if (!ok || !state.detail.data || !state.detail.data.coupons) return;
      const canvas = byId('bond-detail-chart');
      const wrap = byId('bond-detail-chart-wrap');
      if (!canvas || wrap.hidden) return;

      const byYear = new Map();
      for (const coupon of state.detail.data.coupons) {
        const year = String(coupon.date || '').slice(0, 4);
        if (!year) continue;
        byYear.set(year, (byYear.get(year) || 0) + (coupon.value || 0));
      }
      const years = [...byYear.keys()].sort();
      const values = years.map((year) => Math.round(byYear.get(year) * 100) / 100);
      const unit = unitLabel(state.detail.data.coupons[0] && state.detail.data.coupons[0].faceUnit);

      const styles = getComputedStyle(document.documentElement);
      const accent = styles.getPropertyValue('--accent').trim() || '#2962ff';
      const tickColor = styles.getPropertyValue('--muted-2').trim() || '#86879b';
      const gridColor = styles.getPropertyValue('--border').trim() || 'rgba(255,255,255,0.06)';

      state.chart = new window.Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: {
          labels: years,
          datasets: [{
            label: `Купоны за год${unit ? ', ' + unit : ''}`,
            data: values,
            backgroundColor: accent,
            borderRadius: 3,
            maxBarThickness: 42,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (ctx) => `${num(ctx.parsed.y, 0)}${unit ? ' ' + unit : ''}`,
              },
            },
          },
          scales: {
            x: { grid: { display: false }, ticks: { color: tickColor, maxRotation: 0 } },
            y: { grid: { color: gridColor }, ticks: { color: tickColor } },
          },
        },
      });
    });
  }

  // --- Обработчики ----------------------------------------------------------

  function setSort(key) {
    const column = COLUMNS.find((c) => c.key === key);
    if (!column) return;
    if (state.sort.key === key) {
      state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
    } else {
      state.sort = { key, dir: column.defaultDir };
    }
    state.page = 1; // новая сортировка — с первой страницы
    renderMeta();
    renderMain();
  }

  function bindHandlers() {
    if (state.bound) return;
    state.bound = true;

    // Клик мимо открытого дропдауна закрывает его (клики по кнопке фильтра
    // и пунктам меню живут внутри .bonds-filter — их пропускаем).
    document.addEventListener('click', (event) => {
      if (!state.openMenu) return;
      const target = event.target;
      if (target && typeof target.closest === 'function' && target.closest('.bonds-filter')) return;
      closeAllMenus();
    });
    // Esc закрывает дропдаун (модалку карточки закрывает ui.js).
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.openMenu) closeAllMenus();
    });

    const search = byId('bonds-search');
    if (search) {
      search.addEventListener('input', () => {
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => {
          state.filter.search = search.value;
          state.page = 1;
          renderAll();
        }, SEARCH_DEBOUNCE_MS);
      });
    }

    const refresh = byId('bonds-refresh');
    if (refresh) {
      refresh.addEventListener('click', () => fetchBonds(true));
    }

    const modal = byId('bond-detail-modal');
    if (modal) {
      const close = byId('bond-detail-close');
      if (close) close.addEventListener('click', () => window.closeModal(modal));
      // Закрытие любым способом (Esc, фон, кнопка) — гасим график, чистим
      // содержимое карточки (строки таблиц купонов не должны попадать в
      // выборки .bonds-row по документу) и сбрасываем ожидание, чтобы
      // поздний ответ не отрисовать в переоткрытой карточке.
      modal.addEventListener('close', () => {
        state.detailSeq++;
        state.detail = { secid: '', loading: false, error: '', data: null };
        destroyChart();
        const summary = byId('bond-detail-summary');
        const sections = byId('bond-detail-sections');
        const dohod = byId('bond-detail-dohod');
        if (summary) summary.innerHTML = '';
        if (sections) sections.innerHTML = '';
        // Внешнюю ссылку тоже гасим: переоткрытая карточка должна
        // заполнить её заново из своей строки (fillDetailHead).
        if (dohod) {
          dohod.removeAttribute('href');
          dohod.hidden = true;
        }
      });
    }
  }

  // --- Точка входа раздела --------------------------------------------------

  window.loadBondsPage = function () {
    bindHandlers();
    if (!state.bonds.length && !state.loading) {
      fetchBonds(false);  // pendingSecid откроется после загрузки (fetchBonds)
    } else if (isStale() && !state.loading) {
      // Тихое обновление: таблица остаётся на экране, метка «данные на …»
      // перепишется по ответу.
      fetchBonds(false);
    } else {
      renderAll();
      // Рынок уже в памяти — карточку запрошенной бумаги открываем сразу.
      // Пока загрузка в полёте, pending снимет её finally (по свежим данным).
      if (!state.loading) openPendingSecid();
    }
  };

  // Сортировка из разметки заголовков (inline onclick — как navigateTo).
  window.bondsSort = setSort;
  // Открытие карточки из разметки строк.
  window.openBondDetail = openBondDetail;

  // Инициализация при входе в раздел (хук вместо monkey-patch navigateTo).
  if (typeof window.onNavigateTo === 'function') {
    window.onNavigateTo('bonds', function () {
      window.loadBondsPage();
    });
  }
})();
