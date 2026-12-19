// === КОНСТАНТЫ ===
// localStorage больше НЕ хранит данные watchlist (тикеры, названия списков,
// флажки, заметки, выбранный тикер) — единственный источник истины для них:
// SQLite (watchlists / watchlist_items) и REST API.
//
// Ниже — ключи РАЗОВОЙ миграции состояния («multi_watchlists_state» /
// «my_watchlist» / «watchlist_db_lists»): читаются один раз (readLegacyState),
// переносятся в БД (migrateLegacyStateToDb) и удаляются (removeLegacyStorageKeys;
// вызывает runLegacyMigration в main.js). Это НЕ window-глобалы: вне кода
// миграции они никому не нужны.
const LEGACY_STORAGE_KEY = 'multi_watchlists_state';
const LEGACY_DB_LISTS_KEY = 'watchlist_db_lists';
// Кэш названий списков «watchlist_db_lists» мигрировать нечего — названия
// давно в БД (watchlists.name), поэтому он удаляется сразу при загрузке.
// Ключи данных («multi_watchlists_state» / «my_watchlist») НЕ трогаем до
// подтверждения миграции сервером — иначе можно потерять данные при
// недоступном бэкенде (см. runLegacyMigration в main.js).
try { localStorage.removeItem(LEGACY_DB_LISTS_KEY); } catch(e) {}
const removeLegacyStorageKeys = function() {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    localStorage.removeItem('my_watchlist');
    localStorage.removeItem(LEGACY_DB_LISTS_KEY);
  } catch (e) {}
};
// В localStorage остаются только переходящие UI-настройки: размер панели
// отладки ('debug_panel_height'), сортировка колонок watchlist
// ('watchlist_sort'), кэш цен ('ticker_cache') и логотипов.
// Сессионные UI-настройки: активная страница/вкладка под графиком.
// Активный таб (выбранный список) тоже живёт в sessionStorage — это
// настройка вида конкретной вкладки браузера, а не данные списка.
window.UI_STATE_KEY = 'ui_active_list_id';
// Ключ кэша цен в localStorage. Должен совпадать с ключом, который использует
// fetchTickerData (api.js), иначе очистка кэша (ручное/авто обновление) не будет
// удалять реальные записи и цены будут устаревать.
window.CACHE_KEY = 'ticker_cache';
// TTL кэша цен (мс) — единственный: fetchTickerData (api.js) и
// canRenderWithoutPrices (ui.js) берут отсюда. Прежний захардкоженный дубль
// «120000» в api.js убран — правка TTL делается в одном месте.
window.CACHE_DURATION = 120 * 1000;
// Сколько миллисекунд после удаления тикера/списка в тосте доступно
// «Отменить»: восстановление состава снимком через /api/watchlist/order
// (removeTickerFromList в ui.js, deleteCurrentList в main.js).
window.UNDO_TOAST_DURATION = 6000;

// === ЕДИНЫЙ escapeHtml ===
// Одна копия на весь проект (state.js подключён в index.html раньше всех
// остальных скриптов — api.js, symbol_search.js, ui.js). Раньше их было
// четыре с разной обработкой null (ui.js, api.js, escAttr здесь, esc в
// symbol_search.js) — теперь поведение общее: null/undefined → пустая
// строка, экранируются & < > " '. Кавычки экранируются, поэтому функция
// безопасна и для HTML-атрибутов (прежний escAttr больше не нужен).
window.escapeHtml = function(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
};
// Real-time автообновление: тик каждые 3 с. Цены всего списка забираются
// ОДНИМ батч-запросом (/api/prices/batch), а на бэкенде акции TQBR идут
// одним снапшотом доски ISS — частота опроса безопасна и для MOEX.
window.AUTO_REFRESH_INTERVAL = 15 * 1000;
// Минимальный интервал фронтенд-проверки алертов (syncAlertsWithDb в ui.js).
// Бэкенд и так проверяет активные алерты фоновым циклом раз в минуту
// (alert_service.py CHECK_INTERVAL_SECONDS = 60), поэтому «по горячим следам»
// после полного рендера дёргаем POST /api/alerts/check не чаще этого периода.
window.ALERT_CHECK_INTERVAL = 60 * 1000;
window.ALERTS_KEY = 'price_alerts';

// Флажки избранного: иконка — bookmark lucide (https://lucide.dev/icons/bookmark),
// та же BOOKMARK_SVG, что ставится у тикеров в списке; цвет задаётся полем hex.
// Раньше использовались цветные кружки (🔴🔵🟡🟠🟢) — их заменяет replaceCircleIcons.
window.FLAG_COLORS = {
  'red': { name: 'Красный', hex: '#ef5350' },
  'blue': { name: 'Синий', hex: '#2962ff' },
  'yellow': { name: 'Желтый', hex: '#ffca28' },
  'orange': { name: 'Оранжевый', hex: '#ff9800' },
  'green': { name: 'Зеленый', hex: '#26a69a' }
};

// Название fav_-списка: только имя цвета («Красный», «Синий»…). Иконку в
// интерфейсе не вставляют в текст: селектор списков рисует bookmark (lucide)
// своего цвета рядом с названием (BOOKMARK_SVG в ui.js — тот же флажок, что
// используется при отметке избранных тикеров). replaceCircleIcons при этом
// вычищает из названий иконки прошлых форматов — цветные кружки (🔴🔵🟡🟠🟢)
// и emoji-флажки (🚩⚑), которые раньше вставлялись прямо в имя списка.
window.favoriteListName = function(color) {
  const c = window.FLAG_COLORS[color];
  return c ? c.name : color;
};

window.replaceCircleIcons = function(name) {
  const LEGACY_ICONS = ['🔴', '🔵', '🟡', '🟠', '🟢', '🚩', '⚑', '🔖'];
  let out = String(name ?? '');
  for (const legacy of LEGACY_ICONS) out = out.split(legacy).join('');
  // после удаления иконок мог остаться двойной пробел («🔴 Красный» → « Красный»)
  return out.replace(/\s{2,}/g, ' ').trim();
};

// === ГЛОБАЛЬНЫЕ ПЕРЕМЕННЫЕ ===
// window.widget/window.widgetReady больше нет: на месте виджета TradingView
// работает график KLineChart (js/watchlist_chart.js, инстанс в замыкании,
// наружу торчит только window.watchlistChartInstance — для отладки).
window.debugVisible = false;
// Обратного отсчёта (countdownValue/countdownTimer) больше нет:
// автообновление перешло на real-time — постоянный маркер «RT».
window.autoRefreshTimer = null;
window.currentSort = { field: null, direction: 'asc' };
window.activePickerSymbol = null;
window.currentAlertSymbol = null;

// === СОРТИРОВКА КОЛОНОК WATCHLIST (переживает перезагрузку) ===
// Клик по заголовку «Тикер / Цена / Изм. / Изм.%» задаёт currentSort, по
// которому sortList() упорядочивает тикеры внутри разделов. Раньше это
// состояние жило только в памяти и сбрасывалось каждым F5. Теперь поле и
// направление хранятся в localStorage — это UI-настройка, а не данные списка
// (сами тикеры по-прежнему только в БД).
window.SORT_STATE_KEY = 'watchlist_sort';
const SORT_FIELDS = ['ticker', 'price', 'change', 'changePct'];

// Восстанавливает сортировку из localStorage и подсвечивает заголовок.
// Битый JSON / приватный режим / неизвестное поле — просто оставляем
// сортировку выключенной, страница работает как раньше.
window.loadSortState = function() {
  try {
    const saved = JSON.parse(localStorage.getItem(window.SORT_STATE_KEY) || 'null');
    if (!saved || !SORT_FIELDS.includes(saved.field)) return;
    const direction = saved.direction === 'desc' ? 'desc' : 'asc';
    window.currentSort = { field: saved.field, direction };
    if (typeof window.resetSortHeaders === 'function') {
      window.resetSortHeaders(saved.field, direction);
    }
  } catch (e) { /* localStorage недоступен — сортировка не восстановится */ }
};

// Сохраняет текущую сортировку (или удаляет ключ, если она сброшена).
window.saveSortState = function() {
  try {
    if (window.currentSort.field) {
      localStorage.setItem(window.SORT_STATE_KEY, JSON.stringify(window.currentSort));
    } else {
      localStorage.removeItem(window.SORT_STATE_KEY);
    }
  } catch (e) { /* localStorage недоступен/переполнен — сортировка не сохранится */ }
};

// Сброс сортировки единой точкой (смена списка, импорт, drag&drop):
// память + localStorage + подсветка заголовков. Без очистки ключа сброшенная
// пользователем сортировка «всплывала» бы после перезагрузки страницы.
window.resetSortState = function() {
  window.currentSort = { field: null, direction: 'asc' };
  window.saveSortState();
  if (typeof window.resetSortHeaders === 'function') window.resetSortHeaders();
};

window.appState = {
  activeListId: 'default',
  favorites: {},
  // Заметки к тикерам: {"list_id|SYMBOL": "текст"}. Кэш колонки БД
  // watchlist_items.note (источник истины — БД, см. loadNotesFromDb/syncListWithDb).
  notes: {},
  // Разметка графиков: {"list_id|SYMBOL": "json-массив фигур"}. Кэш колонки БД
  // watchlist_items.markup (источник истины — БД, см. loadMarkupsFromDb /
  // setMarkupInDb / syncListWithDb); читает watchlist_chart.js при отрисовке
  // тикера. Разметка — свойство тикера: пишется во все списки, где он лежит
  // (см. комментарий у setMarkupInDb).
  markups: {},
  lists: {
    // Заглушка ДО первой синхронизации с БД (syncListWithDb). Тикеры здесь
    // НЕ задаются: раньше это были 'MOEX:SBER'/'MOEX:IMOEX' — при открытии
    // страницы сразу в Watchlist первый render() успевал нарисовать эти два
    // «чужих» тикера без секций списка («секции пропали, тикеры перепутались»),
    // плюс запускал свечи/новости не по выбранному тикеру. Состав и выбор
    // приходят из БД; пустой список до синхронизации честнее чужих тикеров.
    'default': { name: 'Основной', tickers: [], activeSymbol: '', collapsedSections: [] }
  }
};

// Ключ для appState.notes: заметка привязана к паре (список, тикер),
// поэтому в разных списках у одного тикера могут быть разные тезисы.
window.noteKey = function(listId, symbol) { return `${listId}|${symbol}`; };

// === НЕСОХРАНЁННЫЕ ЗАМЕТКИ (метки «грязных» ключей) ===
// Ключи «list_id|SYMBOL», чей ввод ещё не дошёл до БД (дебаунс 650 мс в
// notesOnInput либо POST setNoteInDb ещё в полёте). Прунеры снимков БД
// (loadNotesFromDb, syncListWithDb) такие ключи не удаляют и не перетирают:
// снимок сервера старше локального ввода, и стирание до завершения сохранения
// теряло бы набранный текст. Метки ставит/снимает ui.js (notesOnInput/notesDoSave).
window.__notesPendingKeys = window.__notesPendingKeys || new Set();

// === НЕСОХРАНЁННАЯ РАЗМЕТКА (метки «грязных» ключей) ===
// Аналог __notesPendingKeys для разметки графиков: ключи «list_id|SYMBOL»,
// чей POST /api/watchlist/markup ещё в полёте (дебаунс в watchlist_chart.js).
// Прунеры снимков БД (loadMarkupsFromDb, syncListWithDb) такие ключи не
// перетирают: снимок сервера старше только что нарисованной фигуры.
window.__markupPendingKeys = window.__markupPendingKeys || new Set();

// === ОФЛАЙН-ИНДИКАТОР БД ===
// Раньше отказ load*FromDb/syncListWithDb писался только в скрытый debug-лог:
// пустой список при недоступном бэкенде был неотличим от настоящего пустого,
// и пользователь не получал ни одного сигнала. Счётчик неудач подряд + баннер:
// одиночный сбой (моргнула сеть) не шумит, устойчивая недоступность видна
// сразу; исчезает после первой успешной операции (noteDbRecover), при офлайне
// автоповтор раз в 30 с (тот же цикл пересинхронизации, что у входа в раздел).
window.__dbOfflineStreak = 0;
window.__dbOfflineRetryTimer = null;

window.showDbOfflineBanner = function() {
  if (document.getElementById('db-offline-banner')) return;
  const el = document.createElement('div');
  el.id = 'db-offline-banner';
  el.setAttribute('role', 'alert');
  // Стили — в CSS (.db-offline-banner): цвета из токенов темы
  const text = document.createElement('span');
  text.textContent = 'Офлайн: не удалось загрузить данные с сервера — показаны локальные копии, изменения могут не сохраниться.';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Повторить';
  btn.className = 'db-offline-banner-retry';
  btn.addEventListener('click', () => {
    if (typeof window.resyncWatchlistFromDb === 'function') window.resyncWatchlistFromDb();
  });
  el.appendChild(text);
  el.appendChild(btn);
  document.body.appendChild(el);
};

window.hideDbOfflineBanner = function() {
  const el = document.getElementById('db-offline-banner');
  if (el && el.parentNode) el.parentNode.removeChild(el);
};

// Отметка неудачного обращения к БД. context — сообщение для debug-лога.
window.noteDbFailure = function(context) {
  window.__dbOfflineStreak++;
  if (window.__dbOfflineStreak >= 2) {
    window.showDbOfflineBanner();
    if (!window.__dbOfflineRetryTimer) {
      window.__dbOfflineRetryTimer = setInterval(() => {
        if (typeof window.resyncWatchlistFromDb === 'function') window.resyncWatchlistFromDb();
      }, 30000);
    }
  }
  if (context && typeof log === 'function') log(context, 'error');
};

// Отметка успешного обращения к БД: снимает офлайн-состояние и автоповтор.
window.noteDbRecover = function() {
  if (window.__dbOfflineStreak) {
    window.__dbOfflineStreak = 0;
    window.hideDbOfflineBanner();
  }
  if (window.__dbOfflineRetryTimer) {
    clearInterval(window.__dbOfflineRetryTimer);
    window.__dbOfflineRetryTimer = null;
  }
};

// === ФУНКЦИИ СОСТОЯНИЯ ===
// appState — только кэш в памяти. В него попадают данные из БД (syncListWithDb,
// loadListNamesFromDb, loadFlagsFromDb, loadNotesFromDb) и временные UI-состояния.
// localStorage для этих данных больше не используется: запись в него создавала
// второй источник истины и рассинхроны с БД.
window.loadState = function() {
  // Активный таб — UI-настройка конкретной вкладки браузера (sessionStorage).
  // ВАЖНО: в момент вызова loadState() состав appState.lists ещё пуст —
  // названия списков и флажки подтянутся из БД позже (loadListNamesFromDb /
  // loadFlagsFromDb), а fav_-списки («Красный»…) вообще собираются из флажков.
  // Поэтому сохранённый id здесь НЕ валидируем: прежняя проверка
  // appState.lists[savedTab] на этом месте всегда падала (в lists лежит
  // только заглушка 'default'), и выбор списка сбрасывался на RUS каждой
  // перезагрузкой страницы. Применение — applySavedListSelection(), её
  // вызывает main.js после загрузки списков и флажков из БД.
  try {
    const savedTab = sessionStorage.getItem(window.UI_STATE_KEY);
    if (savedTab) window.__pendingListId = savedTab;
  } catch (e) {}

  // Сортировка колонок — UI-настройка браузера: восстанавливаем до первого
  // render(), чтобы список сразу отрисовался в сохранённом порядке.
  window.loadSortState();

  // Данные watchlist сюда НЕ загружаются: единственный источник истины — БД.
  // Одноразовый перенос старого снимка из localStorage делает
  // runLegacyMigration() в main.js (readLegacyState -> migrateLegacyStateToDb).
};

// Применяет сохранённый в sessionStorage выбор списка (UI_STATE_KEY) после
// того, как из БД загружены названия списков и флажки. Вызывается из main.js
// на старте ДО первого navigateTo. Если сохранённого списка больше нет
// (удалён на другом устройстве или у цвета не осталось избранных тикеров) —
// сохранение сбрасывается, остаётся 'default'.
window.applySavedListSelection = function() {
  const saved = window.__pendingListId || null;
  window.__pendingListId = null;
  if (!saved) return;
  if (appState.lists[saved]) {
    appState.activeListId = saved;
    return;
  }
  try { sessionStorage.removeItem(window.UI_STATE_KEY); } catch (e) {}
  if (typeof log === 'function') {
    log(`Сохранённый список "${saved}" не найден — открыт список по умолчанию`, 'info');
  }
};

// Читает устаревший снимок appState из localStorage без применения к памяти.
// Используется только migrateLegacyStateToDb() при первом запуске после
// перевода состояния на БД.
window.readLegacyState = function() {
  try {
    const saved = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (saved) return JSON.parse(saved);
    // Ещё более старый формат: плоский массив тикеров 'my_watchlist'.
    const oldList = localStorage.getItem('my_watchlist');
    if (oldList) {
      const parsed = JSON.parse(oldList);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return { lists: { default: { name: 'Основной', tickers: parsed, activeSymbol: parsed[0] } } };
      }
    }
  } catch (e) { console.error('Ошибка чтения устаревшего состояния:', e); }
  return null;
};

// saveState() упразднён полностью: все прежние вызовы заменены на точечные
// записи в БД (saveOrderToDb / setActiveSymbolInDb / renameListInDb и т.п.),
// а UI-настройки пишутся напрямую в sessionStorage. localStorage для данных
// watchlist больше не пишется никогда — второго источника истины нет.

// Одноразовая миграция «localStorage -> БД»: поднимает устаревший снимок
// multi_watchlists_state (тикеры, названия, флажки, заметки, активный тикер)
// и загружает его в таблицы watchlists/watchlist_items через существующие
// эндпоинты. Вызывается из main.js (runLegacyMigration) ДО загрузки списков
// из БД; ключи localStorage удаляются только после успешного переноса.
window.migrateLegacyStateToDb = async function(legacy) {
  if (!legacy || !legacy.lists) return false;
  let migrated = false;
  for (const [id, list] of Object.entries(legacy.lists)) {
    if (!list || id.startsWith('fav_')) continue; // fav_-списки — производные от флажков
    const symbols = list.tickers || [];
    const realName = (list.name || '').trim();
    const hasName = realName && realName !== 'Новый список' && realName !== id;
    // Пустой список без настоящего имени мигрировать нечего.
    if (symbols.length === 0 && !hasName) continue;
    // Название + состав (с флажками/свёрнутостью/заметками из legacy-кэша) —
    // одним /order; syncListWithDb затем сверит результат с БД.
    try {
      if (hasName) await window.renameListInDb(id, realName);
      const items = symbols.map(sym => ({
        symbol: sym,
        flag_color: (!sym.startsWith('SECTION:') && legacy.favorites && legacy.favorites[sym]) || null,
        collapsed: !!(list.collapsedSections && list.collapsedSections.includes(sym)),
        note: (!sym.startsWith('SECTION:') && legacy.notes && legacy.notes[noteKey(id, sym)]) || null
      }));
      if (symbols.length > 0) {
        const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ list_id: id, symbols: symbols, list_name: hasName ? realName : null, items })
        }, 15000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      if (list.activeSymbol) await setActiveSymbolInDb(id, list.activeSymbol, true);
      migrated = true;
    } catch (e) {
      if (typeof log === 'function') log(`Не удалось мигрировать список "${realName || id}" из localStorage: ${e.message}`, 'error');
      return false; // миграция не завершена — ключи localStorage НЕ удаляем
    }
  }
  return migrated;
};

// Синхронизация состава списка с бэкендом (БД).
// Источник истины — только БД: название, тикеры, флажки, свёрнутость разделов,
// заметки и выбранный тикер (watchlists.active_symbol). Локальные значения
// перезаписываются ответом сервера; исключение — известные race-случаи с
// заглушками названий (чинятся через /repair).
window.syncListWithDb = async function(listId) {
  if (!listId || listId.startsWith('fav_')) return;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/${encodeURIComponent(listId)}`, {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.noteDbRecover();
    const list = appState.lists[listId];
    if (!list) return;
    const dbSymbols = data.symbols || [];
    // Новые колонки БД: flag_color, collapsed и note у каждого элемента.
    // Это источник истины для избранного, свёрнутых разделов и заметок (не localStorage).
    const dbItems = Array.isArray(data.items) ? data.items : null;

    // Название списка тянем из БД: оно является источником истины при загрузке раздела.
    // Исключение — заглушки («Новый список», list_<timestamp>, пустое): если локально
    // у нас настоящее имя, а в БД заглушка (например, /add создал строку раньше, чем
    // дошёл /create), НЕ перетаскиваем заглушку в UI и чиним её в БД через repair.
    const dbRaw = typeof data.name === 'string' ? data.name.trim() : '';
    const localName = (list.name || '').trim();
    const isStub = !dbRaw || dbRaw === 'Новый список' || dbRaw === listId;
    if (!isStub && dbRaw !== list.name) {
      list.name = data.name;
    } else if (isStub && localName && localName !== 'Новый список' && localName !== listId) {
      try {
        await fetchWithTimeout(`${API_BASE}/api/watchlist/repair`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ names: { [listId]: localName } })
        }, 15000);
        if (typeof log === 'function') log(`Название "${localName}" восстановлено в БД вместо заглушки`, 'info');
      } catch (e) { /* попробуем починить при следующей загрузке */ }
    }

    // Миграция «в БД пусто, локально есть тикеры» упразднена: localStorage
    // больше не источник данных, а одноразовый перенос старого снимка делает
    // migrateLegacyStateToDb() на старте страницы. Пустой список в БД — это
    // просто пустой список.
    list.tickers = dbSymbols;
    // Состав списка загружен из БД — дальше счётчик в селекторе списков
    // считается по tickers (см. populateListSelector), а не по tickerCount.
    list.synced = true;

    // Флажки, свёрнутые разделы и заметки: источник истины — колонки БД
    // (watchlist_items.flag_color / collapsed / note). Для fav_-списков (они
    // вычисляются из флага родительского списка) ничего не делаем.
    if (dbItems && !listId.startsWith('fav_')) {
      let flagsChanged = false;
      for (const it of dbItems) {
        const sym = it.symbol;
        if (!sym || sym.startsWith('SECTION:')) continue;
        const prev = appState.favorites[sym];
        if (it.flag_color) {
          if (prev !== it.flag_color) { appState.favorites[sym] = it.flag_color; flagsChanged = true; }
        } else if (prev) {
          delete appState.favorites[sym]; flagsChanged = true;
        }
        // заметка элемента этого списка (ключ list_id|SYMBOL). Ключ с
        // несохранённым вводом (__notesPendingKeys) не трогаем: локальный
        // текст новее снимка БД, сохранение ещё в полёте
        const nk = noteKey(listId, sym);
        const dbNote = it.note || null;
        if (!window.__notesPendingKeys.has(nk)) {
          if (dbNote) appState.notes[nk] = dbNote;
          else delete appState.notes[nk];
        }
        // разметка графика элемента — кэш для watchlist_chart.js, тот же
        // приём, что у заметок: pending-ключи (POST ещё в полёте) не трогаем
        const mk = noteKey(listId, sym);
        const dbMarkup = it.markup || null;
        if (!window.__markupPendingKeys.has(mk)) {
          if (dbMarkup) appState.markups[mk] = dbMarkup;
          else delete appState.markups[mk];
        }
      }
      if (flagsChanged) rebuildFavoriteLists();
      // collapsed разделов из БД перезаписывают локальный список
      const collapsedFromDb = dbItems
        .filter(it => it.symbol && it.symbol.startsWith('SECTION:') && it.collapsed)
        .map(it => it.symbol);
      list.collapsedSections = collapsedFromDb;
    }

    // Выбранный тикер — колонка БД watchlists.active_symbol. Если выбор
    // устарел (тикер удалён/пусто), берём первый тикер списка.
    if (!listId.startsWith('fav_')) {
      const dbActive = data.active_symbol || '';
      list.activeSymbol = (dbActive && dbSymbols.includes(dbActive))
        ? dbActive
        : (dbSymbols.find(s => !s.startsWith('SECTION:')) || '');
    }

    if (listId === appState.activeListId && typeof render === 'function') render();
    if (typeof populateListSelector === 'function') populateListSelector();
    // Состав списка подтянулся (tickers могли быть пусты на момент switchList,
    // рынок определялся по эвристике имени) — пересчитываем видимость вкладки
    // «Индекс страха» и перерисовываем датчик по фактическим тикерам.
    if (listId === appState.activeListId && typeof window.updateFearTabVisibility === 'function') {
      window.updateFearTabVisibility();
    }
    if (typeof log === 'function') log(`Список "${list.name}" загружен из БД (${list.tickers.length} эл.)`, 'info');
  } catch (e) {
    window.noteDbFailure('Не удалось загрузить watchlist из БД: ' + e.message);
  }
};

// Названия всех пользовательских списков подтягиваются из БД (таблица watchlists)
// и создают отсутствующие списки локально — вместо хранения в localStorage.
window.loadListNamesFromDb = async function() {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlists`, {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.noteDbRecover();
    const names = data.lists || {};
    // Счётчики тикеров по спискам из БД: состав (symbols) подтягивается только
    // для активного списка, поэтому для остальных списков счётчик в селекторе
    // берётся отсюда (см. populateListSelector).
    const counts = data.ticker_counts || {};
    let changed = false;
    // Порядок списков — источник истины БД (watchlists.position, порядок
    // после drag&drop в дропдауне): переставляем ключи appState.lists
    // соответственно. Избранные (fav_*) и неизвестные БД списки остаются
    // после обычных в прежнем относительном порядке.
    const dbOrder = Object.keys(names).filter(id => !id.startsWith('fav_'));
    if (dbOrder.length) {
      const reordered = {};
      for (const id of dbOrder) {
        if (appState.lists[id]) reordered[id] = appState.lists[id];
      }
      for (const [id, l] of Object.entries(appState.lists)) {
        if (!(id in reordered)) reordered[id] = l;
      }
      const prevOrder = Object.keys(appState.lists).join('|');
      appState.lists = reordered;
      if (Object.keys(reordered).join('|') !== prevOrder) changed = true;
    }
    for (const [id, name] of Object.entries(names)) {
      if (id.startsWith('fav_')) continue;
      if (!appState.lists[id]) {
        appState.lists[id] = { name: name, tickers: [], activeSymbol: '', collapsedSections: [], tickerCount: counts[id] || 0 };
        changed = true;
      } else {
        if (name && appState.lists[id].name !== name) {
          // источник истины — БД, а не localStorage
          appState.lists[id].name = name;
          changed = true;
        }
        if (appState.lists[id].tickerCount !== (counts[id] || 0)) {
          appState.lists[id].tickerCount = counts[id] || 0;
          changed = true;
        }
      }
    }
    // Обратная синхронизация: список есть локально (например, создан на другом
    // устройстве/сессии или мигрирован), но его ещё нет в таблице watchlists —
    // регистрируем его в БД, чтобы названия всех списков жили на сервере.
    const missing = Object.entries(appState.lists)
      .filter(([id, l]) => !id.startsWith('fav_') && !(id in names) && l.name);
    // Плюс чиним «заглушки» в БД ("Новый список" / list_<timestamp>), которые
    // появились из-за того, что тикер добавили раньше, чем сохранилось название.
    const stubs = Object.entries(appState.lists)
      .filter(([id, l]) => !id.startsWith('fav_') && l.name &&
        id in names && (names[id] === 'Новый список' || names[id] === id));
    await Promise.all(
      [...missing, ...stubs].map(([id, l]) => window.createListInDb(id, l.name))
    );
    // Страховка на случай гонки add-before-create: одной пачкой чиним ВСЕ
    // локальные имена поверх заглушек прямо в БД (/api/watchlist/repair).
    // Настоящие названия в БД эндпоинт не перезаписывает.
    try {
      const repairNames = {};
      for (const [id, l] of Object.entries(appState.lists)) {
        if (!id.startsWith('fav_') && l.name) repairNames[id] = l.name;
      }
      const repRes = await fetchWithTimeout(`${API_BASE}/api/watchlist/repair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names: repairNames })
      }, 15000);
      if (repRes.ok) {
        const rdata = await repRes.json();
        for (const [id, name] of Object.entries(rdata.lists || {})) {
          if (id.startsWith('fav_')) continue;
          if (appState.lists[id] && name && appState.lists[id].name !== name) {
            appState.lists[id].name = name;
            changed = true;
          }
        }
      }
    } catch (e) { /* если repair недоступен — дальше работает обычная загрузка имён */ }
    if (missing.length || stubs.length) {
      // перечитаем названия из БД после починки
      const refreshed = await fetchWithTimeout(`${API_BASE}/api/watchlists`, {}, 15000);
      if (refreshed.ok) {
        const rdata = await refreshed.json();
        const rcounts = rdata.ticker_counts || {};
        for (const [id, name] of Object.entries(rdata.lists || {})) {
          if (id.startsWith('fav_')) continue;
          if (appState.lists[id] && name && appState.lists[id].name !== name) {
            appState.lists[id].name = name;
          }
          if (appState.lists[id] && appState.lists[id].tickerCount !== (rcounts[id] || 0)) {
            appState.lists[id].tickerCount = rcounts[id] || 0;
          }
        }
      }
      changed = true;
    }
    if (changed) {
      if (typeof populateListSelector === 'function') populateListSelector();
    }
    return names;
  } catch (e) {
    window.noteDbFailure('Не удалось загрузить названия списков из БД: ' + e.message);
    return {};
  }
};

// Создаёт/обновляет название списка в БД (строка watchlists.name).
// Использует /api/watchlist/create (upsert), делает до 3 попыток при сетевых
// ошибках и ПРОВЕРЯЕТ результат: после успешного ответа запрашивает список
// из БД и сверяет название. Возвращает true только если название реально
// записалось в таблицу watchlists.
//
// ВАЖНО (заглушка вместо имени): все записи имён идут через ОЧЕРЕДЬ на
// список (nameWriteQueue). Это гарантирует, что /api/watchlist/create
// завершится ДО того, как следующий запрос (/add, /order) сможет создать
// строку с заглушкой «Новый список». Без очереди addTicker мог выиграть
// гонку у create — и в БД оставалась заглушка.
window.nameWriteQueue = window.nameWriteQueue || {};

function _writeListNameNow(listId, trimmed) {
  return (async () => {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ list_id: listId, name: trimmed })
        }, 15000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // Проверка: убеждаемся, что запись действительно появилась в БД
        const checkRes = await fetchWithTimeout(
          `${API_BASE}/api/watchlist/${encodeURIComponent(listId)}`, {}, 15000
        );
        if (checkRes.ok) {
          const data = await checkRes.json();
          if (data && data.name === trimmed) return true;
          lastError = `в БД сохранилось "${data ? data.name : '?'}" вместо "${trimmed}"`;
        } else {
          lastError = `проверка не удалась (HTTP ${checkRes.status})`;
        }
      } catch (e) {
        lastError = e.message;
      }
      if (attempt < 3) await new Promise(r => setTimeout(r, 400 * attempt));
    }
    if (typeof log === 'function') {
      log(`Не удалось сохранить название списка "${trimmed}" в БД: ${lastError}`, 'error');
    }
    return false;
  })();
}

window.createListInDb = async function(listId, name) {
  if (!listId || listId.startsWith('fav_')) return false;
  const trimmed = (name || '').trim();
  if (!trimmed) return false;
  const q = window.nameWriteQueue;
  const prev = q[listId] || Promise.resolve(false);
  const cur = prev.then(() => _writeListNameNow(listId, trimmed));
  q[listId] = cur.catch(() => false);
  return cur;
};

// Ждём завершения всех отложенных записей имени списка в БД.
// Вызывается перед /add и /order, чтобы эти запросы не создали в watchlists
// строку-заглушку раньше, чем дойдёт настоящий create/rename.
window.waitForListNameSaved = async function(listId) {
  if (!listId || !window.nameWriteQueue || !window.nameWriteQueue[listId]) return;
  try { await window.nameWriteQueue[listId]; } catch (e) {}
};

// Совместимость: renameListInDb — то же, что createListInDb (upsert по названию).
window.renameListInDb = window.createListInDb;

window.deleteListInDb = async function(listId) {
  if (!listId || listId.startsWith('fav_')) return false;
  try {
    const res = await fetchWithTimeout(
      `${API_BASE}/api/watchlist/${encodeURIComponent(listId)}`, { method: 'DELETE' }, 15000
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (e) {
    if (typeof log === 'function') log('Не удалось удалить список из БД: ' + e.message, 'error');
    return false;
  }
};

window.addTickerToDb = async function(listId, symbol) {
  if (!listId || listId.startsWith('fav_')) return false;
  // Ждём завершения записи имени (create/rename), чтобы /add не создал
  // строку-заглушку «Новый список» раньше настоящего названия.
  await window.waitForListNameSaved(listId);
  // Передаём и название списка: если строки в watchlists ещё нет (например,
  // create не дошёл до БД), /api/watchlist/add создаст её сразу с настоящим
  // именем, а не с заглушкой.
  const listName = (appState.lists[listId] && appState.lists[listId].name) || null;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: symbol, list_name: listName })
    }, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (typeof log === 'function') log(`${symbol} сохранен в БД`, 'success');
    return true;
  } catch (e) {
    if (typeof log === 'function') log('Ошибка сохранения в БД: ' + e.message, 'error');
    return false;
  }
};

window.removeTickerFromDb = async function(listId, symbol) {
  if (!listId || listId.startsWith('fav_')) return false;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: symbol })
    }, 15000);
    if (res.status === 404) return true; // уже удалён
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (typeof log === 'function') log(`${symbol} удален из БД`, 'success');
    return true;
  } catch (e) {
    if (typeof log === 'function') log('Ошибка удаления из БД: ' + e.message, 'error');
    return false;
  }
};

window.saveOrderToDb = async function(listId, symbols) {
  if (!listId || listId.startsWith('fav_')) return;
  await window.waitForListNameSaved(listId);
  const listName = (appState.lists[listId] && appState.lists[listId].name) || null;
  // Флажки и свёрнутость/заметки едут вместе с порядком: если элемент будет
  // пересоздан в БД, его flag_color/collapsed/note не потеряются.
  const items = (symbols || []).map(sym => ({
    symbol: sym,
    flag_color: (!sym.startsWith('SECTION:') && appState.favorites[sym]) || null,
    collapsed: !!(appState.lists[listId] && appState.lists[listId].collapsedSections
                  && appState.lists[listId].collapsedSections.includes(sym)),
    note: (!sym.startsWith('SECTION:') && appState.notes[noteKey(listId, sym)]) || null
  }));
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbols: symbols, list_name: listName, items })
    }, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    if (typeof log === 'function') log('Ошибка сохранения порядка в БД: ' + e.message, 'error');
  }
};

// Точечное сохранение результата drag&drop: в БД уходит только перемещённый
// элемент и его новая позиция, а не весь список (как делал saveOrderToDb).
// Сервер переставляет символ поверх актуального порядка, поэтому параллельные
// изменения с другого устройства не затираются, а payload не растёт с размером
// списка. В ответ приходит новый порядок — им и сверяем локальное состояние;
// при ошибке откатываемся на снимок с сервера (syncListWithDb).
window.moveOrderToDb = async function(listId, symbol, targetIndex) {
  if (!listId || listId.startsWith('fav_')) return false;
  await window.waitForListNameSaved(listId);
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: symbol, target_index: targetIndex })
    }, 15000);
    if (res.status === 404) {
      // элемента нет в списке на сервере (например, удалён с другого
      // устройства) — перечитаем состав из БД, чтобы UI не показывал лишнее
      if (typeof syncListWithDb === 'function') await syncListWithDb(listId);
      return false;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const list = appState.lists[listId];
    if (list && Array.isArray(data.symbols)) {
      list.tickers = data.symbols; // сервер — источник истины по порядку
    }
    return true;
  } catch (e) {
    if (typeof log === 'function') log('Ошибка сохранения порядка в БД: ' + e.message, 'error');
    if (typeof syncListWithDb === 'function') await syncListWithDb(listId);
    if (typeof render === 'function') render();
    return false;
  }
};

// Точечное сохранение drag&drop раздела: раздел — это заголовок вместе с его
// тикерами (строки до следующего заголовка), поэтому блок уезжает и в БД
// тоже блоком. Как и moveOrderToDb, отправляем только сам блок и его новую
// позицию (target_index — позиция в списке БЕЗ блока): сервер вырезает строки
// из актуального порядка и вставляет их обратно одним куском, поэтому
// параллельные правки других устройств не затираются.
window.moveBlockOrderToDb = async function(listId, symbols, targetIndex) {
  if (!listId || listId.startsWith('fav_')) return false;
  if (!Array.isArray(symbols) || symbols.length === 0) return false;
  await window.waitForListNameSaved(listId);
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/move-block`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbols: symbols, target_index: targetIndex })
    }, 15000);
    if (res.status === 404) {
      // блока нет в списке на сервере — перечитаем состав из БД, чтобы UI
      // не показывал порядок, которого там уже нет
      if (typeof syncListWithDb === 'function') await syncListWithDb(listId);
      return false;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const list = appState.lists[listId];
    if (list && Array.isArray(data.symbols)) {
      list.tickers = data.symbols; // сервер — источник истины по порядку
    }
    return true;
  } catch (e) {
    if (typeof log === 'function') log('Ошибка сохранения порядка в БД: ' + e.message, 'error');
    if (typeof syncListWithDb === 'function') await syncListWithDb(listId);
    if (typeof render === 'function') render();
    return false;
  }
};

// Ставит/снимает цветной флажок элемента в БД (watchlist_items.flag_color).
// Теперь избранное живёт на сервере и не теряется при смене браузера.
window.setFlagInDb = async function(listId, symbol, color) {
  if (!listId || listId.startsWith('fav_')) return false;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: symbol, color: color || null })
    }, 15000);
    if (res.status === 404) return true; // элемента нет в этом списке — не ошибка
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    window.noteDbRecover();
    return true;
  } catch (e) {
    window.noteDbFailure('Не удалось сохранить флажок в БД: ' + e.message);
    return false;
  }
};

// Сохраняет состояние свёрнутого раздела в БД (watchlist_items.collapsed).
window.setCollapsedInDb = async function(listId, sectionSymbol, collapsed) {
  if (!listId || listId.startsWith('fav_')) return false;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/collapse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: sectionSymbol, collapsed: !!collapsed })
    }, 15000);
    if (res.status === 404) return true;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    window.noteDbRecover();
    return true;
  } catch (e) {
    window.noteDbFailure('Не удалось сохранить состояние раздела в БД: ' + e.message);
    return false;
  }
};

// Ставит/обновляет/снимает текстовую заметку элемента в БД
// (watchlist_items.note). Заметка привязана к паре (список, тикер): у одного
// тикера в разных списках могут быть разные тезисы «почему слежу».
// Локальный кэш appState.notes обновляет вызывающий код (полотно заметок —
// initNotesEditor в ui.js), чтобы UI перерисовался мгновенно без перезагрузки из БД.
window.setNoteInDb = async function(listId, symbol, note) {
  if (!listId || listId.startsWith('fav_')) return false;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/note`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: symbol, note: note || null })
    }, 15000);
    if (res.status === 404) return true; // элемента нет в этом списке — не ошибка
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    window.noteDbRecover();
    return true;
  } catch (e) {
    window.noteDbFailure('Не удалось сохранить заметку в БД: ' + e.message);
    return false;
  }
};

// Сохраняет/очищает разметку графика тикера в БД (watchlist_items.markup).
// Возвращает true при успешной записи, false — сохранить не удалось
// (сеть/элемента нет) — вызывающий watchlist_chart.js оставит снимок
// в localStorage-буфере.
// Разметка — свойство ТИКЕРА (уровни/линии на его графике), а не списка:
// в отличие от заметок пишем во ВСЕ списки, где тикер лежит, чтобы снимок
// не «плавал» между списками (как вело себя localStorage). Списки-кандидаты
// (включая этот listId) собирает watchlist_chart.js (markupListCandidates) —
// на каждый уходит отдельный вызов этой функции.
// Кэш appState.markups обновляем сразу: график читает его синхронно,
// без перезагрузки из БД.
window.setMarkupInDb = async function(listId, symbol, markup) {
  if (!listId || listId.startsWith('fav_')) return false;
  const key = noteKey(listId, symbol);
  window.__markupPendingKeys.add(key);
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/markup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list_id: listId, symbol: symbol, markup: markup || null })
    }, 15000);
    if (res.status === 404) return false; // элемента нет (удалили из списка) — не ошибка, но и не сохранено
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    window.noteDbRecover();
    if (markup) appState.markups[key] = markup;
    else delete appState.markups[key];
    return true;
  } catch (e) {
    window.noteDbFailure('Не удалось сохранить разметку графика в БД: ' + e.message);
    return false;
  } finally {
    window.__markupPendingKeys.delete(key);
  }
};

// Запоминает выбранный тикер списка в БД (watchlists.active_symbol).
// Раньше activeSymbol был частью appState -> localStorage — второй источник
// истины; теперь выбор живёт на сервере и возвращается GET /api/watchlist/{id}.
// Огонь записью гасится дебаунсом: быстрые клики по строкам не плодят запросы.
window.__activeSymbolTimers = window.__activeSymbolTimers || {};
// immediate=true — записать без дебаунса (используется миграцией legacy-
// состояния: запись должна точно завершиться до удаления ключей localStorage).
window.setActiveSymbolInDb = async function(listId, symbol, immediate) {
  if (!listId || listId.startsWith('fav_')) return false;
  const t = window.__activeSymbolTimers;
  if (t[listId]) { clearTimeout(t[listId]); delete t[listId]; }
  const send = async () => {
    try {
      const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/active`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ list_id: listId, symbol: symbol || null })
      }, 15000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      window.noteDbRecover();
      return true;
    } catch (e) {
      window.noteDbFailure('Не удалось сохранить выбранный тикер в БД: ' + e.message);
      return false;
    }
  };
  if (immediate) return send();
  return new Promise(resolve => {
    t[listId] = setTimeout(async () => {
      delete t[listId];
      resolve(await send());
    }, 400);
  });
};

// Пересобирает служебные fav_-списки из appState.favorites (после загрузки
// флажков из БД или их изменения).
window.rebuildFavoriteLists = function() {
  for (const id of Object.keys(appState.lists)) {
    if (id.startsWith('fav_')) delete appState.lists[id];
  }
  for (const [sym, color] of Object.entries(appState.favorites || {})) {
    if (!color || !window.FLAG_COLORS[color]) continue;
    const favId = `fav_${color}`;
    if (!appState.lists[favId]) {
      appState.lists[favId] = {
        name: window.favoriteListName(color),
        tickers: [], activeSymbol: '', collapsedSections: [], isFavoriteList: true,
        // fav_-списки вычисляются из флажков, их состав всегда актуален —
        // счётчик в селекторе считается по tickers (см. populateListSelector)
        synced: true
      };
    }
    if (!appState.lists[favId].tickers.includes(sym)) {
      appState.lists[favId].tickers.push(sym);
    }
  }
};

// Загружает ВСЕ флажки из БД (GET /api/watchlist-flags) и применяет их к
// appState.favorites. Вызывается при старте, чтобы избранное восстановилось
// в новом браузере без localStorage.
window.loadFlagsFromDb = async function() {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist-flags`, {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.noteDbRecover();
    const flags = data.flags || {};
    let changed = false;
    for (const [key, color] of Object.entries(flags)) {
      const sep = key.indexOf('|');
      if (sep === -1) continue;
      const listId = key.slice(0, sep);
      const sym = key.slice(sep + 1);
      if (listId.startsWith('fav_')) continue; // служебные списки — производные
      if (!window.FLAG_COLORS[color]) continue;
      if (appState.favorites[sym] !== color) {
        appState.favorites[sym] = color;
        changed = true;
      }
    }
    if (changed) {
      rebuildFavoriteLists();
      if (typeof populateListSelector === 'function') populateListSelector();
      if (typeof render === 'function' && sessionStorage.getItem('activePage') === 'watchlist') render();
    }
    return flags;
  } catch (e) {
    // null (а не {}) — отказ БД не должен выглядеть как «флажков нет»
    window.noteDbFailure('Не удалось загрузить флажки из БД: ' + e.message);
    return null;
  }
};

// Загружает ВСЕ заметки из БД (GET /api/watchlist-notes) и применяет их к
// appState.notes. Вызывается при старте/открытии раздела, чтобы иконки 📝
// восстановились в новом браузере без localStorage (аналог loadFlagsFromDb).
window.loadNotesFromDb = async function() {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist-notes`, {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.noteDbRecover();
    const notes = data.notes || {};
    let changed = false;
    // Сначала убираем локальные записи для обычных списков, которых больше
    // нет в БД (источник истины — БД; заметки могли быть удалены на другом
    // устройстве). Ключ имеет вид list_id|SYMBOL, '|' не встречается в id.
    // Ключи с несохранённым вводом (__notesPendingKeys) НЕ трогаем: их текст
    // новее снимка БД, а сохранение (дебаунс 650 мс / POST) ещё в полёте.
    for (const key of Object.keys(appState.notes)) {
      const sep = key.indexOf('|');
      if (sep === -1) continue;
      const listId = key.slice(0, sep);
      if (listId.startsWith('fav_')) continue;
      if (!(key in notes) && !window.__notesPendingKeys.has(key)) { delete appState.notes[key]; changed = true; }
    }
    for (const [key, note] of Object.entries(notes)) {
      const sep = key.indexOf('|');
      if (sep === -1) continue;
      const listId = key.slice(0, sep);
      if (listId.startsWith('fav_')) continue; // служебные списки — производные
      // Локальный ввод новее снимка БД — не перетираем его серверным значением
      if (window.__notesPendingKeys.has(key)) continue;
      if (appState.notes[key] !== note) {
        appState.notes[key] = note;
        changed = true;
      }
    }
    if (changed) {
      if (typeof render === 'function' && sessionStorage.getItem('activePage') === 'watchlist') render();
    }
    return notes;
  } catch (e) {
    // null (а не {}) — чтобы вызывающий код отличал отказ БД от «заметок нет»
    window.noteDbFailure('Не удалось загрузить заметки из БД: ' + e.message);
    return null;
  }
};

// Загружает ВСЕ разметки графиков из БД (GET /api/watchlist-markups) в кэш
// appState.markups. Вызывается при старте, чтобы разметка графика
// (watchlist_chart.js) восстановилась в новом браузере без localStorage
// (аналог loadNotesFromDb).
window.loadMarkupsFromDb = async function() {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/api/watchlist-markups`, {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.noteDbRecover();
    const markups = data.markups || {};
    // Убираем локальные записи обычных списков, которых больше нет в БД
    // (источник истины — БД). Ключи с сохранением в полёте
    // (__markupPendingKeys) НЕ трогаем: их снимок новее ответа сервера.
    for (const key of Object.keys(appState.markups)) {
      const sep = key.indexOf('|');
      if (sep === -1) continue;
      const listId = key.slice(0, sep);
      if (listId.startsWith('fav_')) continue;
      if (!(key in markups) && !window.__markupPendingKeys.has(key)) delete appState.markups[key];
    }
    for (const [key, json] of Object.entries(markups)) {
      const sep = key.indexOf('|');
      if (sep === -1) continue;
      const listId = key.slice(0, sep);
      if (listId.startsWith('fav_')) continue; // служебные списки — производные
      if (window.__markupPendingKeys.has(key)) continue;
      appState.markups[key] = json;
    }
    return markups;
  } catch (e) {
    // null (а не {}) — чтобы вызывающий код отличал отказ БД от «разметок нет»
    window.noteDbFailure('Не удалось загрузить разметки графиков из БД: ' + e.message);
    return null;
  }
};

window.getCurrentList = function() { return appState.lists[appState.activeListId] || appState.lists['default']; };

window.switchList = function(listId) {
  if (!appState.lists[listId]) return;
  appState.activeListId = listId;
  // Активный таб — UI-настройка вкладки браузера: sessionStorage, не localStorage.
  try { sessionStorage.setItem(window.UI_STATE_KEY, listId); } catch (e) {}
  populateListSelector();
  // Сортировка привязана к активному списку в памяти, но хранится глобально:
  // при смене списка сбрасываем и её копию в localStorage (resetSortState),
  // иначе после F5 всплыл бы порядок прошлого списка.
  if (typeof window.resetSortState === 'function') window.resetSortState();
  else { currentSort = { field: null, direction: 'asc' }; if (typeof resetSortHeaders === 'function') resetSortHeaders(); }
  if (typeof render === 'function') render();
  // Вкладка «Индекс страха» привязана к активному списку (js/fear-index.js):
  // видна на списках крипты/акций США, на остальных скрывается; если вкладка
  // была открыта — датчик перерисовывается или колонка возвращается на «Алерты».
  if (typeof window.updateFearTabVisibility === 'function') window.updateFearTabVisibility();
  // тикеры обычных списков живут в БД — подтягиваем актуальный состав
  if (typeof syncListWithDb === 'function') syncListWithDb(listId);
};

// Кастомный селектор списков (div вместо <select>): в нативных <option>
// нельзя отрисовать SVG, а по требованию UI перед названием избранного
// списка показывается тот же флажок bookmark (lucide, BOOKMARK_SVG), что
// используется при отметке избранных тикеров — закрашенный цветом списка.
window.listSelectorValue = function() {
  const el = document.getElementById('list-selector');
  return el ? (el.dataset.value || '') : '';
};

window.populateListSelector = function() {
  const wrap = document.getElementById('list-selector');
  if (!wrap) return;
  // значение выбранного списка храним в data-атрибуте (аналог select.value)
  wrap.dataset.value = appState.activeListId;
  // Счётчик тикеров списка (SECTION-заголовки не считаются). Если состав списка
  // загружен (synced: активный список после syncListWithDb, fav_-списки) —
  // считаем по tickers; для остальных списков состав не подтягивается целиком
  // (tickers === []), поэтому берём счётчик из БД (/api/watchlists → tickerCount).
  const tickerCountOf = (list) => {
    if (list.synced) return (list.tickers || []).filter(s => !String(s).startsWith('SECTION:')).length;
    return typeof list.tickerCount === 'number' ? list.tickerCount : 0;
  };
  // кастомный селектор (div + SVG-флажки): элементы есть только в index.html;
  // если их нет (например, в тестовой DOM-заглушке), откатываемся к простому
  // заполнению элемента текстом названий — без иконок.
  const toggle = typeof wrap.querySelector === 'function' ? wrap.querySelector('#list-selector-toggle') : null;
  const menu = typeof wrap.querySelector === 'function' ? wrap.querySelector('#list-selector-menu') : null;
  if (!toggle || !menu) {
    let text = '';
    for (const [id, list] of Object.entries(appState.lists)) {
      const n = tickerCountOf(list);
      text += (typeof replaceCircleIcons === 'function' ? replaceCircleIcons(list.name) : list.name)
        + (n > 0 ? ` (${n})` : '') + '; ';
    }
    wrap.textContent = text;
    return;
  }

  const renderEntry = (id, list, inMenu) => {
    const n = tickerCountOf(list);
    const name = (typeof replaceCircleIcons === 'function' ? replaceCircleIcons(list.name) : list.name)
      + (n > 0 ? ` (${n})` : '');
    const color = id.startsWith('fav_') ? id.slice(4) : null;
    const hex = (color && window.FLAG_COLORS[color]) ? FLAG_COLORS[color].hex : null;
    // Флажок-закладка своего цвета — только у избранных списков (fav_*).
    const iconHtml = hex
      ? `<span class="list-flag" style="color:${hex}">${typeof BOOKMARK_SVG === 'string' ? BOOKMARK_SVG : ''}</span>`
      : '';
    const esc = escapeHtml(name);
    if (inMenu) {
      const selected = id === appState.activeListId;
      // Перетаскивание пунктов меняет порядок списков в дропдауне и
      // сохраняется в БД (watchlists.position, POST /api/watchlists/reorder).
      // Избранные списки (fav_*) виртуальны — строк в watchlists нет, они
      // закреплены после обычных и не перетаскиваются.
      const draggable = hex ? 'false' : 'true';
      return `<div class="list-option${selected ? ' selected' : ''}" role="option" aria-selected="${selected}" data-list-id="${escapeHtml(id)}"${hex ? ' data-fav="1"' : ''} draggable="${draggable}" title="${esc}">${iconHtml}<span class="list-option-name">${esc}</span></div>`;
    }
    return `${iconHtml}<span class="list-option-name">${esc}</span><span class="list-selector-caret">▾</span>`;
  };

  let htmlMenu = '';
  for (const [id, list] of Object.entries(appState.lists)) {
    htmlMenu += renderEntry(id, list, true);
  }
  // Действия внизу меню (как footer-строки в меню TradingView): «Добавить
  // секцию» (термин TradingView, раньше «Добавить раздел») добавляет секцию
  // в список, выбранный в дропдауне (активный); ниже — управление самими
  // списками (переехали из шапки watchlist: + / ✎ / ×). Клики ведёт
  // initListSelector в main.js (data-action); пункты не .list-option —
  // drag&drop порядка и выбор списка их не трогают
  htmlMenu += '<div class="list-selector-sep"></div>'
    + '<button type="button" class="list-action" data-action="add-section" title="Добавить секцию в выбранный список">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><path d="M12 10v6"/><path d="M9 13h6"/></svg>'
    + '<span>Добавить секцию</span></button>'
    + '<div class="list-selector-sep"></div>'
    + '<button type="button" class="list-action" data-action="add-list" title="Создать новый список">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>'
    + '<span>Создать новый список</span></button>'
    + '<button type="button" class="list-action" data-action="rename-list" title="Переименовать выбранный список">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>'
    + '<span>Переименовать список</span></button>'
    + '<button type="button" class="list-action list-action-danger" data-action="delete-list" title="Удалить текущий список">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>'
    + '<span>Удалить текущий список</span></button>';
  const active = appState.lists[appState.activeListId];
  toggle.innerHTML = renderEntry(appState.activeListId,
    active || { name: String(appState.activeListId), tickers: [] }, false);
  menu.innerHTML = htmlMenu;
  // Перерисовка не закрывает меню само по себе: перетаскивание пунктов
  // (drag&drop порядка) проходит при открытом дропдауне, и после сохранения
  // порядка меню должно остаться открытым. Явное закрытие — closeListSelector
  // по выбору пункта/клику вне/Escape.
  toggle.setAttribute('aria-expanded', String(menu.classList.contains('open')));
};

window.closeListSelector = function() {
  const wrap = document.getElementById('list-selector');
  if (!wrap) return;
  wrap.querySelector('#list-selector-menu')?.classList.remove('open');
  wrap.querySelector('#list-selector-toggle')?.setAttribute('aria-expanded', 'false');
};

// Сохранение порядка списков после drag&drop в дропдауне (см. initListSelector
// в main.js): порядок применяется к appState.lists оптимистично и уходит в БД
// (watchlists.position через POST /api/watchlists/reorder). Избранные списки
// (fav_*) виртуальны — в order они не входят и остаются после обычных.
window.saveListOrder = function(order) {
  if (!Array.isArray(order) || order.length < 2) return;
  const reordered = {};
  for (const id of order) {
    if (appState.lists[id]) reordered[id] = appState.lists[id];
  }
  for (const [id, list] of Object.entries(appState.lists)) {
    if (!(id in reordered)) reordered[id] = list;
  }
  appState.lists = reordered;
  populateListSelector();
  window.fetchWithTimeout(`${API_BASE}/api/watchlists/reorder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order })
  }, 15000).then(res => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }).catch(e => {
    // Порядок остался локально; при следующей загрузке перечитается из БД.
    console.warn('Порядок списков не сохранён в БД:', e);
  });
};