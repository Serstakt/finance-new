// === ИНИЦИАЛИЗАЦИЯ И СОБЫТИЯ ===

// Одноразовый перенос устаревшего дубликата состояния из localStorage
// ('multi_watchlists_state' / 'my_watchlist') в БД. Ключи удаляются ТОЛЬКО
// после успешной записи на сервер — при недоступном бэкенде данные не теряются
// и миграция повторится при следующем старте. После удаления второй источник
// истины физически исчезает: рассинхроны «дубль в браузере vs данные в БД»
// становятся невозможны по построению.
// LEGACY_STORAGE_KEY / removeLegacyStorageKeys — не window-глобалы, а
// top-level константы state.js (видны всем классическим скриптам страницы):
// снаружи разовой миграции они никому не нужны.
window.runLegacyMigration = async function() {
  const hasLegacy = (() => {
    try {
      return !!(localStorage.getItem(LEGACY_STORAGE_KEY) || localStorage.getItem('my_watchlist'));
    } catch (e) { return false; }
  })();
  if (!hasLegacy) return;
  const legacy = readLegacyState();
  if (!legacy) { removeLegacyStorageKeys(); return; } // битый JSON — мигрировать нечего
  const ok = await migrateLegacyStateToDb(legacy);
  if (ok) {
    removeLegacyStorageKeys();
    log('Состояние из localStorage перенесено в БД — ключ multi_watchlists_state удалён', 'info');
  } else {
    log('Не удалось полностью перенести состояние из localStorage в БД — данные сохранены локально, миграция повторится при следующем запуске', 'error');
  }
};

document.addEventListener('DOMContentLoaded', async () => {
  loadState();
  setupColumnHeaders();
  startAutoRefresh();
  // Тепловая карта «Главная»: свой опрос (пока открыта «Главная»), независимый
  // от watchlist-цикла выше — тот при activePage !== 'watchlist' пропускает тики.
  if (typeof window.startHeatmapPolling === 'function') window.startHeatmapPolling();
  requestNotificationPermission();

  // Алерты: сначала переносим старые клиентские алерты из localStorage
  // в таблицу price_alerts (однократно), затем загружаем актуальный снимок
  // из БД — по нему рисуются колокольчики и список алертов.
  await runLegacyMigration(); // watchlist-дубликат localStorage -> БД (однократно)
  await migrateAlertsToDb();
  await loadAlertsFromDb();

  // Загружаем списки (названия и тикеры) из БД — источник истины не localStorage
  await loadListNamesFromDb();
  // Флажки (избранное) тянем из колонки watchlist_items.flag_color — так
  // избранное восстанавливается даже в чистом браузере без localStorage.
  await loadFlagsFromDb();
  // Сохранённый выбор списка (sessionStorage) применяем ПОСЛЕ загрузки
  // списков и флажков: только тогда в appState.lists появляются списки из БД
  // и собранные из флажков fav_-списки («Красный»…), и сохранённый id можно
  // валидировать (applySavedListSelection в state.js; раньше этот выбор
  // отбрасывался в loadState и перезагрузка всегда показывала 'default')
  applySavedListSelection();
  // Заметки к тикерам — из колонки watchlist_items.note (GET /api/watchlist-notes),
  // чтобы иконки 📝 отрисовались сразу при первой перерисовке списка.
  await loadNotesFromDb();
  // Разметка графиков — из колонки watchlist_items.markup
  // (GET /api/watchlist-markups), чтобы график восстановил фигуры тикера
  // из БД ещё до первой отрисовки (watchlist_chart.js).
  await loadMarkupsFromDb();
  syncListWithDb(appState.activeListId);

  // Избранные новости: подтягиваем флажки из БД (news_favorites) — и общий
  // снимок (видимость вкладки «Избранные»), и по выбранному тикеру
  // (избранное индивидуально: у каждого тикета свой список).
  if (typeof window.loadNewsAllFavorites === 'function') {
    window.loadNewsAllFavorites().catch(() => {});
  }
  const _initSym = getCurrentList() && getCurrentList().activeSymbol;
  if (typeof window.loadNewsFavorites === 'function' && _initSym) {
    window.loadNewsFavorites(_initSym).catch(() => {});
  }

  // Раздел при старте: hash (deep-link) приоритетнее сохранённого
  // sessionStorage.activePage — открытая по ссылке /#/portfolio страница
  // открывает портфель, без hash — последний активный раздел (F5)
  const savedPage = window.pageFromHash(window.location.hash)
    || sessionStorage.getItem('activePage')
    || 'home';
  navigateTo(savedPage);
});

// Пересинхронизация данных раздела из БД: названия списков -> флажки -> заметки
// -> состав/выбор активного списка. Единая точка для входа в watchlist
// (navigateTo) и автоповтора офлайн-баннера (noteDbFailure в state.js) —
// раньше цепочка дублировалась, и повтор офлайна пришлось бы писать второй раз.
window.resyncWatchlistFromDb = async function() {
  await loadListNamesFromDb();
  await loadFlagsFromDb();
  await loadNotesFromDb();
  await loadMarkupsFromDb();
  await syncListWithDb(appState.activeListId);
};

// === ХУКИ НАВИГАЦИИ ===
// Разделы регистрируют свою инициализацию при показе через onNavigateTo:
// раньше portfolio.js и watchlist_chart.js оборачивали window.navigateTo
// (monkey-patch) — поведение зависело от порядка загрузки скриптов, цепочка
// обёрток мешала отладке. Теперь navigateTo после базовой смены раздела
// вызывает зарегистрированные хуки (runNavigateHooks).
window.navigateToHooks = window.navigateToHooks || [];
window.onNavigateTo = function(pageName, handler) {
  window.navigateToHooks.push({ page: pageName, handler });
};
window.runNavigateHooks = function(pageName) {
  for (const hook of window.navigateToHooks) {
    if (hook.page !== pageName) continue;
    try { hook.handler(pageName); }
    catch (e) { console.error(`Ошибка хука navigateTo('${pageName}'):`, e); }
  }
};

// === HASH-РОУТИНГ (deep links) ===
// Раздел даётся ссылкой: /#/portfolio. navigateTo синхронизирует hash,
// hashchange (ссылки, кнопки назад/вперёд, правка URL) открывает раздел.
// sessionStorage.activePage остаётся: на нём сидит автосвежение цен
// (startAutoRefresh) и восстановление раздела без hash.
window.pageFromHash = function(hash) {
  const m = /^#\/([a-z0-9_-]+)/i.exec(String(hash || ''));
  const page = m ? m[1] : '';
  // Валидация по существованию раздела — тот же признак, что в navigateTo
  // (element #<page>-page)
  return page && document.getElementById(`${page}-page`) ? page : null;
};
// Раздел, на который navigateTo выставил hash сам: собственный hashchange
// от этой записи не должен перезапускать навигацию (иначе каждый переход
// срабатывал бы дважды — с повторной загрузкой данных раздела)
let lastHashPage = null;

window.navigateTo = function(pageName) {
  sessionStorage.setItem('activePage', pageName);
  // Deep-link: держим hash синхронным (#/portfolio). Прямые вызовы (кнопки
  // навбара, палитра команд, программные) создают запись истории — «Назад»
  // возвращает к предыдущему разделу. Если hash уже верный (переход по
  // hashchange, повторное открытие) — историю не засоряем.
  const wantedHash = `#/${pageName}`;
  if (window.location.hash !== wantedHash) {
    lastHashPage = pageName;
    try { window.location.hash = wantedHash; } catch (e) { /* песочницы без location — раздел всё равно переключён */ }
  }

  document.querySelectorAll('.page').forEach(page => page.classList.remove('active'));
  const targetPage = document.getElementById(`${pageName}-page`);
  if (targetPage) targetPage.classList.add('active');

  // Заголовок вкладки браузера: «раздел · Финансовый терминал». Названия
  // повторяют кнопки навбара (index.html); на «Главной» — только имя
  // приложения. navigateTo вызывается и при первом открытии страницы
  // (с savedPage из sessionStorage), поэтому заголовок верен без F5.
  const PAGE_TITLES = {
    watchlist: 'График',
    futoi: 'Фьючерсы',
    reports: 'Отчётность',
    portfolio: 'Портфель',
  };
  const section = PAGE_TITLES[pageName];
  document.title = section ? `${section} · Финансовый терминал` : 'Финансовый терминал';

  // Переключатель портфелей в шапке (#portfolio-selector) виден только в
  // разделе «Портфель»: на других страницах это была бы мёртвая кнопка
  document.body.classList.toggle('portfolio-active', pageName === 'portfolio');

  // Подсветка активного раздела в обеих навигациях: верхняя (.nav-btn) и
  // мобильная нижняя панель вкладок (.tabbar-btn, разметка в index.html рядом
  // с #nav-bar; на десктопе панель скрыта и классов не получает).
  document.querySelectorAll('.nav-btn, .tabbar-btn').forEach(btn => {
    btn.classList.remove('active');
    if (btn.dataset.page === pageName) btn.classList.add('active');
  });

  // Уход с раздела watchlist: останавливаем таймеры графика (поллинг свечей и
  // секундный отсчёт) — раньше setInterval тикали всю жизнь вкладки, тики на
  // других страницах лишь пропускались, но таймеры не снимались.
  if (pageName !== 'watchlist' && typeof window.wlChartSuspend === 'function') {
    window.wlChartSuspend();
  }

  if (pageName === 'watchlist') {
    render();
    // Правая колонка нижней панели: видимость вкладки «Индекс страха» зависит
    // от активного списка (крипта/акции США — видна, остальные — скрыта),
    // затем возвращаем последнюю активную вкладку — «Индекс страха» переживает
    // F5 (ключ rightTab пишет switchRightTab, sessionStorage, как
    // bottomTab/activePage). Разметка по умолчанию уже на «Алертах»,
    // поэтому переключаем только сохранённую не-alerts.
    if (typeof window.updateFearTabVisibility === 'function') window.updateFearTabVisibility();
    const savedRightTab = sessionStorage.getItem('rightTab');
    if (savedRightTab && savedRightTab !== 'alerts' && typeof switchRightTab === 'function') {
      switchRightTab(savedRightTab);
    }
    // Сохранённые ширины колонок могли не влезать, а нормализовать их при
    // старте было нельзя: пока раздел скрыт (display:none), сетка не резолвит
    // треки (см. wlFitColWidths). Теперь раздел видим — сверяем с фактом
    if (typeof window.wlFitColWidths === 'function') window.wlFitColWidths();
    // При открытии раздела названия и тикеры списков подтягиваются из БД,
    // а не из localStorage. Флажки (избранное) и заметки — тоже из БД
    // (watchlist_items.flag_color / watchlist_items.note).
    resyncWatchlistFromDb();
    // Возврат на раздел: перезапуск таймеров графика (wlChartSuspend снял их
    // при уходе; при первом открытии — идемпотентно)
    if (typeof window.wlChartResume === 'function') window.wlChartResume();
    const currentList = getCurrentList();
    if (currentList.activeSymbol && !currentList.activeSymbol.startsWith('SECTION:')) {
      // createChart идемпотентна (wlChartIsCurrent): повтор вызова при показе
      // раздела не перезагружает уже открытый график — страховка на случай,
      // когда render() ещё не создал график (например, после сбоя загрузки).
      // Символ перечитываем ВНУТРИ колбэка: на старте раздела syncListWithDb
      // ещё не завершён, и здесь захвачен символ ЗАГЛУШКИ (activeSymbol из
      // state.js, 'MOEX:SBER'). Если БД-синхронизация успевает раньше таймера,
      // загрузка выбранного тикера (GAZP) уже началась — а устаревший таймер
      // затем ПЕРЕЗАПУСКАЛ загрузку заглушечного тикера, и его свечи приезжали
      // последними: «график сбросился после F5» при верном выделении строки.
      setTimeout(() => {
        const cur = getCurrentList();
        const sym = cur ? cur.activeSymbol : '';
        if (sym && !sym.startsWith('SECTION:')) createChart(sym);
      }, 100);
    }
  }
  if (pageName === 'home') {
    // Тепловая карта: пересобираем состав тикеров списков и данные окраски
    // при каждом открытии «Главной» (состав мог измениться в Watchlist).
    if (typeof window.loadHeatmap === 'function') window.loadHeatmap();
  }
  if (pageName === 'futoi') {
    // FUTOI: ленивая инициализация раздела (список инструментов + дневной
    // ряд открытых позиций). Повторный вход перерисовывает холст — при
    // первой загрузке он мог быть скрыт вместе со страницей и получить
    // нулевые размеры (js/futoi.js: loadFutoiPage).
    if (typeof window.loadFutoiPage === 'function') window.loadFutoiPage();
  }
  if (pageName === 'reports') {
    // Отчетность: бумаги watchlist + таблица показателей по периодам.
    // Повторный вход перечитывает список и выбранную компанию
    // (загрузки могли появиться с другого устройства, js/reports.js).
    if (typeof window.loadReportsPage === 'function') window.loadReportsPage();
  }
  // Хуки разделов (portfolio.js, watchlist_chart.js) — после базовой смены
  // раздела, как раньше работали обёртки navigateTo
  window.runNavigateHooks(pageName);
  log(`Переход на страницу: ${pageName}`, 'info');
};

// Раздел из hash (ссылки, назад/вперёд): navigateTo сам выставил hash —
// guard по lastHashPage не даёт перезапустить навигацию повторно
window.addEventListener('hashchange', () => {
  const page = window.pageFromHash(window.location.hash);
  if (!page || page === lastHashPage) return;
  navigateTo(page);
});

window.openSmartLabNews = function() {
  const symbol = getCurrentList().activeSymbol;
  if (!symbol || symbol.startsWith('SECTION:')) {
    window.alert('Сначала выберите тикер в списке!');
    return;
  }
  const baseTicker = symbol.includes(':') ? symbol.split(':')[1] : symbol;
  window.open(`https://smart-lab.ru/forum/news/${baseTicker}/`, '_blank');
  log(`Открыты новости Smart-Lab для: ${baseTicker}`, 'info');
};

window.addNewList = async function() {
  const name = prompt('Введите название нового списка:', 'Новый список');
  if (!name) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  const id = 'list_' + Date.now();

  // Сначала гарантированно регистрируем список в БД (таблица watchlists),
  // и только потом показываем его в UI. Так невозможно состояние, когда
  // список «есть на экране», но в БД его нет или он сохранился с заглушкой.
  log(`Сохраняю список "${trimmed}" в БД...`, 'info');
  const saved = await createListInDb(id, trimmed);
  if (!saved) {
    log(`Не удалось создать список "${trimmed}" в БД — список не создан. Проверьте, что сервер запущен, и повторите.`, 'error');
    return;
  }

  appState.lists[id] = { name: trimmed, tickers: [], activeSymbol: '', collapsedSections: [] };
  populateListSelector();
  switchList(id);
  log(`Создан список: ${trimmed} (сохранен в БД)`, 'success');
};

window.renameList = async function() {
  if (appState.activeListId.startsWith('fav_')) {
    window.alert('Этот список управляется автоматически через флажки.');
    return;
  }
  const currentList = getCurrentList();
  const newName = prompt('Введите новое название списка:', currentList.name);
  if (!newName || newName.trim() === '' || newName.trim() === currentList.name) return;
  currentList.name = newName.trim();
  populateListSelector();
  // Сохраняем новое название в БД (watchlist.name) — при следующей загрузке
  // раздела данные будут тянуться из БД
  const saved = await renameListInDb(appState.activeListId, currentList.name);
  if (saved) log(`Список переименован: "${currentList.name}" (название сохранено в БД)`, 'success');
  else log(`Список переименован локально: "${currentList.name}", но сохранить название в БД не удалось`, 'error');
};

window.deleteCurrentList = async function() {
  if (appState.activeListId.startsWith('fav_')) {
    window.alert('Этот список управляется автоматически через флажки.');
    return;
  }
  const listIds = Object.keys(appState.lists);
  if (listIds.length <= 1) { window.alert('Нельзя удалить последний список!'); return; }
  const deletedId = appState.activeListId;
  const deletedList = appState.lists[deletedId];
  const currentName = getCurrentList().name;
  if (!confirm(`Удалить список "${currentName}"?`)) return;
  // Снимок для «Отменить» в тосте. Состав (tickers) загружен только у
  // sync-списка: активный список синхронизируется из БД при входе в раздел
  // и смене выбора, поэтому снимок надёжен именно у него. У несинхронизированного
  // (например, БД недоступна) tickers пуст — восстанавливать было бы нечего,
  // и undo не предлагаем.
  const undoSnapshot = deletedList && deletedList.synced ? {
    id: deletedId,
    name: currentName,
    symbols: deletedList.tickers.slice(),
    activeSymbol: deletedList.activeSymbol || '',
    collapsedSections: (deletedList.collapsedSections || []).slice()
  } : null;
  delete appState.lists[deletedId];
  appState.activeListId = listIds.find(id => id !== deletedId);
  try { sessionStorage.setItem(window.UI_STATE_KEY, appState.activeListId); } catch (e) {}
  populateListSelector();
  render();
  // Удаляем список и его тикеры из БД
  await deleteListInDb(deletedId);
  syncListWithDb(appState.activeListId);
  log(`Удален список: ${currentName}`, 'info');
  // Undo: тост с «Отменить» — список пересоздаётся снимком (create + /order)
  if (undoSnapshot) {
    showToast(`Список «${currentName}» удалён`, 'info', window.UNDO_TOAST_DURATION, {
      label: 'Отменить',
      onClick: () => restoreDeletedList(undoSnapshot)
    });
  }
};

// Восстанавливает удалённый список из снимка (undo в deleteCurrentList).
// Название — create (upsert), состав — /order одним снимком: saveOrderToDb
// прикладывает к строкам флажки/свёрнутость/заметки из appState.favorites/
// notes, которые при удалении списка не трогаются и потому сохранились.
window.restoreDeletedList = async function(snap) {
  appState.lists[snap.id] = {
    name: snap.name,
    tickers: snap.symbols,
    activeSymbol: snap.activeSymbol,
    collapsedSections: snap.collapsedSections,
    synced: true // состав восстановлен целиком — счётчик считается по tickers
  };
  appState.activeListId = snap.id;
  try { sessionStorage.setItem(window.UI_STATE_KEY, snap.id); } catch (e) {}
  populateListSelector();
  render();
  await createListInDb(snap.id, snap.name);
  await saveOrderToDb(snap.id, snap.symbols);
  if (snap.activeSymbol) await setActiveSymbolInDb(snap.id, snap.activeSymbol, true);
  syncListWithDb(snap.id); // сверяем результат с БД
  log(`Список «${snap.name}» восстановлен`, 'success');
};

// === ЗАМЕТКИ К ТИКЕРАМ ===
// Заметка («почему слежу за тикером») хранится в колонке watchlist_items.note,
// источник истины — БД. Редактирование доступно только во вкладке «Заметки»
// под графиком: WYSIWYG-редактор Quill 2 (<div id="notes-editor">) с
// автосохранением (см. renderNotesTab/initNotesEditor в ui.js).

// Ищет первый обычный (не fav_) watchlist-список, содержащий тикер. Нужно
// для setFavorite, открытого из fav_-списка («Красный», «Синий»…): флаг там
// производный и хранится в родительском списке — запрос /api/watchlist/flag
// должен уйти именно туда, иначе он не отправлялся вовсе (см. setFavorite).
window.findListWithTicker = function(symbol) {
  for (const [id, list] of Object.entries(appState.lists)) {
    if (id.startsWith('fav_')) continue;
    if (list && Array.isArray(list.tickers) && list.tickers.includes(symbol)) return id;
  }
  return null;
};

window.toggleFavoritePicker = function(symbol, event) {
  event.stopPropagation();
  const currentColor = appState.favorites[symbol];
  if (currentColor) {
    setFavorite(symbol, null);
    return; // избранное снято — строки обновит setFavorite (без запроса цен)
  }
  // Открыть/закрыть пикер цветов: меняется только состояние «открыт» у одной
  // строки. Перерисовываем флажки точечно — БЕЗ полного render() и без
  // запросов /api/prices для всех тикеров списка.
  activePickerSymbol = (activePickerSymbol === symbol) ? null : symbol;
  updateFavoriteFlagsOnly();
};

window.setFavorite = function(symbol, color) {
  const oldColor = appState.favorites[symbol];
  if (oldColor) {
    const oldListId = `fav_${oldColor}`;
    if (appState.lists[oldListId]) {
      appState.lists[oldListId].tickers = appState.lists[oldListId].tickers.filter(s => s !== symbol);
    }
  }
  if (color) {
    appState.favorites[symbol] = color;
    const newListId = `fav_${color}`;
    if (!appState.lists[newListId]) {
      appState.lists[newListId] = { name: window.favoriteListName(color), tickers: [], activeSymbol: '', collapsedSections: [], isFavoriteList: true };
    }
    if (!appState.lists[newListId].tickers.includes(symbol)) {
      appState.lists[newListId].tickers.push(symbol);
    }
  } else {
    delete appState.favorites[symbol];
  }
  activePickerSymbol = null;
  // Сохраняем флажок в БД (watchlist_items.flag_color): избранное живёт на
  // сервере и восстанавливается в другом браузере через loadFlagsFromDb().
  // В fav_-списке («Красный», «Синий»…) своего флага у строк нет — он
  // производный, поэтому снимаем/меняем флаг через родительский список:
  // находим обычный watchlist-список, где есть этот тикер, и шлём запрос туда.
  // Иначе /api/watchlist/flag не вызывался вовсе и снятый во fav_-списке
  // флажок возвращался при следующей загрузке из БД.
  const listId = appState.activeListId;
  if (listId.startsWith('fav_')) {
    const parentListId = findListWithTicker(symbol) || 'default';
    setFlagInDb(parentListId, symbol, color || null);
  } else {
    setFlagInDb(listId, symbol, color || null);
  }
  // Меняется только закладка в строке (и подписи в селекторе списков):
  // обновляем флажки точечно. Полный render() здесь порождал запросы
  // /api/prices для каждого тикера списка — при добавлении/снятии
  // избранного цены не нужны вовсе.
  populateListSelector();
  updateFavoriteFlagsOnly();
};

window.addTicker = async function() {
  const input = document.getElementById('add-input');
  let sym = input.value.replace(/\s+/g, '').toUpperCase();
  if (!sym) return;
  sym = detectExchange(sym);
  const currentList = getCurrentList();
  const currentListId = appState.activeListId;

  if (currentList.tickers.includes(sym)) {
    log(`Тикер ${sym} уже в списке.`, 'info');
    currentList.activeSymbol = sym;
    setActiveSymbolInDb(currentListId, sym); // выбор тикера — в БД
    createChart(sym); render();
    input.value = ''; return;
  }

  input.disabled = true;
  input.value = 'Проверка...';
  log(`Проверка тикера ${sym}...`, 'info');

  // Проверяем через API
  const testData = await fetchTickerData(sym);

  input.disabled = false;
  input.value = '';
  input.focus();

  if (!testData || !testData.price) {
    window.alert(`Тикер "${sym}" не найден или данные недоступны.\n\nПримеры:\n• SBER, GAZP, LKOH (Россия)\n• AAPL, TSLA, NVDA (США)\n• BTCUSDT, ETHUSDT (Крипто)`);
    log(`Валидация не пройдена для ${sym}`, 'error');
    return;
  }

  log(`Тикер ${sym} прошел валидацию (цена: ${testData.price})`, 'success');

  if (currentListId.startsWith('fav_')) {
    const color = currentListId.replace('fav_', '');
    setFavorite(sym, color);
  } else {
    currentList.tickers.push(sym);
    await addTickerToDb(currentListId, sym); // сохраняем в БД
  }
  currentList.activeSymbol = sym;
  setActiveSymbolInDb(currentListId, sym); // выбор тикера — в БД
  createChart(sym); render();
  log(`Добавлен: ${sym}`, 'success');
};

window.addSection = async function() {
  const name = prompt('Введите название секции:', 'Новая секция');
  if (!name || !name.trim()) return;
  const listId = appState.activeListId;
  const currentList = getCurrentList();
  currentList.tickers.push(`SECTION:${name.trim()}`);
  render();
  // Гарантируем, что очередь записи имени списка в БД завершена ДО /order,
  // иначе гонка create-vs-order могла создать строку-заглушку «Новый список».
  await waitForListNameSaved(listId);
  await saveOrderToDb(listId, currentList.tickers); // порядок и разделы — в БД
  // Страховка: после любых изменений состава перечитываем название из БД.
  // Если там всё же оказалась заглушка — syncListWithDb/repair её починят.
  await syncListWithDb(listId);
  log(`Добавлена секция: "${name.trim()}"`, 'success');
};

window.refreshAllPrices = function() {
  log('🔄 Ручное обновление...', 'info');
  refreshPricesLive();
};

window.exportAllData = async function() {
  try {
    // Алерты живут в БД (таблица price_alerts) — берём их оттуда, а не из localStorage
    let alerts = [];
    try {
      const res = await fetchWithTimeout(`${API_BASE}/api/alerts`, {}, 15000);
      if (res.ok) {
        const data = await res.json();
        alerts = Array.isArray(data.alerts) ? data.alerts : [];
      }
    } catch (e) { console.error('Не удалось получить алерты из БД для экспорта:', e); }
    const exportData = { appState: appState, alerts: alerts };
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `terminal_backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
    log('Экспорт успешен (включая алерты из БД)', 'success');
  } catch (e) { log('Ошибка экспорта', 'error'); }
};

window.importAllData = function() {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = '.json';
  input.onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const imported = JSON.parse(ev.target.result);
        // Источник истины — БД, поэтому импорт НЕ подменяет appState целиком
        // (так раньше создавался второй дубликат состояния). Вместо этого
        // каждый список из бэкапа загружается в БД через /order (состав +
        // флажки + свёрнутость + заметки), названия — через create/rename,
        // выбранный тикер — через /api/watchlist/active. После успешной
        // записи UI перечитывает всё из БД.
        const src = imported.appState || imported;
        const lists = src.lists || {};
        let okCount = 0, failCount = 0;
        for (const [id, list] of Object.entries(lists)) {
          if (!list || id.startsWith('fav_')) continue; // fav_-списки — производные от флажков
          const name = (list.name || '').trim() || id;
          const symbols = list.tickers || [];
          try {
            await window.renameListInDb(id, name);
            const items = symbols.map(sym => ({
              symbol: sym,
              flag_color: (!sym.startsWith('SECTION:') && src.favorites && src.favorites[sym]) || null,
              collapsed: !!(list.collapsedSections && list.collapsedSections.includes(sym)),
              note: (!sym.startsWith('SECTION:') && src.notes && src.notes[noteKey(id, sym)]) || null
            }));
            const res = await fetchWithTimeout(`${API_BASE}/api/watchlist/order`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ list_id: id, symbols: symbols, list_name: name, items })
            }, 15000);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            if (list.activeSymbol) await setActiveSymbolInDb(id, list.activeSymbol, true);
            okCount++;
          } catch (err) {
            failCount++;
            log(`Не удалось импортировать список "${name}": ${err.message}`, 'error');
          }
        }
        if (!okCount && failCount) {
          window.alert('Импорт не выполнен: ни один список не удалось сохранить в БД.');
          return;
        }
        if (typeof resetSortState === 'function') resetSortState();
        else {
          currentSort = { field: null, direction: 'asc' };
          if (typeof resetSortHeaders === 'function') resetSortHeaders();
        }

        // Перечитываем состояние из БД — единственный источник истины.
        await loadListNamesFromDb();
        await loadFlagsFromDb();
        await loadNotesFromDb();
        if (!appState.lists[appState.activeListId]) appState.activeListId = 'default';
        await syncListWithDb(appState.activeListId);
        populateListSelector(); render();

        // Алерты из бэкапа переносим в БД через тот же механизм миграции
        // (бэкенд отсекает дубликаты активных и невалидные записи).
        if (Array.isArray(imported.alerts) && imported.alerts.length > 0) {
          try {
            const res = await fetchWithTimeout(`${API_BASE}/api/alerts/migrate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ alerts: imported.alerts })
            }, 15000);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            log(`Импорт завершён: списков в БД — ${okCount}${failCount ? ` (ошибок ${failCount})` : ''}, алертов перенесено: ${data.imported} (пропущено ${data.skipped})`, 'success');
            await loadAlertsFromDb();
          } catch (err) {
            log(`Алерты не удалось перенести в БД: ${err.message}`, 'error');
          }
        } else {
          log(`Импорт завершён: списков обновлено — ${okCount}${failCount ? `, ошибок ${failCount}` : ''}`, 'success');
        }
      } catch (err) {
        log('Ошибка импорта: ' + err.message, 'error');
        window.alert('Ошибка чтения файла.');
      }
    };
    reader.readAsText(file);
  };
  input.click();
};

window.openOnTradingView = function() {
  const symbol = getCurrentList().activeSymbol;
  if (!symbol || symbol.startsWith('SECTION:')) { window.alert('Сначала выберите тикер в списке!'); return; }
  window.open(`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(symbol)}`, '_blank');
  log(`Открыт график ${symbol} на TradingView`, 'success');
};

window.startAutoRefresh = function() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);

  // Real-time: цены всего активного списка забираются одним батч-запросом
  // (/api/prices/batch — на бэкенде это 1 снапшот доски ISS + батч CoinGecko).
  // Портфель — на том же тике (js/portfolio.js, refreshPortfolioLive):
  // /api/portfolio на бэкенде батчит те же источники, раздел обновляет цены
  // сам, без ручного «Обновить».
  autoRefreshTimer = setInterval(() => {
    const page = sessionStorage.getItem('activePage');
    // Не рвём ввод (заметки/переименование): пока фокус в текстовом поле — пропускаем тик.
    const el = document.activeElement;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
    if (page === 'watchlist') {
      refreshPricesLive();
    } else if (page === 'portfolio' && typeof window.refreshPortfolioLive === 'function') {
      window.refreshPortfolioLive();
    }
  }, AUTO_REFRESH_INTERVAL);
};

// Тик real-time: батч-запрос цен → мерж в кэш последнего рендера → render().
// Обновление __lastRenderData обязательно: иначе render() уйдёт по лёгкому
// пути (canRenderWithoutPrices) с прежними ценами и ничего не перерисует.
// Keyed-diff в render() обновит только изменившиеся строки; сортировка при
// изменении цен тоже отработает (пересортировка «живая»).
// P10: дайджест обновления цен для скринридеров (#price-update-status,
// role="status" aria-live="polite" в index.html). Тики списка — чисто
// визуальные (цветные вспышки цен): без этого SR-пользователь не получает
// НИКАКОГО сигнала об обновлении. Скрываем узел визуально (.visually-hidden),
// но оставляем доступным для озвучивания. Текст меняется только при реальном
// изменении набора «рост/падение» — polite-очередь не спамится одинаково.
window.announcePriceUpdate = function(prices) {
  const el = document.getElementById('price-update-status');
  if (!el) return;
  const entries = Object.values(prices || {}).filter(d => d && typeof d.changeDay === 'number');
  if (!entries.length) return;
  const up = entries.filter(d => d.changeDay > 0).length;
  const down = entries.filter(d => d.changeDay < 0).length;
  const flat = entries.length - up - down;
  const time = new Date().toLocaleTimeString('ru-RU');
  const text = `Цены обновлены в ${time}: выросли ${up}, упали ${down}`
    + (flat ? `, без изменений ${flat}` : '');
  if (el.textContent !== text) el.textContent = text;
};

window.refreshPricesLive = async function() {
  const symbols = getCurrentList().tickers.filter(s => !s.startsWith('SECTION:'));
  if (!symbols.length) return;
  const prices = await fetchPricesBatch(symbols);
  if (!Object.keys(prices).length) return;
  if (window.__lastRenderData && window.__rowsCache.listId === appState.activeListId) {
    Object.assign(window.__lastRenderData, prices);
    window.__lastRenderAt = Date.now();
  }
  render();
  // P10: озвучиваем сводку тика (см. announcePriceUpdate выше)
  announcePriceUpdate(prices);
};

window.log = function(message, type = 'info') {
  const panel = document.getElementById('debug-panel');
  if (panel) {
    const entry = document.createElement('div');
    entry.className = `log-entry log-${type}`;
    entry.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
    panel.appendChild(entry);
    panel.scrollTop = panel.scrollHeight;
  }
};

window.toggleDebug = function() {
  debugVisible = !debugVisible;
  document.getElementById('debug-panel').classList.toggle('visible', debugVisible);
};

window.closeDebug = function() {
  debugVisible = false;
  document.getElementById('debug-panel').classList.remove('visible');
};

window.requestNotificationPermission = function() {
  if ("Notification" in window) {
    if (Notification.permission === "default") {
      Notification.requestPermission().then(permission => {
        log(`Разрешение на уведомления: ${permission}`, 'info');
      });
    }
  }
};

window.playAlertSound = function() {
  try {
    const audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();
    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);
    oscillator.frequency.value = 800;
    oscillator.type = 'sine';
    gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.5);
    oscillator.start(audioContext.currentTime);
    oscillator.stop(audioContext.currentTime + 0.5);
  } catch (e) {
    console.warn('Не удалось воспроизвести звук:', e);
  }
};

// Drag and Drop инициализация (Sortable грузится асинхронно из js/vendor/ —
// ждём его, иначе при недоступности файла здесь падал ReferenceError и весь
// код ниже не выполнялся)
if (typeof Sortable !== 'undefined') {
  // Состояние текущего перетаскивания. Для раздела запоминаем его тикеры
  // (строки до следующего заголовка): Sortable тянет только сам заголовок,
  // поэтому блок доставляем следом за ним вручную в onEnd.
  let dragBlock = null;
  const nodeSymbol = function (node) {
    if (!node) return null;
    if (node.dataset && node.dataset.symbol) return node.dataset.symbol;
    const btn = node.querySelector ? node.querySelector('[data-symbol]') : null;
    return btn ? btn.getAttribute('data-symbol') : null;
  };

  new Sortable(document.getElementById('ticker-list'), {
    animation: 150, ghostClass: 'sortable-ghost', dragClass: 'sortable-drag',
    // Перетаскивание за всю строку (ручки «⋮» больше нет). Интерактивные
    // контролы исключены из драга: клики по ним не должны превращаться в
    // перенос строки, preventOnFilter=false оставляет им обычный клик.
    filter: '.ticker-remove, .favorite-wrapper, .section-collapse-btn, .section-menu-btn',
    preventOnFilter: false,
    // На тач-устройствах драг стартует только после удержания — иначе
    // жест прокрутки списка перехватывается переносом строки.
    delay: 150, delayOnTouchOnly: true,
    onStart: function (evt) {
      // Спутников раздела снимаем ДО перестановки: после drop заголовок уже
      // на новом месте, и его тикеры не отличить от тикеров соседнего раздела.
      const isSection = !!(evt.item && evt.item.classList
                           && evt.item.classList.contains('section-header'));
      const followers = isSection && typeof sectionFollowerNodes === 'function'
        ? sectionFollowerNodes(evt.item) : [];
      const container = document.getElementById('ticker-list');
      // Блоком считаем любой раздел, даже пустой: пустой заголовок, брошенный
      // в середину чужого блока, тоже подтягивается к границе раздела —
      // иначе тикеры после него «переехали» бы в пустой раздел.
      dragBlock = isSection ? {
        item: evt.item,
        followers: followers,
        // позиция блока до drag — чтобы не сохранять в БД пустое перемещение
        startIndex: container ? Array.from(container.children).indexOf(evt.item) : -1,
      } : null;
    },
    onEnd: function (evt) {
      // Перетащили заголовок раздела — ставим его в точку drop. В плоском
      // порядке он «разрезает» список: строки ниже точки броска отходят этому
      // разделу. resolveSectionDrop возвращает, пришлось ли перевозить его
      // тикеры (carried): если нет — в БД двигается только строка заголовка.
      let blockSymbols = null;
      let headerOnlyCut = false; // раздел сдвинул границу: тикеры остались на местах
      if (dragBlock && dragBlock.item === evt.item && typeof resolveSectionDrop === 'function') {
        const placed = resolveSectionDrop(evt.item, dragBlock.followers);
        if (placed && placed.pos >= 0) {
          blockSymbols = [evt.item, ...dragBlock.followers].map(nodeSymbol).filter(Boolean);
          headerOnlyCut = placed.carried.length === 0 && dragBlock.followers.length > 0;
        }
      }
      const blockStart = dragBlock ? dragBlock.startIndex : -1;
      dragBlock = null;

      // Собираем новый порядок по DOM и находим перемещённый элемент.
      const newList = [];
      document.querySelectorAll('#ticker-list .ticker-item, #ticker-list .section-header').forEach(item => {
        const sym = nodeSymbol(item);
        if (sym) newList.push(sym);
      });
      getCurrentList().tickers = newList;
      // Счётчики разделов должны обновиться в моменте: DOM-порядок после drop
      // уже новый, а тексты .section-count остались от последнего полного
      // render() и обновлялись только после перезагрузки страницы.
      // applySectionCollapse пересчитывает счётчики всех разделов из текущего
      // состояния и заодно держит видимостью строк свёрнутых разделов
      // консистентной (если тикер бросили в свёрнутый раздел).
      if (typeof applySectionCollapse === 'function') applySectionCollapse(getCurrentList());
      // Сохраняем в БД только перемещённый элемент (move + target position),
      // а не весь список: payload не растёт с размером списка, и параллельные
      // правки с другого устройства не затираются снимком с этого.
      const symbol = nodeSymbol(evt.item);
      let targetIndex = -1;
      if (symbol && evt.oldIndex != null && evt.newIndex != null && evt.oldIndex !== evt.newIndex) {
        // target_index для бэкенда — позиция в списке БЕЗ перемещаемого
        // элемента. Считаем по актуальному DOM: сколько других элементов
        // стоит перед перемещённым после drop.
        const kids = Array.from(document.getElementById('ticker-list').children);
        const posInKids = kids.indexOf(evt.item);
        const movedSet = new Set(blockSymbols || [symbol]);
        let othersBefore = 0;
        for (let i = 0; i < posInKids; i++) {
          const s = nodeSymbol(kids[i]);
          if (s && !movedSet.has(s)) othersBefore++;
        }
        targetIndex = Math.max(0, Math.min(othersBefore, newList.length - movedSet.size));
        // Сдвиг границы (в БД едет только строка заголовка): сервер двигает
        // один символ, поэтому target_index — позиция заголовка среди всех
        // остальных строк (тикетки раздела выше/ниже остаются на местах).
        if (headerOnlyCut) targetIndex = Math.max(0, Math.min(posInKids, newList.length - 1));
        // Блок уже на прежнем месте (заголовок протащили внутри его же
        // раздела) — сохранять нечего, иначе лишний запрос в БД.
        if (blockSymbols && blockStart === (headerOnlyCut ? posInKids : othersBefore)) targetIndex = -1;
      }
      if (targetIndex >= 0) {
        if (blockSymbols && blockSymbols.length > 1 && !headerOnlyCut && typeof moveBlockOrderToDb === 'function') {
          // Раздел едет вместе с тикерами — одним запросом, чтобы на сервере
          // блок вырезался и вставлялся атомарно.
          moveBlockOrderToDb(appState.activeListId, blockSymbols, targetIndex);
        } else {
          // Пустой раздел и раздел, просто сдвинувший границу (его тикеры уже
          // в диапазоне нового раздела): в БД меняется положение только
          // строки заголовка, остальные остаются на местах.
          // fav-списки пропускаются внутри moveOrderToDb
          window.moveOrderToDb(appState.activeListId, symbol, targetIndex);
        }
      } else if (!blockSymbols && typeof saveOrderToDb === 'function') {
        // fallback: не удалось определить перемещённый элемент — сохраняем
        // порядок по-старому всем списком
        saveOrderToDb(appState.activeListId, newList);
      }
      if (typeof resetSortState === 'function') resetSortState();
      else {
        currentSort = { field: null, direction: 'asc' };
        if (typeof resetSortHeaders === 'function') resetSortHeaders();
      }
      log('Порядок обновлен', 'info');
    }
  });
} else {
  console.warn('Sortable (js/vendor/Sortable.min.js) не загружен — перетаскивание списка недоступно.');
}

// Ресайзер ширины панели watchlist — общий каркас makeDragResizer (js/utils.js:
// mousedown/mousemove/mouseup, класс активности и userSelect). Раньше этот
// скелет был скопирован 4 раза (здесь, панель новостей, колонки, debug).
const resizer = document.getElementById('resizer');
const watchlist = document.getElementById('watchlist');
// Ниже этой ширины панель скрывается автоматически (кнопки «Скрыть панель» больше нет)
const WATCHLIST_HIDE_WIDTH = 200;
window.makeDragResizer({
  handle: resizer,
  onMove: (e) => {
    // Панель справа: ширина = расстояние от правого края окна до курсора
    const w = window.innerWidth - e.clientX;
    if (w < WATCHLIST_HIDE_WIDTH) {
      // Потянули слишком узко — панель скрывается сама, ресайз завершается
      // (false = досрочное завершение drag в makeDragResizer)
      watchlist.style.width = ''; // сброс к ширине по умолчанию из CSS
      hideWatchlist();
      return false;
    }
    if (w > 560) return; // потолок = max-width панели из CSS (#watchlist)
    watchlist.style.width = `${w}px`;
    // KLineChart не следит за контейнером сам — холст догоняет тягу
    // ресайзера (debounce внутри wlChartResize)
    if (typeof window.wlChartResize === 'function') window.wlChartResize();
    // Панель могла стать уже сохранённых ширин колонок — ужимаем их
    if (typeof window.wlFitColWidths === 'function') window.wlFitColWidths();
  },
});

// === РЕСАЙЗЕР ВЫСОТЫ НИЖНЕЙ ПАНЕЛИ (#news-panel) ===
// Разделитель между графиком и панелью «Новости/Заметки + Алерты»:
// тянуть вверх/вниз — панель получает фикс. высоту, график (flex: 1)
// забирает остаток. Двойной клик — сброс к 50/50 (высота из CSS).
// Высота хранится в localStorage и восстанавливается при загрузке.
const newsResizer = document.getElementById('news-panel-resizer');
const newsPanel = document.getElementById('news-panel');
const NEWS_PANEL_HEIGHT_KEY = 'news_panel_height';
const NEWS_PANEL_HEIGHT_MIN = 140; // шапка вкладок + пара строк контента

function applyNewsPanelHeight(px, clampToContainer) {
  if (!newsPanel) return;
  let h = px;
  if (clampToContainer) {
    const box = document.getElementById('chart-container');
    if (box && box.clientHeight > 0) {
      const max = Math.round(box.clientHeight * 0.8); // графику оставляем ≥20%
      h = Math.max(NEWS_PANEL_HEIGHT_MIN, Math.min(h, max));
    }
  }
  if (h < NEWS_PANEL_HEIGHT_MIN) return;
  newsPanel.style.flex = '0 0 auto';
  newsPanel.style.height = `${Math.round(h)}px`;
  // KLineChart не следит за контейнером сам — холст догоняет тягу
  // ресайзера (debounce внутри wlChartResize)
  if (typeof window.wlChartResize === 'function') window.wlChartResize();
}

// Сохранённая высота восстанавливается как есть (без клампа по контейнеру:
// на старте контейнер может быть скрыт — clientHeight = 0); максимум
// подрезают перетаскивание и ресайз окна
(function restoreNewsPanelHeight() {
  const saved = parseInt(localStorage.getItem(NEWS_PANEL_HEIGHT_KEY), 10);
  if (saved > 0) applyNewsPanelHeight(saved, false);
})();

window.addEventListener('resize', () => {
  const cur = parseInt(newsPanel && newsPanel.style.height, 10);
  if (cur > 0) applyNewsPanelHeight(cur, true);
});

if (newsResizer && newsPanel) {
  // Разделитель виден только вместе с панелью: панель скрывается инлайн
  // style.display из нескольких мест (api.js, ui.js) — следим за атрибутом
  new MutationObserver(() => {
    newsResizer.style.display = newsPanel.style.display === 'flex' ? 'block' : 'none';
  }).observe(newsPanel, { attributes: true, attributeFilter: ['style'] });

  newsResizer.addEventListener('dblclick', () => {
    localStorage.removeItem(NEWS_PANEL_HEIGHT_KEY);
    newsPanel.style.flex = '';
    newsPanel.style.height = '';
    if (typeof window.wlChartResize === 'function') window.wlChartResize();
  });

  // Перетаскивание — общий каркас makeDragResizer (js/utils.js): высота
  // панели = расстояние от низа контейнера графика до курсора
  window.makeDragResizer({
    handle: newsResizer,
    onMove: (e) => {
      const box = document.getElementById('chart-container');
      if (!box) return;
      const rect = box.getBoundingClientRect();
      applyNewsPanelHeight(rect.bottom - e.clientY, true);
    },
    onEnd: () => {
      const h = Math.round(newsPanel.getBoundingClientRect().height);
      if (h > 0) localStorage.setItem(NEWS_PANEL_HEIGHT_KEY, String(h));
    },
  });
}

// === РЕСАЙЗ КОЛОНОК WATCHLIST (как в TradingView) ===
// Разделители в шапке списка (.wl-col-resizer в index.html) перетаскиваются:
// ширина переносится между соседними колонками, как у таблиц в TradingView/Excel
// (тянут вправо — левая колонка растёт, правая сужается). «Тикер» — гибкая
// колонка (minmax(0, 1fr)) и поглощает остаток панели, поэтому хранятся только
// ширины Цена/Изм./Изм.%: при любой ширине панели правые колонки остаются
// видимыми и ничего не обрезается. Двойной клик по разделителю — сброс всех
// ширин к значениям из CSS.
const WL_COL_WIDTHS_KEY = 'wl_col_widths';
const WL_COL_WIDTH_DEFAULTS = { price: 78, change: 74, 'change-pct': 74 };
const WL_COL_WIDTH_MIN = 40;
const WL_COL_WIDTH_MAX = 220;
// «Тикер» не сжимается в ноль перетаскиванием разделителя Тикер|Цена
const WL_TICKER_WIDTH_MIN = 48;

// Ёмкость сетки колонок: ширина контента шапки минус служебные колонки и
// зазоры. Считается от контейнера, а не от resolved-треков: если сохранённые
// ширины не влезают, «Тикер» (minmax(0, 1fr)) сжимается в 0 и треки больше
// не показывают реальную свободную ширину панели
function wlColCapacity() {
  const row = document.querySelector('.column-headers');
  if (!row) return null;
  const cs = getComputedStyle(row);
  if (cs.display === 'none') return null; // раздел скрыт — сетка не резолвит треки
  const tracks = cs.gridTemplateColumns.split(' ').map(parseFloat);
  if (tracks.length < 6 || tracks.some(Number.isNaN)) return null;
  const gap = parseFloat(cs.columnGap) || 0;
  const padLR = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  return { tracks, capacity4: row.clientWidth - padLR - (tracks[0] + tracks[1]) - gap * (tracks.length - 1) };
}

// Фактические ширины колонок: resolved-треки сетки шапки (те же --wl-grid-cols,
// что у строк) — замер точен при любой ширине панели, ничего не нужно хардкодить
function wlResolvedColWidths() {
  const cap = wlColCapacity();
  if (!cap) return null;
  const t = cap.tracks;
  const widths = { ticker: t[2], price: t[3], change: t[4], 'change-pct': t[5] };
  // «Тикер» — остаток панели: при переполнении (сохранённые ширины шире
  // панели) track зажимается в 0 и теряет дефицит — восстанавливаем из ёмкости
  const sum3 = widths.price + widths.change + widths['change-pct'];
  widths.ticker = Math.max(0, cap.capacity4 - sum3);
  return widths;
}

// Инлайн-переменные на #watchlist (w == null — сброс к значению из CSS)
function wlApplyColWidths(widths) {
  for (const [key, w] of Object.entries(widths)) {
    if (w == null) watchlist.style.removeProperty(`--wl-col-${key}`);
    else watchlist.style.setProperty(`--wl-col-${key}`, `${Math.round(w)}px`);
  }
}

function wlLoadColWidths() {
  try {
    const raw = JSON.parse(localStorage.getItem(WL_COL_WIDTHS_KEY) || '{}');
    const widths = {};
    for (const key of Object.keys(WL_COL_WIDTH_DEFAULTS)) {
      const w = Number(raw[key]);
      if (Number.isFinite(w)) widths[key] = Math.min(Math.max(w, WL_COL_WIDTH_MIN), WL_COL_WIDTH_MAX);
    }
    return widths;
  } catch (e) { return {}; } // localStorage недоступен/повреждён — ширины из CSS
}

function wlSaveColWidths(widths) {
  try {
    const complete = { ...WL_COL_WIDTH_DEFAULTS, ...widths };
    const untouched = Object.keys(WL_COL_WIDTH_DEFAULTS)
      .every(key => complete[key] === WL_COL_WIDTH_DEFAULTS[key]);
    // Все ширины дефолтные — ключ не храним: правка CSS-дефолтов доходит до пользователя
    if (untouched) localStorage.removeItem(WL_COL_WIDTHS_KEY);
    else localStorage.setItem(WL_COL_WIDTHS_KEY, JSON.stringify(complete));
  } catch (e) { /* localStorage недоступен/переполнен — ширины не сохранятся */ }
}

(function initWlColumnResize() {
  const wlColWidths = wlLoadColWidths();
  if (Object.keys(wlColWidths).length) {
    wlApplyColWidths(wlColWidths);
    wlFitColWidths();
  }

  // Панель сузили ресайзером (#resizer) — сохранённые ширины могли стать
  // шире панели: пропорционально ужимаем их, оставляя «Тикеру» минимум.
  // Экспортируется на window: вызывается из navigateTo (раздел скрыт на
  // старте — сетка не резолвит треки) и из обработчика #resizer выше
  function wlFitColWidths() {
    const cap = wlColCapacity();
    const keys = Object.keys(wlColWidths);
    if (!cap || !keys.length) return;
    const sum = keys.reduce((acc, key) => acc + wlColWidths[key], 0);
    // Потолок суммы трёх ширин: «Тикеру» остаётся минимум
    const maxSum = cap.capacity4 - WL_TICKER_WIDTH_MIN;
    if (sum <= maxSum) return;
    const scale = maxSum / sum;
    keys.forEach(key => { wlColWidths[key] = Math.max(WL_COL_WIDTH_MIN, Math.round(wlColWidths[key] * scale)); });
    // Флор 40px мог снова переполнить сумму — остаток снимаем с самой широкой
    const overflow = keys.reduce((acc, key) => acc + wlColWidths[key], 0) - maxSum;
    if (overflow > 0) {
      const widest = keys.reduce((a, b) => wlColWidths[a] >= wlColWidths[b] ? a : b);
      wlColWidths[widest] = Math.max(WL_COL_WIDTH_MIN, wlColWidths[widest] - overflow);
    }
    wlApplyColWidths(wlColWidths);
    wlSaveColWidths(wlColWidths);
  }
  window.wlFitColWidths = wlFitColWidths;

  const colHandles = [...document.querySelectorAll('.wl-col-resizer')];
  for (const handle of colHandles) {
    // Разделитель живёт внутри ячейки заголовка (клик по ней = сортировка) —
    // перетаскивание не должно переключать сортировку
    handle.addEventListener('click', (e) => e.stopPropagation());
    handle.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      e.preventDefault();
      try { localStorage.removeItem(WL_COL_WIDTHS_KEY); } catch (err) { /* недоступен — сбросим только визуально */ }
      for (const key of Object.keys(wlColWidths)) delete wlColWidths[key];
      wlApplyColWidths({ price: null, change: null, 'change-pct': null });
      log('Ширины колонок сброшены', 'info');
    });
  }

  // Перетаскивание — общий каркас makeDragResizer (js/utils.js): активная
  // рукоятка получает .dragging, клик в ячейку заголовка не проваливается
  // (preventDefault/stopPropagation), по завершении ширины сохраняются
  window.makeDragResizer({
    handle: colHandles,
    activeClass: 'dragging',
    preventDefault: true,
    stopPropagation: true,
    onStart: (e, handle) => {
      const start = wlResolvedColWidths();
      if (!start) return false;
      return {
        startX: e.clientX,
        leftKey: handle.dataset.resizeLeft,
        rightKey: handle.dataset.resizeRight,
        start,
      };
    },
    onMove: (e, drag) => {
      const delta = e.clientX - drag.startX;
      const { leftKey, rightKey, start } = drag;
      const clampCol = (w) => Math.min(Math.max(w, WL_COL_WIDTH_MIN), WL_COL_WIDTH_MAX);
      // Перетаскивание вправо: левая колонка растёт, правая сужается.
      // Если слева «Тикер» — он не хранится (minmax(0, 1fr), остаток панели):
      // его прирост равен тому, что отдала правая колонка, а при потягивании
      // влево сам сжимается — оставляем ему минимум
      if (leftKey === 'ticker') {
        wlColWidths[rightKey] = Math.min(
          clampCol(start[rightKey] - delta),
          start[rightKey] + start.ticker - WL_TICKER_WIDTH_MIN,
        );
      } else {
        let newLeft = clampCol(start[leftKey] + delta);
        let newRight = clampCol(start[rightKey] - delta);
        // Clamp по минимуму ломает консервацию: если правая не может отдать
        // столько, сколько тянут (упёрлась в 40px), разница ушла бы из
        // «Тикера». Ограничиваем прирост левой свободным бюджетом панели
        const budget = Math.max(0, start.ticker - WL_TICKER_WIDTH_MIN);
        const shrink = start[rightKey] - newRight; // сколько правая реально отдала
        newLeft = Math.min(newLeft, start[leftKey] + Math.max(0, budget + shrink));
        wlColWidths[leftKey] = newLeft;
        wlColWidths[rightKey] = newRight;
      }
      wlApplyColWidths(wlColWidths);
    },
    onEnd: () => wlSaveColWidths(wlColWidths),
  });
})();

function hideWatchlist() {
  watchlist.classList.add('hidden'); resizer.classList.add('hidden'); document.getElementById('show-watchlist-btn').classList.add('visible');
  if (typeof window.wlChartResize === 'function') setTimeout(window.wlChartResize, 150);
}
function showWatchlist() {
  watchlist.classList.remove('hidden'); resizer.classList.remove('hidden'); document.getElementById('show-watchlist-btn').classList.remove('visible');
  if (typeof window.wlChartResize === 'function') setTimeout(window.wlChartResize, 150);
}
document.getElementById('show-watchlist-btn').addEventListener('click', showWatchlist);

// Кастомный селектор списков (#list-selector, div вместо <select> — см.
// populateListSelector в state.js): клик по кнопке открывает меню, клик по
// пункту переключает список (switchList сам обновляет подпись кнопки).
// Открытие/закрытие/«клик мимо»/Escape — общий каркас bindSelectorDropdown
// (js/utils.js); drag&drop пунктов — ниже, он только у этого селектора.
(function initListSelector() {
  const wrap = document.getElementById('list-selector');
  if (!wrap) return;
  const menu = document.getElementById('list-selector-menu');

  window.bindSelectorDropdown({
    wrap,
    toggle: document.getElementById('list-selector-toggle'),
    menu,
    close: () => window.closeListSelector(),
    // Открывая селектор списков, гасим дропдауны шапки графика
    // (watchlist_chart.js: tcHideAllMenus): их триггеры тоже глушат
    // всплытие, и общий «клик мимо — закрыть» на них не действует
    onBeforeToggle: () => {
      if (typeof window.tcHideAllMenus === 'function') window.tcHideAllMenus();
    },
    // Строки-действия внизу меню (data-action): «Добавить секцию» — секция
    // уходит в список, выбранный в дропдауне (активный); создать/
    // переименовать/удалить — те же функции, что были на кнопках шапки
    onAction: (row) => {
      const kind = row.dataset.action;
      if (kind === 'add-section' && typeof window.addSection === 'function') window.addSection();
      else if (kind === 'add-list' && typeof window.addNewList === 'function') window.addNewList();
      else if (kind === 'rename-list' && typeof window.renameList === 'function') window.renameList();
      else if (kind === 'delete-list' && typeof window.deleteCurrentList === 'function') window.deleteCurrentList();
    },
    onPick: (opt) => {
      const id = opt.dataset.listId;
      if (id && id !== appState.activeListId) switchList(id);
      else populateListSelector();
    },
  });

  // === Drag&drop пунктов дропдауна: порядок списков сохраняется в БД ===
  // (watchlists.position через saveListOrder в state.js). Живое превью —
  // перетаскиваемый пункт вставляется до/после цели по вертикали курсора;
  // избранные списки (fav_*, data-fav) не перетаскиваются и остаются после
  // обычных: при перерисовке они возвращаются в конец.
  let draggedId = null;
  menu.addEventListener('dragstart', (e) => {
    const opt = e.target.closest('.list-option');
    if (!opt || opt.dataset.fav) { e.preventDefault(); return; }
    draggedId = opt.dataset.listId;
    opt.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', draggedId); } catch (err) { /* IE-заглушки */ }
  });
  menu.addEventListener('dragover', (e) => {
    if (!draggedId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const opt = e.target.closest('.list-option');
    if (!opt || opt.dataset.fav || opt.dataset.listId === draggedId) return;
    const dragging = menu.querySelector('.list-option.dragging');
    if (!dragging || dragging === opt) return;
    const rect = opt.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    opt.insertAdjacentElement(before ? 'beforebegin' : 'afterend', dragging);
  });
  const finishListDrag = (e) => {
    if (!draggedId) return;
    e.preventDefault();
    draggedId = null;
    menu.querySelectorAll('.list-option.dragging')
      .forEach(el => el.classList.remove('dragging'));
    const order = [...menu.querySelectorAll('.list-option')]
      .map(el => el.dataset.listId)
      .filter(id => id && !id.startsWith('fav_'));
    if (typeof window.saveListOrder === 'function') window.saveListOrder(order);
  };
  menu.addEventListener('drop', finishListDrag);
  menu.addEventListener('dragend', finishListDrag);
  // закрытие по клику вне и по Escape — внутри bindSelectorDropdown
})();

// Кастомный селектор ПОРТФЕЛЕЙ (#portfolio-selector) — тот же каркас
// bindSelectorDropdown, что у селектора списков, без drag&drop: порядок
// портфелей пока не перетаскивается (position хранится в БД, порядок отдаёт
// GET /api/portfolios). Пункты и строки-действия рисует
// renderPortfolioSelector (portfolio.js), переключение — switchPortfolio
(function initPortfolioSelector() {
  const wrap = document.getElementById('portfolio-selector');
  if (!wrap) return;
  window.bindSelectorDropdown({
    wrap,
    toggle: document.getElementById('portfolio-selector-toggle'),
    menu: document.getElementById('portfolio-selector-menu'),
    close: () => window.closePortfolioSelector(),
    // Строки-действия внизу меню (data-action, как у списков watchlist):
    // создать/переименовать/удалить текущий портфель
    onAction: (row) => {
      const kind = row.dataset.action;
      if (kind === 'create-portfolio' && typeof window.createPortfolio === 'function') window.createPortfolio();
      else if (kind === 'rename-portfolio' && typeof window.renamePortfolio === 'function') window.renamePortfolio();
      else if (kind === 'delete-portfolio' && typeof window.deletePortfolio === 'function') window.deletePortfolio();
    },
    onPick: (opt) => {
      const id = opt.dataset.portfolioId;
      if (id && id !== window.activePortfolioId) window.switchPortfolio(id);
      else window.renderPortfolioSelector();
    },
  });
})();

// Меню «Настройки» в io-panel: клик по триггеру открывает/закрывает, клик
// мимо, выбор пункта и Escape закрывают. Раньше меню открывалось только
// по CSS-hover — с клавиатуры и на таче оно было недоступно. Состояние
// (класс .open на .admin-dropdown + aria-expanded) держит общий контроллер
// makeDropdownController (js/utils.js); .open вешается на wrap
(function initAdminMenu() {
  const wrap = document.getElementById('admin-dropdown');
  const trigger = document.getElementById('admin-trigger');
  if (!wrap || !trigger || trigger.dataset.adminMenuBound) return;
  trigger.dataset.adminMenuBound = '1';
  const ctrl = window.makeDropdownController({ menu: wrap, toggle: trigger });
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    ctrl.toggle();
  });
  // Выбор пункта (Экспорт/Импорт/Debug — inline onclick) закрывает меню
  const menu = wrap.querySelector('.admin-menu');
  if (menu) menu.addEventListener('click', () => ctrl.close());
  document.addEventListener('click', (e) => {
    const inside = e.target && typeof e.target.closest === 'function'
      && e.target.closest('#admin-dropdown');
    if (!inside) ctrl.close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') ctrl.close();
  });
})();

// Кнопки управления списками (+/✎/× и «Добавить секцию») переехали в
// дропдаун выбора списка — клики ведёт initListSelector (.list-action)
// Отдельной кнопки «+» у поля добавления нет: Enter в поле зовёт addTicker()
document.getElementById('add-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTicker(); } });

// Debug ресайз — общий каркас makeDragResizer (js/utils.js)
(function initDebugResize() {
  const panel = document.getElementById('debug-panel');
  const handle = document.getElementById('debug-resize-handle');
  const DEBUG_HEIGHT_KEY = 'debug_panel_height';
  const savedHeight = localStorage.getItem(DEBUG_HEIGHT_KEY);
  if (savedHeight) {
    const h = parseInt(savedHeight, 10);
    if (h >= 100 && h <= window.innerHeight * 0.8) panel.style.height = h + 'px';
  }
  window.makeDragResizer({
    handle,
    onStart: (e) => ({ startY: e.clientY, startHeight: panel.offsetHeight }),
    onMove: (e, start) => {
      const delta = start.startY - e.clientY;
      panel.style.height = Math.min(Math.max(start.startHeight + delta, 100), window.innerHeight * 0.8) + 'px';
    },
    onEnd: () => localStorage.setItem(DEBUG_HEIGHT_KEY, panel.offsetHeight),
  });
})();