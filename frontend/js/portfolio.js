// === ПОРТФЕЛЬ: УПРАВЛЕНИЕ И ВИЗУАЛИЗАЦИЯ ===

let portfolioPieChart = null;
let portfolioBarChart = null;
let currentChartMode = 'ticker'; // 'ticker' или 'sector'

// === МОБИЛЬНЫЙ СЛОЙ (≤768px) ===
// Тот же брейкпоинт, что в css/styles.css раздел «21. Мобильная адаптация»
// и в js/heatmap.js. Раскладку страницы целиком ведёт CSS (карточки позиций
// вместо таблицы, сводка, модалки); JS решает только то, чего CSS не умеет:
//   • диаграммы — легенда круговой под кольцом, столбцы P&L набок;
//   • сортировка — <select> + кнопка направления вместо скрытой шапки.
// В тестах (node:vm без matchMedia) MQL отсутствует — мобильная ветка
// просто не включается.
const PORTFOLIO_MOBILE_MQL = (typeof window.matchMedia === 'function')
  ? window.matchMedia('(max-width: 768px)')
  : null;

function isPortfolioMobile() {
  return !!(PORTFOLIO_MOBILE_MQL && PORTFOLIO_MOBILE_MQL.matches);
}

// Пересечение брейкпоинта при открытом портфеле (телефон повернули из
// боковой ориентации, окно растянули): пересобираем диаграммы под новый
// режим. Слушаем саму media query, как теплокарта (js/heatmap.js): в
// некоторых окружениях смена вьюпорта проходит без события resize.
// Скрытый раздел не трогаем — Chart.js измерит холст при следующем открытии
// (navigateTo → loadPortfolio → renderPortfolioCharts).
function onPortfolioTierChange() {
  const page = document.getElementById('portfolio-page');
  if (!page || !page.classList.contains('active')) return;
  if (window.lastPortfolioData && window.Chart) renderPortfolioCharts(window.lastPortfolioData);
}
if (PORTFOLIO_MOBILE_MQL) {
  if (typeof PORTFOLIO_MOBILE_MQL.addEventListener === 'function') {
    PORTFOLIO_MOBILE_MQL.addEventListener('change', onPortfolioTierChange);
  } else if (typeof PORTFOLIO_MOBILE_MQL.addListener === 'function') {
    PORTFOLIO_MOBILE_MQL.addListener(onPortfolioTierChange); // старые Safari (< 14)
  }
}

// === ФОРМАТЫ ЧИСЕЛ (единые с таблицей watchlist) ===
// Раньше здесь были свои formatQuantity/formatPctRu — теперь общий
// formatQuantityRu/formatPctRu живут в js/utils.js (подключён раньше),
// как и trimTrailingZeros/autoPriceDecimals/formatPriceAuto.

// Класс и знак P&L по значению: рост зелёным, падение красным, ноль —
// нейтральным без знака «+» (ноль — не прибыль: прежде «+0 ₽» горело
// зелёным, как у позиций без движения цены)
function pnlClassOf(pnl) {
  return pnl > 0 ? 'text-green' : pnl < 0 ? 'text-red' : 'text-muted';
}
function pnlSignOf(pnl) {
  return pnl > 0 ? '+' : '';
}

// Средняя цена — максимум 2 знака после разделителя: средневзвешенное
// деление даёт длинный «хвост» (2423,7142857), облигационные котировки —
// 4 знака (99,1234). Исключение — цены дешевле полкопейки (< 0,005):
// округление до копеек дало бы «0,00 ₽» (дешёвая крипта) — для них
// остаётся адаптивная точность formatPriceAuto (js/utils.js)
function formatAvgPrice(price) {
  const n = Number(price);
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) return formatPriceAuto(price);
  return formatPriceAuto(Math.round(n * 100) / 100);
}

// === ЧИСЛОВЫЕ ПОЛЯ МОДАЛОК: ЗАПЯТАЯ КАК РАЗДЕЛИТЕЛЬ ===
// Поля количества/цен в модалках портфеля — текстовые с inputmode="decimal"
// (index.html, input[data-decimal]): type="number" принимает разделитель по
// локали браузера, и у en-браузера запятую не ввести вовсе. Санитайзер на
// вводе оставляет цифры и одну запятую (точку заменяет на запятую), native
// pattern подстраховывает на сабмите, parseDecimalField даёт число.

// «230.30», «230,30», «2 30» → «230,30»; «12,3,4» → «12,34»; мусор — долой
function sanitizeDecimalInput(raw) {
  let s = String(raw || '').replace(/\./g, ',').replace(/[^\d,]/g, '');
  const first = s.indexOf(',');
  if (first !== -1) s = s.slice(0, first + 1) + s.slice(first + 1).replace(/,/g, '');
  return s;
}

// Значение поля → число для арифметики: в полях запятая, parseFloat
// понимает только точку (230,30 без замены тихо давал бы «230»)
function parseDecimalField(raw) {
  const n = parseFloat(String(raw || '').replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}

// Привязка санитайзера к полям — один раз при загрузке скрипта (поля в
// статичном HTML, defer). Живой ввод проверяем на 'input': кривые символы
// не успевают «прожить» в поле даже до сабмита
function initDecimalInputs() {
  document.querySelectorAll('input[data-decimal]').forEach(inp => {
    if (inp.dataset.decimalWired) return;
    inp.dataset.decimalWired = '1';
    inp.addEventListener('input', () => {
      const clean = sanitizeDecimalInput(inp.value);
      if (clean !== inp.value) inp.value = clean;
    });
  });
}

window.setChartMode = function(mode) {
  currentChartMode = mode;

  // Активность переключателя — через CSS-класс: цвета берутся из токенов темы
  const btnTicker = document.getElementById('chart-mode-ticker');
  const btnSector = document.getElementById('chart-mode-sector');
  if (btnTicker) btnTicker.classList.toggle('active', mode !== 'sector');
  if (btnSector) btnSector.classList.toggle('active', mode === 'sector');

  // Кнопка автозаполнения секторов — только в режиме «По секторам»
  updateFillSectorsButton();

  if (window.lastPortfolioData && window.lastPortfolioData.positions) {
    renderPieChart(window.lastPortfolioData.positions);
  }
};

// === АВТОЗАПОЛНЕНИЕ СЕКТОРОВ (режим «По секторам») ===
// Сектор вводится вручную и по факту никто его не вводит — режим показывал
// один сплошной «Не указан». Бэкенд (/api/portfolio/fill-sectors) проставляет
// секторы из справочника отчётности (банки/биржи — финансовый сектор,
// нефтегаз — энергетика, софт/платформы — ИТ…); тикеры вне справочника
// остаются «Не указан». Кнопка видна в режиме «По секторам», пока есть
// незаполненные позиции.

function updateFillSectorsButton() {
  const btn = document.getElementById('fill-sectors-btn');
  if (!btn) return;
  const positions = (window.lastPortfolioData || {}).positions || [];
  const hasUnspecified = positions.some(p => !p.sector || p.sector === 'Не указан');
  btn.hidden = !(currentChartMode === 'sector' && hasUnspecified);
}

window.fillSectors = async function() {
  try {
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolio/fill-sectors', { method: 'POST' }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    const data = await res.json();
    const updated = Array.isArray(data.updated) ? data.updated : [];
    const missed = Array.isArray(data.missed) ? data.missed : [];
    if (updated.length) {
      await loadPortfolio();
      log(`Секторы заполнены из справочника: ${updated.map(u => u.symbol).join(', ')}`, 'success');
    }
    if (missed.length) {
      log(`Справочник не знает сектора: ${missed.join(', ')} — укажите вручную`, 'info');
    }
    if (!updated.length && !missed.length) {
      log('Все секторы уже заполнены', 'info');
    }
  } catch (error) {
    console.error('Ошибка заполнения секторов:', error);
    log('Не удалось заполнить секторы: ' + error.message, 'error');
  }
};

// Загрузка данных портфеля. opts.silent — тихий тик авт refresh
// (refreshPortfolioLive): при сбое сети таблица не затирается «Ошибкой
// загрузки данных» — на экране остаются последние успешные данные
// === ПОРТФЕЛИ: ПЕРЕКЛЮЧАТЕЛЬ И УПРАВЛЕНИЕ (клон селектора списков watchlist) ===
// Раздел ведёт несколько именованных портфелей («Портфель РФ», «Крипта», …):
// позиции и журнал сделок лежат на бэкенде с portfolio_id (составной PK
// portfolio_id+symbol), активный выбор — в localStorage. UI — тот же
// кастомный дропдаун, что у списков watchlist (образец — populateListSelector
// в state.js); клики ведёт initPortfolioSelector в main.js. Бейдж «в
// портфеле» в алертах и метки сделок на графике — глобальные по всем
// портфелям (loadPortfolioSymbols / журнал без фильтра), им переключение
// безразлично.

const PORTFOLIO_ACTIVE_KEY = 'portfolio_active_id';

window.activePortfolioId = (() => {
  try { return localStorage.getItem(PORTFOLIO_ACTIVE_KEY) || 'default'; }
  catch (e) { return 'default'; }  // localStorage недоступен — выбор не переживёт перезагрузку
})();

function setActivePortfolioId(id) {
  window.activePortfolioId = id;
  try { localStorage.setItem(PORTFOLIO_ACTIVE_KEY, id); } catch (e) { /* приватный режим */ }
}

window.portfolios = [];  // [{id, name, position, position_count}] — кеш для селектора

// query-параметр активного портфеля для всех CRUD-запросов раздела
function portfolioQuery(extra) {
  const q = `portfolio_id=${encodeURIComponent(window.activePortfolioId || 'default')}`;
  return extra ? `${q}&${extra}` : q;
}

window.loadPortfolios = async function() {
  try {
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolios', {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.portfolios = Array.isArray(data.portfolios) ? data.portfolios : [];
    // Сохранённый id мог пропасть (портфель удалили на другом устройстве) —
    // откатываемся на первый из списка, чтобы раздел не остался без контекста
    if (!(window.portfolios || []).some(p => p.id === window.activePortfolioId)
        && (window.portfolios || []).length) {
      setActivePortfolioId(window.portfolios[0].id);
    }
    renderPortfolioSelector();
  } catch (e) {
    console.error('Ошибка загрузки списка портфелей:', e);
  }
};

window.renderPortfolioSelector = function() {
  const wrap = document.getElementById('portfolio-selector');
  if (!wrap) return;
  wrap.dataset.value = window.activePortfolioId;
  const toggle = wrap.querySelector('#portfolio-selector-toggle');
  const menu = wrap.querySelector('#portfolio-selector-menu');
  if (!toggle || !menu) return;

  // esc — единый escapeHtml из js/utils.js (подключён раньше portfolio.js)
  const esc = (s) => window.escapeHtml(s);
  // Без счётчика позиций: название портфеля — только имя (счётчики в
  // списках watchlist смотрятся уместно, а здесь пользователь просил
  // чистое имя; число бумаг видно в карточке «Количество позиций»)
  const entryName = (pf) => esc(pf.name);

  let htmlMenu = '';
  for (const pf of window.portfolios) {
    const selected = pf.id === window.activePortfolioId;
    htmlMenu += `<div class="list-option${selected ? ' selected' : ''}" role="option"`
      + ` aria-selected="${selected}" data-portfolio-id="${esc(pf.id)}"`
      + ` title="${entryName(pf)}"><span class="list-option-name">${entryName(pf)}</span></div>`;
  }
  // Действия внизу меню — как у списков watchlist (add-list/rename-list/
  // delete-list в populateListSelector); маршрутизация по data-action в
  // initPortfolioSelector (main.js)
  htmlMenu += '<div class="list-selector-sep"></div>'
    + '<button type="button" class="list-action" data-action="create-portfolio" title="Создать новый портфель">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>'
    + '<span>Создать портфель</span></button>'
    + '<button type="button" class="list-action" data-action="rename-portfolio" title="Переименовать выбранный портфель">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>'
    + '<span>Переименовать</span></button>'
    + '<button type="button" class="list-action list-action-danger" data-action="delete-portfolio" title="Удалить текущий портфель вместе с позициями и журналом">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>'
    + '<span>Удалить портфель</span></button>';

  const active = (window.portfolios || []).find(p => p.id === window.activePortfolioId);
  toggle.innerHTML = `<span class="list-option-name">${entryName(active || { name: window.activePortfolioId, position_count: 0 })}</span><span class="list-selector-caret">▾</span>`;
  menu.innerHTML = htmlMenu;
  toggle.setAttribute('aria-expanded', String(menu.classList.contains('open')));
};

window.closePortfolioSelector = function() {
  const wrap = document.getElementById('portfolio-selector');
  if (!wrap) return;
  wrap.querySelector('#portfolio-selector-menu')?.classList.remove('open');
  wrap.querySelector('#portfolio-selector-toggle')?.setAttribute('aria-expanded', 'false');
};

window.switchPortfolio = function(id) {
  if (!id || id === window.activePortfolioId) return;
  setActivePortfolioId(id);
  renderPortfolioSelector();
  // Сортировка сбрасывается: колонки «цена/P&L» — данные другого портфеля
  // (switchList сбрасывает сортировку watchlist по той же причине)
  portfolioSort = { field: null, direction: 'asc' };
  updatePortfolioSortHeaders();
  // Фильтр бумаг — к «Все»: в новом портфеле облигаций может не быть,
  // пустая таблица «под фильтром» выглядела бы как сломанный портфель
  portfolioKindFilter = 'all';
  syncPortfolioKindButtons();
  loadPortfolio();
  loadOpsHistory();  // лента «История операций» — журнал активного портфеля
};

window.createPortfolio = async function() {
  const name = (window.prompt('Название нового портфеля (например «Крипта»):') || '').trim();
  if (!name) return;  // отмена или пустое название
  try {
    const id = `pf_${Date.now()}`;
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name })
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    await loadPortfolios();
    switchPortfolio(id);
    log(`Портфель создан: ${name}`, 'success');
  } catch (e) {
    console.error('Ошибка создания портфеля:', e);
    alert('Не удалось создать портфель: ' + e.message);
  }
};

window.renamePortfolio = async function() {
  const active = (window.portfolios || []).find(p => p.id === window.activePortfolioId);
  if (!active) return;
  const name = ((window.prompt('Новое название портфеля:', active.name)) || '').trim();
  if (!name || name === active.name) return;
  try {
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolios/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portfolio_id: active.id, name })
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    await loadPortfolios();
    log(`Портфель переименован: ${name}`, 'success');
  } catch (e) {
    console.error('Ошибка переименования портфеля:', e);
    alert('Не удалось переименовать портфель: ' + e.message);
  }
};

window.deletePortfolio = async function() {
  const active = (window.portfolios || []).find(p => p.id === window.activePortfolioId);
  if (!active) return;
  const n = typeof active.position_count === 'number' ? active.position_count : 0;
  // confirm вместо модалки — тот же уровень, что удаление позиции/списка
  if (!confirm(
      `Удалить портфель «${active.name}»?\n\n`
      + `Позиции (${n} шт), журнал сделок и журнал выплат портфеля будут удалены вместе с ним.\n`
      + `Действие необратимо.`)) {
    return;
  }
  try {
    const res = await window.fetchWithTimeout(
      `${API_BASE}/api/portfolios/${encodeURIComponent(active.id)}`, {
        method: 'DELETE'
      }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    await loadPortfolios();  // внутри — откат activePortfolioId на первый, если удалили активный
    loadPortfolio();
    window.loadPortfolioSymbols(true);  // состав позиций по всем портфелям сменился
    log(`Портфель удалён: ${active.name}`, 'success');
  } catch (e) {
    console.error('Ошибка удаления портфеля:', e);
    alert('Не удалось удалить портфель: ' + e.message);
  }
};

window.loadPortfolio = async function(opts) {
  const silent = !!(opts && opts.silent);
  try {
    const response = await window.fetchWithTimeout(
      API_BASE + '/api/portfolio?' + portfolioQuery(), {}, 30000);
    if (!response.ok) throw new Error('Failed to load portfolio');

    const data = await response.json();
    window.lastPortfolioData = data;
    // Имена облигаций из снимка — в запомненные (подписи журналов, см.
    // journalSymbolLabel): бумага может быть продана, а её история остаётся.
    // Таблица операций могла отрисоваться раньше снимка (журналы читаются
    // быстрее котировок) или в снимке появилась новая облигация —
    // переподписываем её и фильтр тикеров
    const namesChanged = rememberBondNames(data.positions);
    if (namesChanged || opsRenderedWithoutPortfolio) refreshOpsLabels();
    renderPortfolio(data);
    updatePortfolioSummary(data);
    renderPortfolioCharts(data);
  } catch (error) {
    console.error('Ошибка загрузки портфеля:', error);
    if (silent) return;
    document.getElementById('portfolio-tbody').innerHTML =
      '<tr><td colspan="9" class="empty-state">Ошибка загрузки данных</td></tr>';
  }
};

// Тихий тик авт refresh — ветка общего таймера цен (main.js, startAutoRefresh;
// тот же интервал, что у watchlist, по умолчанию 15 с). Работает только пока
// открыт раздел портфеля; ввод пользователя не прерывается (фокус-гвардия
// в main.js). Данные на экране всегда «живые», без кнопки «Обновить»
window.refreshPortfolioLive = function() {
  const page = document.getElementById('portfolio-page');
  if (!page || !page.classList.contains('active')) return;
  if (!window.lastPortfolioData) return; // первая загрузка — не тихая, она уже идёт
  return loadPortfolio({ silent: true });
};

// === СВЯЗЬ ПОРТФЕЛЯ С АЛЕРТАМИ (таблица price_alerts связана по symbol) ===

// Базовый тикер без префикса источника ('MOEX:SBER' -> 'SBER').
// Портфель хранит символы как их ввёл пользователь (часто без 'MOEX:'),
// а watchlist/алерты — с префиксом, поэтому связка «в позиции есть
// алерт» / «тикер есть в портфеле» идёт по базовому тикеру
// (зеркало backend/services/portfolio_service.py base_ticker).
window.portfolioBaseTicker = function(symbol) {
  const s = String(symbol || '').replace(/\s+/g, '').toUpperCase();
  const i = s.lastIndexOf(':');
  return i >= 0 ? s.slice(i + 1) : s;
};

// Кеш символов позиций (GET /api/portfolio-symbols — лёгкий запрос без
// котировок): бейдж «в портфеле» в модалке алерта не должен ждать полный
// /api/portfolio, который тянет живые цены через внешние API
window.portfolioSymbols = [];
window.portfolioSymbolsLoaded = false;

window.loadPortfolioSymbols = async function(force) {
  if (!force && window.portfolioSymbolsLoaded) return window.portfolioSymbols;
  try {
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolio-symbols', {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.portfolioSymbols = Array.isArray(data.symbols) ? data.symbols : [];
    window.portfolioSymbolsLoaded = true;
  } catch (e) {
    console.error('Ошибка загрузки символов портфеля:', e);
  }
  return window.portfolioSymbols;
};

window.isInPortfolio = function(symbol) {
  const base = window.portfolioBaseTicker(symbol);
  return (window.portfolioSymbols || []).some(s => window.portfolioBaseTicker(s) === base);
};

// Бейдж «в портфеле» в заголовке модалки алерта — вызывается из ui.js
// (openAlertModal) после показа модалки
window.updateAlertPortfolioBadge = async function(symbol) {
  const badge = document.getElementById('alert-portfolio-badge');
  if (!badge) return;
  await window.loadPortfolioSymbols();
  // Модалку могли закрыть/переключить, пока грузился кеш
  const badgeNow = document.getElementById('alert-portfolio-badge');
  if (!badgeNow) return;
  badgeNow.hidden = !window.isInPortfolio(symbol);
};

// === КРОСС-ССЫЛКИ С ДРУГИМИ РАЗДЕЛАМИ ===
// Портфель ↔ Watchlist ↔ алерты: клик по тикеру из таблицы портфеля
// открывает его график в watchlist, из строки позиции создаётся алерт,
// из watchlist тикер отправляется в форму добавления позиции. Паттерн —
// openHeatmapSymbol (js/heatmap.js) и openReportsForTicker (js/reports.js).

// Клик по тикеру в таблице портфеля → график в Watchlist. Отличие от
// теплокарты: портфель хранит символы как их ввели (часто без префикса
// 'MOEX:'), а watchlist — с префиксом, поэтому списки ищем по базовому
// тикеру (portfolioBaseTicker), а в график открываем найденное написание
// списка. Активный список проверяется первым (как openHeatmapSymbol).
window.openPortfolioTickerInWatchlist = function(symbol) {
  const base = window.portfolioBaseTicker(symbol);
  if (!base) return;
  window.navigateTo('watchlist');
  const lists = (window.appState && window.appState.lists) || {};
  const findInList = (listId) => {
    const list = lists[listId];
    if (!list || !Array.isArray(list.tickers)) return null;
    return list.tickers.find(t => window.portfolioBaseTicker(t) === base) || null;
  };
  const activeId = window.appState && window.appState.activeListId;
  let matched = activeId ? findInList(activeId) : null;
  let listId = matched ? activeId : null;
  if (!matched) {
    for (const id of Object.keys(lists)) {
      if (id.startsWith('fav_')) continue; // избранные — виртуальные списки
      const m = findInList(id);
      if (m) { matched = m; listId = id; break; }
    }
  }
  if (!matched || !listId) {
    log(`Тикер ${base} не найден в списках watchlist`, 'error');
    return;
  }
  if (listId !== window.appState.activeListId) {
    window.switchList(listId);
    // Выбор переустанавливается после sync-ответа: переключение могло
    // вернуть активный тикер списка из БД (race-guard теплокарты)
    Promise.resolve(window.syncListWithDb(listId)).then(() => {
      const l = window.appState.lists[listId];
      if (l && window.appState.activeListId === listId) l.activeSymbol = matched;
    });
  } else {
    const l = window.appState.lists[listId];
    if (l) l.activeSymbol = matched;
  }
  // immediate=true — без дебаунса 400 мс: выбор должен успеть до sync-ответа
  window.setActiveSymbolInDb(listId, matched, true);
  if (typeof window.createChart === 'function') window.createChart(matched);
};

// Клик по облигации в таблице портфеля → карточка бумаги в разделе
// «Облигации» (js/bonds.js openBondsForSecid — pendingSecid): график по
// SECID не построить, поэтому не watchlist, а карточка с купонами,
// амортизацией и офертами. Портфель хранит SECID как ввели («SU26238RMFS4»,
// часто с префиксом 'MOEX:') — в раздел уходит базовое написание.
window.openPortfolioBondInBonds = function(symbol) {
  const base = window.portfolioBaseTicker(symbol);
  if (!base) return;
  if (typeof window.openBondsForSecid === 'function') {
    window.openBondsForSecid(base);
  } else {
    log('Раздел «Облигации» недоступен', 'error');
  }
};

// «Добавить в портфель» из контекстного меню watchlist (ui.js rowMenuItems):
// переход в раздел и открытая форма с подставленным тикером (написание
// watchlist с префиксом — оно и останется в портфеле; дубли написания
// отсечёт confirm в savePosition). Паттерн — openReportsForTicker
// (js/reports.js), но pending-трюк не нужен: форма не зависит от загрузки
// данных раздела. Фокус — на количестве: тикер вводить не нужно.
window.openPortfolioAddForTicker = function(symbol) {
  const clean = String(symbol || '').replace(/\s+/g, '').toUpperCase();
  if (!clean) return;
  window.navigateTo('portfolio');
  window.openAddPositionModal();
  const field = document.getElementById('position-symbol');
  if (field) field.value = clean;
  const qty = document.getElementById('position-quantity');
  if (qty && typeof qty.focus === 'function') qty.focus();
};

// === СОРТИРОВКА ТАБЛИЦЫ ПОЗИЦИЙ ===
// Клик по заголовку (th[data-sort]) переключает asc → desc → asc. Состояние
// — модульная переменная: loadPortfolio перерисовывает tbody при каждом
// обновлении цен/сделок, сортировка переживает их автоматически. Стрелки и
// подсветка — те же классы .column-header/.sort-icon, что у заголовков
// watchlist (ui.js resetSortHeaders трогает ВСЕ .column-header на странице,
// поэтому подсветку портфеля обновляем отдельной скоуп-функцией).

let portfolioSort = { field: null, direction: 'asc' };

// SVG-стрелки сортировки — тот же набор, что в разметке заголовков watchlist
// (index.html .column-header): neutral видна по hover, up/down — по data-dir.
// Заголовки портфеля статичны, поэтому иконки инжектим из JS, а не дублируем
// в HTML восемь раз.
const PORTFOLIO_SORT_ICONS = '<span class="sort-icon">'
  + '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="sort-icon-dir-neutral"><path d="m18 15-6-6-6 6"/><path d="m6 9 6 6 6-6"/></svg>'
  + '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="sort-icon-dir-up"><polyline points="18 15 12 9 6 15"></polyline></svg>'
  + '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="sort-icon-dir-down"><polyline points="6 9 12 15 18 9"></polyline></svg>'
  + '</span>';

// Значение колонки для сортировки. Стоимость/вес считаем на месте — они
// производные (quantity × current_price), отдельного поля у позиции нет
const PORTFOLIO_SORT_GETTERS = {
  ticker: (p) => window.portfolioBaseTicker(p.symbol),
  quantity: (p) => p.quantity,
  avg_price: (p) => p.avg_price,
  current_price: (p) => p.current_price,
  value: (p) => (p.quantity || 0) * (p.current_price || 0),
  weight_pct: (p) => p.weight_pct,
  pnl: (p) => p.pnl,
  pnl_pct: (p) => p.pnl_pct,
};

// Копия с сортировкой (исходный порядок data.positions не трогаем).
// Позиция без числа (цена не подтянулась, weight_pct нет) уходит в конец
// при любом направлении: «нет данных» не должно выигрывать сортировку,
// поэтому -Infinity из заглушек не годится. Тикеры — localeCompare
// с natural-числами
function sortPortfolioPositions(positions) {
  const get = PORTFOLIO_SORT_GETTERS[portfolioSort.field];
  if (!get) return positions;
  const dir = portfolioSort.direction === 'desc' ? -1 : 1;
  return [...positions].sort((a, b) => {
    const va = get(a), vb = get(b);
    if (typeof va === 'string' || typeof vb === 'string') {
      return String(va).localeCompare(String(vb), undefined,
        { numeric: true, sensitivity: 'base' }) * dir;
    }
    const na = Number.isFinite(va) ? va : null;
    const nb = Number.isFinite(vb) ? vb : null;
    if (na === null && nb === null) return 0;
    if (na === null) return 1;   // без значения — в конец
    if (nb === null) return -1;
    return (na - nb) * dir;
  });
}

// === ФИЛЬТР БУМАГ: ВСЕ / АКЦИИ / ОБЛИГАЦИИ ===
// Бэкенд тип инструмента не хранит (positions: symbol/quantity/avg_price/
// sector), облигации распознаём по тикеру Мосбиржи: код выпуска длинный
// (≥4 символов) и кончается номером выпуска цифрой — ОФЗ (SU26238RMFS4),
// корпоративные (SBER03, ДОМРФ02); акции, фонды и валютные пары не кончаются
// цифрой вовсе либо короче (акция X5 — известный тикер с цифрой на конце).
// Префиксные бумаги других источников (US:AAPL, BINANCE:BTCUSDT) — не
// облигации. Всё, что не облигация, остаётся во «Акциях» (фонды, крипта):
// ни одна бумага не должна молча пропасть из обоих фильтров.
let portfolioKindFilter = 'all'; // 'all' | 'stock' | 'bond'

// Облигация ли это (по тикеру — см. блок выше)
function isBondSymbol(symbol) {
  const base = window.portfolioBaseTicker(String(symbol || ''));
  return base.length >= 4 && /\d$/.test(base);
}

// Позиции в рамках выбранного фильтра (копия не нужна: .filter уже даёт новый
// массив, сортировка ниже его не боится — исходный data.positions не трогаем)
function filterPortfolioByKind(positions) {
  if (portfolioKindFilter === 'all') return positions;
  const wantBond = portfolioKindFilter === 'bond';
  return positions.filter(p => isBondSymbol(p.symbol) === wantBond);
}

// Состояние кнопок фильтра (index.html #portfolio-kind-switch): активная
// пилюля — через CSS-класс, цвета из токенов темы (как setChartMode)
function syncPortfolioKindButtons() {
  document.querySelectorAll('#portfolio-kind-switch [data-kind]').forEach(b => {
    b.classList.toggle('active', b.dataset.kind === portfolioKindFilter);
  });
}

// Переключение фильтра (кнопки «Все / Акции / Облигации», onclick в
// index.html): перерисовка строк таблицы. Сводка и диаграммы остаются
// по всему портфелю — фильтр про список бумаг, не про состав портфеля.
// Сортировка при этом не сбрасывается: порядок колонок сохраняется
window.setPortfolioKindFilter = function(kind) {
  if (kind !== 'all' && kind !== 'stock' && kind !== 'bond') return;
  if (kind === portfolioKindFilter) return;
  portfolioKindFilter = kind;
  syncPortfolioKindButtons();
  if (window.lastPortfolioData) renderPortfolio(window.lastPortfolioData);
  log(`Фильтр бумаг: ${kind === 'bond' ? 'облигации' : kind === 'stock' ? 'акции' : 'все'}`, 'info');
};

// Подсветка заголовков только таблицы портфеля — сброс чужой подсветки
// watchlist недопустим (см. resetSortHeaders в ui.js)
function updatePortfolioSortHeaders() {
  document.querySelectorAll('.portfolio-table .column-header').forEach(h => {
    const active = h.dataset.sort === portfolioSort.field;
    h.classList.toggle('active', active);
    if (active) h.dataset.dir = portfolioSort.direction;
    else delete h.dataset.dir;
  });
  syncPortfolioSortControls();
}

// Мобильные контролы сортировки — в том же состоянии, что и заголовки:
// значение <select> = поле (пустое — «По порядку»), стрелка кнопки
// направления — нейтральная «⇅» без поля и ↑/↓ с ним (data-dir), без поля
// кнопка гаснет. Зовётся из updatePortfolioSortHeaders: любая смена
// сортировки (заголовок или select) проходит через неё, второй точки
// синхронизации нет.
function syncPortfolioSortControls() {
  const select = document.getElementById('portfolio-sort-select');
  if (select) select.value = portfolioSort.field || '';
  const dirBtn = document.getElementById('portfolio-sort-dir');
  if (!dirBtn) return;
  const hasField = !!portfolioSort.field;
  const dirLabel = portfolioSort.direction === 'desc' ? 'по убыванию' : 'по возрастанию';
  dirBtn.disabled = !hasField;
  dirBtn.dataset.dir = hasField ? portfolioSort.direction : 'none';
  dirBtn.title = hasField
    ? `Сейчас ${dirLabel}. Нажмите, чтобы сменить направление`
    : 'Направление сортировки';
  dirBtn.setAttribute('aria-label', dirBtn.title);
}

// Применяет сортировку: единый финал для заголовка таблицы (клик) и
// мобильных контролов (select / кнопка направления) — подсветка, перерисовка
// строк и запись в журнал всегда идут вместе
function applyPortfolioSort(next) {
  portfolioSort = next;
  updatePortfolioSortHeaders();
  if (window.lastPortfolioData) renderPortfolio(window.lastPortfolioData);
  log(portfolioSort.field
    ? `Сортировка портфеля: ${portfolioSort.field} (${portfolioSort.direction === 'asc' ? 'по возрастанию' : 'по убыванию'})`
    : 'Сортировка портфеля сброшена', 'info');
}

// Оборачивает содержимое th[data-sort] в .column-header со стрелками и
// вешает клик. Вызывается один раз при загрузке скрипта (defer — таблица
// в статичном HTML уже распарсена)
function initPortfolioTableSort() {
  const sortSelect = document.getElementById('portfolio-sort-select');
  document.querySelectorAll('.portfolio-table th[data-sort]').forEach(th => {
    if (th.dataset.sortWired) return;
    th.dataset.sortWired = '1';
    const field = th.dataset.sort;
    const label = th.textContent.trim();
    // Мобильный <select>: варианты — из тех же заголовков (порядок и подписи
    // совпадают с шапкой таблицы), списки не расходятся
    if (sortSelect) sortSelect.add(new Option(label, field));
    const header = document.createElement('div');
    header.className = 'column-header';
    header.dataset.sort = field;
    header.innerHTML = label + PORTFOLIO_SORT_ICONS; // свой статичный текст + константа
    th.textContent = '';
    th.appendChild(header);
    header.addEventListener('click', () => {
      // Первое нажатие — по возрастанию, повторное разворачивает
      applyPortfolioSort(portfolioSort.field === field
        ? { field, direction: portfolioSort.direction === 'asc' ? 'desc' : 'asc' }
        : { field, direction: 'asc' });
    });
  });
  initPortfolioSortControls(sortSelect);
}

// Мобильная сортировка (≤768px, разметка — index.html .portfolio-sort):
// <select> выбирает поле («По порядку» = пустое значение — порядок
// с бэкенда), кнопка рядом разворачивает направление. Новое поле всегда
// начинается по возрастанию — как первый клик по заголовку.
function initPortfolioSortControls(sortSelect) {
  if (sortSelect && !sortSelect.dataset.sortWired) {
    sortSelect.dataset.sortWired = '1';
    sortSelect.addEventListener('change', () => {
      const field = sortSelect.value;
      if (!field) applyPortfolioSort({ field: null, direction: 'asc' });
      else if (portfolioSort.field !== field) applyPortfolioSort({ field, direction: 'asc' });
    });
  }
  const dirBtn = document.getElementById('portfolio-sort-dir');
  if (dirBtn && !dirBtn.dataset.sortWired) {
    dirBtn.dataset.sortWired = '1';
    dirBtn.addEventListener('click', () => {
      if (!portfolioSort.field) return;
      applyPortfolioSort({
        field: portfolioSort.field,
        direction: portfolioSort.direction === 'asc' ? 'desc' : 'asc',
      });
    });
  }
  // Исходное состояние контролов — из portfolioSort, а не из разметки
  syncPortfolioSortControls();
}
initPortfolioTableSort();
initDecimalInputs();
syncPortfolioKindButtons(); // активная пилюля фильтра соответствует значению по умолчанию

// === ПОДПИСИ ПОЗИЦИЙ (таблица и диаграммы — один источник) ===
// Бэкенд присылает короткое имя ISS только для облигаций (pos.name,
// «Сибур Х1Р06»): их SECID «RU000A10B4X6» нечитаем, в таблице и на
// диаграммах облигации подписаны именем. Признак «облигация» для позиций,
// добавленных до имени в ответе — isBondTicker (тикер выбран из поиска
// как облигация). Раньше диаграммы брали сырой тикер после ':' и для
// облигаций показывали SECID — подписи расходились с таблицей позиций.

function positionBaseTicker(pos) {
  const parts = String(pos.symbol || '').split(':');
  return parts.length > 1 ? parts[1] : pos.symbol;
}

function isBondPosition(pos) {
  return !!pos.name
    || (typeof window.isBondTicker === 'function'
      && window.isBondTicker(positionBaseTicker(pos)));
}

function positionLabel(pos) {
  const base = positionBaseTicker(pos);
  return (isBondPosition(pos) && pos.name) ? pos.name : base;
}

// === ПОДПИСИ БУМАГ В ЖУРНАЛАХ (лента «История операций», модалки сделок) ===
// Журналы (сделки, выплаты) хранят SECID («SU26249RMFS1»), а облигации в
// таблице позиций подписаны коротким именем ISS («ОФЗ 26249», positionLabel).
// Лента и модалки берут подпись из снимка портфеля (window.lastPortfolioData),
// а для бумаг, которых в позициях уже нет (проданная облигация в истории
// операций), — из запомненных имён: имена запоминаются при каждой загрузке
// портфеля и переживают перезагрузку страницы (localStorage), иначе закрытая
// облигация показывалась бы SECID'ом.
const BOND_NAMES_LS_KEY = 'portfolioBondNames';
let bondNames = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(BOND_NAMES_LS_KEY) || '{}');
    return (v && typeof v === 'object') ? v : {};
  } catch (e) { return {}; }
})();

function rememberBondNames(positions) {
  let changed = false;
  (positions || []).forEach(pos => {
    // name с бэкенда приходит только облигациям — сам факт имени и есть признак
    if (pos && pos.name && bondNames[pos.symbol] !== pos.name) {
      bondNames[pos.symbol] = pos.name;
      changed = true;
    }
  });
  if (changed) {
    try { localStorage.setItem(BOND_NAMES_LS_KEY, JSON.stringify(bondNames)); } catch (e) { /* приватный режим */ }
  }
  return changed;
}

// Подпись символа журнала: имя облигации («ОФЗ 26249») или сам тикер —
// та же подпись, что в таблице позиций (positionLabel), для бумаг вне позиций
// — запомненное имя, для акций — базовый тикер
function journalSymbolLabel(symbol) {
  const pos = ((window.lastPortfolioData || {}).positions || [])
    .find(p => p.symbol === symbol);
  if (pos) return positionLabel(pos);
  return bondNames[symbol] || positionBaseTicker({ symbol });
}

// Отрисовка таблицы позиций
function renderPortfolio(data) {
  const tbody = document.getElementById('portfolio-tbody');

  if (!data.positions || data.positions.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state">Портфель пуст. Добавьте первую позицию!</td></tr>';
    return;
  }

  // Фильтр бумаг (Все / Акции / Облигации) поверх сортировки: колонки
  // сортируют видимый список, портфель целиком никуда не денется
  const visiblePositions = filterPortfolioByKind(data.positions);
  if (visiblePositions.length === 0) {
    const kindLabel = portfolioKindFilter === 'bond' ? 'облигаций' : 'акций';
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state">Под фильтр «${kindLabel}» не попала ни одна бумага</td></tr>`;
    return;
  }

  tbody.innerHTML = sortPortfolioPositions(visiblePositions).map(pos => {
    const pnlClass = pnlClassOf(pos.pnl);
    const pnlSign = pnlSignOf(pos.pnl);
    // esc — единый escapeHtml из js/utils.js
    const esc = (s) => window.escapeHtml(s);

    // === ЛОГИКА ДЛЯ ЛОГОТИПА (как в watchlist) ===
    const baseTicker = positionBaseTicker(pos); // Убираем "MOEX:"

    const logoInnerHtml = buildLogoHtml(pos.symbol, baseTicker, null);
    // ==============================================

    // Облигации: подпись — короткое имя ISS (positionLabel), клик по имени
    // открывает карточку бумаги в разделе «Облигации» (openPortfolioBondInBonds):
    // график по SECID не построить, а карточка даст купоны/оферты/погашение.
    const isBond = isBondPosition(pos);
    const tickerLabel = positionLabel(pos);
    const bondCellTitle = `«${tickerLabel}» (${baseTicker}) — открыть в разделе «Облигации»`;
    const tickerCellHtml = isBond
      ? `<div class="portfolio-ticker-cell" role="button" tabindex="0"
             onclick="openPortfolioBondInBonds('${pos.symbol}')"
             onkeydown="if(event.key==='Enter')openPortfolioBondInBonds('${pos.symbol}')"
             title="${esc(bondCellTitle)}">
           <div class="ticker-logo-container">${logoInnerHtml}</div>
           <strong>${esc(tickerLabel)}</strong>
         </div>`
      : `<!-- Клик по тикеру открывает график в Watchlist (как клик по плитке
               теплокарты): openPortfolioTickerInWatchlist ищет тикер по
               базовому написанию и открывает написание списка -->
         <div class="portfolio-ticker-cell" role="button" tabindex="0"
              onclick="openPortfolioTickerInWatchlist('${pos.symbol}')"
              onkeydown="if(event.key==='Enter')openPortfolioTickerInWatchlist('${pos.symbol}')"
              title="Открыть график в Watchlist">
           <div class="ticker-logo-container">${logoInnerHtml}</div>
           <strong>${esc(baseTicker)}</strong>
         </div>`;

    // Классы колонок .pos-* и data-label — мобильный слой (styles.css, раздел
    // «21»): на телефоне строка превращается в карточку, подпись ячейки CSS
    // берёт из data-label. На десктопе они ничего не значат — подписи даёт
    // шапка таблицы. P&L в карточке стоит без видимой подписи (как в брокерских
    // приложениях: сумма и процент справа цветом прибыли/убытка), поэтому
    // для скринридеров подпись спрятана внутри ячейки.
    return `
      <tr data-symbol="${pos.symbol}">
        <td class="pos-ticker">${tickerCellHtml}</td>
        <td class="pos-qty" data-label="Кол-во">${formatQuantityRu(pos.quantity)}</td>
        <!-- Текущая цена — с адаптивной точностью (formatPriceAuto):
             дешёвая крипта при .toFixed(2) показывалась «0,00 ₽».
             Средняя — максимум 2 знака (formatAvgPrice, см. выше) -->
        <td class="pos-avg" data-label="Средняя"><strong>${formatAvgPrice(pos.avg_price)} ₽</strong></td>
        <td class="pos-price" data-label="Текущая">${formatPriceAuto(pos.current_price)} ₽</td>
        <td class="pos-value" data-label="Стоимость">${formatPriceAuto(pos.quantity * pos.current_price)} ₽</td>
        <!-- Вес без данных — «—», не «0,00%»: ноль здесь означал бы «позиция
             ничего не весит», а не «цена не подтянулась» -->
        <td class="pos-weight" data-label="Доля">${pos.weight_pct != null ? formatPctRu(pos.weight_pct) : '—'}%</td>
        <td class="pos-pnl ${pnlClass}"><span class="visually-hidden">Прибыль/убыток: </span>${pnlSign}${formatPriceAuto(pos.pnl)} ₽</td>
        <td class="pos-pnl-pct ${pnlClass}"><span class="visually-hidden">Прибыль/убыток, %: </span><span class="pnl-badge">${pnlSign}${formatPctRu(pos.pnl_pct)}%</span></td>
        <td class="pos-actions">
          <button class="btn-icon deals" onclick="openDealsModal('${pos.symbol}')" title="История сделок">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v2a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2"></path>
              <line x1="8" y1="9" x2="16" y2="9"></line>
              <line x1="8" y1="13" x2="12" y2="13"></line>
            </svg>
          </button>
          <button class="btn-icon edit" onclick="openEditPositionModal('${pos.symbol}')" title="Изменить позицию (количество, средняя цена, сектор)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path>
              <path d="m15 5 4 4"></path>
            </svg>
          </button>
          <button class="btn-icon delete" onclick="deletePosition('${pos.symbol}')" title="Удалить">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

// Обновление сводной статистики. Форматы — те же, что в таблице позиций:
// formatPriceAuto для рублей («69 627,02 ₽» вместо «69627.02 ₽»),
// formatPctRu для процентов; нулевой P&L — нейтральным без знака
function updatePortfolioSummary(data) {
  document.getElementById('total-value').textContent = `${formatPriceAuto(data.total_value)} ₽`;
  document.getElementById('total-invested').textContent = `${formatPriceAuto(data.total_invested)} ₽`;

  const pnlEl = document.getElementById('total-pnl');
  const pnlPctEl = document.getElementById('total-pnl-pct');

  const pnlSign = pnlSignOf(data.total_pnl);
  const pnlClass = pnlClassOf(data.total_pnl);
  pnlEl.textContent = `${pnlSign}${formatPriceAuto(data.total_pnl)} ₽`;
  pnlEl.className = `value ${pnlClass}`;

  pnlPctEl.textContent = `${pnlSign}${formatPctRu(data.total_pnl_pct)}%`;
  pnlPctEl.className = `sub-value ${pnlClass}`;

  // Выплаты («Дивиденды и купоны»): сумма + разбивка. Поля новые —
  // бэкенд без них (старый кеш страницы) даёт undefined, показываем «—»
  const income = data.total_income || 0;
  const divs = data.income_dividends || 0;
  const cups = data.income_coupons || 0;
  document.getElementById('total-income').textContent = `${formatPriceAuto(income)} ₽`;
  document.getElementById('total-income-split').textContent =
    (divs || cups) ? `дивиденды ${formatPriceAuto(divs)} · купоны ${formatPriceAuto(cups)}` : '—';

  // «Реальный итог»: стоимость бумаг + весь заработанный кэш (реализованный
  // P&L закрытых сделок + дивиденды/купоны). Подпись — полный результат
  // портфеля в рублях и процентах, раскраска по знаку (ноль нейтрален)
  document.getElementById('total-value-real').textContent =
    `${formatPriceAuto(data.total_value_real != null ? data.total_value_real : data.total_value)} ₽`;
  const realPnl = data.total_pnl_real || 0;
  const realSign = pnlSignOf(realPnl);
  const realPct = data.total_pnl_real_pct || 0;
  const realPnlEl = document.getElementById('total-pnl-real');
  realPnlEl.textContent =
    `результат ${realSign}${formatPriceAuto(realPnl)} ₽ (${realSign}${formatPctRu(realPct)}%)`;
  realPnlEl.className = `sub-value ${pnlClassOf(realPnl)}`;

  document.getElementById('total-positions').textContent = data.positions.length;
}

// Отрисовка графиков
function renderPortfolioCharts(data) {
  // Chart.js мог не догрузиться (файл не отдался — см. ensurePortfolioChartJs).
  // Таблица и сводка к этому моменту уже отрисованы: молча пропускаем
  // диаграммы. Без стражи падение здесь (ReferenceError на new Chart)
  // уводило loadPortfolio в catch, и тот затирал готовую таблицу строкой
  // «Ошибка загрузки данных» — позиции из БД «пропадали» с экрана
  if (!window.Chart) return;
  // Единый шрифт подписей Chart.js = шрифт терминала, размер — как у осей
  // canvas-графиков FUTOI (11px) (идемпотентно)
  if (!window.Chart.defaults.font.fontApplied) {
    window.Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    window.Chart.defaults.font.size = 11;
    window.Chart.defaults.font.fontApplied = true;
  }
  renderPieChart(data.positions);
  renderBarChart(data.positions);
  // Видимость кнопки автозаполнения секторов зависит от свежих данных
  // (позиции с «Не указан») — режим мог смениться, пока данные грузились
  updateFillSectorsButton();
}

// Смена темы: пересобрать диаграммы с палитрой новой темы
// (страница портфеля открыта и Chart.js загружен)
document.addEventListener('themechange', () => {
  const page = document.getElementById('portfolio-page');
  if (window.lastPortfolioData && window.Chart && page && page.classList.contains('active')) {
    renderPortfolioCharts(window.lastPortfolioData);
  }
});

// Цвета диаграмм Chart.js из токенов темы (фолбэк — тёмные литералы
// для тестов/рендера без подключённой темы). Диаграммы пересобираются
// при каждом рендере, поэтому смена темы подхватывается автоматически.
function chartTheme() {
  const v = (name, fb) => (window.themeVar ? (window.themeVar(name) || fb) : fb);
  return {
    text: v('--text', '#d1d4dc'),
    surface: v('--surface', '#1e222d'),
    surface3: v('--surface-3', '#363a45'),
    // Линии сетки: полупрозрачный нейтральный токен --chart-grid вместо
    // плотного surface-2 — сетка намекает на масштаб, а не режет взгляд
    grid: v('--chart-grid', 'rgba(255, 255, 255, 0.07)'),
    muted: v('--muted', '#787b86'),
    success: v('--success', '#26a69a'),
    danger: v('--danger', '#ef5350'),
  };
}

// Цвет сегмента диаграммы — курируемая палитра: 12 согласованно
// приглушённых оттенков (единая насыщенность/светлота, тёплые и холодные
// чередуются) вместо полного круга hsl-«радуги», которая выглядела пёстро
// и «дёшево». Цвета назначаются по рангу доли (сегменты сортируются от
// большей к меньшей, см. renderPieChart): соседние сегменты гарантированно
// разные; на 13+ второй проход теми же цветами с прозрачностью 70% —
// повторы читаются мягко, а рамки из surface всё равно разделяют
// сегменты. Детерминированность между рендерами сохраняется: пока доли
// не поменялись местами, тикер одного ранга — одного цвета.
const SEGMENT_PALETTE = [
  '#5b9bee', '#4cc396', '#f2b64c', '#ec7a92', '#9e8bec', '#4cc0d9',
  '#96cc5c', '#ec8467', '#cd87db', '#71b46e', '#8aa1e4', '#e7d254',
];
function segmentColor(label, index) {
  const base = SEGMENT_PALETTE[index % SEGMENT_PALETTE.length];
  return index < SEGMENT_PALETTE.length ? base : `${base}b3`;
}

// Круговая диаграмма распределения
function renderPieChart(positions) {
  // Прямые вызовы мимо renderPortfolioCharts (setChartMode) — та же стража
  if (!window.Chart) return;
  const ctx = document.getElementById('portfolio-pie-chart').getContext('2d');

  let labels = [];
  let values = [];

  if (currentChartMode === 'sector') {
    const sectorMap = {};
    positions.forEach(pos => {
      // Явно проверяем, что сектор существует и не является пустой строкой
      const sec = (pos.sector && pos.sector.trim() !== "") ? pos.sector.trim() : "Не указан";
      const val = (pos.quantity || 0) * (pos.current_price || 0);
      sectorMap[sec] = (sectorMap[sec] || 0) + val;
    });

    labels = Object.keys(sectorMap);
    values = Object.values(sectorMap);
    } else {
        // Подписи — positionLabel: те же, что в таблице позиций (у облигаций
        // имя ISS вместо SECID — см. блок «Подписи позиций» выше)
        labels = positions.map(positionLabel);
        values = positions.map(p => (p.quantity || 0) * (p.current_price || 0));
      }

  // Сегменты кольца Chart.js идут по часовой стрелке от 12 часов в порядке
  // данных: сортируем по стоимости по убыванию — самый большой сегмент
  // начинается сверху, дальше по часовой всё мельче. Равные сохраняют
  // порядок источника (sort стабилен), нули уходят в конец. Легенда
  // наследует тот же порядок: сверху списка — большая доля
  const order = values.map((_, i) => i)
    .sort((a, b) => values[b] - values[a]);
  labels = order.map(i => labels[i]);
  values = order.map(i => values[i]);

  const th = chartTheme();
  // Телефон (≤768px): легенда справа на узком холсте съедает больше половины
  // ширины и сжимает кольцо — переносим её под диаграмму, маркеры — точками
  // (в строку помещается больше тикеров). Пропорции кольца не трогаем:
  // дефолтный кут-аут и так даёт толстое кольцо, которое легче тапать
  const mobile = isPortfolioMobile();
  const config = {
    type: 'doughnut',
    data: {
      labels: labels,
      datasets: [{
        data: values,
        backgroundColor: labels.map(segmentColor),
        borderColor: th.surface,
        borderWidth: 2,
        // Сегмент слегка «выезжает» при наведении — современный отклик
        hoverOffset: 6
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: mobile ? 'bottom' : 'right',
          labels: {
            color: th.text,
            font: { size: 12 },
            padding: mobile ? 12 : 15,
            ...(mobile ? { boxWidth: 8, boxHeight: 8, usePointStyle: true } : {})
          }
        },
        tooltip: {
          backgroundColor: th.surface,
          titleColor: th.text,
          bodyColor: th.text,
          borderColor: th.surface3,
          borderWidth: 1,
          cornerRadius: 8,
          padding: 10,
          callbacks: {
            label: function(context) {
              const value = context.parsed;
              const total = context.dataset.data.reduce((a, b) => a + b, 0);
              const pct = total > 0 ? (value / total) * 100 : 0;
              // Единый ru-формат с таблицей позиций: formatPriceAuto и
              // formatPctRu дают запятую и разделители разрядов
              // («69 627,02 ₽ (25,4%)»), toFixed печатал точку
              return `${context.label}: ${formatPriceAuto(value)} ₽ (${formatPctRu(pct)}%)`;
            }
          }
        }
      }
    }
  };

  // Те же подписи на том же брейкпоинте (тик авт refresh, смена темы) —
  // пересобираем молча (animation: false): иначе каждые 15 с проигрывалась
  // бы вступительная анимация и кольцо «дёргалось». Смена режима
  // (тикеры/секторы) или брейкпоинта — новый ключ, пересборка с анимацией.
  // Подменять chart.options на живом экземпляре ради update-in-place
  // нельзя: Chart.js при update() перебинчивает слушатели холста и падает
  // на полузакрытом состоянии — остаётся официальный destroy + new Chart
  const reuseKey = JSON.stringify([labels, mobile]);
  const quiet = !!(portfolioPieChart && portfolioPieChart.__reuseKey === reuseKey);
  if (portfolioPieChart) {
    portfolioPieChart.destroy();
  }
  if (quiet) config.options.animation = false;
  portfolioPieChart = new Chart(ctx, config);
  portfolioPieChart.__reuseKey = reuseKey;
}

// Столбчатая диаграмма P&L
function renderBarChart(positions) {
  // Прямые вызовы мимо renderPortfolioCharts — та же стража
  if (!window.Chart) return;
  const ctx = document.getElementById('portfolio-bar-chart').getContext('2d');

  if (portfolioBarChart) {
    portfolioBarChart.destroy();
  }

  // Сортировка по величине P&L — по убыванию: прибыль слева/сверху, убытки
  // в конце. Порядок бэкенда (по добавлению позиций) перемешивал прибыль
  // и убытки — диаграмма читалась хуже кольца, которое сортируется по доле.
  // Равные значения сохраняют порядок источника (sort стабилен), позиция
  // без числа (цена не подтянулась, pnl не конечен) — в конец, как в
  // sortPortfolioPositions
  const sorted = [...positions].sort((a, b) => {
    const pa = Number.isFinite(a.pnl) ? a.pnl : -Infinity;
    const pb = Number.isFinite(b.pnl) ? b.pnl : -Infinity;
    return pb - pa;
  });
  // Подписи — positionLabel (имя ISS у облигаций): ось X читается так же,
  // как колонка «тикер» таблицы позиций
  const labels = sorted.map(positionLabel);
  const pnlValues = sorted.map(p => p.pnl);

  // === ЭТА СТРОКА ОБЯЗАТЕЛЬНА: определяем цвета до их использования ===
  const th = chartTheme();
  // Ноль — не прибыль и не убыток: нейтральный серый вместо зелёного
  const colors = pnlValues.map(pnl => pnl > 0 ? th.success : pnl < 0 ? th.danger : th.muted);

  // Телефон (≤768px): вертикальные столбцы уже при 8–10 позициях превращаются
  // в «забор» — Chart.js прореживает подписи оси X, и непонятно, где чей
  // столбец. Кладём диаграмму набок (indexAxis 'y'): каждая позиция —
  // горизонтальная строка с читаемым тикером слева, убытки влево от нуля,
  // прибыль вправо. Высота растёт с числом позиций — фикс 300px из
  // .chart-wrapper делился бы на все строки; при возврате к десктопу
  // inline-высота снимается, снова действует CSS.
  const mobile = isPortfolioMobile();
  const barWrapper = document.getElementById('portfolio-bar-chart').parentElement;
  if (barWrapper) {
    barWrapper.style.height = mobile ? `${mobileBarChartHeight(positions.length)}px` : '';
  }

  const config = {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        label: 'P&L (₽)',
        data: pnlValues,
        backgroundColor: colors, // Теперь переменная colors существует
        borderColor: colors,
        borderWidth: 1,
        // Скруглённые концы столбцов (основание у нулевой оси остаётся
        // прямым — borderSkipped: 'start' по умолчанию)
        borderRadius: 6,
        // Горизонтальный вариант: 1–3 позиции не должны вырастать в «брёвна»
        ...(mobile ? { maxBarThickness: 28 } : {})
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      // Палец попадает в холст грубее курсора: подсказка ловится по всей
      // строке позиции, а не только по самому столбцу (при почти нулевом P&L
      // столбец длиной в пару пикселей — иначе его не выбрать)
      ...(mobile ? { indexAxis: 'y', interaction: { mode: 'index', intersect: false } } : {}),
      plugins: {
        // Легенда «P&L (₽)» дублирует заголовок карточки на всех брейкпоинтах —
        // скрыта (на мобильном так и было: высота экрана дороже)
        legend: { display: false },
        tooltip: {
          backgroundColor: th.surface,
          titleColor: th.text,
          bodyColor: th.text,
          borderColor: th.surface3,
          borderWidth: 1,
          cornerRadius: 8,
          padding: 10,
          callbacks: {
            label: function(context) {
              // Положенная набок диаграмма (indexAxis 'y') несёт значение
              // в parsed.x, а не в parsed.y
              const value = mobile ? context.parsed.x : context.parsed.y;
              const sign = value > 0 ? '+' : '';
              // ru-формат как в таблице позиций и тултипе круговой
              return `${sign}${formatPriceAuto(value)} ₽`;
            }
          }
        }
      },
      scales: mobile ? {
        // Оси меняются ролями: значения — по X (с разделителями разрядов),
        // тикеры — по Y
        x: {
          grid: { color: th.grid },
          border: { display: false },
          ticks: { color: th.muted, callback: (value) => formatPriceAuto(value) }
        },
        y: {
          grid: { display: false },
          border: { display: false },
          ticks: { color: th.muted }
        }
      } : {
        y: {
          grid: { color: th.grid },
          border: { display: false },
          ticks: { color: th.muted }
        },
        x: {
          grid: { display: false },
          border: { display: false },
          ticks: { color: th.muted }
        }
      }
    }
  };

  // Тот же quiet-паттерн, что у круговой (см. renderPieChart): тик авт
  // refresh и смена темы пересобирают диаграмму без анимации, смена
  // брейкпоинта — с анимацией (опции осей/indexAxis другие)
  const reuseKey = JSON.stringify([labels, mobile]);
  const quiet = !!(portfolioBarChart && portfolioBarChart.__reuseKey === reuseKey);
  if (portfolioBarChart) {
    portfolioBarChart.destroy();
  }
  if (quiet) config.options.animation = false;
  portfolioBarChart = new Chart(ctx, config);
  portfolioBarChart.__reuseKey = reuseKey;
}

// Высота горизонтальной диаграммы P&L (мобильный слой): 30px на позицию +
// поля под оси и отступы. Минимум — чтобы 1–2 позиции не выглядели
// приплюснутыми, максимум — чтобы длинный портфель не растягивал карточку на
// несколько экранов (дальше столбцы просто становятся тоньше)
function mobileBarChartHeight(count) {
  return Math.round(Math.min(560, Math.max(220, count * 30 + 56)));
}

// Модальные окна (P7: нативные <dialog>): открытие через openModal —
// showModal() ловит фокус внутри, Esc и ::backdrop работают из коробки;
// закрытие через closeModal — 'close'-слушатель вернёт фокус и вызовет
// очистку состояния (см. initModalDialogs в ui.js).

// P8: submit форм = кнопка «Добавить/Сохранить» или Enter (нативная
// валидация required/min отсекает пустые/отрицательные значения до
// savePosition/savePositionEdit). Без preventDefault <form> без action
// уходит в НАТИВНЫЙ сабмит: страница перезагружается, POST /api/portfolio
// обрывается на навигации — позиция не записывается («добавил тикер,
// а он не отображается»). Раньше кнопка вызывала savePosition через
// onclick; миграция модалок на <dialog>+<form> её сняла, а обработчик
// submit не повесился (deals-form вела себя корректно — см. ниже).
function wirePortfolioModalForms() {
  const addForm = document.getElementById('add-position-form');
  if (addForm && !addForm.dataset.submitWired) {
    addForm.dataset.submitWired = '1';
    addForm.addEventListener('submit', (e) => {
      e.preventDefault(); // AJAX-запрос вместо перезагрузки страницы
      savePosition();
    });
  }
  const editForm = document.getElementById('edit-position-form');
  if (editForm && !editForm.dataset.submitWired) {
    editForm.dataset.submitWired = '1';
    editForm.addEventListener('submit', (e) => {
      e.preventDefault();
      savePositionEdit();
    });
  }
}

window.openAddPositionModal = function() {
  wirePortfolioModalForms();
  openModal(document.getElementById('add-position-modal'));
  document.getElementById('position-symbol').value = '';
  document.getElementById('position-quantity').value = '';
  document.getElementById('position-avg-price').value = '';
  const firstField = document.getElementById('position-symbol');
  if (firstField && typeof firstField.focus === 'function') firstField.focus();
};

window.closeAddPositionModal = function() {
  closeModal(document.getElementById('add-position-modal'));
};

window.savePosition = async function() {
  const symbol = document.getElementById('position-symbol').value.replace(/\s+/g, '').toUpperCase();
  const quantity = parseDecimalField(document.getElementById('position-quantity').value);
  const avgPrice = parseDecimalField(document.getElementById('position-avg-price').value);
  const sector = document.getElementById('position-sector').value;

  if (!symbol || isNaN(quantity) || isNaN(avgPrice) || quantity <= 0 || avgPrice <= 0) {
    alert('Пожалуйста, заполните все поля корректно. Пример: MOEX:SBER, кол-во > 0, цена > 0');
    return;
  }

  // Дубли написания: 'SBER' и 'MOEX:SBER' — один тикер (base_ticker), но
  // разные строки БД — позиции задвоились бы и сломали суммы. Предупреждаем
  // и объединяем в существующее написание: сам мердж делает бэкенд
  // (add_position — средневзвешенная, журнал под её символом), диалог лишь
  // согласует действие. Отказ — добавление отменяется целиком.
  await window.loadPortfolioSymbols();
  const base = window.portfolioBaseTicker(symbol);
  const existingVariant = (window.portfolioSymbols || [])
    .find(s => s !== symbol && window.portfolioBaseTicker(s) === base);
  if (existingVariant && !confirm(
      `Тикер ${symbol} уже есть в портфеле как ${existingVariant}.\n\n`
      + `Объединить: количество суммируется, средняя пересчитывается `
      + `средневзвешенно, в портфеле останется написание ${existingVariant}.`)) {
    return;
  }

  try {
    const response = await window.fetchWithTimeout(API_BASE + '/api/portfolio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol, quantity, avg_price: avgPrice, sector: sector, portfolio_id: window.activePortfolioId })
    });

    if (!response.ok) throw new Error('Failed to add position');
    const data = await response.json().catch(() => ({}));

    closeAddPositionModal();
    await loadPortfolio();
    window.loadPortfolioSymbols(true); // состав позиций сменился — кеш для бейджа «в портфеле»
    if (data.merged_from) {
      log(`Объединено: ${data.merged_from} → ${data.symbol} (средняя пересчитана)`, 'success');
    } else {
      log(`Добавлена позиция: ${symbol}`, 'success');
    }
  } catch (error) {
    console.error('Ошибка добавления позиции:', error);
    alert('Ошибка при добавлении позиции');
  }
};

// === ИЗМЕНЕНИЕ ПОЗИЦИИ (ручная сверка с брокером) ===
// Правит количество/среднюю цену/сектор напрямую (PUT /api/portfolio/{symbol}).
// В отличие от сделки, журнал не пополняется и меток на графике не создаётся:
// это корректировка. Состав символов не меняется — кеш бейджа «в портфеле»
// перечитывать не нужно, достаточно перерисовать портфель.

let editModalSymbol = null;

window.openEditPositionModal = function(symbol) {
  wirePortfolioModalForms(); // submit обеих форм (см. wirePortfolioModalForms)
  const pos = ((window.lastPortfolioData || {}).positions || [])
    .find(p => p.symbol === symbol);
  if (!pos) {
    alert('Позиция не найдена — обновите портфель и попробуйте снова');
    return;
  }
  editModalSymbol = symbol;
  document.getElementById('edit-position-symbol-name').textContent = symbol;
  // В полях — запятая как разделитель (как вводит пользователь): «2423,71»
  document.getElementById('edit-position-quantity').value = sanitizeDecimalInput(pos.quantity);
  // Средняя цена — из усреднения сделок, с «хвостом» вещественного деления
  // (2423.7142857143): в поле показываем 2 знака после запятой без хвостовых
  // нулей (2423,71; 2423.00002 → 2423)
  const avgPriceNum = Number(pos.avg_price);
  document.getElementById('edit-position-avg-price').value =
    Number.isFinite(avgPriceNum) ? sanitizeDecimalInput(parseFloat(avgPriceNum.toFixed(2))) : sanitizeDecimalInput(pos.avg_price);
  // Сектор из справочника; у старых позиций он мог быть свободным текстом —
  // такой вариант добавляем в список, чтобы select не молча показывал первый
  const sectorSelect = document.getElementById('edit-position-sector');
  const sectorValue = pos.sector || 'Не указан';
  if (![...sectorSelect.options].some(o => o.value === sectorValue)) {
    sectorSelect.add(new Option(sectorValue, sectorValue));
  }
  sectorSelect.value = sectorValue;
  openModal(document.getElementById('edit-position-modal'));
  const qtyField = document.getElementById('edit-position-quantity');
  if (qtyField && typeof qtyField.focus === 'function') qtyField.focus();
};

window.closeEditPositionModal = function() {
  closeModal(document.getElementById('edit-position-modal'));
  editModalSymbol = null;
};

window.savePositionEdit = async function() {
  if (!editModalSymbol) return;
  const symbol = editModalSymbol;
  const pos = ((window.lastPortfolioData || {}).positions || [])
    .find(p => p.symbol === symbol);
  const quantity = parseDecimalField(document.getElementById('edit-position-quantity').value);
  const avgPrice = parseDecimalField(document.getElementById('edit-position-avg-price').value);
  const sector = document.getElementById('edit-position-sector').value;

  if (isNaN(quantity) || quantity <= 0) {
    alert('Количество должно быть положительным числом');
    return;
  }
  if (isNaN(avgPrice) || avgPrice <= 0) {
    alert('Средняя цена должна быть положительным числом');
    return;
  }

  // В PUT уходят только реально изменённые поля. Средняя в поле показана
  // с двумя знаками (2423,71 вместо 2423,7142857): отправка значения,
  // неотличимого от округления дисплея, усекала бы среднюю позиции и —
  // теперь, когда правка документируется в журнале (update_position) —
  // порождала бы корректирующие сделки без видимого изменения. Порог —
  // полшага дисплея (0,005): субсантимная правка средней не проходит,
  // осознанная правка от 0,01 всегда проходит
  const qtyChanged = pos ? quantity !== pos.quantity : true;
  const avgChanged = pos ? Math.abs(avgPrice - pos.avg_price) >= 0.005 : true;
  const payload = { sector, portfolio_id: window.activePortfolioId };
  if (qtyChanged) payload.quantity = quantity;
  if (avgChanged) payload.avg_price = avgPrice;

  try {
    const response = await window.fetchWithTimeout(
      `${API_BASE}/api/portfolio/${encodeURIComponent(symbol)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }, 15000);
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${response.status}`);
    }
    const data = await response.json().catch(() => ({}));
    const documented = Array.isArray(data.documented) ? data.documented : [];
    closeEditPositionModal();
    await loadPortfolio();
    // Корректирующие сделки журнала (см. update_position на бэкенде):
    // «продажа 20 @ 101,82 + покупка 40 @ 101,82» в модалке сделок —
    // след правки, не рыночная сделка
    log(documented.length
      ? `Позиция изменена: ${symbol} (правка записана в журнал: ${documented.map(d => `${d.side === 'buy' ? 'покупка' : 'продажа'} ${d.quantity} @ ${d.price}`).join(' + ')})`
      : `Позиция изменена: ${symbol}`, 'success');
  } catch (error) {
    console.error('Ошибка изменения позиции:', error);
    alert('Ошибка при изменении позиции: ' + error.message);
  }
};

// Удаление позиции
window.deletePosition = async function(symbol) {
  if (!confirm(`Удалить позицию ${symbol}?`)) return;

  // Очищаем символ от пробелов и приводим к верхнему регистру
  const cleanSymbol = symbol.replace(/\s+/g, '').toUpperCase();
  console.log(`🗑️ Удаление позиции: '${cleanSymbol}' (исходный: '${symbol}')`);

  try {
    // Используем encodeURIComponent для безопасного URL
    const response = await window.fetchWithTimeout(
      `${API_BASE}/api/portfolio/${encodeURIComponent(cleanSymbol)}?${portfolioQuery()}`, {
      method: 'DELETE'
    }, 30000);

    const data = await response.json();
    console.log('📡 Ответ от сервера:', data);

    if (!response.ok || data.status === 'error') {
      throw new Error(data.message || 'Failed to delete position');
    }

    await loadPortfolio();
    window.loadPortfolioSymbols(true); // состав позиций сменился — кеш для бейджа «в портфеле»
    log(`Удалена позиция: ${cleanSymbol}`, 'success');
  } catch (error) {
    console.error('❌ Ошибка удаления позиции:', error);
    alert(`Ошибка при удалении позиции: ${error.message}`);
  }
};

// Кнопка «Обновить» убрана (index.html): цены обновляет авт refresh
// refreshPortfolioLive. Полное перечитывание loadPortfolio остаётся
// единой точкой входа для изменений (сделки, правки позиции, пересчёт).

// Пересборка позиций из журнала сделок (кнопка в шапке таблицы «Позиции»).
// Лечит расхождения «позиция vs журнал» — например, задвоенный ввод истории,
// заведённой до появления журнала: количество = нетто сделок тикера,
// средняя = средневзвешенная с учётом продаж (полное закрытие в моменте
// сбрасывает среднюю — покупки после него начинаются заново, кейс RAGR),
// ноль удаляет позицию. Позиции без сделок в журнале бэкенд не трогает
// (журнал по ним неполон).
window.recalculateFromJournal = async function() {
  if (!confirm(
      'Пересчитать позиции по журналу сделок?\n\n'
      + 'Количество = нетто сделок, средняя = средневзвешенная с учётом продаж.\n'
      + 'Полное закрытие сбрасывает среднюю — новые покупки начинают её заново.\n'
      + 'Ноль по тикеру — позиция удаляется.\n'
      + 'Позиции без сделок в журнале останутся без изменений.\n'
      + 'Дубли написания (SBER и MOEX:SBER) склеиваются в одну позицию — '
      + 'ручной остаток без сделок добавится в журнал покупкой.')) {
    return;
  }
  try {
    const response = await window.fetchWithTimeout(
      API_BASE + '/api/portfolio/recalculate?' + portfolioQuery(), {
      method: 'POST'
    }, 15000);
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${response.status}`);
    }
    const data = await response.json();
    const updated = Array.isArray(data.updated) ? data.updated : [];
    const created = Array.isArray(data.created) ? data.created : [];
    const deleted = Array.isArray(data.deleted) ? data.deleted : [];
    const merged = Array.isArray(data.merged) ? data.merged : [];
    await loadPortfolio();
    window.loadPortfolioSymbols(true); // состав позиций мог смениться — кеш бейджа «в портфеле»
    loadOpsHistory(); // журнал переписан под канонические написания — лента устарела
    const changed = updated.length + created.length + deleted.length + merged.length;
    if (changed === 0) {
      log('Пересчёт по журналу: позиции уже соответствуют сделкам', 'success');
      return;
    }
    const parts = [];
    if (updated.length) parts.push(`обновлено ${updated.length}`);
    if (created.length) parts.push(`создано ${created.length}`);
    if (deleted.length) parts.push(`удалено ${deleted.length}`);
    if (merged.length) parts.push(`склеено дублей ${merged.length}`);
    log(`Позиции пересчитаны по журналу: ${parts.join(', ')}`, 'success');
    // Детали склейки: MOEX:SBER → SBER (дубли написания)
    if (merged.length) {
      log(`Склеены дубли написания: ${merged.map(m => `${m.merged.join(', ')} → ${m.symbol}`).join('; ')}`, 'success');
    }
    // Детали изменений — в консоль: тикер, прежние и новые значения
    if (updated.length && console.table) {
      console.table(updated.map(u => ({
        'тикер': u.symbol,
        'кол-во было': u.old_quantity,
        'кол-во стало': u.quantity,
        'средняя была': u.old_avg_price,
        'средняя стала': u.avg_price,
      })));
    }
    if (deleted.length) console.log('Удалены позиции (ноль по журналу):', deleted.join(', '));
  } catch (error) {
    console.error('Ошибка пересчёта позиций:', error);
    alert('Ошибка при пересчёте позиций: ' + error.message);
  }
};

// Chart.js для диаграмм — локальный vendor-файл (js/vendor/, как и остальные
// библиотеки в index.html), его загрузка не блокирует таблицу позиций.
// Возвращаем промис: true — библиотека готова (уже была или дозагрузилась),
// false — файл не отдался (onerror/таймаут). Раньше loadPortfolio вызывался
// только из script.onload и ждал загрузки с CDN: при недоступности
// cdn.jsdelivr.net (антибот-челлендж Cloudflare 403, сеть без интернета)
// onload не срабатывал вовсе, и таблица навсегда оставалась на «Загрузке...»
// при живых позициях в БД. Повторный вход в раздел после неудачи даёт новую
// попытку (новый тег), как раньше: сервер мог «отойти»
let portfolioChartJsPromise = null;
function ensurePortfolioChartJs() {
  if (window.Chart) return Promise.resolve(true);
  if (portfolioChartJsPromise) return portfolioChartJsPromise;
  portfolioChartJsPromise = new Promise(resolve => {
    const script = document.createElement('script');
    script.src = 'js/vendor/chart.umd.min.js';
    // Подвисший запрос не держит диаграммы «навсегда в ожидании»:
    // по таймауту считаем загрузку неудачной
    const timer = setTimeout(() => finish(false), 15000);
    const finish = (ok) => {
      clearTimeout(timer);
      portfolioChartJsPromise = null;  // следующее открытие раздела — новая попытка
      resolve(ok && !!window.Chart);
    };
    script.onload = () => finish(true);
    script.onerror = () => finish(false);
    document.head.appendChild(script);
  });
  return portfolioChartJsPromise;
}

// Инициализация при входе в раздел «Портфель»: раньше — обёртка window.
// navigateTo (monkey-patch), теперь — явный хук (window.onNavigateTo в main.js)
if (typeof window.onNavigateTo === 'function') {
  window.onNavigateTo('portfolio', function () {
    // Список портфелей для селектора: при каждом входе (недорого, названия
    // и счётчики могут смениться между визитами). Внутри же подхватывается
    // сохранённый activePortfolioId — loadPortfolio ниже пойдёт с ним
    window.loadPortfolios();
    // Таблица позиций не зависит от Chart.js: рисуем сразу, как придут
    // данные с бэкенда
    loadPortfolio();
    // Лента «История операций» (сделки + выплаты): один раз при входе,
    // дальше перечитывают её же изменения (saveDeal/saveIncome/delete*)
    loadOpsHistory();
    // Диаграммы — дозагрузка Chart.js в фоне: библиотека дошла —
    // дорисовываем поверх готовой таблицы; не дошла — таблица, сводка
    // и CRUD-кнопки всё равно работают
    ensurePortfolioChartJs().then(ok => {
      if (ok && window.lastPortfolioData) renderPortfolioCharts(window.lastPortfolioData);
    });
    // Кеш символов для бейджа «в портфеле» в модалке алерта: тянем заранее,
    // чтобы первый запуск updateAlertPortfolioBadge отвечал мгновенно
    window.loadPortfolioSymbols();
  });
}

// === ИСТОРИЯ СДЕЛОК ПОЗИЦИИ (portfolio_transactions) ===
// Модалка из строки портфеля («История сделок»): журнал покупок/продаж
// + форма записи сделки. Сделка на бэкенде синхронно обновляет позицию
// (покупка доливает по средневзвешенной, продажа уменьшает количество,
// ноль удаляет позицию), поэтому после записи перечитываем и таблицу,
// и кеш символов, и метки сделок на графике watchlist.

let dealsModalSymbol = null;
let dealsModalWired = false;
// Строки журнала вкладки «Сделки» — источник для предзаполнения модалки
// правки сделки (openTxnEditModal), которую можно открыть и из ленты
// «История операций», где этот тикер может отсутствовать в opsFeed
let dealsCache = [];

// Локальная дата «YYYY-MM-DD» (дефолт поля даты): toISOString даёт UTC
// и к вечеру уводит дату на день вперёд
function localTodayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function setDealSide(side) {
  const input = document.getElementById('deal-side');
  if (input) input.value = side === 'sell' ? 'sell' : 'buy';
  const seg = document.getElementById('deal-side-seg');
  if (seg) {
    seg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-side') === input.value);
    });
  }
}

// Вкладка модалки: «Сделки» (форма сделки + журнал) или «Выплаты»
// (форма выплаты + журнал дивидендов/купонов). Переключает обе формы
// сразу — шапка, строка позиции и переключатель общие
function setDealsTab(tab) {
  const wantIncome = tab === 'income';
  const seg = document.getElementById('deals-tab-seg');
  if (seg) {
    seg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === (wantIncome ? 'income' : 'trades'));
    });
  }
  const dealsForm = document.getElementById('deals-form');
  const incomeForm = document.getElementById('income-form');
  if (dealsForm) dealsForm.hidden = wantIncome;
  if (incomeForm) incomeForm.hidden = !wantIncome;
}

// Тип выплаты (сегмент Дивиденд/Купон вкладки «Выплаты») — зеркало setDealSide
function setIncomeKind(kind) {
  const input = document.getElementById('income-kind');
  if (input) input.value = kind === 'coupon' ? 'coupon' : 'dividend';
  const seg = document.getElementById('income-kind-seg');
  if (seg) {
    seg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-kind') === input.value);
    });
  }
}

function wireDealsModalControls() {
  if (dealsModalWired) return;
  dealsModalWired = true;
  // Вкладки «Сделки / Выплаты»
  const tabSeg = document.getElementById('deals-tab-seg');
  if (tabSeg) {
    tabSeg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => setDealsTab(btn.getAttribute('data-tab')));
    });
  }
  const sideSeg = document.getElementById('deal-side-seg');
  if (sideSeg) {
    sideSeg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => setDealSide(btn.getAttribute('data-side')));
    });
  }
  // Сегмент Дивиденд/Купон вкладки «Выплаты»
  const kindSeg = document.getElementById('income-kind-seg');
  if (kindSeg) {
    kindSeg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => setIncomeKind(btn.getAttribute('data-kind')));
    });
  }
  // P8: Enter в полях формы теперь сабмитит <form> (#deals-form → saveDeal) —
  // прежний keydown-обработчик Enter убран, чтобы сделка не записывалась
  // дважды. Escape остаётся страховкой для путей без нативного dialog.
  document.addEventListener('keydown', (e) => {
    const modal = document.getElementById('deals-modal');
    if (!modal || !isModalOpen(modal)) return;
    if (e && e.key === 'Escape') closeDealsModal();
  });
  // P8: submit формы = «Записать сделку» или Enter (нативная валидация
  // required/min отсеивает пустые/отрицательные значения до saveDeal)
  const form = document.getElementById('deals-form');
  if (form && !form.dataset.submitWired) {
    form.dataset.submitWired = '1';
    form.addEventListener('submit', (e) => {
      e.preventDefault(); // AJAX-запрос вместо перезагрузки/закрытия dialog
      saveDeal();
    });
  }
  // Тот же паттерн для формы выплаты вкладки «Выплаты»
  const incomeForm = document.getElementById('income-form');
  if (incomeForm && !incomeForm.dataset.submitWired) {
    incomeForm.dataset.submitWired = '1';
    incomeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      saveIncome();
    });
  }
}

function showDealsError(msg) {
  const el = document.getElementById('deals-error');
  if (el) { el.textContent = msg; el.style.display = ''; }
}

function hideDealsError() {
  const el = document.getElementById('deals-error');
  if (el) el.style.display = 'none';
}

function showIncomeError(msg) {
  const el = document.getElementById('income-error');
  if (el) { el.textContent = msg; el.style.display = ''; }
}

function hideIncomeError() {
  const el = document.getElementById('income-error');
  if (el) el.style.display = 'none';
}

window.openDealsModal = async function(symbol) {
  dealsModalSymbol = symbol;
  const nameEl = document.getElementById('deals-symbol-name');
  // Подпись — как в таблице позиций: облигация именем («ОФЗ 26249»), не SECID
  if (nameEl) nameEl.textContent = journalSymbolLabel(symbol);
  hideDealsError();
  hideIncomeError();
  setDealsTab('trades'); // модалка всегда открывается на журнале сделок
  setDealSide('buy');
  const qty = document.getElementById('deal-quantity');
  if (qty) qty.value = '';
  const price = document.getElementById('deal-price');
  if (price) price.value = '';
  const date = document.getElementById('deal-date');
  if (date) date.value = localTodayStr();
  const dealNote = document.getElementById('deal-note');
  if (dealNote) dealNote.value = '';
  // Поля вкладки «Выплаты» — к значениям по умолчанию
  setIncomeKind('dividend');
  const amount = document.getElementById('income-amount');
  if (amount) amount.value = '';
  const incomeDate = document.getElementById('income-date');
  if (incomeDate) incomeDate.value = localTodayStr();
  const note = document.getElementById('income-note');
  if (note) note.value = '';
  wireDealsModalControls();
  const modal = document.getElementById('deals-modal');
  if (modal) openModal(modal); // P7: showModal() — focus trap/Esc из коробки
  await loadDealsList();
  await loadIncomeList();
};

window.closeDealsModal = function() {
  const modal = document.getElementById('deals-modal');
  if (modal) closeModal(modal);
  hideDealsError();
  dealsModalSymbol = null;
};

async function loadDealsList() {
  const listEl = document.getElementById('deals-list');
  const lineEl = document.getElementById('deals-position-line');
  if (!listEl || !dealsModalSymbol) return;
  // Шапка с текущей позицией — из последнего снимка портфеля. Выплаты
  // тикера (pos.income, сумма дивидендов и купонов портфеля) показываем
  // рядом: полный доход бумаги = P&L + выплаты
  const pos = ((window.lastPortfolioData || {}).positions || [])
    .find(p => p.symbol === dealsModalSymbol);
  if (lineEl) {
    lineEl.innerHTML = pos
      ? `Позиция: <b>${formatQuantityRu(pos.quantity)} шт</b> · средняя <b>${formatAvgPrice(pos.avg_price)} ₽</b>`
        + (pos.income ? ` · выплаты <b>${formatPriceAuto(pos.income)} ₽</b>` : '')
      : 'Позиции нет — покупка её создаст';
  }
  try {
    const res = await window.fetchWithTimeout(
      `${API_BASE}/api/portfolio/transactions?${portfolioQuery(`symbol=${encodeURIComponent(dealsModalSymbol)}`)}`,
      {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const txns = Array.isArray(data.transactions) ? data.transactions : [];
    // Кеш для предзаполнения правки (openTxnEditModal): у ленты операций
    // свои записи (opsFeed), у журнала модалки — этот кеш
    dealsCache = txns;
    if (!txns.length) {
      listEl.innerHTML = '<div class="deals-empty">Сделок пока нет — запишите первую выше.</div>';
      return;
    }
    listEl.innerHTML = txns.map(t => {
      const cls = t.side === 'sell' ? 'sell' : 'buy';
      const label = t.side === 'sell' ? 'Продажа' : 'Покупка';
      const day = (t.traded_at || '').slice(0, 10).split('-').reverse().join('.');
      // Комментарий к сделке — в строку, если есть; полностью — в title
      const noteHtml = t.note ? `<span class="ops-note">${window.escapeHtml(t.note)}</span>` : '';
      const rowTitle = t.note ? ` title="${window.escapeHtml(t.note)}"` : '';
      return `<div class="deals-row"${rowTitle}>
        <span class="deal-pill deal-pill--${cls}">${label}</span>
        <span class="deals-date">${day}</span>
        <span class="deals-qty">${formatQuantityRu(t.quantity)}шт по ${formatPriceAuto(t.price)} ₽</span>
        ${noteHtml}
        <span class="deals-sum">${formatPriceAuto(t.quantity * t.price)} ₽</span>
        <button type="button" class="deals-edit" onclick="openTxnEditModal(${t.id})" title="Редактировать сделку (количество, цена, дата, направление)">&#9998;</button>
        <button type="button" class="deals-del" onclick="deleteDeal(${t.id})" title="Удалить запись из журнала (позиция не изменится)">&#10005;</button>
      </div>`;
    }).join('');
  } catch (e) {
    console.error('Ошибка загрузки сделок:', e);
    listEl.innerHTML = '<div class="deals-empty">Не удалось загрузить сделки</div>';
  }
}

window.saveDeal = async function() {
  if (!dealsModalSymbol) return;
  const side = (document.getElementById('deal-side') || {}).value === 'sell' ? 'sell' : 'buy';
  const quantity = parseDecimalField(document.getElementById('deal-quantity').value);
  const price = parseDecimalField(document.getElementById('deal-price').value);
  const dateStr = document.getElementById('deal-date').value;
  const note = ((document.getElementById('deal-note') || {}).value || '').trim();

  if (isNaN(quantity) || quantity <= 0) return showDealsError('Введите количество — положительное число.');
  if (isNaN(price) || price <= 0) return showDealsError('Введите цену сделки — положительное число.');
  if (!dateStr) return showDealsError('Укажите дату сделки.');
  hideDealsError();

  try {
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolio/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: dealsModalSymbol, side, quantity, price, traded_at: dateStr,
        note, portfolio_id: window.activePortfolioId })
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    // Позиция изменилась: сначала перечитываем портфель (снимок для шапки
    // «Позиция: …» в модалке), затем журнал; кеш символов (бейдж «в
    // портфеле») и метки сделок на графике инвалидируем. Лента «История
    // операций» включает сделки — перечитываем и её
    await loadPortfolio();
    await loadDealsList();
    loadOpsHistory();
    window.loadPortfolioSymbols(true);
    if (typeof window.wlChartInvalidateTrades === 'function') window.wlChartInvalidateTrades();
    log(`Сделка записана: ${side === 'buy' ? 'покупка' : 'продажа'} ${quantity} @ ${price} (${dealsModalSymbol})`, 'success');
  } catch (e) {
    showDealsError('Не удалось записать сделку: ' + e.message);
  }
};

// Удаляет запись журнала сделок (крестик в строке истории). Позиция
// не пересчитывается — журнал служит историей для модалки и меток на
// графике; метка удалённой сделки убирается с графика инвалидацией.
// Сводку («реальный итог» считает реализованный P&L из того же журнала)
// и ленту операций перечитываем: удалённая сделка могла быть закрытой
window.deleteDeal = async function(txnId) {
  if (!confirm('Удалить запись из журнала сделок? Позиция не изменится.')) return;
  try {
    const res = await window.fetchWithTimeout(`${API_BASE}/api/portfolio/transactions/${txnId}`, {
      method: 'DELETE'
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    await loadDealsList();
    await loadPortfolio();
    loadOpsHistory();
    if (typeof window.wlChartInvalidateTrades === 'function') window.wlChartInvalidateTrades();
    log('Запись журнала сделок удалена', 'success');
  } catch (e) {
    showDealsError('Не удалось удалить запись: ' + e.message);
  }
};

// === ВЫПЛАТЫ (вкладка «Выплаты» модалки): дивиденды и купоны ===
// Журнал portfolio_income — исторические факты: позицию не двигают,
// идут в «реальный итог» портфеля (сводка) и ленту «История операций».
// amount — вся сумма за количество бумаг на дату, вводится из
// брокерского отчёта.

async function loadIncomeList() {
  const listEl = document.getElementById('income-list');
  if (!listEl || !dealsModalSymbol) return;
  try {
    const res = await window.fetchWithTimeout(
      `${API_BASE}/api/portfolio/income?${portfolioQuery(`symbol=${encodeURIComponent(dealsModalSymbol)}`)}`,
      {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rows = Array.isArray(data.income) ? data.income : [];
    if (!rows.length) {
      listEl.innerHTML = '<div class="deals-empty">Выплат пока нет — запишите первую выше.</div>';
      return;
    }
    const esc = (s) => window.escapeHtml(s);
    listEl.innerHTML = rows.map(r => {
      const cls = r.kind === 'coupon' ? 'coupon' : 'dividend';
      const label = r.kind === 'coupon' ? 'Купон' : 'Дивиденд';
      const day = (r.paid_at || '').slice(0, 10).split('-').reverse().join('.');
      // Комментарий — в строку, если есть; полностью — в title
      const noteHtml = r.note ? `<span class="ops-note">${esc(r.note)}</span>` : '<span class="deals-qty"></span>';
      const rowTitle = r.note ? ` title="${esc(r.note)}"` : '';
      return `<div class="deals-row"${rowTitle}>
        <span class="deal-pill deal-pill--${cls}">${label}</span>
        <span class="deals-date">${day}</span>
        ${noteHtml}
        <span class="deals-sum">${formatPriceAuto(r.amount)} ₽</span>
        <button type="button" class="deals-del" onclick="deleteIncome(${r.id})" title="Удалить запись о выплате">&#10005;</button>
      </div>`;
    }).join('');
  } catch (e) {
    console.error('Ошибка загрузки выплат:', e);
    listEl.innerHTML = '<div class="deals-empty">Не удалось загрузить выплаты</div>';
  }
}

window.saveIncome = async function() {
  if (!dealsModalSymbol) return;
  const kind = (document.getElementById('income-kind') || {}).value === 'coupon' ? 'coupon' : 'dividend';
  const amount = parseDecimalField(document.getElementById('income-amount').value);
  const dateStr = document.getElementById('income-date').value;
  const note = ((document.getElementById('income-note') || {}).value || '').trim();

  if (isNaN(amount) || amount <= 0) return showIncomeError('Введите сумму выплаты — положительное число.');
  if (!dateStr) return showIncomeError('Укажите дату выплаты.');
  hideIncomeError();

  try {
    const res = await window.fetchWithTimeout(API_BASE + '/api/portfolio/income', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: dealsModalSymbol, kind, amount, paid_at: dateStr, note, portfolio_id: window.activePortfolioId })
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    // Выплата меняет «реальный итог» (сводку), шапку модалки («выплаты
    // …») и ленту операций — перечитываем всё, кроме позиций (их состав
    // и количество не меняются, кеш бейджа не нужен)
    await loadPortfolio();
    await loadIncomeList();
    loadOpsHistory();
    log(`Выплата записана: ${kind === 'coupon' ? 'купон' : 'дивиденд'} ${formatPriceAuto(amount)} ₽ (${dealsModalSymbol})`, 'success');
  } catch (e) {
    showIncomeError('Не удалось записать выплату: ' + e.message);
  }
};

// Удаляет запись журнала выплат — общая для вкладки «Выплаты» модалки
// (крестик в её списке) и ленты «История операций». Сводку и ленту
// перечитываем: выплата входит в «реальный итог»
window.deleteIncome = async function(incomeId) {
  if (!confirm('Удалить запись о выплате?')) return;
  try {
    const res = await window.fetchWithTimeout(`${API_BASE}/api/portfolio/income/${incomeId}`, {
      method: 'DELETE'
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    await loadPortfolio();
    await loadIncomeList();
    loadOpsHistory();
    log('Запись о выплате удалена', 'success');
  } catch (e) {
    console.error('Ошибка удаления выплаты:', e);
    // Модалка может быть закрыта (удаление из ленты раздела) — дублируем
    // в общий лог, inline-ошибка вкладки видна только в модалке
    log('Не удалось удалить выплату: ' + e.message, 'error');
    showIncomeError('Не удалось удалить выплату: ' + e.message);
  }
};

// === ИСТОРИЯ ОПЕРАЦИЙ (панель раздела: все сделки + выплаты) ===
// Единая таблица двух журналов активного портфеля — сделок
// (portfolio_transactions) и выплат (portfolio_income). Панель решает
// главную проблему таблицы позиций: полностью закрытый тикер исчезает
// из таблицы, и его история была недоступна — здесь он виден, клик по
// тикеру открывает модалку «История сделок». Таблица грузится при входе
// в раздел и перечитывается после изменений журналов (saveDeal/
// saveIncome/deleteDeal/deleteIncome/пересчёт), авт refresh её не трогает —
// котировки на историю не влияют.
// Колонки: операция / дата / тикер / количество / цена / общая сумма /
// комментарий / действия (карандаш правки и крестик — как в журнале модалки,
// .deals-row). Количества и цены у выплат нет (журнал хранит только сумму):
// в режимах «Все» там прочерк, в режиме «Выплаты» колонки скрыты. Комментарий
// — у сделки и выплаты (note), обрезается, полный текст в title.
// Тикер подписан как в таблице позиций (journalSymbolLabel): облигации —
// именем («ОФЗ 26249»), не SECID. На телефоне строка превращается в карточку
// (styles.css, раздел «21»: подписи колонок — data-label ячеек).

let opsFeed = [];           // [{type: 'trade'|'income', entry: {…}}]
let opsFilterType = 'all';  // 'all' | 'trade' | 'income'
// Уточнение внутри типа — значение пункта дропдауна #ops-subtype-menu: у
// сделок направление (side), у выплат — вид (kind); '' — все операции типа.
// В режиме «Все» дропдауна нет, значение сброшено
let opsSubtype = '';
let opsLoaded = false;
// Таблица отрисована, когда снимка портфеля ещё не было (первый вход в
// раздел: журналы читаются быстрее котировок) — подписи облигаций могли
// остаться SECID'ами; приход снимка перерисует таблицу (loadPortfolio)
let opsRenderedWithoutPortfolio = false;

// Варианты дропдауна уточнения по типу фильтра: [значение, подпись]. Первый
// вариант ('') — все операции типа
const OPS_SUBTYPE_OPTIONS = {
  trade: [['', 'Все сделки'], ['buy', 'Покупка'], ['sell', 'Продажа']],
  income: [['', 'Все выплаты'], ['dividend', 'Дивиденд'], ['coupon', 'Купон']],
};

// Открытие/закрытие дропдауна — общий каркас (makeDropdownController,
// js/utils.js). Клик мимо группы фильтра и Escape закрывают через
// setOpsSubtypeMenuOpen — она же переподписывает aria-expanded у
// пилюль-триггеров («Сделки», «Выплаты»); триггеров два, поэтому каркасу
// toggle не передаём
const opsSubtypeCtrl = window.makeDropdownController({
  menu: document.getElementById('ops-subtype-menu'),
});
window.bindDropdownOutsideClose([{
  root: '.ops-type-filter',
  ctrl: { isOpen: () => opsSubtypeCtrl.isOpen(), close: () => setOpsSubtypeMenuOpen(false) },
}]);
document.addEventListener('keydown', (e) => {
  // Escape закрывает дропдаун и возвращает фокус активной пилюле — иначе
  // он оставался бы на скрытом пункте
  if (e.key !== 'Escape' || !setOpsSubtypeMenuOpen(false)) return;
  const pill = opsTypeButton(opsFilterType);
  if (pill) pill.focus();
});

// Сортировка ленты: поле + направление в одном значении <select>
// (#ops-sort-select). По умолчанию — новые сверху; «сначала старые» —
// чтобы сверять выплаты с брокерским отчётом хронологически. Выбор
// переживает перезагрузку (localStorage, как activePortfolioId)
const OPS_SORT_KEY = 'portfolioOpsSort';
const OPS_SORT_VALUES = ['date-desc', 'date-asc', 'symbol-asc', 'symbol-desc',
  'amount-desc', 'amount-asc'];
let opsSort = (() => {
  try {
    const v = localStorage.getItem(OPS_SORT_KEY);
    return OPS_SORT_VALUES.includes(v) ? v : 'date-desc';
  } catch (e) { return 'date-desc'; }
})();
// Отображаемое значение <select> — из состояния: разметка знает только
// вариант по умолчанию, а выбор переживает перезагрузку
(function syncOpsSortSelect() {
  const select = document.getElementById('ops-sort-select');
  if (select) select.value = opsSort;
})();

function opsTimestamp(op) {
  return op.entry.traded_at || op.entry.paid_at || '';
}

// Сумма операции: у сделки количество × цена, у выплаты — amount
function opsAmount(op) {
  return op.type === 'trade'
    ? (Number(op.entry.quantity) || 0) * (Number(op.entry.price) || 0)
    : (Number(op.entry.amount) || 0);
}

// Отсортированная копия таблицы (исходный opsFeed не трогаем). Даты — isoformat
// в одном формате, строковое сравнение корректно; тикеры — по подписи, как
// в колонке (имя облигации, не SECID), localeCompare с натуральными числами
// (ОФЗ 26249 < 29013). Равные значения — новые сверху
function sortOps(ops) {
  const [field, dir] = opsSort.split('-');
  const sign = dir === 'desc' ? -1 : 1;
  const key = (op) => field === 'date' ? opsTimestamp(op)
    : field === 'symbol' ? journalSymbolLabel(op.entry.symbol)
      : opsAmount(op);
  return [...ops].sort((a, b) => {
    const ka = key(a), kb = key(b);
    const r = typeof ka === 'string'
      ? ka.localeCompare(kb, 'ru', { numeric: true, sensitivity: 'base' })
      : ka - kb;
    return r !== 0 ? r * sign : opsTimestamp(b).localeCompare(opsTimestamp(a));
  });
}

window.setOpsSort = function(value) {
  if (!OPS_SORT_VALUES.includes(value) || value === opsSort) return;
  opsSort = value;
  try { localStorage.setItem(OPS_SORT_KEY, value); } catch (e) { /* приватный режим */ }
  renderOpsList();
  const label = { date: 'по дате', symbol: 'по тикеру', amount: 'по сумме' }[value.split('-')[0]];
  log(`Сортировка истории операций: ${label} (${value.endsWith('desc') ? 'по убыванию' : 'по возрастанию'})`, 'info');
};

window.loadOpsHistory = async function() {
  const listEl = document.getElementById('ops-list');
  // Журналы читаем НЕЗАВИСИМО: сбой одного не должен прятать второй.
  // Иначе недоступность журнала выплат (старый бэкенд без нового
  // эндпоинта, разовый сбой) оставляла бы ленту пустой — сделки
  // «пропадали» из раздела, хотя журнал сделок отвечал нормально
  const results = await Promise.allSettled([
    window.fetchWithTimeout(`${API_BASE}/api/portfolio/transactions?${portfolioQuery()}`, {}, 15000),
    window.fetchWithTimeout(`${API_BASE}/api/portfolio/income?${portfolioQuery()}`, {}, 15000),
  ]);
  let txns = [];
  let income = [];
  let anyOk = false;
  const readList = async (res, key) => {
    if (!res.ok) { console.warn(`Журнал (${key}) недоступен: HTTP ${res.status}`); return []; }
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data[key]) ? data[key] : [];
  };
  if (results[0].status === 'fulfilled') {
    txns = await readList(results[0].value, 'transactions');
    anyOk = true;
  }
  if (results[1].status === 'fulfilled') {
    income = await readList(results[1].value, 'income');
    anyOk = true;
  }
  if (!anyOk) {
    // Оба журнала недоступны (сеть/бэкенд) — показываем ошибку
    console.error('Ошибка загрузки истории операций');
    if (listEl) listEl.innerHTML = opsTableHtml(opsMessageRow('Не удалось загрузить историю операций'));
    return;
  }
  // Обе даты — isoformat в одном формате: строковое сравнение даёт
  // «новые сверху», как в журналах на бэкенде (paid_at/traded_at desc, id)
  opsFeed = [
    ...txns.map(t => ({ type: 'trade', entry: t })),
    ...income.map(r => ({ type: 'income', entry: r })),
  ].sort((a, b) => opsTimestamp(b).localeCompare(opsTimestamp(a)));
  opsLoaded = true;
  populateOpsSymbolFilter();
  renderOpsList();
};

// Колонки «Количество» и «Цена» показываются везде, кроме режима «Выплаты»:
// у выплат журнал хранит только сумму — в этом режиме колонки были бы двумя
// столбцами прочерков. Модификатор .ops-table--income — мобильная сетка
// строки (styles.css, раздел «21») строится без этих ячеек
function opsShowsNumbers() {
  return opsFilterType !== 'income';
}

// Число колонок таблицы: операция, дата, тикер (+ количество, цена) +
// общая сумма, комментарий, действия
function opsColumnCount() {
  return 3 + (opsShowsNumbers() ? 2 : 0) + 3;
}

// Каркас таблицы: шапка колонок + tbody с переданными строками. Стили —
// .portfolio-table (как у позиций: разделы сетки, hover строки, шапка 12px)
function opsTableHtml(rowsHtml) {
  const numbers = opsShowsNumbers();
  return `<table class="portfolio-table ops-table${numbers ? '' : ' ops-table--income'}">
      <thead>
        <tr>
          <th scope="col">Операция</th>
          <th scope="col">Дата</th>
          <th scope="col">Тикер</th>
          ${numbers ? '<th scope="col" class="ops-col-num">Количество</th>\n          <th scope="col" class="ops-col-num">Цена</th>' : ''}
          <th scope="col" class="ops-col-num">Общ. сумма</th>
          <th scope="col" class="ops-col-comment">Комментарий</th>
          <th scope="col" class="ops-col-actions"><span class="visually-hidden">Действия</span></th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>`;
}

// Строка-сообщение на всю ширину таблицы (пусто / ошибка загрузки)
function opsMessageRow(text) {
  return `<tr><td colspan="${opsColumnCount()}" class="empty-state">${window.escapeHtml(text)}</td></tr>`;
}

// Фильтр-селект тикеров — из таблицы операций, включая закрытые бумаги (их
// нет в таблице позиций). Подпись варианта — как в колонке «Тикер»
// (journalSymbolLabel: имя облигации), значение — символ журнала; сортировка
// вариантов — по подписи. Активный выбор сохраняем, если тикер ещё в таблице
function populateOpsSymbolFilter() {
  const select = document.getElementById('ops-symbol-select');
  if (!select) return;
  const symbols = [...new Set(opsFeed.map(op => op.entry.symbol))]
    .sort((a, b) => journalSymbolLabel(a).localeCompare(journalSymbolLabel(b), 'ru',
      { numeric: true, sensitivity: 'base' }));
  const current = select.value;
  const esc = (s) => window.escapeHtml(s);
  select.innerHTML = '<option value="">Все тикеры</option>'
    + symbols.map(s => `<option value="${esc(s)}">${esc(journalSymbolLabel(s))}</option>`).join('');
  if (symbols.includes(current)) select.value = current;
}

// Переподписать таблицу операций и фильтр тикеров после прихода снимка
// портфеля с именами облигаций (loadPortfolio). Фильтры и сортировка —
// прежние, прокрутка списка сохраняется (innerHTML сбрасывает её)
function refreshOpsLabels() {
  if (!opsLoaded) return;
  opsRenderedWithoutPortfolio = false;
  const listEl = document.getElementById('ops-list');
  const scrollTop = listEl ? listEl.scrollTop : 0;
  populateOpsSymbolFilter();
  renderOpsList();
  if (listEl) listEl.scrollTop = scrollTop;
}

// Клиентские фильтры поверх полной таблицы: тип (segmented) с уточнением
// (дропдаун #ops-subtype-menu) и тикер (<select>, onchange=renderOpsList в
// разметке). Портфель выбран на бэкенде (portfolioQuery) — таблицы чужого
// портфеля в кеше нет
function filteredOps() {
  const symbol = (document.getElementById('ops-symbol-select') || {}).value || '';
  return opsFeed.filter(op => {
    if (opsFilterType !== 'all' && op.type !== opsFilterType) return false;
    if (opsSubtype && (op.type === 'trade' ? op.entry.side : op.entry.kind) !== opsSubtype) return false;
    if (symbol && op.entry.symbol !== symbol) return false;
    return true;
  });
}

// Пилюля типа (index.html #ops-type-switch [data-ops-type])
function opsTypeButton(type) {
  return [...document.querySelectorAll('#ops-type-switch [data-ops-type]')]
    .find(b => b.dataset.opsType === type) || null;
}

// Подпись пилюли «Сделки» / «Выплаты» (.ops-type-label): с выбранным
// уточнением — «Сделки · Продажа», без него — просто «Сделки»
function opsTypeLabel(type) {
  const base = type === 'trade' ? 'Сделки' : 'Выплаты';
  const current = (OPS_SUBTYPE_OPTIONS[type] || []).find(([value]) => value === opsSubtype);
  return current && current[0] ? `${base} · ${current[1]}` : base;
}

// Состояние дропдауна под текущий тип: пункты, отметка текущего, подписи
// пилюль и aria-expanded. Выбор, не относящийся к новому типу (направление
// сделки среди выплат), сбрасывается на «все» — иначе фильтр оставил бы
// таблицу пустой. В режиме «Все» пунктов нет
function syncOpsSubtypeMenu() {
  const options = OPS_SUBTYPE_OPTIONS[opsFilterType];
  if (!options || !options.some(([value]) => value === opsSubtype)) opsSubtype = '';
  const menu = document.getElementById('ops-subtype-menu');
  if (menu) {
    menu.innerHTML = (options || []).map(([value, label]) => {
      const current = value === opsSubtype;
      return `<button type="button" role="menuitemradio" aria-checked="${current}" class="ops-subtype-item${current ? ' selected' : ''}" data-ops-subtype="${value}" onclick="setOpsSubtypeFilter('${value}')">${label}</button>`;
    }).join('');
  }
  const open = opsSubtypeCtrl.isOpen();
  document.querySelectorAll('#ops-type-switch [data-ops-type]').forEach(b => {
    const type = b.dataset.opsType;
    const label = b.querySelector('.ops-type-label');
    if (label) label.textContent = opsTypeLabel(type);
    if (OPS_SUBTYPE_OPTIONS[type]) b.setAttribute('aria-expanded', String(open && type === opsFilterType));
  });
}

// Показать/спрятать дропдаун и переподписать пилюли. Открывается он под
// активной пилюлей: отступ слева — от начала группы (.ops-type-filter,
// positioned-родитель) до пилюли. Возвращает true, если дропдаун был открыт
// (закрытие закрытого — false: на этом строится Escape-обработчик)
function setOpsSubtypeMenuOpen(open) {
  let wasOpen = true;
  if (open) {
    const menu = document.getElementById('ops-subtype-menu');
    const pill = opsTypeButton(opsFilterType);
    if (menu && pill) menu.style.left = `${pill.offsetLeft}px`;
    opsSubtypeCtrl.open();
  } else {
    wasOpen = opsSubtypeCtrl.close();
  }
  syncOpsSubtypeMenu();
  return wasOpen;
}

window.setOpsTypeFilter = function(type) {
  if (!['all', 'trade', 'income'].includes(type)) return;
  const sameType = type === opsFilterType;
  opsFilterType = type;
  document.querySelectorAll('#ops-type-switch [data-ops-type]').forEach(b => {
    b.classList.toggle('active', b.dataset.opsType === type);
  });
  // «Сделки» / «Выплаты»: дропдаун уточнения открывается сразу под пилюлей
  // (повторный клик по активной пилюле сворачивает/разворачивает его),
  // «Все» — закрывает
  if (type === 'all') setOpsSubtypeMenuOpen(false);
  else setOpsSubtypeMenuOpen(sameType ? !opsSubtypeCtrl.isOpen() : true);
  renderOpsList();
};

// Выбор пункта дропдауна (onclick в пункте): фильтрует ленту в рамках типа,
// не мешая сортировке и фильтру тикера. Дропдаун закрывает, фокус возвращает
// пилюле; повторный выбор того же пункта — только закрыть
window.setOpsSubtypeFilter = function(value) {
  const options = OPS_SUBTYPE_OPTIONS[opsFilterType];
  if (!options || !options.some(([v]) => v === value)) return;
  const changed = value !== opsSubtype;
  opsSubtype = value;
  setOpsSubtypeMenuOpen(false);
  const pill = opsTypeButton(opsFilterType);
  if (pill) pill.focus();
  if (!changed) return;
  renderOpsList();
  log(`Фильтр истории операций: ${options.find(([v]) => v === value)[1]}`, 'info');
};

window.renderOpsList = function() {
  const listEl = document.getElementById('ops-list');
  if (!listEl || !opsLoaded) return; // до первого ответа стоит «Загрузка...»
  if (!window.lastPortfolioData) opsRenderedWithoutPortfolio = true;
  const ops = sortOps(filteredOps());
  if (!ops.length) {
    // Журнал пуст — приглашение записать операцию; операции есть, но ни одна
    // не прошла под фильтры (как «Под фильтр …» у таблицы позиций) — иначе
    // приглашение выглядело бы пропажей журнала
    listEl.innerHTML = opsTableHtml(opsMessageRow(opsFeed.length
      ? 'Под фильтр не попала ни одна операция'
      : 'Операций пока нет — запишите сделку или выплату в модалке тикера.'));
    return;
  }
  listEl.innerHTML = opsTableHtml(ops.map(opsRowHtml).join(''));
};

// Строка таблицы операций. Классы .ops-col-* — выравнивание и мобильный
// слой (data-label ячеек-чисел → подписи в карточке); тикер кликабелен во
// всех строках: для закрытой бумаги это единственный путь к её модалке
// «История сделок». Кнопки — те же, что в журнале модалки (.deals-edit /
// .deals-del), у выплаты правки нет — только крестик. Комментарий (note
// сделки или выплаты) — отдельная колонка: в ней текст обрезается, полный —
// в title; без комментария ячейка пустая (на телефоне — без подписи)
function opsRowHtml(op) {
  const esc = (s) => window.escapeHtml(s);
  const t = op.entry;
  const day = (opsTimestamp(op)).slice(0, 10).split('-').reverse().join('.');
  const label = journalSymbolLabel(t.symbol);
  const symbolBtn = `<button type="button" class="ops-symbol" onclick="openDealsModal('${esc(t.symbol)}')" title="${esc(t.symbol === label ? label : `${label} (${t.symbol})`)} — история сделок">${esc(label)}</button>`;
  const numbers = opsShowsNumbers();
  const sumCell = (sum) => `<td class="ops-col-sum" data-label="Общ. сумма">${formatPriceAuto(sum)} ₽</td>`;
  const noteCell = t.note
    ? `<td class="ops-col-comment" data-label="Комментарий" title="${esc(t.note)}"><span class="ops-note">${esc(t.note)}</span></td>`
    : '<td class="ops-col-comment"></td>';
  if (op.type === 'trade') {
    const cls = t.side === 'sell' ? 'sell' : 'buy';
    const opLabel = t.side === 'sell' ? 'Продажа' : 'Покупка';
    return `<tr class="ops-row">
      <td class="ops-col-op"><span class="deal-pill deal-pill--${cls}">${opLabel}</span></td>
      <td class="ops-col-date">${day}</td>
      <td class="ops-col-symbol">${symbolBtn}</td>
      ${numbers ? `<td class="ops-col-qty" data-label="Количество">${formatQuantityRu(t.quantity)}</td>
      <td class="ops-col-price" data-label="Цена">${formatPriceAuto(t.price)} ₽</td>` : ''}
      ${sumCell(t.quantity * t.price)}
      ${noteCell}
      <td class="ops-col-actions">
        <button type="button" class="deals-edit" onclick="openTxnEditModal(${t.id})" title="Редактировать сделку (количество, цена, дата, направление, комментарий)">&#9998;</button>
        <button type="button" class="deals-del" onclick="deleteDeal(${t.id})" title="Удалить запись из журнала (позиция не изменится)">&#10005;</button>
      </td>
    </tr>`;
  }
  const cls = t.kind === 'coupon' ? 'coupon' : 'dividend';
  const opLabel = t.kind === 'coupon' ? 'Купон' : 'Дивиденд';
  // Количества и цены у выплаты нет — журнал хранит только сумму; в режимах,
  // где числовые колонки показываются, в них прочерк
  const dash = '<span class="ops-dash">—</span>';
  const dashCells = numbers
    ? `<td class="ops-col-qty" data-label="Количество">${dash}</td>
      <td class="ops-col-price" data-label="Цена">${dash}</td>`
    : '';
  return `<tr class="ops-row">
    <td class="ops-col-op"><span class="deal-pill deal-pill--${cls}">${opLabel}</span></td>
    <td class="ops-col-date">${day}</td>
    <td class="ops-col-symbol">${symbolBtn}</td>
    ${dashCells}
    ${sumCell(t.amount)}
    ${noteCell}
    <td class="ops-col-actions">
      <button type="button" class="deals-del" onclick="deleteIncome(${t.id})" title="Удалить запись о выплате">&#10005;</button>
    </td>
  </tr>`;
}

// === ПРАВКА СДЕЛКИ ЖУРНАЛА (карандаш в ленте операций и вкладке «Сделки») ===
// Модалка правит side/количество/цену/дату записи журнала. Символ не
// правится: перенос истории между тикерами — удалить запись и записать
// новую. PUT /api/portfolio/transactions/{id} на бэкенде правит запись и
// ДОГОНЯЕТ ПОЗИЦИЮ тикера реплеем его сделок («Пересчитать по журналу»,
// только один тикер): правка цены покупки меняет среднюю позиции, правка
// в полный выход удаляет её. Поэтому после сохранения перечитываем
// портфель, ленту операций, журнал модалки и инвалидируем метки сделок
// на графике watchlist — они рисуются из того же журнала.

let txnEditId = null;
let txnEditWired = false;

function setTxnEditSide(side) {
  const input = document.getElementById('txn-edit-side');
  if (input) input.value = side === 'sell' ? 'sell' : 'buy';
  const seg = document.getElementById('txn-edit-side-seg');
  if (seg) {
    seg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-side') === input.value);
    });
  }
}

function showTxnEditError(msg) {
  const el = document.getElementById('txn-edit-error');
  if (el) { el.textContent = msg; el.style.display = ''; }
}

function hideTxnEditError() {
  const el = document.getElementById('txn-edit-error');
  if (el) el.style.display = 'none';
}

// Запись сделки ищется в обоих кешах: лента операций хранит все сделки
// портфеля (opsFeed), журнал модалки — сделки открытого тикера (dealsCache,
// актуальнее при правке только что перечитанного тикера)
function findTradeInCaches(txnId) {
  const cached = dealsCache.find(t => t.id === txnId);
  if (cached) return cached;
  const op = opsFeed.find(o => o.type === 'trade' && o.entry.id === txnId);
  return op ? op.entry : null;
}

window.openTxnEditModal = function(txnId) {
  const t = findTradeInCaches(Number(txnId));
  if (!t) {
    log('Сделка не найдена — обновите историю операций и попробуйте снова', 'error');
    return;
  }
  txnEditId = t.id;
  const nameEl = document.getElementById('txn-edit-symbol-name');
  if (nameEl) nameEl.textContent = journalSymbolLabel(t.symbol);
  setTxnEditSide(t.side);
  // Числовые поля — с запятой (как вводит пользователь, sanitizeDecimalInput)
  document.getElementById('txn-edit-quantity').value = sanitizeDecimalInput(t.quantity);
  document.getElementById('txn-edit-price').value = sanitizeDecimalInput(t.price);
  document.getElementById('txn-edit-date').value = (t.traded_at || '').slice(0, 10);
  document.getElementById('txn-edit-note').value = t.note || '';
  hideTxnEditError();
  wireTxnEditModalControls();
  openModal(document.getElementById('txn-edit-modal'));
};

window.closeTxnEditModal = function() {
  closeModal(document.getElementById('txn-edit-modal'));
  hideTxnEditError();
  txnEditId = null;
};

function wireTxnEditModalControls() {
  if (txnEditWired) return;
  txnEditWired = true;
  const seg = document.getElementById('txn-edit-side-seg');
  if (seg) {
    seg.querySelectorAll('.alert-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => setTxnEditSide(btn.getAttribute('data-side')));
    });
  }
  // Escape — страховка для путей без нативного dialog (как в deals-modal)
  document.addEventListener('keydown', (e) => {
    const modal = document.getElementById('txn-edit-modal');
    if (!modal || !isModalOpen(modal)) return;
    if (e && e.key === 'Escape') closeTxnEditModal();
  });
  // Submit формы = «Сохранить» или Enter (нативная валидация required/pattern
  // отсекает пустые/отрицательные значения до saveTxnEdit)
  const form = document.getElementById('txn-edit-form');
  if (form && !form.dataset.submitWired) {
    form.dataset.submitWired = '1';
    form.addEventListener('submit', (e) => {
      e.preventDefault(); // AJAX-запрос вместо перезагрузки/закрытия dialog
      saveTxnEdit();
    });
  }
}

window.saveTxnEdit = async function() {
  if (!txnEditId) return;
  const side = (document.getElementById('txn-edit-side') || {}).value === 'sell' ? 'sell' : 'buy';
  const quantity = parseDecimalField(document.getElementById('txn-edit-quantity').value);
  const price = parseDecimalField(document.getElementById('txn-edit-price').value);
  const dateStr = document.getElementById('txn-edit-date').value;
  // Комментарий уходит всегда: пустое поле очищает его на бэкенде
  const note = ((document.getElementById('txn-edit-note') || {}).value || '').trim();

  if (isNaN(quantity) || quantity <= 0) return showTxnEditError('Введите количество — положительное число.');
  if (isNaN(price) || price <= 0) return showTxnEditError('Введите цену сделки — положительное число.');
  if (!dateStr) return showTxnEditError('Укажите дату сделки.');
  hideTxnEditError();

  try {
    const res = await window.fetchWithTimeout(`${API_BASE}/api/portfolio/transactions/${txnEditId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ side, quantity, price, traded_at: dateStr, note })
    }, 15000);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    closeTxnEditModal();
    // Позиция тикера пересчитана на бэкенде: перечитываем портфель
    // (таблица + сводка с реальным итогом), ленту операций и журнал
    // модалки, если она открыта; метки сделок на графике инвалидируем
    await loadPortfolio();
    await loadOpsHistory();
    if (dealsModalSymbol) await loadDealsList();
    if (typeof window.wlChartInvalidateTrades === 'function') window.wlChartInvalidateTrades();
    log(`Сделка изменена: ${side === 'buy' ? 'покупка' : 'продажа'} ${formatQuantityRu(quantity)} @ ${formatPriceAuto(price)} ₽`, 'success');
  } catch (e) {
    showTxnEditError('Не удалось сохранить сделку: ' + e.message);
  }
};