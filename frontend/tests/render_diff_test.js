// Интеграционный тест инкрементальной отрисовки watchlist (keyed diffing).
// Прогоняет РЕАЛЬНЫЕ ui.js + api.js через node:vm с самописной DOM-эмиуляцией
// и проверяет, что строки не пересоздаются, а обновляются точечно.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
}

// ---------- Мини-DOM ----------
class Node {
  constructor(tag) {
    this.tagName = (tag || '').toUpperCase();
    this._kids = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this._classes = new Set();
    this._attrs = {};
    this.listeners = {};
    this._text = '';
    this.offsetWidth = 10; // для read-forcе рестарта анимации
    this.disabled = false; this.value = ''; this.placeholder = '';
    this.id = ''; this._liveKids = new Set(); this._textHtml = null;
  }
  getBoundingClientRect() { return { width: 100, height: 50, top: 0, left: 0, right: 100, bottom: 50 }; }
  get children() { return this._kids; }
  set children(v) { this._kids = v; }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  classList = {
    add: (...c) => c.forEach(x => this._classes.add(x)),
    remove: (...c) => c.forEach(x => this._classes.delete(x)),
    toggle: (c, force) => { const on = force === undefined ? !this._classes.has(c) : !!force; on ? this._classes.add(c) : this._classes.delete(c); return on; },
    contains: (c) => this._classes.has(c),
  };
  get textContent() {
    // как в реальном DOM: конкатенация текстов реальных потомков; если их нет —
    // плоский текст unparsed-фрагмента (или записанный textContent)
    const kids = this.children.filter(c => c.tagName !== '#TEXT-DROP');
    if (kids.length > 0) return kids.map(c => c.textContent).join('');
    if (this._text) return this._text;
    if (this._textHtml !== null) return this._textHtml.replace(/<[^>]*>/g, '');
    return '';
  }
  set textContent(v) {
    // как в реальном DOM: удаляем детей, но атрибуты (class/id/data-*) сохраняются
    for (const c of this.children) c.parentNode = null;
    this.children = []; this._text = String(v); this._invalidate();
  }
  get innerHTML() { return this._html || ''; }
  set innerHTML(v) {
    // как в реальном DOM: полная замена содержимого — старые дети «открепляются»
    for (const c of this._kids) c.parentNode = null;
    this._html = v; this._textHtml = String(v); this._kids = []; this._liveKids.clear(); this._invalidate();
    for (const m of String(v).matchAll(/<(\w+)([^>]*)>(?:(?!<\/\1>)[\s\S])*?<\/\1>/g)) {
      const child = parseFragment(m[0]);
      if (child) { child.parentNode = this; this.children.push(child); }
    }
  }
  appendChild(n) {
    // как в реальном DOM: перенос узла, уже являющегося ребёнком ЭТОГО родителя,
    // сначала извлекает его со старой позиции — дубликатов в _kids быть не может
    if (n.parentNode === this) {
      const cur = this._kids.indexOf(n);
      if (cur >= 0) this._kids.splice(cur, 1);
    } else if (n.parentNode) n.remove();
    n.parentNode = this; this._kids.push(n); this._liveKids.add(n); this._invalidate(); if (n._classes && n._classes.has('wl-context-menu')) globalThis.__lastMenuNode = n; return n;
  }
  insertBefore(n, ref) {
    if (!ref) return this.appendChild(n);
    // как в реальном DOM: перемещение внутри того же родителя — сначала
    // извлекаем узел со старой позиции (иначе keyed-diff даёт дубликаты в
    // _kids, а обход по indexOf начинает пропускать узлы)
    if (n.parentNode === this) {
      const cur = this._kids.indexOf(n);
      if (cur >= 0) this._kids.splice(cur, 1);
    } else if (n.parentNode) n.remove();
    let idx = this._kids.indexOf(ref);
    if (idx < 0) idx = this._kids.length;
    n.parentNode = this; this._kids.splice(idx, 0, n);
    this._liveKids.add(n);
    this._invalidate();
    return n;
  }
  remove() {
    if (!this.parentNode) return;
    const p = this.parentNode;
    // как в реальном DOM: удаляем из фактического массива детей, а не только
    // из «живых» (добавленных через appendChild/insertBefore)
    const i = p.children.indexOf(this);
    if (i >= 0) p.children.splice(i, 1);
    p._kids.delete?.(this);
    p._liveKids.delete(this);
    p._invalidate();
    this.parentNode = null;
  }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return this.parentNode.children[i + 1] || null;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return i > 0 ? this.parentNode.children[i - 1] : null;
  }
  setAttribute(k, v) { this._attrs[k] = String(v); if (k === 'class') this.className = v; if (k === 'id') { this.id = String(v); } if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v); }
  getAttribute(k) { return this._attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  // Эмуляция ВСПЛЫТИЯ события: обработчики идут от цели к корню.
  // Реальный DOM при клике по «⋯» вызывает сначала слушатель самой кнопки,
  // затем родителя-строки (e.target остаётся кнопкой) — тест зависит от этого.
  fire(type, ev = {}) {
    const path = [];
    for (let n = this; n; n = n.parentNode) path.push(n);
    let stopped = false;
    const evt = {
      type, target: this, bubbles: true,
      stopPropagation() { stopped = true; },
      preventDefault() {},
      ...ev,
    };
    for (const n of path) {
      if (stopped) break;
      evt.currentTarget = n;
      for (const fn of (n.listeners[type] || [])) {
        try { fn(evt); } catch (e) { console.error('HANDLER ERROR:', e.message); }
        if (stopped) break;
      }
    }
  }
  closest(sel) {
    const cls = sel.replace(/^\./, '');
    let n = this;
    while (n) { if (n._classes.has(cls)) return n; n = n.parentNode; }
    return null;
  }
  _matches(sel) {
    sel = sel.trim();
    if (sel.startsWith(':scope >')) sel = sel.slice(8).trim();
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    const m = /^([\w-]*)\.([\w-]+)$/.exec(sel);
    if (m) return (!m[1] || this.tagName === m[1].toUpperCase()) && this._classes.has(m[2]);
    if (/^\./.test(sel)) return this._classes.has(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  _walk(fn) { for (const c of this.children) { fn(c); c._walk(fn); } }
  _parsed() {
    if (!this._parsedCache) {
      this._parsedCache = [];
      const collect = (html) => {
        // упрощённый разбор: только теги верхнего уровня фрагмента (без вложенных одноимённых)
        const re = /<(\w+)((?:[^>"']|"[^"]*"|'[^']*')*?)\/>|<(\w+)((?:[^>"']|"[^"]*"|'[^']*')*?)>(?:(?!<\3[ >])[\s\S])*?<\/\3>/g;
        for (const m of html.matchAll(re)) {
          const tag = m[1] || m[3], attrs = m[2] || m[4];
          if (/^(script|style)$/i.test(tag)) continue;
          // если такой узел реально ДО СИХ ПОР ребёнок этого элемента — берём его
          // «живой» потомок с совпадающим классом (или id) — переиспользуем его
          const wantCls = (/class="([^"]*)"/.exec(attrs) || [])[1] || '';
          const wantId = (/\bid="([^"]*)"/.exec(attrs) || [])[1] || '';
          const live = [...this._liveKids].find(k => k.parentNode === this && (
            (wantId ? k.id === wantId : false) ||
            (!wantId && wantCls && k.className.split(/\s+/).filter(Boolean).join(' ') === wantCls.split(/\s+/).filter(Boolean).join(' '))
          ));
          if (live) { this._parsedCache.push(live); continue; }
          const el = new Node(tag);
          for (const a of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) el.setAttribute(a[1], a[2]);
          const openEnd = html.indexOf('>', m.index);
          if (/^span$/i.test(tag)) {
            // span у нас всегда с плоским содержимым — берём до ПЕРВОГО закрывающего тега
            const closeIdx = html.indexOf(`</${tag}>`, openEnd);
            if (closeIdx >= 0) el._textHtml = html.slice(openEnd + 1, closeIdx);
          } else {
            const closeIdx = html.lastIndexOf(`</${tag}>`);
            if (closeIdx >= 0) el._textHtml = html.slice(openEnd + 1, closeIdx);
          }
          this._parsedCache.push(el);
        }
      };
      collect(this._html || '');
      // children, добавленные через appendChild/parseFragment — тоже в индекс
      this._walk((n) => { if (!this._parsedCache.includes(n)) this._parsedCache.push(n); });
    }
    return this._parsedCache;
  }
  _invalidate() { this._parsedCache = null; for (let p = this.parentNode; p; p = p.parentNode) p._parsedCache = null; }
  // Живой id-индекс дерева: при записи textContent/innerHTML в узел, созданный
  // парсером «виртуальных» фрагментов (querySelector по id), индекс устаревает —
  // пересобираем его перед каждым поиском.
  _root() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
  _indexIds(out) { if (this.id) out[this.id] = this; for (const c of this.children) c._indexIds(out); return out; }
  querySelector(sel) {
    const idm = /^#([\w-]+)$/.exec(sel.trim());
    if (idm) {
      const idx = this._root()._indexIds({});
      const el = idx[idm[1]];
      return el && this._contains(el) ? el : null;
    }
    const r = this.querySelectorAll(sel);
    return r[0] || null;
  }
  _contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  _descendants(out) { for (const c of this.children) { out.push(c); c._descendants(out); } return out; }
  querySelectorAll(sel) {
    const sels = sel.split(',').map(x => x.trim());
    const direct = sels.some(s => s.startsWith(':scope >'));
    const out = [];
    const test = (n) => sels.some(s => n._matches(s));
    if (direct) { for (const c of this.children) if (test(c)) out.push(c); return out; }
    // обходим ВСЕ реальные потомки (включая вложенные в innerHTML-фрагменты),
    // затем дополняем «виртуальными» узлами из unparsed-HTML — так same-id
    // узлы из соседних строк не подменяются глобальным id-кэшем
    const seenN = new Set();
    for (const n of this._descendants([])) {
      if (!seenN.has(n)) { seenN.add(n); if (test(n)) out.push(n); }
    }
    for (const n of this._parsed()) if (!seenN.has(n)) { seenN.add(n); if (test(n)) out.push(n); }
    return out;
  }
}
function parseFragment(html) {
  const m = /^<(\w+)([^>]*)>/.exec(html.trim());
  if (!m) return null;
  const el = new Node(m[1]);
  el.className = (/class="([^"]*)"/.exec(m[2]) || [])[1] || '';
  for (const a of m[2].matchAll(/(?:^|\s)([\w-]+)="([^"]*)"/g)) {
    if (a[1] !== 'class') el.setAttribute(a[1], a[2]);
  }
  const inner = html.replace(/^<(\w+)[^>]*>/, '').replace(new RegExp(`</${m[1]}>$`), '');
  for (const cm of inner.matchAll(/<(svg|span|div|a|button|polyline|path|circle|rect|line|img)\b(?:(?!<\/\1>)[\s\S])*?(?:\/>|>[\s\S]*?<\/\1>)/g)) {
    const child = parseFragment(cm[0]);
    if (child) { child.parentNode = el; el.children.push(child); }
  }
  el._text = inner.replace(/<[^>]*>/g, '').trim();
  el._html = html;
  return el;
}

// ---------- Окружение ----------
const nodesById = {};
function makeEl(id, tag) { const e = new Node(tag); e.id = id; nodesById[id] = e; return e; }
const container = makeEl('ticker-list', 'div');
makeEl('wl-chart-area', 'div');
makeEl('notes-editor', 'textarea');
makeEl('notes-editor-status', 'div');
makeEl('news-panel', 'div');
makeEl('news-list', 'div');
makeEl('notes-list', 'div');
makeEl('debug-panel', 'div');
makeEl('list-selector', 'select');
makeEl('countdown', 'span');

const sandbox = {
  console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  localStorage: (() => {
    // Как в реальном браузере: ДО первой записи getItem возвращает null.
    // Тест сам «прогревает» кэш через warmCache() (setItem из api.js), поэтому
    // render() видит свежие цены и НЕ уходит в лёгкий рендер из __lastRenderData.
    const m = {}; let touched = false;
    return { getItem: (k) => (touched ? (m[k] ?? null) : null), setItem: (k, v) => { touched = true; m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
  })(),
  innerWidth: 1200, innerHeight: 800,
  sessionStorage: { getItem: () => null, setItem(){}, removeItem(){} },
  document: {
    getElementById: (id) => nodesById[id] || null,
    createElement: (tag) => new Node(tag),
    querySelectorAll: () => [],
    addEventListener() {}, body: new Node('body'),
    head: new Node('head'), createTextNode: (t) => { const n = new Node('#text'); n._text = String(t); return n; },
  },
  location: { protocol: 'http:', port: '8000' },
  fetch: async () => ({ ok: false, status: 500 }),
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
  Date, Math, JSON, Promise, encodeURIComponent, Map, Set, String, Number, Object, Array, RegExp, Infinity,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// state.js — РЕАЛЬНЫЙ и ПЕРВЫМ (как в index.html): объявляет единый
// escapeHtml и константы кэша. Заглушки ниже перезаписывают его зависимости
// (appState/setActiveSymbolInDb/...) тестовыми значениями.
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'state.js'), 'utf8'), sandbox);

// заглушки зависимостей из state.js/main.js
vm.runInContext(`
  window.appState = { activeListId: 'default', lists: { default: { name: 'Тест', tickers: [], activeSymbol: '', collapsedSections: [] } }, favorites: {}, notes: {} };
  window.currentSort = { field: null, direction: 'asc' };
  window.activePickerSymbol = null;
  window.FLAG_COLORS = { red: { hex: '#ef5350' }, blue: { hex: '#2962ff' } };
  window.AUTO_REFRESH_INTERVAL = 120000;
  window.getCurrentList = () => appState.lists[appState.activeListId];
  window.saveState = () => {};
  window.setActiveSymbolInDb = () => {};
  window.populateListSelector = () => {};
  window.setCollapsedInDb = () => {};
  window.removeTickerFromDb = () => {};
  window.saveOrderToDb = () => {};
  window.setNoteInDb = async () => true;
  window.syncAlertsWithDb = () => {};
  window.loadTickerNews = () => {};
  // Контекстное меню НЕ заглушается: тестируется реальная openWlContextMenu.
  // document.body.appendChild — no-op, поэтому перед поиском пунктов меню
  // тест «переносит» последний созданный .wl-context-menu в body через appendChild.
  window.__lastMenuNode = null;
  window.createChartCalls = [];
  window.createChart = function(sym) { createChartCalls.push(sym); document.getElementById('wl-chart-area').dataset.activeSymbol = sym; };
  // График watchlist_chart.js: render() пушит цены отрисованных строк, чтобы
  // плашка «цена» на шкале показывала то же число, что строка списка.
  window.listPricesPushed = [];
  window.wlChartApplyListPrices = function (prices) { listPricesPushed.push(prices); };
`, sandbox);

// реальные исходники
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8'), sandbox);
// В реальном приложении лёгкая перерисовка (без запроса цен) допустима только для
// действий-оформлений (флажок/пикер). Тест эмулирует АВТООБНОВЛЕНИЕ цен — оно
// всегда идёт по полному пути. Отключаем lightweight-ветку нулевым TTL кэша.
vm.runInContext('window.CACHE_DURATION = 0;', sandbox);

// Управляемый источник цен: ТЕСТ пишет сюда данные, а РЕАЛЬно переопределённый
// ниже fetchTickerData читает их. api.js остаётся настоящим: localStorage-кэш
// (CACHE_KEY) работает как в браузере — render() всегда идёт через полный путь
// с запросом цен (лёгкий рендер из __lastRenderData отключён таймером Date.now).
const priceStore = {};
sandbox.priceStore = priceStore;
vm.runInContext(`window.fetchTickerData = async function(symbol) {
  if (symbol.startsWith('SECTION:')) return null;
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch(e) {}
  if (cache[symbol] && (Date.now() - cache[symbol].timestamp) < 120000) {
    return cache[symbol].data;
  }
  const d = priceStore[symbol];
  if (d === undefined) return null; // «сбой MOEX» — нет данных и нет свежего кэша
  cache[symbol] = { data: d, timestamp: Date.now() };
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch(e) {}
  return d;
}`, sandbox);

// Прогрев кэса localStorage в формате api.js (CACHE_KEY): после этого реальный
// fetchTickerData отдаёт данные без сети — как при автообновлении в браузере.
async function warmCache(map) {
  const key = vm.runInContext('CACHE_KEY', sandbox);
  const obj = JSON.parse(sandbox.localStorage.getItem(key) || '{}');
  for (const [sym, data] of Object.entries(map)) obj[sym] = { data, timestamp: Date.now() };
  sandbox.localStorage.setItem(key, JSON.stringify(obj));
}

// Найти в дереве узел с классом cls (обход от корня id-реестра).
function findNode(root, cls) {
  let found = null;
  root._walk((n) => { if (!found && n._classes.has(cls)) found = n; });
  return found || (root._classes.has(cls) ? root : null);
}

(async () => {
  const list = sandbox.appState.lists.default;
  list.tickers = ['SECTION:Росия', 'SBER', 'GAZP', 'BINANCE:BTCUSDT'];
  priceStore['SBER'] = { price: 300, changeValue: 1.5, changeDay: 0.5 };
  priceStore['GAZP'] = { price: 120, changeValue: -0.5, changeDay: -0.4 };
  priceStore['BINANCE:BTCUSDT'] = { price: 70000, changeValue: 100, changeDay: 0.1 };

  await sandbox.render();
  assert(container.children.length === 4, 'Отрисованы 4 узла (секция + 3 тикера)');
  const sberEntry = sandbox.__rowsCache.map.get('SBER');
  const gazpEntry = sandbox.__rowsCache.map.get('GAZP');
  const secNode = sandbox.__rowsCache.map.get('SECTION:Росия');
  assert(!!sberEntry && !!gazpEntry && !!secNode, 'Кэш узлов заполнен');
  assert(sberEntry.el.querySelector('#price-SBER').textContent.includes('300'), 'Цена SBER отображена');

  // Цены отрисованных строк ушли графику (одна карта на рендер): там из них
  // строится плашка «цена» на шкале — иначе она расходилась с ценой строки
  const pushed = sandbox.listPricesPushed[sandbox.listPricesPushed.length - 1];
  assert(pushed && pushed['SBER'] && pushed['SBER'].price === 300
    && pushed['GAZP'] && pushed['GAZP'].price === 120
    && pushed['BINANCE:BTCUSDT'] && pushed['BINANCE:BTCUSDT'].price === 70000,
    'Графику отправлены цены всех отрисованных строк (как в списке)');

  // --- Автообновление БЕЗ изменения цен: те же самые DOM-узлы, без пересоздания ---
  const before = container.children.slice();
  const innerBefore = sberEntry.el.innerHTML;
  await sandbox.render();
  assert(container.children.every((c, i) => c === before[i]), 'DOM-узлы НЕ пересозданы при равных данных');
  assert(sandbox.__rowsCache.map.get('SBER').el === sberEntry.el, 'Строка SBER — тот же объект');
  assert(sberEntry.el.innerHTML === innerBefore, 'innerHTML строки не менялся');

  // --- Цена изменилась: обновился только текст, узел прежний ---
  priceStore['SBER'] = { price: 301, changeValue: 1.5, changeDay: 0.5 };
  await warmCache(priceStore);
  // Сброс in-memory кэша последнего рендера: иначе render() уйдёт по
  // лёгкому пути (canRenderWithoutPrices) со старыми ценами из __lastRenderData
  sandbox.__lastRenderData = null; sandbox.__lastRenderAt = 0;
  await sandbox.render();
  assert(sandbox.__rowsCache.map.get('SBER').el === sberEntry.el, 'Узел сохранён после изменения цены');
  assert(sberEntry.el.querySelector('#price-SBER').textContent.includes('301'), 'Новая цена записана инкрементально');
  assert(sberEntry.el.querySelector('#price-SBER')._classes.has('price-flash-up'), 'Рост цены — зелёная flash-подсветка');
  assert(!sberEntry.el.querySelector('#price-SBER')._classes.has('price-flash-down'), 'Красная подсветка при росте не ставится');

  // --- Цена снизилась: красная подсветка, зелёная снята ---
  priceStore['SBER'] = { price: 300.5, changeValue: 1.0, changeDay: 0.3 };
  await warmCache(priceStore);
  sandbox.__lastRenderData = null; sandbox.__lastRenderAt = 0;
  await sandbox.render();
  assert(sberEntry.el.querySelector('#price-SBER').textContent.includes('300,5'), 'Падение цены записано инкрементально');
  assert(sberEntry.el.querySelector('#price-SBER')._classes.has('price-flash-down'), 'Падение цены — красная flash-подсветка');
  assert(!sberEntry.el.querySelector('#price-SBER')._classes.has('price-flash-up'), 'Зелёная подсветка снята при падении');

  // --- Цена не изменилась (sig сменился от объёмов): подсветки нет ---
  priceStore['SBER'] = { price: 300.5, changeValue: 2.0, changeDay: 0.9 };
  await warmCache(priceStore);
  sandbox.__lastRenderData = null; sandbox.__lastRenderAt = 0;
  await sandbox.render();
  assert(!sberEntry.el.querySelector('#price-SBER')._classes.has('price-flash-up') &&
         !sberEntry.el.querySelector('#price-SBER')._classes.has('price-flash-down'),
         'Без изменения цены подсветка не включается');

  // --- Сбой сети: предыдущая цена остаётся на месте (без мигания ошибкой) ---
  delete priceStore['SBER'];
  const _wsb = { ...priceStore }; delete _wsb['SBER'];
  await warmCache(_wsb); // SBER «исчез из кэша» -> fetch вернёт null (сбой MOEX)
  sandbox.__lastRenderData = null; sandbox.__lastRenderAt = 0;
  await sandbox.render();
  assert(sberEntry.el.querySelector('#price-SBER').textContent.includes('300,5'), 'При временном сбое MOEX старая цена сохранена');

  // --- Удаление тикера одной корзиной: клик по .ticker-remove -> удаление сразу ---
  const removeBtn = gazpEntry.el.querySelector('.ticker-remove');
  sandbox.__lastRenderData = null; sandbox.__lastRenderAt = 0;
  removeBtn.fire('click', { clientX: 10, clientY: 10 });
  await new Promise(r => setTimeout(r, 0)); // дождаться async removeTickerFromList
  await sandbox.render();
  assert(!list.tickers.includes('GAZP'), 'Клик по корзине удаляет тикер сразу (без меню/подтверждений)');
  assert(!container.children.includes(gazpEntry.el), 'Удалённый тикер убран из DOM');
  assert(!sandbox.__rowsCache.map.has('GAZP'), 'Кэш узлов почищен (нет утечки)');

  // --- Правый клик по строке — контекстное меню с дополнительными действиями ---
  const sberEl2 = sandbox.__rowsCache.map.get('SBER').el;
  sberEl2.fire('contextmenu', { clientX: 10, clientY: 10 });
  const menuNode = findNode(sandbox.document.body, 'wl-context-menu');
  const delMenuItem = menuNode ? menuNode.querySelectorAll('button').find(b => b.textContent === 'Удалить из списка') : null;
  assert(!!menuNode && !!delMenuItem, 'Правый клик открывает меню с пунктом «Удалить из списка»');
  sandbox.closeWlContextMenu();

  // --- Смена списка: полный сброс кэша и контейнера ---
  sandbox.appState.lists.other = { name: 'Другой', tickers: ['LKOH'], activeSymbol: '', collapsedSections: [] };
  sandbox.appState.activeListId = 'other';
  priceStore['LKOH'] = { price: 6000, changeValue: 10, changeDay: 0.2 };
  await sandbox.render();
  assert(container.children.length === 1 && container.children[0].dataset.symbol === 'LKOH', 'При смене списка DOM пересобран корректно');

  // --- Свёрнутый раздел: применён display:none без полной перерисовки;
  //     состояние — класс .collapsed (стрелка-шеврон поворачивает CSS) ---
  sandbox.appState.activeListId = 'default';
  list.collapsedSections = ['SECTION:Росия'];
  await sandbox.render();
  const sberEl = sandbox.__rowsCache.map.get('SBER').el;
  assert(sberEl.style.display === 'none', 'Строки свёрнутого раздела скрыты');
  // Секция пересобрана при возврате на список — берём СВЕЖИЙ узел из кэша,
  // а не ссылку, захваченную до переключений (старый узел отсоединён от DOM).
  const secNodeNow = sandbox.__rowsCache.map.get('SECTION:Росия');
  assert(secNodeNow._classes.has('collapsed'), 'Раздел помечен классом .collapsed (SVG-шеврон поворачивает CSS)');
  assert(secNodeNow.querySelector('.section-count').textContent.trim() === '2', 'Счётчик инструментов раздела показывает 2');

  // --- График: createChart вызывается только при СМЕНЕ активного тикера ---
  const chartCallsBefore = sandbox.createChartCalls.length;
  priceStore['SBER'] = { price: 302, changeValue: 1.5, changeDay: 0.5 };
  await warmCache(priceStore);
  await sandbox.render();
  assert(sandbox.createChartCalls.length === chartCallsBefore, 'createChart НЕ вызывалась при автообновлении цен');

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
