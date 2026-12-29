// === ОТЧЁТНОСТЬ — ФИНАНСОВЫЕ ПОКАЗАТЕЛИ КОМПАНИЙ ИЗ WATCHLIST ===
//
// В шапке раздела — выбор компании (дропдаун) и кнопка загрузки файла.
// Таблица в духе smart-lab: строка «Период» с колонками-периодами
// (в фильтре — только кварталы и годы), строка «Фин. отчетность»
// с кнопкой «Файл» у каждого периода и плоские строки-показатели.
// Набор строк зависит от сектора компании (банки — свой шаблон из
// бэкенда, см. report_metrics_service.py: metrics_catalog(sector)).
//
// Периоды идут слева направо — от старых к новым, последний период
// справа. По умолчанию видно окно из последних периодов (6 кварталов,
// 5 лет); стрелки в тулбаре сдвигают окно на один период: назад
// раскрывает более старый, пряча самый свежий, вперёд возвращает.
//
// Колонка появляется после загрузки PDF/ZIP/7z по выбранной компании:
// бэкенд (services/reports_service.py + report_metrics_service.py)
// распознаёт ОПиУ/ДДС/баланс, приводит статьи к единому набору
// показателей и сохраняет периоды в report_documents.columns_json.
// Ниже таблицы — документы компании и исходные распознанные таблицы.
//
// API:
//   GET    /api/reports/companies            -> бумаги watchlist + счётчики
//   GET    /api/reports/company?ticker=...   -> колонки периодов и документы
//   POST   /api/reports/upload (file,ticker) -> разбор и добавление колонок
//   GET    /api/reports/{id}                 -> исходные таблицы одного файла
//   DELETE /api/reports/{id}                 -> удалить загрузку
//   POST   /api/reports/rebuild-columns      -> пересобрать колонки периодов
//          из сохранённых таблиц (тело {ticker}; пустой тикер — все бумаги)
//
// Бумаги США ('US:TICKER') — готовая отчётность Yahoo Finance (ОПиУ,
// баланс, ДДС; год и квартал), GET /api/us-financials/{TICKER} -> бэкенд
// us_financials_service. Для них PDF-загрузка недоступна: таблица —
// строки-показатели Yahoo + табы вида отчётности (ОПиУ/Баланс/ДДС),
// фильтры «Кварталы»/«Годы» общие с MOEX.
//
// Клик по строке показателя (и в MOEX-таблице, и в USA) разворачивает
// диаграмму значений — инлайн-SVG barChartSvg; состояние: state.usChartKey
// (USA) и state.chartMetricKey (MOEX).
//
// Рендер в духе остального vanilla-JS проекта (ср. js/futoi.js): без
// фреймворков, разметка собирается строками, все тексты экранируются.

(function () {
  'use strict';

  const API = (typeof window !== 'undefined' && window.API_BASE) || '';
  const STORAGE_COMPANY = 'reports_selected_company';
  const MAX_FILE_SIZE = 30 * 1024 * 1024;

  const KIND_LABELS = {
    quarter: 'квартал',
    half: 'полугодие',
    nine: '9 месяцев',
    year: 'год',
    date: 'дата',
  };

  // Фильтры — только кварталы и годы. Полугодия и 9 месяцев в данных
  // колонок остаются, но отдельного фильтра под них нет: они видны в
  // «Кварталах» позициями кварталов года (бэкенд строит из полугодия
  // 2-й квартал года, из 9 месяцев — 3-й, из года — 4-й, см.
  // _derive_cumulative_quarters на бэкенде).
  const FILTERS = [
    { key: 'quarter', label: 'Кварталы' },
    { key: 'year', label: 'Годы' },
  ];
  const DEFAULT_FILTER = 'quarter';
  // Фильтр по умолчанию — кварталы, при их отсутствии годы. Полугодия и
  // 9 месяцев без значений накопленный квартал не дают, но такие пустые
  // колонки до таблицы не доезжают — «кварталы иначе годы» покрывает всё.
  function defaultFilterFor(columns) {
    const kinds = new Set((Array.isArray(columns) ? columns : [])
      .map((column) => column.kind));
    return kinds.has('quarter') ? 'quarter' : 'year';
  }
  // Размер окна периодов по умолчанию (см. WINDOW_SIZES / windowRange).
  const WINDOW_SIZES = { quarter: 6, year: 5 };
  // Шаг стрелок окна с согласованием числительного («На один год назад»);
  // нет в справочнике — «один период».
  const WINDOW_STEP_LABELS = { quarter: 'один квартал', year: 'один год' };
  // Виды отчётности USA-бумаг (Yahoo Finance): ключи совпадают с полями
  // payload annual/quarterly (см. us_financials_service) и state.usStatement.
  const US_STATEMENTS = [
    { key: 'income', label: 'ОПиУ', title: 'Отчёт о прибылях и убытках' },
    { key: 'balance', label: 'Баланс', title: 'Балансовый лист' },
    { key: 'cashflow', label: 'ДДС', title: 'Отчёт о движении денежных средств' },
  ];
  // Символы валюты отчётности для заголовков (неизвестный код — как есть).
  const US_CURRENCY_SYMBOLS = { USD: '$', EUR: '€', GBP: '£' };

  const state = {
    companies: [],
    companiesError: '',
    loadingCompanies: false,
    selected: '',
    detailSeq: 0,
    detail: null,
    loadingDetail: false,
    companyError: '',
    filter: DEFAULT_FILTER,
    view: 'values',       // values | change
    // Сдвиг окна периодов от самого свежего края (0 — «последние N»),
    // отдельно для кварталов и годов; сбрасывается при смене компании.
    windowOffset: { quarter: 0, year: 0 },
    // Вид отчётности USA-бумаги (Yahoo): income | balance | cashflow.
    usStatement: 'income',
    // Раскрытая диаграмма USA-строки (ключ показателя, '' — свёрнуто).
    usChartKey: '',
    // Раскрытая диаграмма строки MOEX-таблицы (ключ показателя).
    chartMetricKey: '',
    uploading: false,
    // Прогресс пачки загрузок {done, total} — подпись кнопки «Распознаём 2/4…».
    uploadProgress: null,
    // Отмеченные для удаления документы (id). Сбрасывается при смене
    // компании; при перерисовке списка остаются только существующие id.
    selectedDocs: [],
    openDoc: null,        // {id, loading, data, activeTable}
    bound: false,
    // Текущая капитализация выбранной бумаги (ISSUECAPITALIZATION из
    // /api/prices): {cap: number|null, updated: 'ЧЧ:ММ:СС'}. Обновляется
    // на каждом real-time-тике (см. таймер в bindHandlers).
    market: { cap: null, updated: '' },
  };

  // --- Вспомогательное ------------------------------------------------------

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDate(iso) {
    if (!iso) return '';
    // Бэкенд отдаёт UTC с суффиксом Z — показываем в местном времени.
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return date.toLocaleString('ru-RU', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
      });
    } catch (e) {
      return date.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  async function requestJson(url, options = {}, timeoutMs = 20000) {
    // fetchWithTimeout из js/api.js: зависший запрос обрывается по таймеру,
    // иначе раздел «крутит индикатор» бесконечно.
    const response = await window.fetchWithTimeout(url, options, timeoutMs);
    let payload = null;
    try {
      payload = await response.json();
    } catch (e) {
      payload = null;
    }
    if (!response.ok) {
      const detail = payload && payload.detail ? payload.detail : `HTTP ${response.status}`;
      throw new Error(detail);
    }
    return payload;
  }

  function savedCompany() {
    try {
      return sessionStorage.getItem(STORAGE_COMPANY) || '';
    } catch (e) {
      return '';
    }
  }

  function rememberCompany(ticker) {
    try {
      if (ticker) sessionStorage.setItem(STORAGE_COMPANY, ticker);
      else sessionStorage.removeItem(STORAGE_COMPANY);
    } catch (e) { /* приватный режим — не критично */ }
  }

  function bareTicker(ticker) {
    return ticker && ticker.indexOf(':') >= 0 ? ticker.split(':')[1] : (ticker || '');
  }

  function companyName(ticker) {
    const found = state.companies.find((item) => item.ticker === ticker);
    return found ? found.code : bareTicker(ticker);
  }

  function currentCompany() {
    return state.companies.find((item) => item.ticker === state.selected) || null;
  }

  // --- Форматирование чисел -------------------------------------------------

  function formatNumber(value, digits) {
    if (value == null || !Number.isFinite(value)) return '';
    try {
      return new Intl.NumberFormat('ru-RU', {
        minimumFractionDigits: 0,
        maximumFractionDigits: digits,
      }).format(value);
    } catch (e) {
      return String(Math.round(value * 100) / 100);
    }
  }

  function formatCell(value, unit, cellUnit) {
    if (value == null || !Number.isFinite(value)) return '—';
    if (unit === 'pct') return formatNumber(value, 1) + '%';
    if (unit === 'x') return formatNumber(value, 2) + '×';
    if (unit === 'share') return formatNumber(value, 2) + ' ₽';
    if (cellUnit === 'raw') {
      return formatNumber(value, Math.abs(value) >= 1000 ? 0 : 2);
    }
    const digits = Math.abs(value) >= 100 ? 1 : 2;
    return formatNumber(value, digits);
  }

  function formatChange(value) {
    if (value == null || !Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : '';
    return sign + formatNumber(value, 1) + '%';
  }

  function metricUnit(metric, columns) {
    if (metric.unit === 'share') return '₽/акция';
    if (metric.unit === 'pct') return '%';
    if (metric.unit === 'x') return '×';
    // Натуральные показатели (мощность, выработка, персонал…): единицы
    // входят в подпись строки («Установл. мощность, ГВт»).
    if (metric.unit === 'count') return '';
    for (let i = 0; i < columns.length; i += 1) {
      const cell = cellForMetric(metric.key, columns[i]);
      if (cell) return cell.u === 'bn' ? 'млрд ₽' : 'как в отчёте';
    }
    return '';
  }

  function changeFor(metricKey, columnIndex, columns) {
    const current = columns[columnIndex];
    const currentCell = current && current.values ? current.values[metricKey] : null;
    if (!currentCell || currentCell.v == null || !Number.isFinite(currentCell.v)) return null;
    // Предыдущий период того же типа: для кварталов — прошлый квартал,
    // для годов — прошлый год. Колонки отсортированы от старых к новым,
    // поэтому предыдущий ищется влево от текущей колонки. У кварталов с
    // потоком нестандартной длины (months — длина потока в месяцах,
    // бэкенд: полугодие в позиции 2 квартала) сравнение только с колонкой
    // той же длины: 6 месяцев 2026 года нельзя сравнивать с годом 2025.
    let previous = null;
    for (let i = columnIndex - 1; i >= 0; i -= 1) {
      if (columns[i].kind !== current.kind) continue;
      if ((columns[i].months || 0) !== (current.months || 0)) continue;
      previous = columns[i].values ? columns[i].values[metricKey] : null;
      break;
    }
    if (!previous || previous.v == null || !Number.isFinite(previous.v) || previous.v === 0) {
      return null;
    }
    return (currentCell.v - previous.v) / Math.abs(previous.v) * 100;
  }

  // --- Мультипликаторы по текущей капитализации -----------------------------
  // Капитализация приходит из /api/prices (ISSUECAPITALIZATION, рубли).
  // Потоки за период приводятся к году, как на smart-lab: квартал ×4,
  // полугодие ×2, 9 месяцев ×4/3. Мультипликатор считается только из статей
  // в млрд ₽ (u === 'bn'): «как в отчёте» без распознанных единиц к рублям
  // не приводится — выдумывать масштаб нельзя. Значение строки из самого
  // отчёта приоритетнее (см. cellForMetric).
  const ANNUAL_FACTORS = { quarter: 4, half: 2, nine: 4 / 3 };

  function marketCell(metricKey, column, cap) {
    if (!cap || !Number.isFinite(cap) || cap <= 0 || !column) return null;
    const capBn = cap / 1e9;
    const values = column.values || {};
    // Кварталы с потоком нестандартной длины (бэкенд задает months —
    // сколько месяцев потока в колонке, см. _derive_cumulative_quarters):
    // полугодие в колонке 2 квартала приводится к году ×2, а не
    // квартальным ×4.
    const factor = column.months
      ? 12 / column.months
      : (ANNUAL_FACTORS[column.kind] || 1);
    // Статья в млрд ₽, иначе для рыночного расчёта непригодна.
    const pick = (key) => {
      const cell = values[key];
      return cell && cell.u === 'bn' && cell.v != null && Number.isFinite(cell.v) ? cell : null;
    };
    if (metricKey === 'pe') {
      // Прибыль акционерам банка → общая чистая прибыль за период.
      const profit = pick('net_profit_shareholders') || pick('net_profit_total') || pick('net_profit');
      if (profit && profit.v !== 0) return { v: capBn / (profit.v * factor), u: 'x' };
      return null;
    }
    if (metricKey === 'pb') {
      const equity = pick('equity');
      if (equity && equity.v !== 0) return { v: capBn / equity.v, u: 'x' };
      return null;
    }
    if (metricKey === 'ev') {
      // EV = текущая капитализация + чистый долг колонки; без чистого
      // долга EV ≈ капитализация. Тот же принцип, что у EV/EBITDA ниже.
      const netDebt = pick('net_debt');
      return { v: capBn + (netDebt ? netDebt.v : 0), u: 'bn' };
    }
    if (metricKey === 'ev_ebitda') {
      const ebitda = pick('ebitda');
      if (!ebitda || ebitda.v === 0) return null;
      // Чистый долг может отсутствовать — тогда EV ≈ капитализация.
      // Отрицательный чистый долг (чистая денежная позиция) уменьшает EV.
      const netDebt = pick('net_debt');
      const ev = capBn + (netDebt ? netDebt.v : 0);
      return { v: ev / ebitda.v, u: 'x' };
    }
    if (metricKey === 'ps') {
      const revenue = pick('revenue');
      if (revenue && revenue.v !== 0) return { v: capBn / (revenue.v * factor), u: 'x' };
      return null;
    }
    // Энергетика: P/FCF и доходность FCF — как P/S, но от годового FCF.
    if (metricKey === 'p_fcf') {
      const fcf = pick('fcf');
      if (fcf && fcf.v !== 0) return { v: capBn / (fcf.v * factor), u: 'x' };
      return null;
    }
    if (metricKey === 'fcf_yield') {
      const fcf = pick('fcf');
      if (fcf && fcf.v !== 0) return { v: (fcf.v * factor) / capBn * 100, u: 'pct' };
      return null;
    }
    return null;
  }

  // Значение ячейки: как в отчёте, иначе — по текущей капитализации.
  // «Капитализация» — текущее значение с Мосбиржи, показывается в КАЖДОЙ
  // колонке (историческую из цен не восстановить); значение из самого
  // отчёта, если строка там была, приоритетнее.
  function cellForMetric(metricKey, column) {
    const stored = column && column.values ? column.values[metricKey] : null;
    if (stored && stored.v != null) return stored;
    if (metricKey === 'market_cap') {
      const cap = state.market.cap;
      return cap && Number.isFinite(cap) && cap > 0
        ? { v: cap / 1e9, u: 'bn' }
        : null;
    }
    return marketCell(metricKey, column, state.market.cap);
  }

  // --- Данные ---------------------------------------------------------------

  async function loadCompanies() {
    if (state.loadingCompanies) return;
    state.loadingCompanies = true;
    state.companiesError = '';
    renderCompanySelect();
    try {
      const data = await requestJson(`${API}/api/reports/companies`, {}, 15000);
      state.companies = (data && data.companies) || [];
    } catch (err) {
      state.companies = [];
      state.companiesError = err.message;
    } finally {
      state.loadingCompanies = false;
      renderCompanySelect();
    }
  }

  async function loadCompany(ticker) {
    if (!ticker) {
      state.detail = null;
      state.companyError = '';
      renderMain();
      return;
    }
    // Быстрые клики по списку: ответ устаревшего запроса не должен
    // перетереть показатели уже выбранной бумаги.
    const sequence = (state.detailSeq || 0) + 1;
    state.detailSeq = sequence;
    state.loadingDetail = true;
    state.companyError = '';
    state.filter = DEFAULT_FILTER;
    state.windowOffset = { quarter: 0, year: 0 };
    state.view = 'values';
    state.usStatement = 'income';
    state.usChartKey = '';
    state.chartMetricKey = '';
    state.openDoc = null;
    state.selectedDocs = [];
    state.detail = null;
    // Капитализация прошлой бумаги не должна подсвечивать мультипликаторы
    // новой, пока не пришёл её собственный ответ /api/prices.
    state.market = { cap: null, updated: '' };
    renderMain();
    try {
      // Бумаги США — готовая отчётность Yahoo вместо загруженных PDF:
      // тот же state.detail, другой эндпоинт и другой рендер (renderMain).
      const isUs = ticker.startsWith('US:');
      const data = isUs
        ? await requestJson(
            `${API}/api/us-financials/${encodeURIComponent(bareTicker(ticker))}`, {}, 25000,
          )
        : await requestJson(
            `${API}/api/reports/company?ticker=${encodeURIComponent(ticker)}`, {}, 20000,
          );
      if (sequence !== state.detailSeq) return;
      if (isUs) {
        // Периоды Yahoo приводятся к порядку таблицы: старые слева,
        // последний период справа.
        state.detail = Object.assign({ kind: 'us' }, normalizeUsPeriods(data));
        // Кварталы — фильтр по умолчанию; если Yahoo по бумаге отдаёт
        // только годовые периоды, показываем годы, а не пустую таблицу.
        const quarterly = data.quarterly || {};
        state.filter = US_STATEMENTS.some((item) => {
          const part = quarterly[item.key];
          return part && Array.isArray(part.periods) && part.periods.length;
        }) ? 'quarter' : 'year';
      } else {
        // Колонки бэкенда приходят от новых к старым — приводим к порядку
        // таблицы: старые слева, последний период справа.
        data.columns = normalizeColumnOrder(Array.isArray(data.columns) ? data.columns : []);
        state.detail = data;
        // Фильтр по умолчанию — самый мелкий доступный тип периода:
        // у бумаги только полугодовая отчётность (ЛУКОЙЛ) — полугодия,
        // только годовая — годы, а не пустая таблица.
        const columns = Array.isArray(data.columns) ? data.columns : [];
        state.filter = defaultFilterFor(columns);
        loadMarketCap();
      }
    } catch (err) {
      if (sequence !== state.detailSeq) return;
      state.companyError = err.message;
      state.detail = null;
    } finally {
      if (sequence === state.detailSeq) {
        state.loadingDetail = false;
        renderMain();
      }
    }
  }

  // Текущая капитализация выбранной бумаги: /api/prices возвращает
  // ISSUECAPITALIZATION (рубли) и ISSUECAPITALIZATION_UPDATETIME.
  // Вызывается только при выборе бумаги (loadCompany) и при обновлении
  // раздела (refreshAll — кнопка «Обновить» или повторный вход), без
  // фонового опроса по таймеру.
  async function loadMarketCap() {
    const ticker = state.selected;
    if (!ticker || ticker === '__orphans__') return;
    try {
      const data = await requestJson(
        `${API}/api/prices/${encodeURIComponent(ticker)}`, {}, 15000,
      );
      // Бумагу успели сменить — ответ устарел, не трогаем состояние.
      if (state.selected !== ticker) return;
      const rawCap = data && data.ISSUECAPITALIZATION;
      const cap = rawCap != null && Number.isFinite(Number(rawCap)) && Number(rawCap) > 0
        ? Number(rawCap) : null;
      const updated = (data && data.ISSUECAPITALIZATION_UPDATETIME) || '';
      const same = cap === state.market.cap && updated === state.market.updated;
      const sameBn = cap != null && state.market.cap != null
        && Math.round(cap / 1e8) === Math.round(state.market.cap / 1e8);
      if (same) return;
      state.market = { cap, updated };
      // Перерисовка нужна только когда значение реально сдвинулось
      // (с точностью 0,1 млрд ₽ — чтобы не мигать таблицей на каждом тике).
      if (sameBn) return;
      renderMain();
    } catch (e) {
      // Сеть/таймаут — оставляем последнее известное значение.
    }
  }

  async function selectCompany(ticker) {
    if (!ticker) return;
    state.selected = ticker;
    rememberCompany(ticker);
    renderCompanySelect();
    updateAddButton();
    await loadCompany(ticker);
  }

  async function refreshAll() {
    await loadCompanies();
    const exists = state.selected
      && state.companies.some((item) => item.ticker === state.selected);
    if (exists) {
      await loadCompany(state.selected);
      return;
    }
    const fallback = state.companies.find((item) => item.in_watchlist)
      || state.companies[0];
    if (fallback) {
      await selectCompany(fallback.ticker);
    } else {
      state.selected = '';
      state.detail = null;
      rememberCompany(null);
      updateAddButton();
      renderCompanySelect();
      renderMain();
    }
  }

  // --- Рендер списка бумаг (дропдаун) ---------------------------------------

  function companyOptionLabel(company) {
    if (company.ticker === '__orphans__') {
      return 'Без компании';
    }
    const parts = [company.code || company.ticker];
    // USA-бумаги помечаем биржей-источником: 'AAPL · US' рядом с 'SBER'.
    if (company.exchange === 'US') parts.push('US');
    if (!company.in_watchlist) parts.push('вне watchlist');
    return parts.join(' · ');
  }

  function renderCompanySelect() {
    const select = byId('reports-company-select');
    if (!select) return;
    const previous = select.value;

    if (state.loadingCompanies && !state.companies.length) {
      select.innerHTML = '<option value="">Загрузка бумаг…</option>';
      select.disabled = true;
      return;
    }
    select.disabled = false;
    if (state.companiesError) {
      select.innerHTML = `<option value="">Не удалось загрузить бумаги</option>`;
      return;
    }
    if (!state.companies.length) {
      select.innerHTML = '<option value="">В watchlist нет бумаг</option>';
      return;
    }

    const options = ['<option value="">Выбор компании</option>']
      .concat(state.companies.map((company) => `
        <option value="${escapeHtml(company.ticker)}"${company.ticker === state.selected ? ' selected' : ''}>
          ${escapeHtml(companyOptionLabel(company))}
        </option>`))
      .join('');
    select.innerHTML = options;
    // Восстанавливаем выбор, если перерисовка случилась без смены компании.
    if (previous && state.companies.some((item) => item.ticker === previous)) {
      select.value = state.selected || previous;
    }
  }

  // --- Таблица показателей --------------------------------------------------

  // --- Порядок периодов и окно отображения ----------------------------------
  //
  // Бэкенд (/api/reports/company) и Yahoo отдают периоды от новых к старым;
  // таблица показывает их слева направо — от старых к новым, последний
  // период справа. Порядок нормализуется один раз при загрузке компании,
  // дальше весь рендер работает с массивом «старые → новые».

  function normalizeColumnOrder(columns) {
    // sort = YYYYMMDD конца периода (report_metrics_service). Устойчивая
    // сортировка сохраняет порядок колонок без sort (тестовые фикстуры).
    return columns.slice().sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0));
  }

  // Периоды Yahoo идут от новых к старым, значения строк выровнены по
  // periods — разворачиваем и то и другое синхронно.
  function normalizeUsPeriods(data) {
    ['annual', 'quarterly'].forEach((scale) => {
      const part = data[scale];
      if (!part) return;
      US_STATEMENTS.forEach((statement) => {
        const section = part[statement.key];
        if (!section || !Array.isArray(section.periods)) return;
        section.periods = section.periods.slice().reverse();
        (section.rows || []).forEach((row) => {
          if (Array.isArray(row.values)) row.values = row.values.slice().reverse();
        });
      });
    });
    return data;
  }

  // Видимое окно периодов [start, end): offset — сдвиг от самого свежего
  // края (0 = «последние N»). Периодов меньше размера окна — видно всё.
  function windowRange(total, kind) {
    const size = WINDOW_SIZES[kind] || total;
    const offset = Math.min(state.windowOffset[kind] || 0, Math.max(0, total - size));
    const end = total - offset;
    return { start: Math.max(0, end - size), end };
  }

  // Доступность стрелок: «вперёд» неактивна, когда новее видимых периодов
  // нет (окно прижато к свежему краю), «назад» — когда старее видимых нет
  // (в том числе когда всё и так видно).
  function windowNavState(total, kind) {
    const size = WINDOW_SIZES[kind] || total;
    const offset = Math.min(state.windowOffset[kind] || 0, Math.max(0, total - size));
    return {
      backDisabled: offset >= total - size,
      forwardDisabled: offset <= 0,
    };
  }

  // Колонки текущего фильтра в границах видимого окна — то, что рендерит
  // таблицу показателей (вместе со строкой «Фин. отчетность»).
  function windowedColumns() {
    const columns = filteredColumns();
    const { start, end } = windowRange(columns.length, state.filter);
    return columns.slice(start, end);
  }

  // Пара стрелок окна периодов: назад (вглубь истории) и вперёд (к свежим).
  // Шаг — один период активного фильтра: квартал или год.
  function windowNavHtml(kind, total) {
    const { backDisabled, forwardDisabled } = windowNavState(total, kind);
    const step = WINDOW_STEP_LABELS[kind] || 'один период';
    const arrow = (dir, disabled, path, label) => `
      <button class="reports-filter" type="button" data-window-nav="${dir}"${disabled ? ' disabled' : ''}
              title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>
      </button>`;
    return `
      ${arrow('back', backDisabled, 'm15 18-6-6 6-6', `На ${step} назад`)}
      ${arrow('forward', forwardDisabled, 'm9 18 6-6-6-6', `На ${step} вперед`)}`;
  }

  function filteredColumns() {
    const columns = (state.detail && state.detail.columns) || [];
    return columns.filter((column) => column.kind === state.filter);
  }

  function hasAnyValue(metric, columns, changeMode) {
    for (let i = 0; i < columns.length; i += 1) {
      if (changeMode) {
        if (changeFor(metric.key, i, columns) != null) return true;
      } else {
        const cell = cellForMetric(metric.key, columns[i]);
        if (cell && cell.v != null) return true;
      }
    }
    return false;
  }

  // В таблице показателей строки кликом разворачивают диаграмму, но
  // тем же кликом выделяют текст для копирования: перерисовка таблицы
  // по клику сбрасывает браузерное выделение. Клик с активным выделением
  // (drag по ячейкам, двойной клик по слову) — это выделение, а не
  // команда «показать диаграмму»: диаграмма не переключается, таблица
  // не перерисовывается.
  function hasActiveSelection() {
    const selection = window.getSelection();
    return Boolean(selection && String(selection).length);
  }

  function canChangeView(columns) {
    // «Изм. %» имеет смысл, только если есть хотя бы два периода
    // одного типа (квартал к кварталу, год к году).
    for (let i = 0; i < columns.length; i += 1) {
      for (let j = i + 1; j < columns.length; j += 1) {
        if (columns[i].kind === columns[j].kind) return true;
      }
    }
    return false;
  }

  function metricRowsHtml(metrics, columns, changeMode) {
    const rows = [];
    metrics.forEach((metric) => {
      const visible = metric.core || hasAnyValue(metric, columns, changeMode);
      if (!visible) return;
      const unit = changeMode ? '%' : metricUnit(metric, columns);
      const hint = metric.hint
        ? `<span class="reports-fin-hint" title="${escapeHtml(metric.hint)}">ⓘ</span>`
        : '';
      // Значения строки для диаграммы собираются тем же проходом, что и
      // ячейки: в режиме «Изм. %» это изменения к прошлому периоду, иначе —
      // сами значения показателя.
      const points = [];
      const cells = columns.map((column, index) => {
        if (changeMode) {
          const value = changeFor(metric.key, index, columns);
          points.push({ label: column.label || '', v: value, text: formatChange(value) });
          const cls = value == null ? ' empty' : (value < 0 ? ' neg' : '');
          return `<td><span class="reports-fin-value${cls}">${formatChange(value)}</span></td>`;
        }
        const cell = cellForMetric(metric.key, column);
        if (!cell || cell.v == null) {
          points.push({ label: column.label || '', v: null, text: '—' });
          return '<td><span class="reports-fin-value empty">—</span></td>';
        }
        points.push({
          label: column.label || '',
          v: cell.v,
          text: formatCell(cell.v, metric.unit, cell.u),
        });
        const cls = cell.v < 0 ? ' neg' : '';
        return `<td><span class="reports-fin-value${cls}">${formatCell(cell.v, metric.unit, cell.u)}</span></td>`;
      }).join('');
      // Клик по строке разворачивает диаграмму значений — как в USA-таблице
      // (общие классы reports-chart-*, обработчик tr[data-chart-row]).
      const active = state.chartMetricKey === metric.key;
      const chartRow = active
        ? `<tr class="reports-chart-row">
             <td colspan="${columns.length + 1}">
               <div class="reports-chart">${barChartSvg(points, metric.label)}</div>
             </td>
           </tr>`
        : '';
      rows.push(`
        <tr class="reports-fin-row${metric.core ? ' reports-fin-key' : ''}${active ? ' reports-chart-row-active' : ''}"
            data-chart-row="${escapeHtml(metric.key)}"
            title="Нажмите, чтобы ${active ? 'скрыть' : 'показать'} диаграмму">
          <td><span class="reports-chart-caret" aria-hidden="true">${active ? '▾' : '▸'}</span><span class="reports-fin-metric-label">${escapeHtml(metric.label)}</span>${
            unit ? `<span class="reports-fin-unit">${escapeHtml(unit)}</span>` : ''
          }${hint}</td>
          ${cells}
        </tr>${chartRow}`);
    });
    return rows.join('');
  }

  // Документ-источник колонки: последняя загрузка, чьи распознанные
  // периоды включают label колонки. Квартальные позиции накопленных
  // периодов (бэкенд строит их из полугодия/9 месяцев/года) ссылаются
  // на загрузку исходного периода — derived_from.
  function documentForColumn(columns) {
    const docs = (state.detail && state.detail.documents) || [];
    const byPeriod = new Map();
    docs.forEach((doc) => {
      (doc.period_labels || []).forEach((label) => {
        byPeriod.set(label, doc);
      });
    });
    return columns.map((column) => byPeriod.get(column.label)
      || (column.derived_from ? byPeriod.get(column.derived_from) : null)
      || null);
  }

  // Тип периода в шапке колонки. У квартальной позиции с потоком
  // нестандартной длины (months — месяцев потока в колонке, задает
  // бэкенд) пометка длины: 2025Q4 ЛУКОЙЛа — потоки за 6 месяцев (год
  // минус полугодие), а не чистый квартал. Чистый квартал (months=3
  // или без months) показывается без пометки.
  function periodKindLabel(column) {
    const kindLabel = KIND_LABELS[column.kind] || '';
    if (column.kind !== 'quarter' || !column.months || column.months === 3) {
      return kindLabel;
    }
    return `${kindLabel} · (${column.months} мес.)`;
  }

  function financialTableHtml(columns) {
    const metrics = (state.detail && state.detail.metrics) || [];
    const changeMode = state.view === 'change';
    const docByColumn = changeMode ? [] : documentForColumn(columns);

    const periodCells = columns.map((column) => {
      const kind = periodKindLabel(column);
      const title = column.full_label || column.label || '';
      return `<th title="${escapeHtml(title)}">
        <div class="reports-period-label">${escapeHtml(column.label || '')}</div>
        <div class="reports-period-kind">${escapeHtml(kind)}</div>
      </th>`;
    }).join('');

    const fileCells = columns.map((column, index) => {
      if (changeMode) return '<td class="reports-file-cell empty">—</td>';
      const doc = docByColumn[index];
      if (doc) {
        const download = doc.has_file
          ? `<button class="reports-file-dl" type="button" data-file-download="${doc.id}"
                   title="${escapeHtml(doc.filename)}: скачать исходный файл" aria-label="Скачать ${escapeHtml(doc.filename)}">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>
             </button>`
          : '';
        return `<td class="reports-file-cell">
          <span class="reports-file-actions">
            <button class="reports-file-btn" type="button" data-doc-toggle="${doc.id}"
                    title="${escapeHtml(doc.filename)}: показать распознанные таблицы">Файл</button>
            ${download}
          </span>
        </td>`;
      }
      return `<td class="reports-file-cell">
        <button class="reports-file-btn muted" type="button" data-file-add="1"
                title="Файл за этот период не найден — загрузите PDF, ZIP или 7z">+ Файл</button>
      </td>`;
    }).join('');

    const body = metricRowsHtml(metrics, columns, changeMode);

    return `
      <div class="reports-fin-wrap">
        <table class="reports-fin-table">
          <thead>
            <tr>
              <th class="reports-fin-metric">Период</th>
              ${periodCells}
            </tr>
            <tr class="reports-fin-files">
              <th class="reports-fin-metric reports-fin-files-label">Фин. отчетность</th>
              ${fileCells}
            </tr>
          </thead>
          <tbody>${body}</tbody>
        </table>
      </div>`;
  }

  function filtersHtml(columns) {
    const counts = {};
    columns.forEach((column) => {
      counts[column.kind] = (counts[column.kind] || 0) + 1;
    });
    return FILTERS.map((item) => {
      const count = counts[item.key] || 0;
      const active = state.filter === item.key ? ' active' : '';
      const disabled = !count ? ' disabled' : '';
      return `<button class="reports-filter${active}" type="button"
              data-filter="${item.key}"${disabled}>${escapeHtml(item.label)} · ${count}</button>`;
    }).join('');
  }

  function toolbarHtml(columns) {
    const changeDisabled = canChangeView(columns) ? '' : ' disabled';
    return `
      <div class="reports-toolbar">
        <div class="reports-filters" role="group" aria-label="Тип периода">
          ${filtersHtml(columns)}
        </div>
        <div class="reports-view-toggle" role="group" aria-label="Режим таблицы">
          ${windowNavHtml(state.filter, filteredColumns().length)}
          <button type="button" data-view="values" class="${
            state.view === 'values' ? 'active' : ''
          }">Значения</button>
          <button type="button" data-view="change" class="${
            state.view === 'change' ? 'active' : ''
          }"${changeDisabled}>Изм. %</button>
        </div>
      </div>`;
  }

  // --- Отчётность USA-бумаг (Yahoo Finance) ---------------------------------
  // state.detail для US-тикетов: {kind: 'us', symbol, currency,
  // annual: {income/balance/cashflow: {periods, rows}}, quarterly: {…}}.
  // Периоды приходят от новых к старым (порядок Yahoo) и нормализуются к
  // «старые → новые» при загрузке (normalizeUsPeriods); значения строк —
  // массивы, выровненные по periods (None = Yahoo не отдал статью).

  function usCurrencySymbol(code) {
    return US_CURRENCY_SYMBOLS[code] || (code || '');
  }

  // Блок annual/quarterly выбранного вида отчётности; пустой заглушки —
  // чтобы рендер не падал на бумагах без данных.
  function usKindData(detail, scale) {
    const data = detail[scale || (state.filter === 'year' ? 'annual' : 'quarterly')];
    return (data && data[state.usStatement]) || { periods: [], rows: [] };
  }

  // Фильтры периодов и табы вида отчётности — те же чипы, что у MOEX
  // (.reports-filter): единая стилистика, обработчики в bindHandlers.
  function usToolbarHtml(detail) {
    const counts = {
      quarter: usKindData(detail, 'quarterly').periods.length,
      year: usKindData(detail, 'annual').periods.length,
    };
    // У USA-бумаг чипы те же, что у MOEX (annual/quarterly).
    const filters = FILTERS.map((item) => {
      const active = state.filter === item.key ? ' active' : '';
      const disabled = !counts[item.key] ? ' disabled' : '';
      return `<button class="reports-filter${active}" type="button"
              data-filter="${item.key}"${disabled}>${escapeHtml(item.label)} · ${counts[item.key]}</button>`;
    }).join('');
    const tabs = US_STATEMENTS.map((item) => {
      const active = state.usStatement === item.key ? ' active' : '';
      return `<button class="reports-filter${active}" type="button"
              data-us-statement="${item.key}" title="${escapeHtml(item.title)}">${escapeHtml(item.label)}</button>`;
    }).join('');
    return `
      <div class="reports-toolbar">
        <div class="reports-filters" role="group" aria-label="Тип периода">${filters}</div>
        <div class="reports-filters" role="group" aria-label="Вид отчётности">${
          windowNavHtml(state.filter, usKindData(detail).periods.length)
        }${tabs}</div>
      </div>`;
  }

  // Деньги Yahoo приходят в валюте отчётности целиком — приводим к млрд
  // (точность растёт для малых значений), EPS — доллары с копейками,
  // акции — млрд шт.
  function formatUsCell(value, kind) {
    if (value == null || !Number.isFinite(value)) return '—';
    if (kind === 'eps') return formatNumber(value, 2);
    const abs = Math.abs(value / 1e9);
    const digits = abs >= 100 ? 1 : abs >= 10 ? 2 : 3;
    return formatNumber(value / 1e9, digits);
  }

  // Ядро диаграммы строки: инлайн-SVG без зависимостей (в духе heatmap;
  // Chart.js в проекте лениво грузится только для портфеля). Столбцы
  // значений по периодам от старых к новым (слева направо), отрицательные —
  // красными вниз от нулевой линии, пустые периоды — «—».
  // points: [{label — подпись периода, v — число|null, text — готовый текст
  // значения над столбцом}].
  function barChartSvg(points, ariaLabel) {
    const W = 640;
    const H = 210;
    const padT = 30;
    const padB = 34; // запас под подписи значений отрицательных столбцов
    const plotH = H - padT - padB;
    const n = points.length;
    if (!n) return '';
    const slot = (W - 16) / n; // по 8px отступа по краям
    const barW = Math.min(72, slot * 0.52);

    const nums = points
      .map((point) => point.v)
      .filter((v) => v != null && Number.isFinite(v));
    if (!nums.length) return '';
    let lo = Math.min(0, ...nums);
    let hi = Math.max(0, ...nums);
    if (hi === lo) hi = lo + 1; // все значения равны — плоские столбцы
    const span = (hi - lo) * 1.15; // воздух, чтобы подпись максимума не резалась
    const yOf = (v) => padT + (hi - v) / span * plotH;
    const zeroY = yOf(0);

    const bars = [];
    const labels = [];
    points.forEach((point, i) => {
      const cx = 8 + slot * i + slot / 2;
      const v = point.v;
      if (v == null || !Number.isFinite(v)) {
        labels.push(`<text x="${cx.toFixed(1)}" y="${zeroY.toFixed(1)}" dy="-6"
            text-anchor="middle" class="reports-chart-dash">—</text>`);
        return;
      }
      const x = cx - barW / 2;
      const y = v >= 0 ? yOf(v) : zeroY;
      const h = Math.max(2, Math.abs(yOf(v) - zeroY));
      bars.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}"
          height="${h.toFixed(1)}" rx="2" fill="var(${v >= 0 ? '--accent' : '--danger'})"></rect>`);
      labels.push(`<text x="${cx.toFixed(1)}" y="${(v >= 0 ? y - 7 : y + h + 15).toFixed(1)}"
          text-anchor="middle" class="reports-chart-value">${escapeHtml(point.text)}</text>`);
      labels.push(`<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle"
          class="reports-chart-period">${escapeHtml(point.label)}</text>`);
    });

    return `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img"
           aria-label="Диаграмма: ${escapeHtml(ariaLabel)}">
        <line x1="8" y1="${zeroY.toFixed(1)}" x2="${W - 8}" y2="${zeroY.toFixed(1)}"
            stroke="var(--border)" stroke-width="1"${lo < 0 ? ' stroke-dasharray="4 3"' : ''}></line>
        ${bars.join('')}
        ${labels.join('')}
      </svg>`;
  }

  // Диаграмма строки USA-отчётности (Yahoo).
  function usChartSvg(row, periods) {
    const points = periods.map((period, i) => ({
      label: period.label,
      v: row.values[i],
      text: formatUsCell(row.values[i], row.kind),
    }));
    return barChartSvg(points, row.label);
  }

  function usTableHtml(detail) {
    const full = usKindData(detail);
    if (!full.periods.length) {
      return `<div class="reports-empty-inline">
        По <strong>${escapeHtml(detail.code || bareTicker(state.selected))}</strong>
        Yahoo Finance не отдал данных за выбранный период.
      </div>`;
    }
    // Видимое окно периодов (последние N + сдвиг стрелками); значения
    // строк срезаются тем же диапазоном, что и periods.
    const { start, end } = windowRange(full.periods.length, state.filter);
    const data = {
      periods: full.periods.slice(start, end),
      rows: full.rows.map((row) => Object.assign({}, row, {
        values: Array.isArray(row.values) ? row.values.slice(start, end) : row.values,
      })),
    };
    const sym = usCurrencySymbol(detail.currency);
    const head = `
      <tr>
        <th class="reports-fin-metric">Показатель</th>
        ${data.periods.map((period) => `
          <th title="${escapeHtml(period.end || '')}">${escapeHtml(period.label)}</th>`).join('')}
      </tr>`;
    const body = data.rows.map((row) => {
      const active = state.usChartKey === row.key;
      const cells = row.values.map((value) => `
          <td class="reports-num${value != null && value < 0 ? ' reports-neg' : ''}">${formatUsCell(value, row.kind)}</td>`).join('');
      // Клик по строке разворачивает диаграмму значений; строка с самой
      // диаграммой атрибута data-us-row не имеет — клики в ней ничего
      // не переключают.
      const chartRow = active
        ? `<tr class="reports-chart-row">
             <td colspan="${data.periods.length + 1}">
               <div class="reports-chart">${usChartSvg(row, data.periods)}</div>
             </td>
           </tr>`
        : '';
      return `
      <tr data-us-row="${escapeHtml(row.key)}"${active ? ' class="reports-chart-row-active"' : ''}
          title="Нажмите, чтобы ${active ? 'скрыть' : 'показать'} диаграмму">
        <td class="reports-fin-metric">
          <span class="reports-chart-caret" aria-hidden="true">${active ? '▾' : '▸'}</span>${escapeHtml(row.label)}
        </td>${cells}
      </tr>${chartRow}`;
    }).join('');
    return `
      <div class="reports-us-note">
        Суммы — млрд ${escapeHtml(sym)} · EPS — ${escapeHtml(sym)} · акции — млрд шт ·
        клик по строке — диаграмма · данные Yahoo Finance
      </div>
      <div class="reports-fin-wrap">
        <table class="reports-fin-table">
          <thead>${head}</thead>
          <tbody>${body}</tbody>
        </table>
      </div>`;
  }

  function usMainHtml(detail) {
    const subtitle = [
      'акции США',
      `валюта отчётности: ${escapeHtml(detail.currency || 'USD')}`,
    ].join(' · ');
    return `
      <div class="reports-company-head">
        <div>
          <div class="reports-company-title">
            ${escapeHtml(detail.code || bareTicker(state.selected))}
            <code>US</code>
          </div>
          <div class="reports-company-subtitle">${subtitle}</div>
        </div>
      </div>
      ${usToolbarHtml(detail)}
      ${usTableHtml(detail)}`;
  }

  // --- Документы компании ---------------------------------------------------

  function documentRowHtml(doc) {
    const periods = Array.isArray(doc.period_labels) && doc.period_labels.length
      ? doc.period_labels.join(', ')
      : (doc.period || 'периоды не распознаны');
    const meta = [
      periods,
      doc.column_count ? `${doc.column_count} колонок` : '',
      doc.pages ? `${doc.pages} стр.` : '',
      formatDate(doc.uploaded_at),
    ].filter(Boolean).join(' · ');
    const open = state.openDoc && state.openDoc.id === doc.id;
    const selected = state.selectedDocs.includes(doc.id);
    const label = open ? 'Скрыть таблицы' : 'Таблицы';
    const download = doc.has_file
      ? `<button class="reports-doc-download" type="button" data-doc-download="${doc.id}"
                title="Скачать исходный файл" aria-label="Скачать ${escapeHtml(doc.filename)}">
           <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>
         </button>`
      : '';
    return `
      <div class="reports-doc${selected ? ' selected' : ''}" data-doc-id="${doc.id}">
        <label class="reports-doc-check" title="Выбрать документ для удаления">
          <input type="checkbox" data-doc-check="${doc.id}"${selected ? ' checked' : ''}
                 aria-label="Выбрать ${escapeHtml(doc.filename)}">
        </label>
        <div class="reports-doc-main">
          <div class="reports-doc-name" title="${escapeHtml(doc.filename)}">${escapeHtml(doc.filename)}</div>
          <div class="reports-doc-meta">${escapeHtml(meta)}</div>
        </div>
        <div class="reports-doc-actions">
          <button class="reports-doc-btn" type="button" data-doc-toggle="${doc.id}">${label}</button>
          ${download}
          <button class="reports-doc-delete" type="button" data-doc-delete="${doc.id}"
                  title="Удалить загрузку" aria-label="Удалить ${escapeHtml(doc.filename)}">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
          </button>
        </div>
      </div>`;
  }

  function docViewHtml() {
    const open = state.openDoc;
    if (!open) return '';
    if (open.loading) {
      return `<div class="reports-doc-view">
        <div class="reports-loading">
          <span class="reports-spinner" aria-hidden="true"></span>
          <span>Загрузка таблиц…</span>
        </div>
      </div>`;
    }
    const doc = open.data;
    if (!doc) return '';
    const tables = Array.isArray(doc.tables) ? doc.tables : [];
    const activeIndex = Math.min(open.activeTable || 0, Math.max(tables.length - 1, 0));
    const active = tables[activeIndex];
    const tabs = tables.map((table, index) => (
      `<button class="reports-tab${index === activeIndex ? ' active' : ''}" type="button"
              role="tab" aria-selected="${index === activeIndex}"
              data-doc-table="${index}">${escapeHtml(table.title || `Таблица ${index + 1}`)}</button>`
    )).join('');
    return `
      <div class="reports-doc-view">
        <div class="reports-doc-view-head">
          <div class="reports-doc-view-title">${escapeHtml(doc.filename || '')}</div>
          <button class="reports-doc-btn" type="button" data-doc-close="1">Закрыть</button>
        </div>
        ${tables.length
          ? `<div class="reports-tabs" role="tablist">${tabs}</div>${tableHtml(active)}`
          : '<div class="reports-empty-inline">В этом файле не распознано ни одной таблицы.</div>'}
        ${notesHtml(doc.notes)}
      </div>`;
  }

  function documentsHtml(detail) {
    const docs = Array.isArray(detail.documents) ? detail.documents : [];
    // Выделение живёт только для существующих документов: после удаления
    // или обновления списка устаревшие id не остаются в «Выбрано».
    const docIds = docs.map((doc) => doc.id);
    state.selectedDocs = state.selectedDocs.filter((id) => docIds.includes(id));
    const selectedCount = state.selectedDocs.length;
    const allSelected = docs.length > 0 && selectedCount === docs.length;

    const headRight = docs.length
      ? `<div class="reports-docs-head-actions">
           <label class="reports-docs-all" title="Отметить все документы">
             <input type="checkbox" data-docs-select-all="1"${allSelected ? ' checked' : ''}>
             Все
           </label>
           <button class="reports-doc-btn" type="button" data-docs-rebuild="1"
                   title="Пересобрать колонки периодов из сохранённых таблиц загрузок — применяет исправления разбора к старым файлам без повторной загрузки">Пересобрать</button>
         </div>`
      : '';
    const bulk = selectedCount
      ? `<div class="reports-docs-bulk">
           <span>Выбрано: ${selectedCount}</span>
           <button class="reports-doc-btn danger" type="button"
                   data-docs-delete="1">Удалить выбранные</button>
           <button class="reports-doc-btn" type="button"
                   data-docs-clear="1">Снять выделение</button>
         </div>`
      : '';

    const rows = docs.length
      ? docs.map(documentRowHtml).join('')
      : '<div class="reports-empty-inline">Документов пока нет. Нажмите «Загрузить файлы», чтобы загрузить PDF, ZIP или 7z с отчётностью (можно выбрать несколько файлов сразу).</div>';
    return `
      <div class="reports-docs">
        <div class="reports-docs-head">
          <div>Документы компании <span>${docs.length}</span></div>
          ${headRight}
        </div>
        ${bulk}
        <div class="reports-doc-list">${rows}</div>
        ${docViewHtml()}
      </div>`;
  }

  // --- Рендер главной области ----------------------------------------------

  function emptyMain(title, hint, isError) {
    return `
      <div class="reports-empty${isError ? ' error' : ''}">
        <span class="reports-empty-icon" aria-hidden="true">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 16v-5"/><path d="M12 16V8"/><path d="M17 16v-3"/></svg>
        </span>
        <div class="reports-empty-title">${escapeHtml(title)}</div>
        <div class="reports-empty-hint">${escapeHtml(hint || '')}</div>
      </div>`;
  }

  function loadingMain(text) {
    return `
      <div class="reports-loading">
        <span class="reports-spinner" aria-hidden="true"></span>
        <span>${escapeHtml(text || 'Загрузка показателей…')}</span>
      </div>`;
  }

  function renderMain() {
    const box = byId('reports-main');
    if (!box) return;

    if (!state.selected) {
      box.innerHTML = emptyMain(
        'Выберите компанию',
        'В выпадающем списке — бумаги из watchlist. По выбранной компании появится таблица показателей.',
      );
      return;
    }
    if (state.loadingDetail) {
      box.innerHTML = loadingMain('Загрузка показателей…');
      return;
    }
    if (state.companyError) {
      box.innerHTML = emptyMain(
        'Не удалось загрузить показатели',
        state.companyError,
        true,
      );
      return;
    }
    const detail = state.detail;
    if (!detail) {
      box.innerHTML = emptyMain('Нет данных', 'Выберите компанию в выпадающем списке.');
      return;
    }
    // USA-бумаги: готовая Yahoo-отчётность — свой рендер без PDF-документов,
    // строки «Фин. отчетность» и рублёвой капитализации Мосбиржи.
    if (detail.kind === 'us') {
      box.innerHTML = usMainHtml(detail);
      return;
    }

    const columns = Array.isArray(detail.columns) ? detail.columns : [];
    const docs = Array.isArray(detail.documents) ? detail.documents : [];
    const subtitleParts = [];
    // Сектор и подтипы финансового сектора, подгруппы энергетики, ИТ
    // и сырья (см. SECTOR_* в report_metrics_service.py): состав строк
    // таблицы.
    if (detail.sector === 'bank') subtitleParts.push('банки');
    if (detail.sector === 'exchange') subtitleParts.push('биржи');
    if (detail.sector === 'insurance') subtitleParts.push('страховщик');
    if (detail.sector === 'holding') subtitleParts.push('холдинг');
    if (detail.sector === 'energy_generation') {
      subtitleParts.push('энергетика — электрогенерация');
    }
    if (detail.sector === 'energy_oilgas') subtitleParts.push('энергетика — нефтегаз');
    if (detail.sector === 'energy_surgut') {
      subtitleParts.push('энергетика — Сургутнефтегаз (без EBITDA)');
    }
    if (detail.sector === 'it_soft') subtitleParts.push('ИТ — софт');
    if (detail.sector === 'it_platform') {
      subtitleParts.push('ИТ — интернет-платформы');
    }
    if (detail.sector === 'it_telecom') subtitleParts.push('ИТ — телеком');
    if (detail.sector === 'it_mining') subtitleParts.push('ИТ — майнинг');
    if (detail.sector === 'raw_steel') {
      subtitleParts.push('сырьевая промышленность — сталь');
    }
    if (detail.sector === 'raw_metals') {
      subtitleParts.push('сырьевая промышленность — металлы');
    }
    if (detail.sector === 'raw_fertilizer') {
      subtitleParts.push('сырьевая промышленность — удобрения');
    }
    if (detail.sector === 'raw_energy') {
      subtitleParts.push('сырьевая промышленность — энергогенерация');
    }
    if (docs.length) subtitleParts.push(`документов: ${docs.length}`);
    if (columns.length) subtitleParts.push(`периодов: ${columns.length}`);
    if (!detail.ticker || detail.ticker === '__orphans__') {
      subtitleParts.push('загрузки без привязки к бумаге');
    }

    const isOrphans = detail.ticker === '__orphans__';
    // Живая капитализация с Мосбиржи (правая часть шапки компании).
    const capLine = state.market.cap
      ? `<div class="reports-company-subtitle">Капитализация: ${
          formatNumber(state.market.cap / 1e9, 1)} млрд ₽${
          state.market.updated ? ` · на ${escapeHtml(state.market.updated)}` : ''}</div>`
      : '';
    let tablePart = '';
    if (isOrphans) {
      tablePart = `<div class="reports-empty-inline">
        Эти документы были загружены до появления выбора бумаги. Исходные таблицы
        доступны ниже; чтобы собрать показатели по периодам, выберите компанию
        и загрузите отчёт ещё раз.
      </div>`;
    } else if (!columns.length) {
      tablePart = `<div class="reports-empty-inline">
        По <strong>${escapeHtml(detail.code || bareTicker(state.selected))}</strong>
        ещё нет периодов. Нажмите <strong>«Загрузить файлы»</strong> и загрузите
        PDF, ZIP или 7z с отчётностью (ОПиУ, ДДС или баланс) — можно несколько
        файлов сразу.
      </div>`;
    } else {
      // Таблица строится по видимому окну периодов (последние N + сдвиг
      // стрелками), а не по всем колонкам фильтра.
      const visible = windowedColumns();
      tablePart = `
        ${toolbarHtml(columns)}
        ${visible.length
          ? financialTableHtml(visible)
          : '<div class="reports-empty-inline">Нет периодов выбранного типа. Выберите другой фильтр.</div>'}`;
    }

    box.innerHTML = `
      <div class="reports-company-head">
        <div>
          <div class="reports-company-title">
            ${escapeHtml(detail.code || bareTicker(state.selected))}
            ${detail.exchange ? `<code>${escapeHtml(detail.exchange)}</code>` : ''}
          </div>
          <div class="reports-company-subtitle">${escapeHtml(subtitleParts.join(' · '))}</div>
          ${capLine}
        </div>
      </div>
      ${tablePart}
      ${documentsHtml(detail)}`;
  }

  // --- Исходные таблицы документа (как в прежней версии раздела) -----------

  function cellHtml(value) {
    const text = value == null ? '' : String(value).trim();
    if (!text || text === '-' || text === '—' || text === '–') {
      return '<td class="reports-num reports-cell-empty">—</td>';
    }
    // Отрицательные значения в отчётности — в скобках, выделяем цветом.
    const negative = /^\(.*\)$/.test(text) || /^[-−–]/.test(text);
    return `<td class="reports-num${negative ? ' reports-neg' : ''}">${escapeHtml(text)}</td>`;
  }

  function tableHtml(table) {
    if (!table) return '';
    const columns = Array.isArray(table.columns) ? table.columns : ['Показатель'];
    const rows = Array.isArray(table.rows) ? table.rows : [];
    const head = columns.map((column, index) => (
      index === 0
        ? `<th class="reports-col-label">${escapeHtml(column)}</th>`
        : `<th class="reports-num">${escapeHtml(column)}</th>`
    )).join('');

    const body = rows.map((row) => {
      if (row.section || !Array.isArray(row.cells) || row.cells.length === 0) {
        return `<tr class="reports-row-section"><td colspan="${columns.length}">${escapeHtml(row.label)}</td></tr>`;
      }
      const indent = Math.max(0, Math.min(5, Number(row.indent) || 0));
      const labelStyle = indent ? ` style="padding-left:${10 + indent * 16}px"` : '';
      const labelClass = row.bold ? ' reports-cell-bold' : '';
      const cells = columns.slice(1).map((_column, index) => cellHtml(row.cells[index])).join('');
      return `<tr class="reports-row${row.bold ? ' reports-row-bold' : ''}">`
        + `<td class="reports-cell-label${labelClass}"${labelStyle}>${escapeHtml(row.label)}</td>`
        + cells
        + '</tr>';
    }).join('');

    const pages = Array.isArray(table.pages) && table.pages.length
      ? table.pages
      : (table.page ? [table.page] : []);
    const pageLabel = pages.length > 1
      ? `Стр. ${pages[0]}–${pages[pages.length - 1]}`
      : (pages.length ? `Стр. ${pages[0]}` : '');
    const meta = [pageLabel, table.units].filter(Boolean).join(' · ');
    const ocrBadge = table.ocr
      ? '<span class="reports-ocr-badge" title="Распознано OCR — проверяйте числа по исходному PDF">OCR</span>'
      : '';

    return `
      <div class="reports-panel">
        <div class="reports-panel-head">
          <div class="reports-raw-title">${escapeHtml(table.raw_title || table.title || '')}</div>
          <div class="reports-panel-meta">${ocrBadge}${escapeHtml(meta)}</div>
        </div>
        <div class="reports-table-wrap">
          <table class="reports-table">
            <thead><tr>${head}</tr></thead>
            <tbody>${body}</tbody>
          </table>
        </div>
      </div>`;
  }

  function notesHtml(notes) {
    if (!Array.isArray(notes) || !notes.length) return '';
    const items = notes.map((note) => {
      const page = note.page ? ` <span class="reports-note-page">стр. ${note.page}</span>` : '';
      return `<li><strong>${escapeHtml(note.title || 'Таблица')}</strong>${page} — ${escapeHtml(note.reason || 'не распознана')}</li>`;
    }).join('');
    return `
      <div class="reports-notes">
        <div class="reports-notes-title">
          <span aria-hidden="true">⚠</span> Не всё удалось распознать
        </div>
        <ul>${items}</ul>
      </div>`;
  }

  // --- Загрузка колонки -----------------------------------------------------

  function updateAddButton() {
    const button = byId('reports-add-column');
    const input = byId('reports-file-input');
    if (!button) return;
    // Для USA-бумаг загрузка PDF не предусмотрена — отчётность приезжает
    // из Yahoo Finance (GET /api/us-financials), кнопка неактивна.
    const isUs = Boolean(state.selected) && state.selected.startsWith('US:');
    const allowed = Boolean(state.selected)
      && state.selected !== '__orphans__'
      && !isUs
      && !state.uploading;
    button.disabled = !allowed;
    button.title = isUs
      ? 'Для акций США отчётность подтягивается из Yahoo Finance — загрузка PDF не требуется'
      : 'Загрузить один или несколько PDF/ZIP/7z с отчётностью компании';
    // P9: прогресс — <progress> рядом с кнопкой, а не текст на ней. Фаза
    // распознавания одного файла (OCR) — индетерминат (доля внутри файла
    // неизвестна), между файлами пачки — детерминат done/total. Подпись
    // «Распознаём 2/3…» остаётся рядом — рядом с баром она читается лучше.
    const box = byId('reports-upload-progress');
    const bar = byId('reports-upload-bar');
    const label = byId('reports-upload-label');
    if (box) box.hidden = !state.uploading;
    if (bar) {
      const progress = state.uploadProgress;
      if (state.uploading && progress && progress.total > 1) {
        bar.max = progress.total;
        bar.value = progress.done; // детерминат: файлы по счёту
      } else if (state.uploading) {
        bar.max = 1;
        bar.removeAttribute('value'); // индетерминат: OCR фаза
      }
    }
    if (label) {
      label.textContent = state.uploadProgress && state.uploadProgress.total > 1
        ? `Распознаём ${state.uploadProgress.done}/${state.uploadProgress.total}…`
        : 'Распознаём…';
    }
    if (input) input.disabled = state.uploading;
  }

  // Разбор и загрузка одного файла на бэкенд. Тикер передается явно: в
  // пачке файлы должны уйти в компанию, выбранную ДО начала загрузки,
  // даже если пользователь переключит бумагу посреди очереди. Тосты об
  // успехе/ошибке не показываем здесь — их собирает uploadFiles для
  // итогового сообщения.
  async function uploadFile(file, ticker) {
    const form = new FormData();
    form.append('file', file);
    form.append('ticker', ticker);
    // разбор PDF и OCR сканов на бэкенде занимают десятки секунд
    return await requestJson(
      `${API}/api/reports/upload`,
      { method: 'POST', body: form },
      240000,
    );
  }

  // Загрузка пачки файлов (multiple в выборе файлов) в выбранную
  // компанию. Файлы отправляются по одному — каждый запрос сам разбирает
  // PDF и на сканах может занять минуту, зато у каждого файла свой
  // результат: один битый файл не топит остальных. По итогам — один
  // тост-резюме и одно обновление таблицы в конце пачки (а не после
  // каждого файла: refreshAll — это два запроса и полная перерисовка).
  async function uploadFiles(files) {
    if (state.uploading) return;
    const list = Array.isArray(files)
      ? files
      : (files && typeof files.length === 'number' ? Array.from(files) : (files ? [files] : []));
    if (!list.length) return;
    if (!state.selected || state.selected === '__orphans__') {
      window.showToast && window.showToast('Сначала выберите бумагу', 'error');
      return;
    }
    const ticker = state.selected;

    const queue = [];
    const failures = [];
    const noPeriods = [];
    for (const file of list) {
      const name = (file.name || '').toLowerCase();
      if (!name.endsWith('.pdf') && !name.endsWith('.zip') && !name.endsWith('.7z')) {
        failures.push(`${file.name || 'файл'}: поддерживаются только PDF, ZIP и 7z`);
        continue;
      }
      if (file.size > MAX_FILE_SIZE) {
        failures.push(`${file.name || 'файл'}: размер больше 30 МБ`);
        continue;
      }
      queue.push(file);
    }

    state.uploading = true;
    updateAddButton();
    let uploaded = 0;
    try {
      for (let index = 0; index < queue.length; index += 1) {
        const file = queue[index];
        state.uploadProgress = { done: index + 1, total: queue.length };
        updateAddButton();
        try {
          const report = await uploadFile(file, ticker);
          uploaded += 1;
          const count = Array.isArray(report && report.columns) ? report.columns.length : 0;
          if (!count) noPeriods.push(file.name || 'файл');
        } catch (err) {
          failures.push(`${file.name || 'файл'}: ${err.message}`);
        }
      }
    } finally {
      state.uploading = false;
      state.uploadProgress = null;
      updateAddButton();
      const input = byId('reports-file-input');
      if (input) input.value = '';
      // Одно обновление на всю пачку: бумага не менялась во время
      // загрузки (тикер фиксировался до очереди), колонки и счётчики
      // уже все посчитаны на бэкенде.
      if (uploaded && ticker === state.selected) await refreshAll();
      else renderMain();
    }

    if (uploaded) {
      const parts = [`Загружено файлов: ${uploaded}`];
      if (noPeriods.length) parts.push(`без периодов: ${noPeriods.join(', ')}`);
      window.showToast && window.showToast(
        parts.join(' · '), noPeriods.length ? 'info' : 'success', 6000,
      );
    }
    if (failures.length) {
      const extra = failures.length > 1 ? ` (и ещё ${failures.length - 1})` : '';
      window.showToast && window.showToast(
        'Не удалось распознать: ' + failures[0] + extra, 'error', 9000,
      );
    }
  }

  // Пересборка колонок периодов из сохранённых таблиц загрузок
  // (POST /api/reports/rebuild-columns): актуальные чинилки разбора и
  // формулы производных применяются к старым загрузкам без повторной
  // отправки файлов. reparse — сохраненные файлы разбираются еще раз:
  // в tables_json дотягиваются формы, которые парсер начал
  // распознавать после загрузки (медленнее — с OCR страниц-сканов).
  // Пересобирается выбранная компания; файлов может быть много —
  // таймаут с запасом.
  async function rebuildColumns() {
    try {
      const data = await requestJson(
        `${API}/api/reports/rebuild-columns`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticker: state.selected || '',
            reparse: true,
          }),
        },
        120000,
      );
      const rebuilt = (data && data.rebuilt) || 0;
      const changed = (data && data.changed) || 0;
      window.showToast && window.showToast(
        changed
          ? `Пересобрано загрузок: ${rebuilt}, обновлено: ${changed}`
          : `Пересобрано загрузок: ${rebuilt}, изменений нет`,
        'success',
      );
      if (changed) {
        state.openDoc = null;
        await refreshAll();
      }
    } catch (err) {
      window.showToast && window.showToast(
        'Не удалось пересобрать колонки: ' + err.message, 'error', 9000,
      );
    }
  }

  async function deleteDocument(id, filename) {
    if (!window.confirm(`Удалить «${filename}» из отчётов компании?`)) return;
    try {
      await requestJson(`${API}/api/reports/${id}`, { method: 'DELETE' }, 15000);
      if (state.openDoc && state.openDoc.id === id) state.openDoc = null;
      state.selectedDocs = state.selectedDocs.filter((item) => item !== id);
      window.showToast && window.showToast('Загрузка удалена', 'info');
      await refreshAll();
    } catch (err) {
      window.showToast && window.showToast(
        'Не удалось удалить загрузку: ' + err.message, 'error',
      );
    }
  }

  // Удаление пачки отмеченных документов: один confirm на всю пачку и
  // один batch-запрос на бэкенд (POST /api/reports/delete-batch) — без
  // цикла одиночных DELETE и «половинных» отказов. Единичное удаление
  // работает как раньше — кнопкой корзины в строке.
  async function deleteDocuments(ids) {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map((id) => Number(id)).filter((id) => Number.isFinite(id));
    if (!list.length) return;
    if (!window.confirm(`Удалить загрузок: ${list.length}? Периоды этих файлов исчезнут из таблицы показателей.`)) {
      return;
    }
    let result = null;
    try {
      result = await requestJson(
        `${API}/api/reports/delete-batch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: list }),
        },
        60000,
      );
    } catch (err) {
      window.showToast && window.showToast(
        'Не удалось удалить загрузки: ' + err.message, 'error', 9000,
      );
      renderMain();
      return;
    }
    const deleted = result && Number.isFinite(result.deleted) ? result.deleted : 0;
    const missing = result && Array.isArray(result.missing) ? result.missing : [];
    if (state.openDoc && missing.includes(state.openDoc.id)) state.openDoc = null;
    state.selectedDocs = [];
    if (deleted && !missing.length) {
      window.showToast && window.showToast(`Удалено загрузок: ${deleted}`, 'success');
    } else if (deleted) {
      window.showToast && window.showToast(
        `Удалено: ${deleted}, не найдено: ${missing.length}`, 'error', 9000,
      );
    } else {
      const idList = missing.slice(0, 5).join(', ') + (missing.length > 5 ? '…' : '');
      window.showToast && window.showToast(
        `Не удалось удалить: отчёт не найден${idList ? ` (id: ${idList})` : ''}`,
        'error', 9000,
      );
    }
    if (deleted) await refreshAll();
    else renderMain();
  }

  async function toggleDocument(id) {
    if (state.openDoc && state.openDoc.id === id) {
      state.openDoc = null;
      renderMain();
      return;
    }
    state.openDoc = { id: id, loading: true, data: null, activeTable: 0 };
    renderMain();
    try {
      const data = await requestJson(`${API}/api/reports/${id}`, {}, 20000);
      if (!state.openDoc || state.openDoc.id !== id) return;
      state.openDoc = { id: id, loading: false, data: data, activeTable: 0 };
      renderMain();
    } catch (err) {
      state.openDoc = null;
      renderMain();
      window.showToast && window.showToast(
        'Не удалось открыть таблицы: ' + err.message, 'error',
      );
    }
  }

  // Скачивание исходного файла загрузки (GET /api/reports/{id}/file).
  // Через fetch+blob, а не прямой <a href>: у записей, загруженных до
  // появления хранения файла, бэкенд вернёт 404 с JSON — такой ответ
  // хочется показать тостом, а не открыть в браузере как файл.
  // Имя берём из Content-Disposition (filename* по RFC 5987, с фолбэком).
  function fileNameFromDisposition(header) {
    if (!header) return '';
    const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8) {
      try {
        return decodeURIComponent(utf8[1].trim());
      } catch (e) { /* битая кодировка — пробуем простой вариант */ }
    }
    const plain = header.match(/filename="?([^";]+)"?/i);
    return plain ? plain[1].trim() : '';
  }

  async function downloadDocument(id) {
    try {
      const response = await window.fetchWithTimeout(
        `${API}/api/reports/${id}/file`, {}, 60000,
      );
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const payload = await response.json();
          if (payload && payload.detail) detail = payload.detail;
        } catch (e) { /* тело не JSON — оставляем HTTP-код */ }
        throw new Error(detail);
      }
      const blob = await response.blob();
      const name = fileNameFromDisposition(response.headers.get('content-disposition'))
        || `report-${id}.pdf`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      window.showToast && window.showToast(
        'Не удалось скачать файл: ' + err.message, 'error',
      );
    }
  }

  // --- События --------------------------------------------------------------

  function bindHandlers() {
    if (state.bound) return;
    state.bound = true;

    const select = byId('reports-company-select');
    const input = byId('reports-file-input');
    const addButton = byId('reports-add-column');
    const refreshButton = byId('reports-refresh');
    const main = byId('reports-main');

    if (select) {
      select.addEventListener('change', () => {
        const ticker = select.value || '';
        if (ticker && ticker !== state.selected) selectCompany(ticker);
      });
    }

    if (input) {
      input.addEventListener('change', () => {
        const files = Array.from(input.files || []);
        if (files.length) uploadFiles(files);
      });
    }
    if (addButton) {
      addButton.addEventListener('click', () => {
        if (addButton.disabled) return;
        if (input) input.click();
      });
    }

    if (refreshButton) {
      refreshButton.addEventListener('click', async () => {
        refreshButton.classList.add('loading');
        try {
          await refreshAll();
        } finally {
          refreshButton.classList.remove('loading');
        }
      });
    }

    if (main) {
      main.addEventListener('click', (event) => {
        const docsBulkDelete = event.target.closest('[data-docs-delete]');
        if (docsBulkDelete) {
          deleteDocuments([...state.selectedDocs]);
          return;
        }
        if (event.target.closest('[data-docs-rebuild]')) {
          rebuildColumns();
          return;
        }
        if (event.target.closest('[data-docs-clear]')) {
          state.selectedDocs = [];
          renderMain();
          return;
        }
        // Стрелки окна периодов: назад — раскрыть более старый период,
        // спрятав самый свежий; вперёд — вернуть. Шаг и границы — по
        // активному фильтру (кварталы/годы), кламп по краям истории.
        const nav = event.target.closest('[data-window-nav]');
        if (nav) {
          const kind = state.filter;
          const detail = state.detail;
          const total = detail && detail.kind === 'us'
            ? usKindData(detail).periods.length
            : filteredColumns().length;
          const size = WINDOW_SIZES[kind] || total;
          const max = Math.max(0, total - size);
          const shift = nav.getAttribute('data-window-nav') === 'back' ? 1 : -1;
          state.windowOffset[kind] = Math.min(
            Math.max((state.windowOffset[kind] || 0) + shift, 0),
            max,
          );
          renderMain();
          return;
        }
        const filter = event.target.closest('[data-filter]');
        if (filter) {
          const key = filter.getAttribute('data-filter');
          if (key && key !== state.filter) {
            state.filter = key;
            if (state.view === 'change' && !canChangeView(filteredColumns())) {
              state.view = 'values';
            }
            renderMain();
          }
          return;
        }
        // Клик по строке показателя MOEX-таблицы — развернуть/свернуть
        // диаграмму значений (та же механика, что в USA-таблице ниже).
        // Проверка до data-filter: tr не содержит чипов, конфликтов нет.
        // Выделение текста строки (ради копирования) диаграмму не
        // переключает — перерисовка сбросила бы выделение.
        const chartRow = event.target.closest('tr[data-chart-row]');
        if (chartRow) {
          if (!hasActiveSelection()) {
            const key = chartRow.getAttribute('data-chart-row');
            state.chartMetricKey = state.chartMetricKey === key ? '' : key;
            renderMain();
          }
          return;
        }
        // Клик по строке показателя USA-таблицы — развернуть/свернуть
        // диаграмму значений. Проверка до data-filter: tr не содержит
        // чипов, конфликтов нет. Выделение текста не разворачивает
        // диаграмму — как в MOEX-таблице выше.
        const usRow = event.target.closest('tr[data-us-row]');
        if (usRow) {
          if (!hasActiveSelection()) {
            const key = usRow.getAttribute('data-us-row');
            state.usChartKey = state.usChartKey === key ? '' : key;
            renderMain();
          }
          return;
        }
        // Табы вида отчётности USA-бумаг (ОПиУ/Баланс/ДДС) — до проверки
        // data-view, чипы используют те же классы, но другой data-атрибут.
        const usStatement = event.target.closest('[data-us-statement]');
        if (usStatement) {
          const key = usStatement.getAttribute('data-us-statement');
          if (key && key !== state.usStatement) {
            state.usStatement = key;
            state.usChartKey = ''; // у нового вида другие строки-показатели
            renderMain();
          }
          return;
        }
        const view = event.target.closest('[data-view]');
        if (view) {
          const key = view.getAttribute('data-view');
          if (key && key !== state.view) {
            state.view = key;
            renderMain();
          }
          return;
        }
        if (event.target.closest('[data-file-add]')) {
          if (input && !input.disabled) input.click();
          return;
        }
        const fileDownload = event.target.closest('[data-file-download]');
        if (fileDownload) {
          downloadDocument(Number(fileDownload.getAttribute('data-file-download')));
          return;
        }
        const docDownload = event.target.closest('[data-doc-download]');
        if (docDownload) {
          downloadDocument(Number(docDownload.getAttribute('data-doc-download')));
          return;
        }
        const docTab = event.target.closest('[data-doc-table]');
        if (docTab && state.openDoc) {
          const index = Number(docTab.getAttribute('data-doc-table'));
          if (Number.isFinite(index)) {
            state.openDoc.activeTable = index;
            renderMain();
          }
          return;
        }
        const toggle = event.target.closest('[data-doc-toggle]');
        if (toggle) {
          toggleDocument(Number(toggle.getAttribute('data-doc-toggle')));
          return;
        }
        const remove = event.target.closest('[data-doc-delete]');
        if (remove) {
          const id = Number(remove.getAttribute('data-doc-delete'));
          const doc = state.detail && (state.detail.documents || [])
            .find((item) => item.id === id);
          deleteDocument(id, doc ? doc.filename : 'документ');
          return;
        }
        if (event.target.closest('[data-doc-close]')) {
          state.openDoc = null;
          renderMain();
        }
      });
      // Чекбоксы выбора документов: галочка строки и «Все» в шапке списка.
      // change вместо click — состояние checked уже переключено браузером.
      main.addEventListener('change', (event) => {
        const check = event.target.closest('[data-doc-check]');
        if (check) {
          const id = Number(check.getAttribute('data-doc-check'));
          if (check.checked) {
            if (!state.selectedDocs.includes(id)) state.selectedDocs.push(id);
          } else {
            state.selectedDocs = state.selectedDocs.filter((item) => item !== id);
          }
          renderMain();
          return;
        }
        const all = event.target.closest('[data-docs-select-all]');
        if (all) {
          const docs = (state.detail && state.detail.documents) || [];
          state.selectedDocs = all.checked
            ? docs.map((doc) => doc.id)
            : [];
          renderMain();
        }
      });
    }
  }

  // --- Точка входа ---------------------------------------------------------

  // Тикер, который нужно открыть при следующем входе в раздел. Ставится
  // «Перейти в отчетность …» из контекстного меню watchlist (js/ui.js),
  // снимается в loadReportsPage: переход одноразовый, обычное открытие
  // раздела из меню навигации остаётся с сохранённым выбором компании.
  let pendingTicker = '';

  window.openReportsForTicker = function (symbol) {
    const ticker = String(symbol || '').trim().toUpperCase();
    if (!ticker) return;
    pendingTicker = ticker;
    if (typeof window.navigateTo === 'function') {
      window.navigateTo('reports');
    } else {
      loadReportsPage();
    }
  };

  window.loadReportsPage = async function () {
    bindHandlers();
    // Повторный вход в раздел: список перечитываем (загрузки могли появиться
    // с другого устройства), выбранную бумагу сохраняем.
    await loadCompanies();
    // Переход из watchlist: открываем отчетность запрошенного тикера.
    // Тикер из списка мог исчезнуть (удалили из watchlist между кликом и
    // открытием) или не поддерживаться (индекс) — тогда раздел открывается
    // как обычно, без выбора.
    const pending = pendingTicker;
    pendingTicker = '';
    if (pending) {
      const candidates = pending.indexOf('MOEX:') === 0
        ? [pending]
        : [pending, `MOEX:${pending}`];
      const entry = state.companies.find((item) => candidates.indexOf(item.ticker) >= 0);
      if (entry) {
        await selectCompany(entry.ticker);
        return;
      }
      window.showToast && window.showToast(
        `Отчётность по ${pending} недоступна — бумага не в списке раздела`, 'info',
      );
    }
    const saved = savedCompany();
    const exists = saved && state.companies.some((item) => item.ticker === saved);
    if (exists) {
      await selectCompany(saved);
      return;
    }
    // Без сохранённого выбора открываем бумагу, по которой уже есть
    // отчёты, — иначе раздел выглядел бы пустым при наличии данных.
    const first = state.companies.find((item) => item.periods > 0 || item.documents > 0)
      || state.companies.find((item) => item.in_watchlist)
      || state.companies[0];
    if (first) {
      await selectCompany(first.ticker);
    } else {
      state.selected = '';
      state.detail = null;
      rememberCompany(null);
      updateAddButton();
      renderMain();
    }
  };

  // Для отладки/автотестов — та же функция, что у кнопки загрузки:
  // принимает FileList, массив или один файл.
  window.uploadReportFile = uploadFiles;
  // Скачивание исходного файла загрузки — для автотестов/отладки.
  window.reportsDownloadFile = downloadDocument;
  // Выделение документов и пачка удаления — для автотестов.
  window.reportsDocSelection = {
    selected: () => [...state.selectedDocs],
    toggle: (id) => {
      if (state.selectedDocs.includes(id)) {
        state.selectedDocs = state.selectedDocs.filter((item) => item !== id);
      } else {
        state.selectedDocs.push(id);
      }
    },
    toggleAll: () => {
      const docs = (state.detail && state.detail.documents) || [];
      state.selectedDocs = state.selectedDocs.length === docs.length
        ? []
        : docs.map((doc) => doc.id);
    },
    clear: () => {
      state.selectedDocs = [];
    },
    remove: deleteDocuments,
  };
  // Чистые функции форматирования — для фронтенд-тестов.
  window.reportsFormatCell = formatCell;
  window.reportsFormatUsCell = formatUsCell;
  window.reportsFormatChange = formatChange;
  window.reportsChangeFor = changeFor;
  window.reportsCanChangeView = canChangeView;
  window.reportsPeriodKindLabel = periodKindLabel;
  // Окно периодов (range/disabled стрелок) и его сдвиг — для тестов.
  window.reportsWindowRange = windowRange;
  window.reportsWindowNavState = windowNavState;
  window.reportsSetWindowOffset = (kind, offset) => {
    state.windowOffset[kind] = offset;
  };
  // Нормализация порядка колонок бэкенда — для тестов.
  window.reportsNormalizeColumnOrder = normalizeColumnOrder;
  // Выбор фильтра по умолчанию (кварталы → полугодия → 9 месяцев → годы) —
  // для тестов.
  window.reportsDefaultFilter = defaultFilterFor;
  // Мультипликатор по текущей капитализации (pe/pb/ev_ebitda/ps/p_fcf/
  // fcf_yield) — для тестов.
  window.reportsMarketCell = marketCell;
  // Активное текстовое выделение (клик по строке не переключает диаграмму)
  // — для тестов.
  window.reportsHasActiveSelection = hasActiveSelection;
  // Резолвер ячейки (отчёт → живая капитализация) и сеттер капитализации —
  // для тестов строки «Капитализация».
  window.reportsCellForMetric = cellForMetric;
  window.reportsSetMarketCap = (cap, updated) => {
    state.market = { cap: cap || null, updated: updated || '' };
  };
})();
