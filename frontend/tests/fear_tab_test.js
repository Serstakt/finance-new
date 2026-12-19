// Интеграционный тест вкладки «Индекс страха» правой колонки нижней панели
// (раздел WATCHLIST). Прогоняет РЕАЛЬНЫЕ frontend/js/fear-index.js +
// frontend/js/ui.js (switchRightTab) через node:vm с мини-DOM и проверяет
// кейс привязки датчика к активному списку тикеров: CRYPTO (BINANCE:…) —
// крипто-индекс Alternative.me, USA (US:…) — CNN рынка США, плюс клавиатурную
// карту вкладок и возврат кнопки «+ Добавить» на вкладке алертов.
//
// Часть проверок — статические (разметка index.html и хук switchList в
// state.js): грузить РЕАЛЬНЫЙ state.js ради одной строки хука не стоит,
// его зависимости (appState/БД) тянут половину терминала.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM (достаточный для fear-index.js и switchRightTab) ----------
class Node {
  constructor(tag) {
    this.tagName = (tag || '').toUpperCase();
    this.id = '';
    this.dataset = {};
    this.style = {};
    this._classes = new Set();
    this._attrs = {};
    this._html = '';
    this._text = '';
    this.tabIndex = 0;
    this.children = [];
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  classList = {
    add: (...c) => c.forEach(x => this._classes.add(x)),
    remove: (...c) => c.forEach(x => this._classes.delete(x)),
    toggle: (c, force) => { const on = force === undefined ? !this._classes.has(c) : !!force; on ? this._classes.add(c) : this._classes.delete(c); return on; },
    contains: (c) => this._classes.has(c),
  };
  setAttribute(name, v) { this._attrs[name] = String(v); }
  getAttribute(name) { return this._attrs[name] ?? null; }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); this.children = []; }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  appendChild(n) { this.children.push(n); return n; }
}

const nodesById = {};
function el(tag, id) {
  const n = new Node(tag);
  if (id) { n.id = id; nodesById[id] = n; }
  return n;
}

// Вкладки правой колонки — ровно как в index.html (Алерт активна до теста)
const alertsBtn = el('button'); alertsBtn.className = 'tab-btn active'; alertsBtn.dataset.tab = 'alerts';
const fearBtn = el('button'); fearBtn.className = 'tab-btn'; fearBtn.dataset.tab = 'fear';
const rightTabBtns = [alertsBtn, fearBtn];

// Панели/элементы шапки, которые переключает switchRightTab (index.html)
el('div', 'alerts-list');
el('div', 'fear-index-panel');
el('button', 'add-alert-btn');
el('span', 'fear-updated');

const miniDocument = {
  getElementById: (id) => nodesById[id] || null,
  createElement: (tag) => new Node(tag),
  querySelectorAll: (sel) => (sel === '.bottom-tabs-right .tab-btn' ? rightTabBtns : []),
  querySelector: (sel) => {
    if (sel === '.bottom-tabs-right .tab-btn.active') return rightTabBtns.find(b => b._classes.has('active')) || null;
    if (sel === '.bottom-tabs-right .tab-btn[data-tab="fear"]') return rightTabBtns.find(b => b.dataset.tab === 'fear') || null;
    return null;
  },
  addEventListener() {},
  body: { style: {} },
};

function buildSandbox(fetchImpl) {
  const sessionStore = {};
  const sandbox = {
    console, setTimeout, clearTimeout, Date, Math, JSON, Promise,
    encodeURIComponent, Map, Set, String, Number, Object, Array, RegExp,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: {
      getItem: (k) => sessionStore[k] ?? null,
      setItem: (k, v) => { sessionStore[k] = String(v); },
      removeItem: (k) => { delete sessionStore[k]; },
    },
    document: miniDocument,
    location: { protocol: 'http:', port: '8000' },
    escapeHtml: (s) => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    API_BASE: '',
    fetchWithTimeout: fetchImpl,
    // Зависимости ui.js, не относящиеся к проверяемому сценарию
    getCurrentList: () => sandbox.appState.lists[sandbox.appState.activeListId],
    renderAlertsTab: () => {},
    openAlertsListModal: () => {},
    log: () => {},
  };
  sandbox.__sessionStore = sessionStore;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // РЕАЛЬНЫЕ модули — в порядке index.html (fear-index.js раньше ui.js)
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'fear-index.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8'), sandbox);
  // Колонку алертов здесь не проверяем (её сценарии — alerts_tab_test.js с
  // моком БД), поэтому renderAlertsTab глушим: switchRightTab вызывает её
  // при возврате на «Алерты».
  sandbox.renderAlertsTab = () => {};
  return sandbox;
}

const paneHtml = () => nodesById['fear-index-panel'].innerHTML;

(async () => {
  // ---------- Сценарий 1: список CRYPTO (BINANCE:…) → датчик Alternative.me ----------
  const fetchCalls = [];
  const sandbox = buildSandbox((url) => {
    fetchCalls.push(String(url));
    const u = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (u === '/api/fear-greed/crypto') {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ value: 12, label: 'Extreme Fear', history: [{ value: 12, label: 'Extreme Fear', timestamp: 1797638400 }] }) });
    }
    if (u === '/api/fear-greed/stocks') {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ value: 40.4, label: 'Fear', previous_close: 32.0, history: [] }) });
    }
    if (u === '/api/fear-greed/moex') {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ value: 36.3, label: 'Fear', history: [] }) });
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  });
  sandbox.appState = {
    activeListId: 'crypto',
    lists: {
      crypto: { name: 'CRYPTO', tickers: ['SECTION:Раздел', 'BINANCE:BTCUSDT', 'BINANCE:ETHUSDT'], activeSymbol: 'BINANCE:BTCUSDT' },
      usa: { name: 'USA', tickers: ['US:AAPL', 'US:MSFT'], activeSymbol: 'US:AAPL' },
      // MOEX-тикеры хранятся без префикса (как в реальном списке RUS)
      rus: { name: 'RUS', tickers: ['SECTION:Финансовый сектор', 'MOEX', 'SBER', 'RENI', 'T'], activeSymbol: 'SBER' },
      krasny: { name: 'Красный', tickers: ['SBER', 'GAZP'], activeSymbol: 'SBER' },
      idx: { name: 'Индексы', tickers: ['MOEX:IMOEX', 'USIDX:^GSPC', 'USIDX:^NDX'], activeSymbol: 'MOEX:IMOEX' },
      mix: { name: 'Новый список', tickers: [], activeSymbol: '' }, // состав не загружен — эвристика по имени
    },
  };

  sandbox.switchRightTab('fear');
  await new Promise(r => setTimeout(r, 0)); // дождаться async-рендера датчика
  assert(fearBtn._classes.has('active') && !alertsBtn._classes.has('active'), 'switchRightTab("fear"): активна вкладка «Индекс страха»');
  assert(fearBtn.getAttribute('aria-selected') === 'true', 'aria-selected переключается на вкладке индекса');
  assert(nodesById['alerts-list'].style.display === 'none', 'Панель алертов скрыта');
  assert(nodesById['fear-index-panel'].style.display === 'block', 'Панель индекса показана');
  assert(nodesById['add-alert-btn'].style.display === 'none', 'Кнопка «+ Добавить» скрыта на вкладке индекса');
  assert(nodesById['fear-updated'].style.display === '', 'Подпись «обновлено» показана на вкладке индекса');
  assert(fetchCalls.some(u => u.endsWith('/api/fear-greed/crypto')), 'Криптосписок запросил /api/fear-greed/crypto');
  assert(paneHtml().includes('Alternative.me'), 'Датчик показывает источник Alternative.me');
  assert(paneHtml().includes('>12<'), 'Значение крипто-индекса 12 отрисовано');
  assert(paneHtml().includes('Крайний страх'), 'Подпись «Крайний страх» отрисована');
  assert(nodesById['fear-updated'].textContent.includes('Список: CRYPTO'), 'В шапке подпись с именем активного списка');
  assert(sandbox.__sessionStore.rightTab === 'fear', 'Активная вкладка сохранена в sessionStorage (rightTab)');
  assert(fearBtn.style.display !== 'none', 'На криптосписке кнопка вкладки видна');

  // ---------- Сценарий 2: повторное открытие вкладки — из кэша, без запроса ----------
  const callsAfterFirst = fetchCalls.length;
  sandbox.switchRightTab('alerts');
  sandbox.switchRightTab('fear');
  await new Promise(r => setTimeout(r, 0));
  assert(fetchCalls.length === callsAfterFirst, 'Повторное открытие вкладки берёт данные из кэша');
  assert(nodesById['alerts-list'].style.display === 'none', 'Возврат на индекс: панель алертов снова скрыта');

  // ---------- Сценарий 3: список USA (US:…) → тот же датчик показывает CNN ----------
  sandbox.appState.activeListId = 'usa';
  sandbox.updateFearTabVisibility(); // как хук switchList в state.js (вкладка открыта)
  await new Promise(r => setTimeout(r, 0));
  assert(fetchCalls.some(u => u.endsWith('/api/fear-greed/stocks')), 'USA-список запросил /api/fear-greed/stocks');
  assert(paneHtml().includes('CNN'), 'Тот же датчик переключился на CNN (акции США)');
  assert(paneHtml().includes('40.4'), 'Значение CNN-индекса 40.4 отрисовано');
  assert(paneHtml().includes('Страх'), 'Подпись «Страх» отрисована');
  assert(nodesById['fear-updated'].textContent.includes('Список: USA'), 'Подпись шапки сменилась на USA');
  assert(fearBtn.style.display !== 'none', 'На списке акций США кнопка вкладки видна');

  // ---------- Сценарий 3b: список RUS (MOEX:…) → собственный индекс Мосбиржи ----------
  sandbox.appState.activeListId = 'rus';
  sandbox.updateFearTabVisibility(); // как хук switchList в state.js
  assert(fearBtn.style.display !== 'none', 'На списке RUS кнопка «Индекс страха» видна');
  sandbox.switchRightTab('fear');
  await new Promise(r => setTimeout(r, 0));
  assert(fetchCalls.some(u => u.endsWith('/api/fear-greed/moex')), 'Список RUS запросил /api/fear-greed/moex');
  assert(paneHtml().includes('Акции Мосбиржи') && paneHtml().includes('собственный индекс'),
    'Датчик подписан «Акции Мосбиржи · собственный индекс»');
  assert(paneHtml().includes('36.3'), 'Значение MOEX-индекса 36.3 отрисовано');
  assert(nodesById['fear-updated'].textContent.includes('Список: RUS'), 'Подпись шапки сменилась на RUS');

  // ---------- Сценарий 3c: MOEX-список не RUS («Красный») — вкладка скрывается ----------
  sandbox.appState.activeListId = 'krasny';
  sandbox.updateFearTabVisibility();
  assert(fearBtn.style.display === 'none', 'На списке «Красный» (не RUS) кнопка «Индекс страха» скрыта');
  assert(alertsBtn._classes.has('active') && !fearBtn._classes.has('active'), 'Открытая вкладка индекса вернулась на «Алерты»');
  assert(nodesById['fear-index-panel'].style.display === 'none', 'Панель индекса скрыта');
  assert(nodesById['alerts-list'].style.display === 'block', 'Панель алертов показана');
  assert(sandbox.__sessionStore.rightTab === 'alerts', 'rightTab перезаписан на alerts');

  // Гвард switchRightTab: попытка открыть скрытую вкладку возвращает «Алерты»
  sandbox.switchRightTab('fear');
  assert(alertsBtn._classes.has('active'), 'switchRightTab("fear") на неподдерживаемом списке не активирует индекс');

  // Список «Индексы» (MOEX:/USIDX: без US-акций) — тоже без вкладки
  sandbox.appState.activeListId = 'idx';
  sandbox.updateFearTabVisibility();
  assert(fearBtn.style.display === 'none', 'На списке «Индексы» кнопка скрыта');

  // Возврат на CRYPTO — кнопка появляется снова (вкладка не активируется сама)
  sandbox.appState.activeListId = 'crypto';
  sandbox.updateFearTabVisibility();
  assert(fearBtn.style.display !== 'none', 'Возврат на криптосписок: кнопка снова видна');
  assert(alertsBtn._classes.has('active'), 'Вкладка не активируется автоматически, активны «Алерты»');

  // ---------- Сценарий 4: состав не загружен (tickers пусты) — эвристика имени ----------
  sandbox.appState.activeListId = 'mix';
  sandbox.updateFearTabVisibility();
  assert(fearBtn.style.display === 'none', 'Без тикеров и без ключевых слов в имени список вкладки не получает');

  // Эвристика имени для ещё не загруженного списка: «USA»-подобное имя даёт CNN
  sandbox.appState.lists.america = { name: 'Американские акции', tickers: [], activeSymbol: '' };
  sandbox.appState.activeListId = 'america';
  sandbox.updateFearTabVisibility();
  assert(fearBtn.style.display !== 'none', 'Список с USA-именем (состав не загружен) показывает вкладку');
  sandbox.switchRightTab('fear');
  await new Promise(r => setTimeout(r, 0));
  assert(paneHtml().includes('CNN'), 'По эвристике имени датчик переключился на CNN');

  // ---------- Сценарий 5: возврат на вкладку алертов ----------
  sandbox.switchRightTab('alerts');
  assert(alertsBtn._classes.has('active') && !fearBtn._classes.has('active'), 'Возврат: активна вкладка «Алерты»');
  assert(nodesById['alerts-list'].style.display === 'block', 'Панель алертов показана');
  assert(nodesById['fear-index-panel'].style.display === 'none', 'Панель индекса скрыта');
  assert(nodesById['add-alert-btn'].style.display === '', 'Кнопка «+ Добавить» вернулась на вкладке алертов');
  assert(nodesById['fear-updated'].style.display === 'none', 'Подпись «обновлено» скрыта на алертах');
  assert(sandbox.__sessionStore.rightTab === 'alerts', 'Возврат на «Алерты» тоже фиксируется в sessionStorage');

  // ---------- Сценарий 6: источник недоступен и кэша нет — состояние ошибки ----------
  const failing = buildSandbox(() => Promise.resolve({ ok: false, status: 502, json: async () => ({ detail: 'boom' }) }));
  failing.appState = {
    activeListId: 'crypto',
    lists: { crypto: { name: 'CRYPTO', tickers: ['BINANCE:BTCUSDT'], activeSymbol: 'BINANCE:BTCUSDT' } },
  };
  failing.switchRightTab('fear');
  await new Promise(r => setTimeout(r, 0));
  assert(paneHtml().includes('Не удалось загрузить индекс'), 'Ошибка источника показывает заглушку');
  assert(paneHtml().includes('Повторить'), 'В состоянии ошибки есть кнопка «Повторить»');

  // ---------- Статика: разметка index.html и хуки state.js ----------
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert(html.includes('data-tab="fear"') && html.includes("switchRightTab('fear')"), 'index.html: кнопка вкладки «Индекс страха»');
  assert(html.includes('id="fear-index-panel"'), 'index.html: панель #fear-index-panel');
  assert(html.includes('id="fear-updated"'), 'index.html: подпись времени обновления в tab-actions');
  assert(html.includes('js/fear-index.js'), 'index.html: скрипт js/fear-index.js подключён');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');
  assert(/alerts:\s*'switchRightTab',\s*fear:\s*'switchRightTab'/.test(ui), 'ui.js: вкладка fear в клавиатурной карте ACTIVATE');
  assert(ui.includes('fearIndexAvailable'), 'ui.js: гвард switchRightTab проверяет доступность рынка');
  const state = fs.readFileSync(path.join(__dirname, '..', 'js', 'state.js'), 'utf8');
  assert(state.includes('updateFearTabVisibility'), 'state.js: switchList/syncListWithDb обновляют видимость вкладки и датчик');
  const mainjs = fs.readFileSync(path.join(__dirname, '..', 'js', 'main.js'), 'utf8');
  assert(mainjs.includes("sessionStorage.getItem('rightTab')") && mainjs.includes('switchRightTab(savedRightTab)'),
    'main.js: navigateTo(watchlist) восстанавливает сохранённую вкладку');

  if (failures) {
    console.error(`\nИТОГ: ${failures} провалено`);
    process.exit(1);
  }
  console.log('\nИТОГ: все проверки пройдены');
})().catch(e => { console.error('CRASH:', e); process.exit(1); });
