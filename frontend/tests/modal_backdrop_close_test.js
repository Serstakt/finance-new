// Регрессионный тест «модалка закрывается кликом по пустой области вне окна».
//
// Было: dialog.modal-overlay закрывался только крестиком, «Отменой» или Esc.
// Фикс: initModalDialogs (ui.js) вешает на каждую модалку click-обработчик —
// dialog.modal-overlay сам полноэкранный и flex'ом центрирует .modal-box,
// поэтому клик по фону приходит с target === dlg (клик внутри окна — на
// ребёнка). pointerdown-чек отсекает drag: нажатие началось внутри окна
// (выделение текста), закончилось на фоне — закрывать такое нельзя.
//
// Гоняет РЕАЛЬНЫЙ frontend/js/ui.js через node:vm (мини-DOM по образцу
// alerts_tab_test.js; showModal/close в заглушке нет — проверяется фолбэк
// .active, ровно как тесты модалок проверяли его раньше).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS:', msg);
  else { console.error('FAIL:', msg); failures++; }
}

// ---------- Мини-DOM (сокращённая копия из alerts_tab_test.js) ----------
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
    this.id = ''; this._html = '';
  }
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
  appendChild(n) { n.parentNode = this; this._kids.push(n); return n; }
  setAttribute(k, v) {
    this._attrs[k] = String(v);
    if (k === 'class') this.className = v;
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k) { return this._attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  fire(type, ev = {}) {
    (this.listeners[type] || []).forEach(fn => {
      try { fn({ stopPropagation() {}, preventDefault() {}, target: this, currentTarget: this, closest: () => null, ...ev }); }
      catch (e) { console.error('HANDLER ERROR:', e.message); }
    });
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const cls = sel.replace(/^\./, '');
    const out = [];
    const walk = (n) => { for (const k of n._kids) { if (k._classes.has(cls)) out.push(k); walk(k); } };
    walk(this);
    return out;
  }
}

// ---------- Окружение ----------
// Модалка как в index.html: <dialog class="modal-overlay"><form class="modal-box">…
const dlg = new Node('dialog');
dlg.id = 'test-modal';
const box = new Node('form');
box.className = 'modal-box';
dlg.appendChild(box);

const sandbox = {
  console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: {
    getElementById: (id) => (id === 'test-modal' ? dlg : null),
    createElement: (tag) => new Node(tag),
    // initModalDialogs ищет именно dialog.modal-overlay; остальным IIFE ui.js — []
    querySelectorAll: (sel) => (sel === 'dialog.modal-overlay' ? [dlg] : []),
    addEventListener() {}, body: new Node('body'),
    head: new Node('head'), createTextNode: (t) => { const n = new Node('#text'); n._text = String(t); return n; },
  },
  location: { protocol: 'http:', port: '8000' },
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
  Date, Math, JSON, Promise, encodeURIComponent, Map, Set, String, Number, Object, Array, RegExp, Infinity,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// реальные исходники (utils.js — как в index.html: раньше state.js и ui.js)
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
vm.runInContext(`
  window.appState = { activeListId: 'default', lists: {}, favorites: {}, notes: {} };
  window.log = () => {};
`, sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8'), sandbox);

const isOpen = () => dlg.classList.contains('active');

// --- Проверка 0: initModalDialogs навесил обработчики на модалку ---
assert((dlg.listeners.click || []).length >= 1, 'initModalDialogs навесил click-обработчик на dialog.modal-overlay');
assert((dlg.listeners.pointerdown || []).length >= 1, 'initModalDialogs навесил pointerdown-обработчик (guard от drag)');

// --- Проверка 1: клик внутри окна (.modal-box) не закрывает ---
sandbox.openModal(dlg);
assert(isOpen(), 'openModal: модалка открыта (.active)');
dlg.fire('click', { target: box });
assert(isOpen(), 'Клик внутри окна (target = .modal-box) — модалка осталась открыта');

// --- Проверка 2: drag — нажали внутри, отпустили на фоне: НЕ закрывать ---
dlg.fire('pointerdown', { target: box });
dlg.fire('click', { target: dlg });
assert(isOpen(), 'Drag (pointerdown внутри окна, click на фоне) — модалка не закрылась');

// --- Проверка 3: клик по пустой области (фон) закрывает ---
dlg.fire('pointerdown', { target: dlg });
dlg.fire('click', { target: dlg });
assert(!isOpen(), 'Клик по пустой области вне окна (target = dlg) закрыл модалку');

// --- Проверка 4: после drag-кейса guard сбрасывается — обычный клик снова закрывает ---
sandbox.openModal(dlg);
dlg.fire('pointerdown', { target: box });
dlg.fire('click', { target: dlg }); // drag — не закрылась
dlg.fire('pointerdown', { target: dlg });
dlg.fire('click', { target: dlg }); // обычный клик по фону
assert(!isOpen(), 'После drag клик по фону снова закрывает (guard сброшен)');

// --- Проверка 5: Esc/«Отмена» не сломаны (cancel → финал закрытия) ---
sandbox.openModal(dlg);
dlg.fire('cancel');
assert(!isOpen(), 'cancel (Esc) по-прежнему закрывает модалку');

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
