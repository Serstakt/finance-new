// === ПАЛИТРА КОМАНД (Ctrl+K) + ГОРЯЧИЕ КЛАВИШИ В ДУХЕ TRADINGVIEW ===
//
// Что умеет:
//   * Ctrl/Cmd+K — палитра команд: навигация по разделам, поиск тикера
//     (live-поиск /api/search/symbols как в symbol_search), таймфреймы,
//     тема, обновление цен/новостей;
//   * секвенции «g …» как в TV: g h / g w / g f / g r / g p — разделы;
//   * ? (Shift+/) — шпаргалка по всем горячим клавишам (<dialog>);
//   * 1/2/3/4 — таймфреймы 1ч/1д/1н/1М (в открытом разделе «График»);
//   * t — тема, r — обновить цены, n — обновить новости.
//
// Правила безопасности перехвата: ничего не ловим, пока фокус в текстовом
// поле/contenteditable (кроме Esc-путей самих полей), и пока открыт любой
// <dialog> кроме самой палитры/шпаргалки. Функции других модулей резолвим
// в момент вызова (window.*): скрипт подключён последним, но не зависит
// от порядка инициализации.
(function () {
  'use strict';

  // Окно для ввода второго символа секвенции «g …» (как в TV — короткое)
  const SEQUENCE_WINDOW_MS = 1200;
  let seqTimer = null;      // setTimeout гашения секвенции
  let seqPending = false;   // ждём второй символ после 'g'

  let paletteItems = [];    // текущий список результатов палитры
  let paletteIndex = 0;     // подсвеченная строка
  let paletteTickerSeq = 0; // защита от устаревших ответов поиска тикеров
  let tickerDebounce = null;

  const byId = (id) => document.getElementById(id);

  const call = (name, ...args) => {
    const fn = window[name];
    return typeof fn === 'function' ? fn(...args) : undefined;
  };

  const isTyping = () => {
    const el = document.activeElement;
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
  };

  // Другой <dialog> открыт (модалка и пр.) — глобальные клавиши не действуют.
  const otherDialogOpen = () => {
    if (typeof document.querySelectorAll !== 'function') return false;
    let found = false;
    document.querySelectorAll('dialog[open]').forEach(d => {
      if (d.id !== 'command-palette' && d.id !== 'shortcuts-dialog') found = true;
    });
    return found;
  };

  const activePage = () => {
    try { return sessionStorage.getItem('activePage') || 'home'; } catch (e) { return 'home'; }
  };

  // === СПИСОК КОМАНД ПАЛИТРЫ ===
  // icon — эмодзи-модуль строки (палитра не грузит SVG-наборы), keys —
  // клавиатурный путь для подсказки справа и для шпаргалки «?».
  const COMMANDS = [
    { id: 'nav-home', label: 'Главная', hint: 'Обзор рынка и тепловая карта', keys: 'g h', run: () => call('navigateTo', 'home') },
    { id: 'nav-watchlist', label: 'График', hint: 'Списки наблюдения, свечи, новости и заметки', keys: 'g w', run: () => call('navigateTo', 'watchlist') },
    { id: 'nav-futoi', label: 'Фьючерсы', hint: 'Открытые позиции по фьючерсам (FUTOI)', keys: 'g f', run: () => call('navigateTo', 'futoi') },
    { id: 'nav-reports', label: 'Отчётность', hint: 'Показатели компаний из отчётов', keys: 'g r', run: () => call('navigateTo', 'reports') },
    { id: 'nav-bonds', label: 'Облигации', hint: 'Рынок облигаций: цены, доходности, купоны', keys: 'g b', run: () => call('navigateTo', 'bonds') },
    { id: 'nav-portfolio', label: 'Портфель', hint: 'Позиции, P&L и сделки', keys: 'g p', run: () => call('navigateTo', 'portfolio') },
    { id: 'tf-60', label: 'Таймфрейм: 1 час', hint: 'График watchlist', keys: '1', section: 'chart', run: () => call('tcSetInterval', '60') },
    { id: 'tf-24', label: 'Таймфрейм: 1 день', hint: 'График watchlist', keys: '2', section: 'chart', run: () => call('tcSetInterval', '24') },
    { id: 'tf-7', label: 'Таймфрейм: 1 неделя', hint: 'График watchlist', keys: '3', section: 'chart', run: () => call('tcSetInterval', '7') },
    { id: 'tf-31', label: 'Таймфрейм: 1 месяц', hint: 'График watchlist', keys: '4', section: 'chart', run: () => call('tcSetInterval', '31') },
    { id: 'chart-compare', label: 'Сравнить на графике…', hint: 'Наложить линии других инструментов', keys: '', section: 'chart', run: () => { call('navigateTo', 'watchlist'); call('tcOpenCompareDialog'); } },
    { id: 'act-refresh-prices', label: 'Обновить цены', hint: 'Батч-запрос по текущему списку', keys: 'r', run: () => call('refreshAllPrices') },
    { id: 'act-refresh-news', label: 'Обновить новости', hint: 'Перепарсить ленту выбранного тикера', keys: 'n', run: () => call('refreshNews') },
    { id: 'act-theme', label: 'Переключить тему', hint: 'Тёмная / светлая', keys: 't', run: () => call('toggleTheme') },
    { id: 'act-open-tv', label: 'Открыть тикер на TradingView', hint: 'Внешний график в новой вкладке', keys: '', run: () => call('openOnTradingView') },
    { id: 'act-open-news', label: 'Новости на Smart-Lab', hint: 'Лента выбранного тикера', keys: '', run: () => call('openSmartLabNews') },
    { id: 'act-alert', label: 'Создать алерт…', hint: 'Ценовое уведомление по выбранному тикеру', keys: '', run: () => call('openAddAlertForActiveSymbol') },
    { id: 'act-position', label: 'Добавить позицию…', hint: 'Новая позиция портфеля', keys: '', run: () => call('openAddPositionModal') },
    { id: 'act-shortcuts', label: 'Горячие клавиши', hint: 'Шпаргалка по всем клавишам', keys: '?', run: () => openShortcuts() },
  ];

  // === ПОИСК ТИКЕРОВ ДЛЯ ПАЛИТРЫ ===
  // Источники: тикеры всех списков (мгновенно, без сети) + live-поиск
  // /api/search/symbols (те же подсказки, что у полей watchlist/графика).
  function localTickers(query) {
    const q = String(query || '').toUpperCase();
    const out = [];
    const lists = (window.appState && window.appState.lists) || {};
    const seen = new Set();
    for (const list of Object.values(lists)) {
      for (const sym of (list && list.tickers) || []) {
        if (!sym || sym.startsWith('SECTION:') || seen.has(sym)) continue;
        seen.add(sym);
        const base = sym.includes(':') ? sym.split(':')[1] : sym;
        if (!q || base.toUpperCase().includes(q) || sym.toUpperCase().includes(q)) {
          out.push({ kind: 'ticker', symbol: sym, ticker: base, source: 'список' });
        }
      }
    }
    return out.slice(0, 8);
  }

  async function searchTickersRemote(query) {
    const seq = ++paletteTickerSeq;
    const q = String(query || '').trim();
    if (q.length < 2) return;
    try {
      const res = await window.fetchWithTimeout(
        `${window.API_BASE || ''}/api/search/symbols?q=${encodeURIComponent(q)}`, {}, 10000);
      if (!res.ok) return;
      const data = await res.json();
      if (seq !== paletteTickerSeq) return; // ввод изменился — ответ устарел
      const results = Array.isArray(data.results) ? data.results : [];
      remoteTickerResults = results.map(r => ({
        kind: 'ticker',
        symbol: r.symbol,
        ticker: r.ticker || (r.symbol || '').split(':').pop(),
        name: r.name || '',
        type: r.type || '',
        source: r.exchange || '',
      }));
      renderPalette();
    } catch (e) { /* поиск недоступен — остаются локальные совпадения */ }
  }

  let remoteTickerResults = [];

  // === ПАЛИТРА: РЕНДЕР ===
  function buildItems(query) {
    const q = String(query || '').trim().toUpperCase();
    const items = [];
    // Команды: подстрока по названию/подсказке
    for (const cmd of COMMANDS) {
      if (!q || cmd.label.toUpperCase().includes(q) || String(cmd.hint || '').toUpperCase().includes(q)) {
        items.push(cmd);
      }
    }
    // Тикеры: локальные списки + (при открытом поиске) ответы сервера
    const seen = new Set();
    for (const t of [...localTickers(q), ...remoteTickerResults]) {
      if (seen.has(t.symbol)) continue;
      seen.add(t.symbol);
      // не дублируем команды: тикер добавляем всегда, даже без запроса —
      // пустая палитра с командами и так показывает действия
      items.push(t);
    }
    return items.slice(0, 12);
  }

  function renderPalette() {
    const listEl = byId('cp-list');
    if (!listEl) return;
    const input = byId('cp-input');
    paletteItems = buildItems(input ? input.value : '');
    if (!paletteItems.length) {
      paletteIndex = -1;
      listEl.innerHTML = '<div class="cp-note">Ничего не найдено</div>';
      return;
    }
    paletteIndex = Math.min(paletteIndex, paletteItems.length - 1);
    if (paletteIndex < 0) paletteIndex = 0;
    listEl.innerHTML = paletteItems.map((it, i) => {
      const isTicker = it.kind === 'ticker';
      const right = isTicker
        ? `<span class="cp-badge">${escapeHtml(it.source || '')}</span>`
        : (it.keys ? `<kbd>${escapeHtml(it.keys)}</kbd>` : '');
      const name = isTicker
        ? `${escapeHtml(it.ticker || it.symbol)}${it.name ? ` <span class="cp-name">— ${escapeHtml(it.name)}</span>` : ''}`
        : escapeHtml(it.label);
      return `<div class="cp-item${i === paletteIndex ? ' active' : ''}" role="option"
                 id="cp-option-${i}" aria-selected="${i === paletteIndex}" data-index="${i}"
                 title="${escapeHtml(isTicker ? it.symbol : (it.hint || ''))}">
          <span class="cp-item-label">${name}</span>
          <span class="cp-item-right">${right}</span>
        </div>`;
    }).join('');
    const active = listEl.querySelector('.cp-item.active');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  function runItem(i) {
    const item = paletteItems[i];
    closePalette();
    if (!item) return;
    if (item.kind === 'ticker') {
      // Тикер из палитры: открываем Watchlist и грузим график тем же путём,
      // что клик по строке (создание алертов/сделок продолжит работать)
      call('navigateTo', 'watchlist');
      const cur = call('getCurrentList');
      if (cur && Array.isArray(cur.tickers) && cur.tickers.includes(item.symbol)) {
        cur.activeSymbol = item.symbol;
        call('setActiveSymbolInDb', window.appState.activeListId, item.symbol);
        call('render');
      }
      call('createChart', item.symbol);
      return;
    }
    if (typeof item.run === 'function') item.run();
  }

  // === ОТКРЫТИЕ/ЗАКРЫТИЕ ===
  function openPalette() {
    const dlg = byId('command-palette');
    const input = byId('cp-input');
    if (!dlg) return;
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.classList.add('open'); // мини-DOM тестов
    }
    remoteTickerResults = [];
    paletteIndex = 0;
    if (input) { input.value = ''; }
    renderPalette();
    if (input && typeof input.focus === 'function') input.focus();
  }

  function closePalette() {
    const dlg = byId('command-palette');
    if (!dlg) return;
    if (typeof dlg.close === 'function') { if (dlg.open) dlg.close(); }
    else dlg.classList.remove('open');
  }

  const isPaletteOpen = () => {
    const dlg = byId('command-palette');
    if (!dlg) return false;
    return typeof dlg.showModal === 'function' ? !!dlg.open : dlg.classList.contains('open');
  };

  // === ШПАРГАЛКА «?» ===
  const SHORTCUT_GROUPS = [
    {
      title: 'Навигация',
      rows: [
        ['g затем h', 'Раздел «Главная»'],
        ['g затем w', 'Раздел «График»'],
        ['g затем f', 'Раздел «Фьючерсы»'],
        ['g затем r', 'Раздел «Отчётность»'],
        ['g затем p', 'Раздел «Портфель»'],
      ],
    },
    {
      title: 'График и данные',
      rows: [
        ['1 / 2 / 3 / 4', 'Таймфрейм 1ч / 1д / 1н / 1М («График»)'],
        ['r', 'Обновить цены списка'],
        ['n', 'Обновить новости тикера'],
        ['Ctrl+Z / Ctrl+Y', 'Отменить / повторить разметку графика'],
      ],
    },
    {
      title: 'Интерфейс',
      rows: [
        ['Ctrl+K', 'Палитра команд: разделы, тикеры, действия'],
        ['?', 'Эта шпаргалка'],
        ['t', 'Переключить тёмную/светлую тему'],
        ['Esc', 'Закрыть палитру, модалку, подсказки'],
      ],
    },
    {
      title: 'Список и вкладки',
      rows: [
        ['↑ / ↓', 'Строки тикеров: перемещение фокуса'],
        ['Enter / Space', 'Выбрать строку тикера; заголовок раздела — свернуть'],
        ['← / →', 'Вкладки под графиком (Новости / Избранные / Заметки, Алерты)'],
      ],
    },
  ];

  function openShortcuts() {
    const dlg = byId('shortcuts-dialog');
    const content = byId('shortcuts-content');
    if (!dlg) return;
    if (content && !content.hasChildNodes()) {
      content.innerHTML = SHORTCUT_GROUPS.map(g => `
        <div class="shortcuts-group">
          <div class="shortcuts-group-title">${escapeHtml(g.title)}</div>
          ${g.rows.map(([keys, desc]) => `
            <div class="shortcuts-row">
              <span class="shortcuts-keys">${keys.split(' / ').map(k => `<kbd>${escapeHtml(k)}</kbd>`).join(' ')}</span>
              <span class="shortcuts-desc">${escapeHtml(desc)}</span>
            </div>`).join('')}
        </div>`).join('');
    }
    if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); }
    else dlg.classList.add('open');
  }

  function closeShortcuts() {
    const dlg = byId('shortcuts-dialog');
    if (!dlg) return;
    if (typeof dlg.close === 'function') { if (dlg.open) dlg.close(); }
    else dlg.classList.remove('open');
  }

  // === ГЛОБАЛЬНЫЙ KEYDOWN ===
  function onGlobalKeydown(e) {
    if (!e) return;

    // Ctrl/Cmd+K — палитра (работает всегда, даже из полей ввода)
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
      e.preventDefault();
      if (isPaletteOpen()) closePalette(); else openPalette();
      return;
    }

    // Клавиатура самой палитры (фокус и так в её поле — это не «typing»-стоп,
    // а целевые клавиши интерфейса палитры)
    if (isPaletteOpen()) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!paletteItems.length) return;
        e.preventDefault();
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        paletteIndex = (paletteIndex + dir + paletteItems.length) % paletteItems.length;
        renderPalette();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        runItem(paletteIndex);
        return;
      }
      return; // Esc закрывает dialog нативно; прочие клавиши — обычный ввод
    }

    if (isTyping() || otherDialogOpen()) { seqPending = false; return; }

    // ? — шпаргалка (Shift+/ в большинства раскладок)
    if (e.key === '?' || (e.shiftKey && e.key === '/')) {
      e.preventDefault();
      openShortcuts();
      return;
    }

    // Секвенции «g …» — навигация по разделам, как в TradingView
    if (seqPending) {
      const map = { h: 'home', w: 'watchlist', f: 'futoi', r: 'reports', b: 'bonds', p: 'portfolio' };
      const page = map[String(e.key).toLowerCase()];
      clearTimeout(seqTimer);
      seqPending = false;
      if (page) {
        e.preventDefault();
        call('navigateTo', page);
        return;
      }
      // не секвенция — проваливаемся в обычную обработку ниже (t/r/n/1..4)
    }

    if (String(e.key).toLowerCase() === 'g' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      seqPending = true;
      clearTimeout(seqTimer);
      seqTimer = setTimeout(() => { seqPending = false; }, SEQUENCE_WINDOW_MS);
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    switch (String(e.key).toLowerCase()) {
      case 't':
        call('toggleTheme');
        break;
      case 'r':
        call('refreshAllPrices');
        break;
      case 'n':
        call('refreshNews');
        break;
      case '1': case '2': case '3': case '4':
        // Таймфреймы — только в Watchlist: на «Главной» цифры не имеют смысла
        if (activePage() === 'watchlist') {
          const tf = { 1: '60', 2: '24', 3: '7', 4: '31' }[e.key];
          call('tcSetInterval', tf);
        }
        break;
      default:
        break;
    }
  }

  // === ОДНОКРАТНАЯ ПРИВЯЗКА ===
  function bindOnce() {
    const input = byId('cp-input');
    const dlg = byId('command-palette');
    const list = byId('cp-list');
    const shortcutsDlg = byId('shortcuts-dialog');
    const shortcutsClose = byId('shortcuts-close');

    document.addEventListener('keydown', onGlobalKeydown);

    if (input && input.dataset.cpWired !== '1') {
      input.dataset.cpWired = '1';
      input.addEventListener('input', () => {
        paletteIndex = 0;
        renderPalette();
        // Live-поиск тикеров с дебаунсом, как в symbol_search: локальные
        // совпадения рисуются сразу, серверные догружаются следом
        clearTimeout(tickerDebounce);
        const q = input.value.trim();
        if (q.length >= 2) tickerDebounce = setTimeout(() => searchTickersRemote(q), 200);
        else remoteTickerResults = [];
      });
    }
    if (list && list.dataset.cpWired !== '1') {
      list.dataset.cpWired = '1';
      list.addEventListener('click', (e) => {
        const item = e.target.closest ? e.target.closest('.cp-item') : null;
        if (item && item.dataset.index != null) runItem(Number(item.dataset.index));
      });
      list.addEventListener('mousemove', (e) => {
        const item = e.target.closest ? e.target.closest('.cp-item') : null;
        if (!item || item.dataset.index == null) return;
        const i = Number(item.dataset.index);
        if (i !== paletteIndex) { paletteIndex = i; renderPalette(); }
      });
    }
    if (shortcutsClose && shortcutsClose.dataset.cpWired !== '1') {
      shortcutsClose.dataset.cpWired = '1';
      shortcutsClose.addEventListener('click', closeShortcuts);
    }
    // Esc-страховка для окружений без нативного dialog (мини-DOM тестов):
    // нативный <dialog> закрывается по Esc сам и шлёт 'close'.
    if (shortcutsDlg && shortcutsDlg.dataset.cpWired !== '1') {
      shortcutsDlg.dataset.cpWired = '1';
      shortcutsDlg.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') closeShortcuts(); });
    }
    if (dlg && dlg.dataset.cpWired !== '1') {
      dlg.dataset.cpWired = '1';
      dlg.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') closePalette(); });
    }
  }

  // escapeHtml — единая копия в js/utils.js (подключён раньше command_palette.js)
  const escapeHtml = (s) => window.escapeHtml(s);

  if (typeof document.addEventListener === 'function') bindOnce();

  // Наружу — только для тестов/отладки
  window.commandPalette = { open: openPalette, close: closePalette, openShortcuts, closeShortcuts };
})();
