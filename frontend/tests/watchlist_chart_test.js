// Тест графика раздела Watchlist (js/watchlist_chart.js, переехал из
// «Тест график» на место виджета TradingView): оконная загрузка (?slice=1)
// с фолбэком на хранилище, загрузка тикера, выбранного в списке
// (wlChartLoad + отложка до показа раздела) и введённого в поле шапки
// (Enter — тот же путь, что клик по строке; Escape возвращает текущий),
// сегмент ТФ (без дублирующей ТФ-подписи в шапке),
// догрузка истории при скролле влево (loadMore/applyMoreData), сохранение
// viewport при смене данных, сброс вида (двойной клик / правый клик →
// «Reset chart»: дефолтные масштаб/сдвиг + scrollToRealTime; правый клик
// по фигуре удаляет её без «Reset chart», Ctrl+Z убирает последнюю
// фигуру), индикаторы (dropdown + легенды на графике «ИМЯ(параметры)
// значения ×»: добавить, настроить периоды, убрать с легенды; в главное
// окно — стеком isStack: 9.6 при isStack=false затирает
// индикаторов панели), volume-гистограмма
// в главном окне (вкл. по умолчанию, draw с нормировкой по видимой области,
// метка на оси под курсором, ×-закрытие в строке «Объем» легенды),
// поллинг, сохранение разметки по тикеру
// в БД (watchlist_items.markup через POST /api/watchlist/markup во все
// списки, где лежит тикер; кэш appState.markups; write-through буфер
// wl_chart_markup в localStorage — legacy-снимки и тикеры вне списков),
// note бэкенда о деградации источника, диалог настроек
// вместо window.prompt (заметка на графике и периоды индикатора: Enter
// применяет, отмена/ошибки inline), тип графика (свечи/бары/линия/области
// через candle.type) и режим шкалы цены (normal/log/percentage, спрятанный
// в дропдаун шестерёнки, + пункт-переключатель «авто»: включить/выключить
// автоподгонку оси) с сохранением выбора в localStorage, точность
// инструмента по данным (дешёвые тикеры типа SHIBUSDT: шапка/легенда/метки
// max/min не схлопываются в «0.00»).
// Облик/поведение TradingView: фигуры без меток на осях (встроенные
// шаблоны пере-регистрированы без needDefaultX/YAxisFigure), догоняющий
// клик (быстрый последний клик фигуры, проглоченный окном dblclick 9.6,
// достраивает фигуру без лишнего клика «мимо»), guard сброса вида на
// dblclick сразу после достройки, точность осей под-окон по размаху
// шкалы (ось MACD «4,000.0000» → «4,000»), статус-тост с автоскрытием
// (info 6 с / warn 15 с / ошибка сама не гаснет, фаза затухания).
// Доработки P3 по аналогии с TradingView: отсчёт до закрытия бара в
// шапке/на шкале (компактный формат, тик раз в секунду), undo/redo разметки (стек
// операций создать/удалить/сдвинуть/очистить + стрелки в шапке,
// Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y), Escape снимает недостроенную фигуру
// и разоружает взведённый инструмент, контекстное меню богаче
// («Скопировать цену» по курсору, «Снимок PNG», «Удалить всю разметку»),
// русская ось времени через setCustomApi ({formatDate}: «Июнь» вместо
// «2026-06», дни числом, кроссхейр ДД.ММ.ГГГГ), поллинг Binance 5 с,
// Pointer Events у кисти/измерителя и догоняющего клика (тач-устройства),
// fmtVol с триллионами (2355.79B → 2.36T).
// Панель настроек выбранной разметки (как строка настроек фигуры в
// TradingView): плавающая строка у фигуры — три дропдауна: цвет (палитра
// из 12 + «Свой цвет…»), толщина и стиль линии (триггер показывает
// текущее значение иконкой: кружок цвета / линия толщиной / линия со
// штрихом) + корзина (удалить выделенную фигуру); меню в стиле дропдауна
// типа графика (открытие по триггеру, закрытие — выбор пункта, клик мимо,
// Escape); показ при выделении (onSelected) и достройке (onDrawEnd),
// закрытие при снятии выделения (onDeselected) и удалении (onRemoved);
// правки через overlay.setStyles переживают перезагрузку (styles в
// сериализации разметки), кастомные шаблоны (прямоугольник/стрелка/кисть)
// читают стили инстанса, Ctrl+Z возвращает фигуру вместе со стилями.
// Мини-DOM + fake klinecharts — в стиле остальных тестов проекта
// (node:vm без браузера).
// Единообразие со списком: дельта в легенде — из той же ручки /api/prices,
// что у строк watchlist (официальная дневная дельта MOEX/крипты; расчёт
// по свечам — фолбэк при сбое ручки), ru-формат «-1,17 (-0,40%)» как в
// списке; оси без белой линии границ (axisLine выключен у обеих осей);
// «Индикаторы» — дропдаун с иконкой ƒx (select и метка «Индикаторы:»
// убраны): пункты групп, включённые подсвечены, клик переключает.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
const assert = (cond, msg) => {
  if (cond) console.log('PASS:', msg);
  else { failures++; console.error('FAIL:', msg); }
};
const flush = () => new Promise(r => setTimeout(r, 10));

// ---------- Мини-DOM ----------
class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = ''; this.textContent = ''; this.value = ''; this.title = '';
    this.className = ''; this._classes = new Set(); this.style = {};
    this.children = []; this.parentNode = null; this.offsetParent = {};
    this.dataset = {}; this._listeners = {}; this._listenerList = {};
  }
  get classList() {
    const cls = this._classes;
    return {
      toggle: (c, force) => { ((force === undefined) ? !cls.has(c) : force) ? cls.add(c) : cls.delete(c); },
      add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c),
    };
  }
  set innerHTML(v) { if (!v) this.children = []; }
  get innerHTML() { return 'x'; }
  // Слушателей одного типа может быть несколько (на холсте висят и
  // обработчик кисти/измерителя, и догоняющий клик фигуры) — «_listeners»
  // оставлен как диспетчер, вызывающий всех зарегистрированных
  addEventListener(t, cb) {
    const list = (this._listenerList[t] = this._listenerList[t] || []);
    if (!list.includes(cb)) list.push(cb);
    this._listeners[t] = (...args) => {
      for (const fn of this._listenerList[t] || []) fn(...args);
    };
  }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  querySelectorAll(sel) { return sel === '.widget-fallback' ? [] : []; }
}

const els = {
  'watchlist-chart-status': new El('div'),
  'watchlist-kline': new El('div'),
  // легенды индикаторов прямо на графике (шапка без чипов)
  'tc-ind-legends': new El('div'),
  // дропдаун «Индикаторы» (иконка ƒx + подпись, меню с группами)
  'tc-ind-dropdown': new El('div'),
  'tc-ind-toggle': new El('button'),
  'tc-ind-menu': new El('div'),
  // шапка символа: поле тикера слева + имя справа, легенда OHLCV
  'tc-sym-input': new El('input'),
  'tc-sym-name': new El('span'),
  'tc-sym-price': new El('span'),
  'tc-leg-change': new El('span'),
  'tc-sym-countdown': new El('span'),
  'tc-legend': new El('div'),
  'tc-leg-o': new El('span'),
  'tc-leg-h': new El('span'),
  'tc-leg-l': new El('span'),
  'tc-leg-c': new El('span'),
  'tc-leg-v': new El('span'),
  'tc-leg-volume-row': new El('div'),
  'tc-leg-volume-close': new El('span'),
  // сброс вида: холст + контекстное меню «Reset chart» (+ новые пункты:
  // скопировать цену, снимок PNG, удалить всю разметку)
  'tc-chart-stage': new El('div'),
  'tc-ctx-menu': new El('div'),
  'tc-ctx-reset': new El('button'),
  'tc-ctx-copy': new El('button'),
  'tc-ctx-shot': new El('button'),
  'tc-ctx-clear': new El('button'),
  // undo/redo разметки (стрелки в шапке как в TradingView)
  'tc-undo': new El('button'),
  'tc-redo': new El('button'),
  // тип графика (сегмент иконок) + шкала цены (дропдаун шестерёнки)
  'tc-type-candles': new El('button'),
  'tc-type-bars': new El('button'),
  'tc-type-line': new El('button'),
  'tc-type-area': new El('button'),
  'tc-scale-dropdown': new El('div'),
  'tc-scale-toggle': new El('button'),
  'tc-scale-menu': new El('div'),
  'tc-scale-log': new El('button'),
  'tc-scale-pct': new El('button'),
  'tc-scale-auto': new El('button'),
  // диалог настроек (заметка/периоды) вместо window.prompt
  'tc-settings-modal': new El('div'),
  'tc-settings-title': new El('div'),
  'tc-settings-label': new El('div'),
  'tc-settings-input': new El('input'),
  'tc-settings-textarea': new El('textarea'),
  'tc-settings-error': new El('div'),
  'tc-settings-apply': new El('button'),
  'tc-settings-cancel': new El('button'),
  // диалог настроек индикатора (вкладки «Входные данные»/«Стиль») —
  // поля строит watchlist_chart.js по схеме индикатора
  'tc-ind-modal': new El('div'),
  'tc-ind-modal-title': new El('div'),
  'tc-ind-tab-inputs-btn': new El('button'),
  'tc-ind-tab-style-btn': new El('button'),
  'tc-ind-tab-inputs': new El('div'),
  'tc-ind-tab-style': new El('div'),
  'tc-ind-modal-error': new El('div'),
  'tc-ind-modal-apply': new El('button'),
  'tc-ind-modal-cancel': new El('button'),
  // окно «Сравнить» в шапке графика (линии других инструментов,
  // нормированные к масштабу основного графика)
  'tc-compare-btn': new El('button'),
  // переключатель «Сделки» в шапке (рядом с «Сравнить»): метки сделок
  // портфеля на графике, по умолчанию выключен (состояние — sessionStorage)
  'tc-trades-btn': new El('button'),
  // переключатель «Средняя» в шапке (рядом с «Сделки»): линия средней
  // цены позиции на графике, по умолчанию выключен (состояние —
  // sessionStorage)
  'tc-avg-price-btn': new El('button'),
  'tc-compare-modal': new El('div'),
  'tc-compare-input': new El('input'),
  'tc-compare-error': new El('div'),
  'tc-compare-list': new El('div'),
  'tc-compare-add': new El('button'),
  'tc-compare-cancel': new El('button'),
  // ⚙ настроек гистограммы объёма в строке «Объем» легенды OHLCV
  'tc-leg-volume-gear': new El('span'),
  // плавающая панель настроек выбранной разметки — дропдауны цвета/
  // толщины/стиля (триггеры + меню, палитру и опции строит
  // watchlist_chart.js) + корзина
  'tc-draw-settings': new El('div'),
  'tc-ds-color-toggle': new El('button'),
  'tc-ds-color-menu': new El('div'),
  'tc-ds-color-custom': new El('button'),
  'tc-ds-color-dot': new El('span'),
  'tc-ds-colors': new El('div'),
  'tc-ds-color-input': new El('input'),
  'tc-ds-width-toggle': new El('button'),
  'tc-ds-widths': new El('div'),
  'tc-ds-style-toggle': new El('button'),
  'tc-ds-styles': new El('div'),
  'tc-ds-trash': new El('button'),
};
for (const tf of ['60', '24', '7', '31']) els[`tc-tf-${tf}`] = new El('button');

const store = new Map();
const localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};

// ---------- Fake appState + ручка разметки БД (state.js) ----------
// График читает кэш снимков БД (appState.markups) и пишет разметку через
// window.setMarkupInDb — обе сущности живут в state.js; в песочнице —
// упрощённые двойники. Тикеры в списках хранятся с префиксом («MOEX:SBER») —
// график нормализует их срезом 'MOEX:' (normalizeTicker).
const fakeApp = {
  activeListId: 'default',
  markups: {},
  lists: { default: { name: 'Основной', tickers: ['MOEX:SBER', 'MOEX:GAZP'] } },
};
const markupDbCalls = []; // {listId, symbol, json} — все POST /api/watchlist/markup
const fakeSetMarkupInDb = async (listId, symbol, json) => {
  markupDbCalls.push({ listId, symbol, json });
  if (json) fakeApp.markups[`${listId}|${symbol}`] = json;
  else delete fakeApp.markups[`${listId}|${symbol}`];
  return true;
};

// ---------- Fake klinecharts ----------
const overlayStore = new Map(); // id -> overlay
let ovSeq = 0;
let applied = []; const updated = []; const callOrder = [];
let barSpace = 8, offsetRight = 50, moreState = null;
let loadMoreCb = null;
const removedIndicators = []; const overrides = []; const createdIndicators = {};
const createdStacks = {}; // isStack индикаторов: 9.6 при isStack=false затирает панель
const createdIndicatorOpts = {}; // полные опции создания (calcParams/styles/extendData)
const indInstances = {};
// progress-рисование (догоняющий клик): активный progress-объект 9.6
let fakeProgressInfo = null;
let progressCompleted = 0;
const fakeOverlayStore = {
  isDrawing: () => fakeDrawing,
  getProgressInstanceInfo: () => fakeProgressInfo,
  progressInstanceComplete: () => {
    if (fakeProgressInfo) { fakeProgressInfo = null; progressCompleted++; }
  },
  updateProgressInstanceInfo: (paneId, appointPaneFlag) => {
    if (fakeProgressInfo) {
      fakeProgressInfo.paneId = paneId;
      if (appointPaneFlag !== undefined) fakeProgressInfo.appointPaneFlag = appointPaneFlag;
    }
  },
};

const chart = {
  applyNewData: (d, more) => { applied = d.slice(); moreState = (more === undefined ? true : more); callOrder.push(['applyNewData', d.length]); },
  // русская ось времени: перехват setCustomApi ({formatDate}) 9.6
  setCustomApi: api => { Object.assign(customApi, api); },
  applyMoreData: (list, more) => {
    applied = list.concat(applied); moreState = (more === undefined ? true : more);
    callOrder.push(['applyMoreData', list.length]);
  },
  updateData: d => {
    const i = applied.findIndex(x => x.timestamp === d.timestamp);
    if (i >= 0) applied[i] = d; else applied.push(d);
    updated.push(d);
  },
  getDataList: () => applied,
  getBarSpace: () => barSpace,
  setBarSpace: v => { barSpace = v; callOrder.push(['setBarSpace', v]); },
  getOffsetRightDistance: () => offsetRight,
  setOffsetRightDistance: v => { offsetRight = v; callOrder.push(['setOffsetRightDistance', v]); },
  loadMore: cb => { loadMoreCb = cb; },
  createOverlay: opts => {
    const id = 'ov' + (++ovSeq);
    const o = { id, name: opts.name, extendData: opts.extendData,
      points: (opts.points || []).slice(), opts,
      // стили инстанса (панель настроек разметки): восстановление из
      // localStorage + merge partial-стилей, как OverlayImp 9.6
      styles: opts.styles ? JSON.parse(JSON.stringify(opts.styles)) : {},
      // undo/redo сдвига: живой Overlay 9.6 умеет setPoints — полный
      // набор точек переводит его в завершённый режим
      setPoints(pts) { this.points = pts.slice(); },
      // setStyles в OverlayImp 9.6 мерджит partial-стили ГЛУБОКО (по
      // вложенным ключам line/rect/…): замена одного поля не теряет
      // соседние, проставленные ранее
      setStyles(st) {
        const dst = JSON.parse(JSON.stringify(this.styles || {}));
        const merge = (a, b) => {
          for (const k of Object.keys(b)) {
            if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) {
              a[k] = merge(a[k] && typeof a[k] === 'object' && !Array.isArray(a[k]) ? a[k] : {}, b[k]);
            } else a[k] = b[k];
          }
          return a;
        };
        this.styles = merge(dst, st);
      },
    };
    overlayStore.set(id, o);
    if (!opts.points || !opts.points.length) {
      // без точек — progress-режим 9.6 (кликами ждёт остальные точки);
      // колбэки, как у реального OverlayImp, живут прямо на объекте
      Object.assign(o, {
        currentStep: 1,
        totalStep: (registeredOverlays[opts.name] || {}).totalStep || 2,
        onDrawEnd: opts.onDrawEnd,
        isDrawing() { return this.currentStep !== -1; },
        isStart() { return this.currentStep === 1; },
        forceComplete() { this.currentStep = -1; },
      });
      fakeProgressInfo = { paneId: 'candle_pane', instance: o, appointPaneFlag: false };
    }
    return id;
  },
  getOverlayById: id => {
    const o = overlayStore.get(id);
    return o && !o.removed ? o : null;
  },
  removeOverlay: id => {
    for (const o of overlayStore.values()) {
      if (o.removed || (id !== undefined && o.id !== id)) continue;
      o.removed = true;
      if (fakeProgressInfo && fakeProgressInfo.instance === o) fakeProgressInfo = null;
      o.opts.onRemoved && o.opts.onRemoved({ overlay: o });
    }
  },
  // press-drag захват кисти/измерителя: конвертация координат контейнера
  // в точки (шаг бара 8 px, сутки на бар) + доступ к DOM и перерисовка.
  // Вне загруженных свечей timestamp нет — как в живой библиотеке.
  getDom: () => ({
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 400 }),
  }),
  convertFromPixel: (coords) => coords.map(c => {
    const dataIndex = Math.round(c.x / 8);
    const inRange = dataIndex >= 0 && dataIndex < applied.length;
    return {
      dataIndex,
      timestamp: inRange ? Date.UTC(2026, 10, 18) + dataIndex * 86400000 : null,
      value: 300 - c.y,
    };
  }),
  updatePane: () => { updatePaneCalls++; },
  createIndicator: (value, isStack, pane) => {
    // 9.6 принимает и имя-строку, и объект опций ({name, calcParams,
    // styles, extendData}) — объект приходят с сохранёнными настройками
    // индикатора (см. wl_chart_indicators в localStorage)
    const name = typeof value === 'string' ? value : value.name;
    createdIndicators[name] = pane;
    createdIndicatorOpts[name] = value;
    createdStacks[name] = isStack;
    // figures/result — как у живого инстанса 9.6: легенды на графике
    // печатают значения по ключам figures из result (по бару под курсором)
    indInstances[name] = {
      name,
      calcParams: (value && typeof value === 'object'
        && Array.isArray(value.calcParams) && value.calcParams.length)
        ? value.calcParams.slice() : [14],
      figures: [{ key: 'f1', title: 'F: ' }],
      result: applied.map((_, i) => ({ f1: 10 + i })),
    };
    return 'ind_' + name;
  },
  removeIndicator: (paneId, name) => {
    removedIndicators.push([paneId, name]);
    delete indInstances[name];
  },
  getIndicatorByPaneId: (paneId, name) => indInstances[name] || null,
  overrideIndicator: (ov, paneId, cb) => {
    if (indInstances[ov.name]) indInstances[ov.name].calcParams = ov.calcParams;
    overrides.push(ov);
    if (cb) cb();
  },
  createIndicatorPaneGuard: null,
  // subscribeAction: легенда OHLCV подписывается на кроссхейр
  subscribeAction: (type, cb) => { actions[type] = cb; },
  // сброс вида: возврат к последней свече после дефолтных масштаба/сдвига
  scrollToRealTime: () => { callOrder.push(['scrollToRealTime']); },
  // тип графика/шкала: partial-стили запоминаем для проверок
  setStyles: s => { styleCalls.push(s); },
  // точность инструмента (ось цены, метки max/min свечи): 9.6 — {price, volume}
  setPrecision: p => { precisions.push(p); },
  // автоскейл: ось цены главной панели с флагом автоподгона (9.6
  // снимает его при перетаскивании шкалы, setStyles с yAxis.type
  // возвращает, кнопка «авто»-переключатель снимает через set…Flag).
  // Инстанс стабильный (в живой библиотеке ось одна на всё время жизни
  // графика) — на нём же проверяется перекрытие плотности тиков
  _candlePane: {
    getAxisComponent: () => fakeYAxis,
  },
  // перетаскивание шкалы цены: инстанс событий графика 9.6. Оригинальный
  // _findWidgetByEvent ищет виджет по координатам события: правая полоса
  // (x > 800) — ось цены, остальное — главный виджет панели (pin-патч
  // перетаскивания обязан подменять результат только при зажатой оси)
  _chartEvent: (() => {
    const pane = { getId: () => 'candle_pane' };
    const widgets = {
      main: { getName: () => 'main', getPane: () => pane },
      yAxis: { getName: () => 'yAxis', getPane: () => pane },
    };
    const ev = {
      _mouseDownWidget: null,
      _findWidgetByEvent: e => ({ pane, widget: e.x > 800 ? widgets.yAxis : widgets.main }),
    };
    ev._testWidgets = widgets;
    return ev;
  })(),
  // геометрия панелей для плашки последней цены (syncAxisPriceTag):
  // главная область и ось цены панели свечей в координатах холста
  getSize: (paneId, position) => {
    if (paneId !== 'candle_pane') return null;
    if (position === 'main') return { left: 0, top: 0, width: 800, height: 400 };
    if (position === 'yAxis') return { left: 800, top: 0, width: 100, height: 400 };
    return null;
  },
  // сброс вида/догоняющий клик: OverlayStore 9.6 (isDrawing для guard'а
  // dblclick, progress-инстанс для завершения фигуры последним кликом)
  getChartStore: () => ({ getOverlayStore: () => fakeOverlayStore }),
  // Пересчёт размеров холста (у klinecharts 9.6 нет слежения за
  // контейнером): вызывается после загрузки данных и на resize окна
  resize: () => { resizeCalls++; },
  // геометрия панелей (paneIdAtY для догоняющего клика: точка фигуры —
  // только клик в панель свечей, не в под-окно или ось времени)
  _drawPanes: [
    { _id: 'candle_pane', getId: () => 'candle_pane', _bounding: { top: 0, height: 400 } },
    { _id: 'x_axis_pane', getId: () => 'x_axis_pane', _bounding: { top: 400, height: 30 } },
  ],
};
let fakeDrawing = false;
let autoCalcTickFlag = true; // автоподгонка шкалы цены включена по умолчанию
// Стабильный инстанс оси цены главной панели (см. _candlePane выше):
// densifyPriceAxisTicks перекрывает на нём _calcTickInterval после init.
// В живой библиотеке _calcTickInterval — prototype-метод AxisImp с жёстким
// делителем 8; здесь он собственный метод-двойник, чтобы перекрытие
// own-свойством сработало и его можно было проверить
const fakeYAxis = {
  getAutoCalcTickFlag: () => autoCalcTickFlag,
  setAutoCalcTickFlag: f => { autoCalcTickFlag = f; },
  _calcTickInterval: range => [range / 8, 2],
  // плашка последней цены ставится по y последней цены (syncAxisPriceTag):
  // тождественное преобразование — цена 200 стоит на y 200
  convertToPixel: v => v,
};
const styleCalls = [];
const customApi = {}; // setCustomApi ({formatDate}) — русская ось времени
const precisions = []; // точность инструмента: setPrecision({price, volume}) 9.6
const actions = {};
let registeredIndicator = null; // спек volume-гистограммы (совместимость со старыми проверками)
const registeredIndicators = {}; // ВСЕ спеки registerIndicator (VOL_MAIN, VOL_SIDE, TC_CMP_*)
const registeredOverlays = {}; // кастомные overlay-шаблоны (стрелка/кисть/измеритель)
let updatePaneCalls = 0;
let resizeCalls = 0; // chart.resize() — пересчёт холста под контейнер
let initOptions = null; // стили init (оси: axisLine выключен и пр.)
const klinecharts = {
  init: (el, opts) => { initOptions = opts || null; return chart; },
  registerOverlay: tpl => { registeredOverlays[tpl.name] = tpl; },
  registerIndicator: ind => {
    registeredIndicators[ind.name] = ind;
    if (ind.name === 'VOL_MAIN') registeredIndicator = ind;
  },
};

// ---------- Fake fetch, таймеры, prompt ----------
let fetchQueue = []; const fetchUrls = [];
// Котировки легенды (/api/prices/…) — отдельная очередь: дельта берётся из
// той же ручки, что и строки watchlist. Пустая очередь = сбой ручки —
// легенда остаётся на расчёте по свечам (фолбэк)
let quoteQueue = [];
// Журнал сделок портфеля (/api/portfolio/transactions) — своя очередь:
// график читает его для меток сделок (tc-trade) и не должен при этом
// распотреблять свечные ответы. Кеш журнала с TTL — запрос уходит один
// раз, сброс — window.wlChartInvalidateTrades()
let journalQueue = [{ transactions: [] }];
// Средние цены позиций (/api/portfolio/avg-prices) — своя очередь по тем
// же причинам: линия средней цены (tc-avg-line), кеш с TTL, сброс —
// window.wlChartInvalidateTrades()
let avgQueue = [{ positions: [] }];
const fetchWithTimeout = async url => {
  fetchUrls.push(url);
  const s = String(url);
  const q = s.includes('/api/prices/') ? quoteQueue
    : s.includes('/api/portfolio/transactions') ? journalQueue
    : s.includes('/api/portfolio/avg-prices') ? avgQueue
    : fetchQueue;
  const item = q.shift();
  if (!item) throw new Error('no queued response');
  return { json: async () => item };
};
const timers = []; const timeouts = [];
const setInterval = (cb, ms) => { timers.push({ cb, ms }); return timers.length; };
const clearInterval = () => {};
const setTimeoutCapturing = (cb, ms) => { timeouts.push({ cb, ms, done: false }); return timeouts.length; };
const clearTimeoutCapturing = id => { if (timeouts[id - 1]) timeouts[id - 1].done = true; };

let domReadyCb = null;
const docListeners = {}; // click/keydown и др. — закрытие контекстного меню
// mousemove/mouseup/keydown/resize окна — press-drag кисти/измерителя,
// закрытие диалогов по Escape и пр. Слушателей одного типа может быть
// несколько (как в настоящем window: обработчик Escape диалога настроек +
// дисmiss новых модалок) — диспетчер вызывает всех зарегистрированных
const winListenerList = {};
const winListeners = {};
const sandbox = {
  document: {
    readyState: 'loading', hidden: false,
    getElementById: id => els[id] || null,
    createElement: tag => new El(tag),
    addEventListener: (t, cb) => { if (t === 'DOMContentLoaded') domReadyCb = cb; docListeners[t] = cb; },
  },
  window: {
    fetchWithTimeout,
    addEventListener: (t, cb) => {
      const list = (winListenerList[t] = winListenerList[t] || []);
      if (!list.includes(cb)) list.push(cb);
      winListeners[t] = (...args) => { for (const fn of winListenerList[t]) fn(...args); };
    },
    prompt: () => null,
  },
  localStorage, klinecharts,
  // Отсчёт до закрытия бара стартует на init только при открытой странице
  // watchlist (navigateTo переоткрывает его через wlChartResume/wlChartSuspend).
  // Тесты эмулируют раздел watchlist — отсчёт стартует, как в живом терминале.
  sessionStorage: {
    getItem: k => (k === 'activePage' ? 'watchlist' : null),
    setItem: () => {},
  },
  API_BASE: '',
  console, setInterval, clearInterval,
  setTimeout: setTimeoutCapturing, clearTimeout: clearTimeoutCapturing,
};
vm.createContext(sandbox);
// Двойники state.js для разметки (см. fakeApp выше): график читает
// window.appState и пишет через window.setMarkupInDb во время работы,
// а не при загрузке скрипта — добавляем в контекст после createContext.
sandbox.window.appState = fakeApp;
sandbox.window.setMarkupInDb = fakeSetMarkupInDb;
// Хелперы, на которые опирается график, — РЕАЛЬНЫЙ js/utils.js (в браузере
// подключён раньше watchlist_chart.js): авто-точность цен, срез хвостовых
// нулей, formatChangeText для легенды и каркас дропдаунов
// (makeDropdownController). Раньше здесь держали рукописные двойники ui.js.
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'utils.js'), 'utf8'), sandbox);
// Двойник хуков навигации из main.js (раньше график сам оборачивал
// window.navigateTo и тест дёргал обёртку; теперь график регистрирует
// onNavigateTo). navigateTo в песочнице — только запуск хуков: базовую
// навигацию разделов этот тест не проверяет.
sandbox.window.navigateToHooks = [];
sandbox.window.onNavigateTo = (page, handler) => { sandbox.window.navigateToHooks.push({ page, handler }); };
sandbox.window.runNavigateHooks = (page) => {
  for (const h of sandbox.window.navigateToHooks) if (h.page === page) h.handler(page);
};
sandbox.window.navigateTo = (page) => sandbox.window.runNavigateHooks(page);
const SRC = path.join(__dirname, '..', 'js', 'watchlist_chart.js');
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);

const statusOf = () => ({
  text: els['watchlist-chart-status'].textContent,
  warn: els['watchlist-chart-status']._classes.has('warn'),
  err: els['watchlist-chart-status']._classes.has('error'),
});
const liveOverlays = () => [...overlayStore.values()].filter(o => !o.removed);
// Последний запрос СВЕЧЕЙ: после загрузки графика легитимно уходит запрос
// журнала сделок (/api/portfolio/transactions — метки tc-trade), поэтому
// «последний URL» для свечных ассертов берём с фильтром
const lastCandleUrl = () => [...fetchUrls].reverse()
  .find(u => String(u).includes('/api/candles/')) || '';
const candle = (day, close, month = 11) => ({
  begin: `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} 00:00:00`,
  open: close - 5, high: close + 5, low: close - 7, close, volume: 10,
});

(async () => {
  // 0) Загрузка тикера, выбранного в списке (ui.js createChart →
  //    wlChartLoad). На DOMContentLoaded сама по себе ничего не грузится —
  //    символ приходит из watchlist, «последний тикер» больше не хранится.
  //    Дельта легенды — из ручки списка (/api/prices), как в строках
  //    watchlist: официальная дневная дельта, ru-формат.
  fetchQueue = [{
    symbol: 'MOEX:SBER', interval: 24, name: 'Сбербанк',
    candles: [candle(18, 305), candle(19, 308)],
  }];
  quoteQueue = [{ symbol: 'MOEX:SBER', price: 308, changeValue: 3.5, changeDay: 1.14 }];
  domReadyCb(); // DOMContentLoaded: слушатели навешены, загрузки без символа нет
  await flush();
  assert(applied.length === 0, 'на DOMContentLoaded без выбранного тикера график не грузится');
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  assert(els['tc-tf-7']._classes.has('active') && !els['tc-tf-24']._classes.has('active'),
    'загрузка: кнопка ТФ 1н активна (дефолт — недельный, а не дневной)');
  assert(applied.length === 2, 'загрузка: график SBER построен по символу из списка');
  assert(/slice=1/.test(lastCandleUrl()), 'начальная загрузка: оконный режим slice=1');
  assert(loadMoreCb != null, 'loadMore: callback зарегистрирован');
  assert(!store.has('test_chart_last'), 'последний тикер больше не сохраняется (символ — из списка)');
  assert(sandbox.window.wlChartIsCurrent('SBER') === true, 'wlChartIsCurrent: SBER сейчас на графике');

  // 0a0) Вид при init: применены сохранённые (здесь — дефолтные) тип
  //      графика и режим шкалы цены; линии границ осей выключены
  assert(styleCalls.length >= 2 && styleCalls[0].candle && styleCalls[0].candle.type === 'candle_solid'
    && styleCalls[1].yAxis && styleCalls[1].yAxis.type === 'normal',
    'вид при init: применены дефолтные тип (свечи) и режим шкалы (обычная)');
  assert(initOptions && initOptions.styles && initOptions.styles.xAxis
    && initOptions.styles.xAxis.axisLine && initOptions.styles.xAxis.axisLine.show === false
    && initOptions.styles.yAxis && initOptions.styles.yAxis.axisLine
    && initOptions.styles.yAxis.axisLine.show === false,
    'оси: граница axisLine выключена у обеих осей (белой линии вдоль даты/цены нет)');

  // 0a) Шапка символа (облик TradingView): тикер — в поле ввода слева
  //     (перед ТФ), дублирующие подписи (ТФ, имя) убраны; имя инструмента —
  //     в легенде на графике перед «Откр»
  assert(els['tc-sym-input'].value === 'SBER', 'шапка: тикер SBER подставлен в поле ввода');
  assert(els['tc-sym-name'].textContent === 'Сбербанк' && els['tc-sym-name'].style.display !== 'none',
    'легенда: имя инструмента из candles-ответа показано перед «Откр»');
  assert(fetchUrls.some(u => String(u).includes('/api/prices/SBER')),
    'котировка: дельта легенды запрошена из ручки списка /api/prices');
  assert(els['tc-leg-change'].textContent === '+3,5 (+1,14%)' && els['tc-leg-change']._classes.has('up'),
    'легенда: дельта из котировки списка «+3,5 (+1,14%)» зелёным (ru-формат, как в списке)');
  assert(els['tc-sym-price'].textContent === '308',
    'поле на шкале: цена последней свечи из данных графика');

  // 0a2) Легенда OHLCV по последней свече, цвет по направлению
  assert(els['tc-leg-o'].textContent === '303' && els['tc-leg-h'].textContent === '313' &&
    els['tc-leg-l'].textContent === '301' && els['tc-leg-c'].textContent === '308' &&
    els['tc-leg-v'].textContent === '10',
    'легенда: O/H/L/C/Vol последней свечи (хвостовые нули срезаны)');
  assert(els['tc-legend']._classes.has('up') && !els['tc-legend']._classes.has('down'),
    'легенда: класс направления up (close >= open)');
  assert(precisions.length === 0,
    'точность: обычные цены (2 знака) — setPrecision не зовётся, дефолт 9.6 совпадает');

  // 0a3) Кроссхейр: легенда следует за курсором, с курсора — на последнюю
  actions['onCrosshairChange']({ kLineData: applied[0] }); // курсор на свечу 18-го
  assert(els['tc-leg-c'].textContent === '305' && els['tc-leg-o'].textContent === '300',
    'легенда: под курсором — значения свечи 18-го');
  actions['onCrosshairChange']({ kLineData: applied[applied.length - 1] }); // ушли с графика
  assert(els['tc-leg-c'].textContent === '308', 'легенда: уход курсора вернул последнюю свечу');

  // 0a4) Русская ось времени (setCustomApi {formatDate}): «Июнь» вместо
  //      «2026-06», дни числом, полная дата в кроссхейре — ДД.ММ.ГГГГ
  const junLocal = new Date(2026, 5, 1, 14, 30); // локальная 1 июня — TZ-независимо
  assert(typeof customApi.formatDate === 'function',
    'ось времени: setCustomApi с formatDate применён при init');
  assert(customApi.formatDate(null, junLocal.getTime(), 'YYYY-MM') === 'Июнь',
    'ось времени: месячный тик печатается словом («Июнь», было «2026-06»)');
  assert(customApi.formatDate(null, junLocal.getTime(), 'MM-DD') === '01',
    'ось времени: дневной тик — число дня');
  assert(customApi.formatDate(null, junLocal.getTime(), 'YYYY') === '2026',
    'ось времени: годовой тик — цифры (эвристика формы первого тика)');
  assert(customApi.formatDate(null, junLocal.getTime(), 'HH:mm') === '14:30',
    'ось времени: внутридневной тик — ЧЧ:мм');
  assert(customApi.formatDate(null, junLocal.getTime(), 'YYYY-MM-DD HH:mm') === '01.06.2026 14:30',
    'кроссхейр/тултип: полная дата в формате ДД.ММ.ГГГГ ЧЧ:мм');
  assert(customApi.formatDate(null, NaN, 'YYYY-MM-DD') === '',
    'ось времени: битый timestamp — пустая строка вместо «Invalid Date»');

  // 0b) Разметка на SBER: onDrawEnd пишет снимок в буфер localStorage
  //     (write-through) и заводит отложенную запись в БД; иконка
  //     инструмента на вертикальной панели активна до конца рисования
  const toolBtn = new El('button');
  sandbox.window.tcDrawOverlay('segment', toolBtn);
  assert(toolBtn._classes.has('active'), 'панель разметки: иконка инструмента подсвечена');
  const ovS = [...overlayStore.values()].reverse().find(o => o.name === 'segment');
  ovS.points = [
    { timestamp: Date.UTC(2026, 10, 18), value: 300, dataIndex: 0 },
    { timestamp: Date.UTC(2026, 10, 19), value: 310, dataIndex: 1 },
  ];
  ovS.opts.onDrawEnd({ overlay: ovS });
  assert(!toolBtn._classes.has('active'), 'панель разметки: подсветка снята после построения фигуры');
  const saved0 = JSON.parse(store.get('wl_chart_markup'));
  assert(saved0['SBER'] && saved0['SBER'].length === 1 && saved0['SBER'][0].name === 'segment',
    'onDrawEnd сохранил разметку SBER в буфер localStorage (write-through)');

  // 0b2) Запись разметки в БД: после дебаунса 400 мс POST уходит в
  //      родительский список (symbol — как в записи списка, «MOEX:SBER»,
  //      а не срезанный тикер графика); кэш appState.markups обновлён;
  //      буфер localStorage почищен после успешной записи
  const markupTimer = timeouts.filter(t => t.ms === 400 && !t.done).pop();
  assert(markupTimer, 'разметка в БД: после правки запланирован дебаунс 400 мс');
  markupTimer.cb();
  await flush();
  assert(markupDbCalls.length === 1
    && markupDbCalls[0].listId === 'default' && markupDbCalls[0].symbol === 'MOEX:SBER'
    && JSON.parse(markupDbCalls[0].json).length === 1
    && JSON.parse(markupDbCalls[0].json)[0].name === 'segment',
    'разметка в БД: POST /api/watchlist/markup ушёл в родительский список (symbol «MOEX:SBER»)');
  assert(fakeApp.markups['default|MOEX:SBER'] === markupDbCalls[0].json,
    'разметка в БД: кэш appState.markups обновлён записанным снимком');
  assert(!JSON.parse(store.get('wl_chart_markup'))['SBER'],
    'разметка в БД: буфер localStorage почищен после успешной записи');

  // 1) Срез пуст → фолбэк на полный запрос через хранилище с note
  //    (котировка легенды не отвечает — дельта остаётся расчётом по свечам)
  fetchQueue = [
    { symbol: 'MOEX:GAZP', interval: 24, candles: [] },                       // slice: пусто
    { symbol: 'MOEX:GAZP', interval: 24,
      note: 'Источник недоступен (boom); отдаём накопленную историю',
      candles: [candle(18, 140), candle(19, 142)] },
  ];
  quoteQueue = []; // ручка списка не отвечает — фолбэк на дельту по свечам
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  const st1 = statusOf();
  assert(lastCandleUrl() === '/api/candles/GAZP?interval=7',
    'фолбэк: второй запрос без slice (полный, через хранилище)');
  assert(st1.warn && !st1.err, 'note бэкенда — warn, не error');
  assert(st1.text.includes('накопленную историю'), 'текст note попал в статус');
  assert(els['tc-sym-input'].value === 'GAZP' && els['tc-sym-name'].style.display === 'none',
    'легенда: без имени в ответе имя скрыто, тикер GAZP в поле ввода');
  assert(els['tc-leg-change'].textContent === '+2 (+1,43%)' && els['tc-leg-change']._classes.has('up'),
    'легенда: без котировки дельта по свечам «+2 (+1,43%)» (ru-формат, как в списке)');

  // 1b) Метки сделок портфеля: кнопка «Сделки» в шапке (рядом с
  //     «Сравнить») по умолчанию выключена — метки не рисуются и журнал
  //     не запрашивается. Включение кликом (состояние — sessionStorage)
  //     рисует метки из журнала: три сделки GAZP (одна — старше
  //     загруженной истории, одна — «сегодня», позже метки последней
  //     свечи) — на графике два tc-trade, в разметку (БД/буфер) метки
  //     не попадают. Инвалидация кеша журнала — из раздела Портфель
  //     (wlChartInvalidateTrades)
  journalQueue = []; // кеш журнала после шага 0a не грелся: переключатель был выключен
  sandbox.window.wlChartInvalidateTrades();
  await flush();
  journalQueue = [{ transactions: [
    { id: 1, symbol: 'GAZP', side: 'buy', quantity: 20, price: 95,
      traded_at: '2026-11-18T12:00:00' },                                   // совпадает со свечой 18-го
    { id: 2, symbol: 'MOEX:GAZP', side: 'sell', quantity: 10, price: 120,
      traded_at: '2026-01-15T00:00:00' },                                   // старше истории — метки не будет
    { id: 3, symbol: 'GAZP', side: 'sell', quantity: 1, price: 97,
      traded_at: '2026-11-20T09:27:00' },                                   // «сегодня» — на последнюю свечу
  ] }];
  fetchQueue = [{
    symbol: 'MOEX:GAZP', interval: 24, candles: [candle(18, 140), candle(19, 142)],
  }];
  quoteQueue = [];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  assert(liveOverlays().filter(o => o.name === 'tc-trade').length === 0
    && !els['tc-trades-btn']._classes.has('active'),
    'метки сделок: кнопка по умолчанию выключена — метки не рисуются, кнопка не подсвечена');
  assert(journalQueue.length === 1,
    'метки сделок: при выключенном переключателе журнал не запрашивается');
  // Включение: клик по кнопке — кнопка подсвечена, метки появились
  els['tc-trades-btn']._listeners.click();
  await flush();
  const tradeMarks = liveOverlays().filter(o => o.name === 'tc-trade');
  assert(tradeMarks.length === 2 && els['tc-trades-btn']._classes.has('active'),
    'метки сделок: включение рисует сделку в истории + «сегодняшнюю», старше истории — нет');
  const buyMark = tradeMarks.find(o => o.extendData.side === 'buy');
  assert(buyMark && tradeMarks.some(o => o.extendData.side === 'sell'),
    'метки сделок: сторона покупки/продажи в extendData (без подписей)');
  assert(buyMark.points.length === 1
    && buyMark.points[0].timestamp === new Date('2026-11-18T00:00:00').getTime()
    && buyMark.points[0].value === 95,
    'метка сделки: привязана к свече того же дня по цене сделки');
  // lock мок хранит в opts (как реальные опции overlay)
  assert(buyMark.opts && buyMark.opts.lock === true, 'метка сделки: залочена (не перетаскивается, не удаляется правым кликом)');
  // «Сегодняшняя» сделка позже метки последней свечи (та открывается
  // в начале дня) — прижимается к текущей формирующейся свече
  const todayMark = tradeMarks.find(o => o.extendData.side === 'sell');
  assert(todayMark && todayMark.points.length === 1
    && todayMark.points[0].timestamp === new Date('2026-11-19T00:00:00').getTime(),
    'метка сделки: «сегодняшняя» на последней формирующейся свече');
  // Выключение: метки сняты с холста, подсветка кнопки погасла
  els['tc-trades-btn']._listeners.click();
  assert(liveOverlays().filter(o => o.name === 'tc-trade').length === 0
    && !els['tc-trades-btn']._classes.has('active'),
    'метки сделок: выключение убирает метки и подсветку кнопки');
  // Повторное включение: журнал ещё в кеше (TTL) — метки восстанавливаются
  els['tc-trades-btn']._listeners.click();
  await flush();
  assert(liveOverlays().filter(o => o.name === 'tc-trade').length === 2,
    'метки сделок: повторное включение восстанавливает метки (журнал из кеша)');
  // Журнал опустел (сделки удалили) — метки убираются с того же графика
  journalQueue = [{ transactions: [] }];
  sandbox.window.wlChartInvalidateTrades();
  await flush();
  assert(liveOverlays().filter(o => o.name === 'tc-trade').length === 0,
    'метки сделок: инвалидация пустым журналом убирает метки с графика');

  // 1c) Линия средней цены позиции: кнопка «Средняя» в шапке (рядом с
  //     «Сделки») по умолчанию выключена — линия не рисуется и позиции
  //     не запрашиваются. Включение кликом (состояние — sessionStorage)
  //     рисует пунктир на уровне средней цены тикера из портфеля:
  //     средневзвешенную по всем портфелям считает бэкенд, график рисует
  //     ответ, сопоставляя по базовому тикеру ('GAZP' ↔ 'MOEX:GAZP').
  //     Тикер вне портфеля — линии нет. Инвалидация кеша — из раздела
  //     Портфель (wlChartInvalidateTrades), как у журнала сделок
  assert(avgQueue.length === 1,
    'линия средней: при выключенном переключателе позиции не запрашиваются');
  avgQueue = [{ positions: [
    { symbol: 'GAZP', avg_price: 120.5, quantity: 30 },
    { symbol: 'MOEX:LKOH', avg_price: 6200, quantity: 2 },
  ] }];
  els['tc-avg-price-btn']._listeners.click();
  await flush();
  let avgLines = liveOverlays().filter(o => o.name === 'tc-avg-line');
  assert(avgLines.length === 1 && els['tc-avg-price-btn']._classes.has('active'),
    'линия средней: включение рисует одну линию для тикера из портфеля');
  assert(avgLines[0].opts && avgLines[0].opts.lock === true,
    'линия средней: залочена (не перетаскивается, не удаляется правым кликом)');
  assert(avgLines[0].points.length === 1 && avgLines[0].points[0].value === 120.5,
    'линия средней: на уровне средней цены позиции (120,5)');
  assert(avgLines[0].extendData && avgLines[0].extendData.avg === 120.5,
    'линия средней: значение средней в extendData (подпись «Ср.: …»)');
  // Инвалидация с другой средней (долили позицию в другом портфеле):
  // линия переезжает на новое значение без смены тикера
  avgQueue = [{ positions: [{ symbol: 'GAZP', avg_price: 110, quantity: 40 }] }];
  sandbox.window.wlChartInvalidateTrades();
  await flush();
  avgLines = liveOverlays().filter(o => o.name === 'tc-avg-line');
  assert(avgLines.length === 1 && avgLines[0].points[0].value === 110,
    'линия средней: инвалидация из Портфеля обновляет линию на текущем тикере');
  // Тикер вне портфеля: линии нет, позиции из кеша (TTL) — новых fetch нет
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, candles: [candle(18, 305), candle(19, 308)] }];
  quoteQueue = [];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  assert(liveOverlays().filter(o => o.name === 'tc-avg-line').length === 0,
    'линия средней: тикер вне портфеля — линии нет');
  // Обратно на тикер из портфеля — линия восстанавливается из кеша
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(18, 140), candle(19, 142)] }];
  quoteQueue = [];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  avgLines = liveOverlays().filter(o => o.name === 'tc-avg-line');
  assert(avgLines.length === 1 && avgLines[0].points[0].value === 110,
    'линия средней: возврат на тикер из портфеля восстанавливает линию');
  assert(fetchUrls.filter(u => String(u).includes('/api/portfolio/avg-prices')).length === 2,
    'линия средней: кеш с TTL — запросов ровно два (включение + инвалидация), смены тикера их не добавляют');
  // Выключение: линия снята с холста, подсветка кнопки погасла
  els['tc-avg-price-btn']._listeners.click();
  assert(liveOverlays().filter(o => o.name === 'tc-avg-line').length === 0
    && !els['tc-avg-price-btn']._classes.has('active'),
    'линия средней: выключение убирает линию и подсветку кнопки');

  // 2) Поллинг: обновление последней свечи + дописывание новой
  fetchQueue = [{
    symbol: 'MOEX:GAZP', interval: 24,
    candles: [candle(19, 148), candle(20, 150)],
  }];
  const t0 = timers[timers.length - 1];
  await t0.cb(); await flush();
  assert(updated.length === 2, 'поллинг: updateData вызван 2 раза (обновление + новая)');
  assert(applied.length === 3 && applied[2].close === 150, 'поллинг: новая свеча дописана');
  assert(/from=\d{4}-\d{2}-\d{2}/.test(fetchUrls[fetchUrls.length - 1]), 'поллинг: from= дата последней свечи');
  assert(statusOf().text.includes('обновлено'), 'поллинг: статус обновлён');
  assert(els['tc-leg-change'].textContent === '+2 (+1,35%)',
    'легенда: дельта обновилась на тике поллинга (котировка перезапрошена)');

  // 2a) Отсчёт до закрытия бара: живая свеча (недельный ТФ — дефолт,
  //     свеча открылась час назад) — остаток в днях с часами «NдЧЧч»;
  //     заодно fmtVol с триллионами (оборот SHIBUSDT печатался «2355.79B»)
  const localBegin = (msAgo) => {
    const d = new Date(Date.now() - msAgo);
    const p2 = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} `
      + `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  };
  fetchQueue = [{
    symbol: 'MOEX:GAZP', interval: 24, name: 'Газпром',
    candles: [
      { begin: localBegin(25 * 3600000), open: 139, high: 141, low: 138, close: 140, volume: 1 },
      { begin: localBegin(3600000), open: 141, high: 145, low: 140, close: 143, volume: 2355790000000 },
    ],
  }];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  assert(/^\d+д\d{1,2}ч$/.test(els['tc-sym-countdown'].textContent),
    'отсчёт: живая свеча недельного ТФ — остаток «NдЧЧч» до закрытия бара');
  assert(els['tc-leg-v'].textContent === '2.36T',
    'fmtVol: триллионы форматируются — 2.36T (было «2355.79B»)');
  timers[0].cb(); // тик отсчёта раз в секунду — не падает, формат держится
  assert(/^\d+д\d{1,2}ч$/.test(els['tc-sym-countdown'].textContent),
    'отсчёт: секундный тик пересчитывает остаток');

  // 3) Разметка: у SBER сохранена в БД (0b2), у GAZP пока пусто. Смена
  //    тикера вернула снимок SBER в буфер (write-through) — запись в БД
  //    снова в отложенном полёте; дренаж отправляет её
  const saved = JSON.parse(store.get('wl_chart_markup'));
  assert(saved['SBER'] && saved['SBER'].length === 1, 'смена тикера: снимок SBER вернулся в буфер localStorage');
  const markupTimer2 = timeouts.filter(t => t.ms === 400 && !t.done).pop();
  assert(markupTimer2, 'смена тикера: для разметки SBER запланирована запись в БД');
  markupTimer2.cb();
  await flush();
  assert(markupDbCalls.length === 2 && markupDbCalls[1].symbol === 'MOEX:SBER',
    'смена тикера: разметка прежнего тикера ушла в БД');

  // 4) Пользователь настроил вид: зум и сдвиг от правого края
  barSpace = 15; offsetRight = 120;

  // 5) Смена тикера на SBER: разметка SBER восстанавливается, viewport восстановлен
  callOrder.length = 0;
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, candles: [candle(19, 315), candle(20, 318)] }];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  assert(liveOverlays().length === 1, 'смена тикера: разметка SBER восстановлена с графика');
  assert(!JSON.parse(store.get('wl_chart_markup') || '{}')['SBER']
    && !!fakeApp.markups['default|MOEX:SBER'],
    'смена тикера: разметка SBER восстановлена из БД (буфер пуст — источник appState.markups)');
  const applyIdx = callOrder.map(c => c[0]).lastIndexOf('applyNewData');
  const bsIdx = callOrder.map(c => c[0]).indexOf('setBarSpace');
  const orIdx = callOrder.map(c => c[0]).indexOf('setOffsetRightDistance');
  assert(applyIdx !== -1 && bsIdx > applyIdx && orIdx > bsIdx,
    'viewport: setBarSpace и setOffsetRightDistance после applyNewData, в нужном порядке');
  assert(barSpace === 15 && offsetRight === 120, 'viewport: зум и сдвиг восстановлены');
  assert(statusOf().text.includes('разметка восстановлена: 1'), 'статус сообщает о восстановлении разметки SBER');
  assert(els['tc-leg-change'].textContent === '+3 (+0,95%)',
    'легенда: дельта пересчитана для новых данных');
  assert(/^\d+д\d{1,2}ч$/.test(els['tc-sym-countdown'].textContent),
    'отсчёт: остывшие данные — проекция к следующей границе недели (как в TV)');

  // 5a) Статус-тост (как сообщения в TradingView): обычное сообщение само
  //     гаснет — таймер 6 с, фаза затухания, затем очистка текста
  const infoToast = timeouts[timeouts.length - 1]; // последний статус — info «разметка восстановлена»
  assert(infoToast && infoToast.ms === 6000, 'тост: обычному сообщению заведён таймер автоскрытия 6 с');
  assert(timeouts.some(t => t.ms === 15000),
    'тост: предупреждение (note бэкенда из шага 1) держится дольше — 15 с');
  infoToast.cb();
  assert(els['watchlist-chart-status']._classes.has('fade-out') && statusOf().text.length > 0,
    'тост: перед очисткой — фаза затухания, текст ещё на месте');
  const fadeClear = timeouts.filter(t => t.ms === 300).pop();
  assert(fadeClear != null, 'тост: после затухания запланирована очистка текста');
  fadeClear.cb();
  assert(statusOf().text === '' && !els['watchlist-chart-status']._classes.has('fade-out'),
    'тост: после затухания текст очищен, класс снят');

  // 6) Догрузка истории при скролле влево (loadMore)
  const oldestTs = applied[0].timestamp; // свеча за 19-е
  fetchQueue = [{
    symbol: 'MOEX:SBER', interval: 24,
    candles: [candle(18, 305), candle(19, 315)], // одна старше oldest, одна совпадает (отфильтруется)
  }];
  await loadMoreCb(oldestTs); await flush();
  assert(/from=1900-01-01&till=\d{4}-\d{2}-\d{2}&slice=1/.test(lastCandleUrl()),
    'loadMore: запрошен срез старше старшей свечи (from+till+slice)');
  assert(applied.length === 3 && applied[0].close === 305,
    'loadMore: старая свеча добавлена, дубль отфильтрован');
  assert(statusOf().text.includes('+1 свечей истории'), 'loadMore: статус сообщает о дозагрузке');
  assert(moreState === true, 'loadMore: hasMore=true, доборка осталась включённой');

  // 7) История исчерпана: пустой ответ отключает доборку
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, candles: [] }];
  await loadMoreCb(applied[0].timestamp); await flush();
  assert(applied.length === 3, 'loadMore исчерпан: график не изменился');
  assert(moreState === false, 'loadMore исчерпан: more=false — доборка отключена');

  // 8) Сбой сети: _loading разблокируется отложенным applyMoreData([], true)
  fetchQueue = []; // fetch бросит 'no queued response'
  await loadMoreCb(applied[0].timestamp); await flush();
  const unlock = timeouts.filter(t => t.ms === 3000);
  assert(unlock.length === 1, 'loadMore сбой: запланирована отложенная разблокировка (3 с)');
  unlock[0].cb();
  assert(moreState === true, 'loadMore сбой: после разблокировки доборка снова включена');

  // 9) Смена ТФ того же тикера: сегмент кнопок, без дубликатов разметки
  callOrder.length = 0;
  sandbox.window.tcSetInterval('7');
  assert(els['tc-tf-7']._classes.has('active') && !els['tc-tf-24']._classes.has('active'),
    'ТФ: активная кнопка переключилась на 1н');
  assert(/interval=7/.test(fetchUrls[fetchUrls.length - 1]), 'ТФ: перезагрузка графика с новым интервалом');
  assert(liveOverlays().length === 1, 'смена ТФ: разметка осталась на графике (без дублей)');

  // 10) Индикаторы: добавление в нужные панели, настройка периодов, удаление
  //     (легенды на графике вместо чипов: гистограмма живёт строкой «Объем»
  //     легенды OHLCV, остальные — строками «ИМЯ(параметры) значения ×»)
  assert(createdIndicators['VOL_MAIN'] && createdIndicators['VOL_MAIN'].id === 'candle_pane',
    'volume: гистограмма включена по умолчанию в главном окне');
  assert(els['tc-leg-volume-row'].style.display === '' && els['tc-leg-volume-close'].style.display === '',
    'volume: строка «Объем» в легенде OHLCV с ×-закрытием показана');
  assert(els['tc-ind-legends'].children.length === 0,
    'легенды: гистограмма не имеет своей строки на графике (только «Объем» в легенде)');
  assert(JSON.stringify(registeredIndicator.calc()) === '[]',
    'volume: без result-значений — ценовая шкала главной панели не растягивается');
  sandbox.window.tcAddIndicator('RSI');
  assert(createdIndicators['RSI'] && createdIndicators['RSI'].id === 'tc_ind_RSI',
    'индикаторы: RSI создан в собственном под-окне');
  assert(els['tc-ind-legends'].children.length === 1, 'индикаторы: легенда RSI на графике');
  sandbox.window.tcAddIndicator('MA');
  assert(createdIndicators['MA'].id === 'candle_pane', 'индикаторы: MA создан в главном окне');
  assert(els['tc-ind-legends'].children.length === 2, 'индикаторы: вторая легенда добавлена');
  // isStack=true для главного окна обязателен: в 9.6 IndicatorStore.addInstance
  // при isStack=false делает paneInstances.clear() — MA затирал бы volume
  assert(createdStacks['MA'] === true && createdStacks['VOL_MAIN'] === true,
    'индикаторы: MA и volume в главное окно стеком (isStack) — не затирают друг друга');
  assert(createdStacks['RSI'] === false,
    'индикаторы: RSI в собственном под-окне — не стек');

  // 10a0) Легенды на графике: название с параметрами, строка значений,
  //       ×-закрытие рядом с названием; значения следуют за кроссхейром
  const legendRow = (ind) => els['tc-ind-legends'].children.find(c => c.dataset.ind === ind);
  assert(legendRow('MA').children[0].textContent === 'MA(14)'
    && legendRow('RSI').children[0].textContent === 'RSI(14)',
    'легенды: название с параметрами «MA(14)»/«RSI(14)»');
  assert(legendRow('RSI').children[3].textContent === '×',
    'легенды: ×-закрытие стоит рядом с названием (после ⚙-настроек)');
  const legendVals = (ind) => legendRow(ind).children[1].textContent;
  assert(legendVals('MA') !== '' && legendVals('RSI') !== '',
    'легенды: строки значений заполнены из figures/result инстанса');
  actions['onCrosshairChange']({ kLineData: applied[applied.length - 1] });
  const lastVals10 = { ma: legendVals('MA'), rsi: legendVals('RSI') };
  actions['onCrosshairChange']({ kLineData: applied[0] });
  assert(legendVals('MA') !== lastVals10.ma && legendVals('RSI') !== lastVals10.rsi,
    'легенды: значения следуют за кроссхейром');

  // 10a) Диалог настроек индикатора (как в TradingView: клик по названию
  //      в легенде или ⚙ открывает окно с вкладками «Входные данные»
  //      (периоды) и «Стиль» (цвета/толщина); «Применить» вызывает
  //      overrideIndicator, настройки переживают перезагрузку в
  //      localStorage; ошибка валидации — inline, окно не закрывается)
  const btnTool = () => new El('button');
  const modalEl = els['tc-settings-modal'];
  const indModalEl = els['tc-ind-modal'];
  // Поля диалога: обертки .tc-ind-field в панели вкладки, input — 2-й ребёнок
  const indFieldInput = (pane, idx) => pane.children[idx].children[1];
  const indFieldLabels = (pane) => pane.children.map(w => w.children[0].textContent);
  const indFieldCount = (pane) => pane.children.length;
  legendRow('RSI').children[0]._listeners.click();
  assert(indModalEl._classes.has('active'), 'диалог: клик по названию в легенде открыл окно настроек индикатора');
  assert(els['tc-ind-modal-title'].textContent.includes('RSI'), 'диалог: имя индикатора в заголовке');
  assert(indFieldCount(els['tc-ind-tab-inputs']) === 3,
    'диалог: у RSI три поля периодов на вкладке «Входные данные»');
  assert(indFieldInput(els['tc-ind-tab-inputs'], 0).value === '14',
    'диалог: текущие периоды подставлены в поля');
  assert(indFieldCount(els['tc-ind-tab-style']) === 6,
    'диалог: вкладка «Стиль» RSI — цвет+толщина трёх линий');
  // Вкладки переключаются
  els['tc-ind-tab-style-btn']._listeners.click();
  assert(els['tc-ind-tab-style'].style.display !== 'none'
    && els['tc-ind-tab-inputs'].style.display === 'none',
    'диалог: вкладка «Стиль» переключается');
  els['tc-ind-tab-inputs-btn']._listeners.click();
  // Правка первого периода (21) и цвета первой линии — «Применить»
  indFieldInput(els['tc-ind-tab-inputs'], 0).value = '21';
  const firstColor = indFieldInput(els['tc-ind-tab-style'], 0);
  assert(/^#[0-9a-f]{6}$/i.test(firstColor.value),
    'диалог: цвет линии в поле — hex (дефолт палитры библиотеки #FF9600)');
  assert(firstColor.value === '#FF9600',
    'диалог: цвет линии 1 по умолчанию — библиотечный #FF9600');
  firstColor.value = '#112233';
  els['tc-ind-modal-apply']._listeners.click();
  assert(overrides.length === 1 && overrides[0].name === 'RSI' &&
    JSON.stringify(overrides[0].calcParams) === '[21,14,14]',
    'диалог: «Применить» применил периоды всех полей через overrideIndicator');
  assert(overrides[0].styles && overrides[0].styles.lines
    && overrides[0].styles.lines[0].color === '#112233'
    && overrides[0].styles.lines[0].size === 1,
    'диалог: «Применить» применил цвет и толщину линии 1 (частичный styles.lines[0])');
  assert(!indModalEl._classes.has('active'), 'диалог: после применения окно закрыто');
  assert(indInstances['RSI'].calcParams.length === 3 && indInstances['RSI'].calcParams[0] === 21,
    'индикаторы: параметры RSI реально обновлены в инстансе');
  // Настройки переживают перезагрузку: localStorage wl_chart_indicators
  const savedIndStore = JSON.parse(store.get('wl_chart_indicators'));
  assert(JSON.stringify(savedIndStore.settings.RSI.calcParams) === '[21,14,14]',
    'настройки: периоды RSI сохранены в localStorage');
  assert(savedIndStore.settings.RSI.styles.lines[0].color === '#112233',
    'настройки: цвет линии RSI сохранён в localStorage');
  assert(savedIndStore.enabled.includes('RSI') && savedIndStore.enabled.includes('VOL_MAIN'),
    'настройки: список включённых индикаторов сохранён');
  assert(legendRow('RSI').children[0].textContent === 'RSI(21,14,14)',
    'легенды: параметры в названии обновились после overrideIndicator');

  // Неверные периоды: inline-ошибка, окно не закрывается, override нет
  legendRow('RSI').children[0]._listeners.click();
  indFieldInput(els['tc-ind-tab-inputs'], 0).value = 'abc';
  els['tc-ind-modal-apply']._listeners.click();
  assert(indModalEl._classes.has('active') && els['tc-ind-modal-error'].style.display !== 'none'
    && els['tc-ind-modal-error'].textContent.length > 0,
    'диалог: неверные периоды — inline-ошибка, окно осталось открытым');
  assert(overrides.length === 1, 'диалог: при ошибке валидации override не вызван');
  // Отмена закрывает окно, ничего не меняя
  els['tc-ind-modal-cancel']._listeners.click();
  assert(!indModalEl._classes.has('active') && overrides.length === 1,
    'диалог: «Отмена» закрыла окно, параметры не изменились');

  // 10b) Диалог заметки на графике (инструмент «Т»): многострочное поле,
  //      «Применить» создаёт simpleAnnotation с обрезанным текстом
  const noteBtn = btnTool();
  sandbox.window.tcDrawOverlay('text', noteBtn);
  assert(noteBtn._classes.has('active') && modalEl._classes.has('active'),
    'заметка: инструмент активен, диалог открыт');
  assert(els['tc-settings-input'].style.display === 'none'
    && els['tc-settings-textarea'].style.display !== 'none',
    'заметка: текст вводится в многострочном поле');
  els['tc-settings-textarea'].value = '  Цель 320  ';
  els['tc-settings-apply']._listeners.click();
  const noteOv = liveOverlays().find(o => o.name === 'simpleAnnotation');
  assert(noteOv && noteOv.extendData === 'Цель 320',
    'заметка: текст обрезан и попал в extendData simpleAnnotation');
  assert(!modalEl._classes.has('active'), 'заметка: после применения диалог закрыт');
  chart.removeOverlay(noteOv.id);

  // Пустой текст: inline-ошибка, объект не создан; Escape отменяет
  // и снимает активный инструмент (window-обработчик, как в браузере)
  const noteBtn2 = btnTool();
  sandbox.window.tcDrawOverlay('text', noteBtn2);
  els['tc-settings-textarea'].value = '   ';
  els['tc-settings-apply']._listeners.click();
  assert(modalEl._classes.has('active')
    && !liveOverlays().find(o => o.name === 'simpleAnnotation'),
    'заметка: пустой текст — inline-ошибка, объект не создан');
  assert(els['tc-settings-error'].textContent.includes('текст'),
    'заметка: текст ошибки про пустой ввод');
  winListeners.keydown({ key: 'Escape' });
  assert(!modalEl._classes.has('active') && !noteBtn2._classes.has('active'),
    'заметка: Escape закрыл диалог и снял активный инструмент');

  // Клик по фону (мимо карточки) — тоже отмена
  sandbox.window.tcDrawOverlay('text', btnTool());
  modalEl._listeners.click({ target: modalEl });
  assert(!modalEl._classes.has('active'), 'заметка: клик по фону отменил диалог');

  legendRow('RSI').children[3]._listeners.click(); // × на легенде — убрать (после ⚙-настроек)
  assert(JSON.stringify(removedIndicators[0]) === JSON.stringify(['tc_ind_RSI', 'RSI']),
    'индикаторы: удаление передаёт (paneId, name) как требует API 9.6');
  assert(els['tc-ind-legends'].children.length === 1,
    'индикаторы: легенда удалена с графика (MA и volume остались)');

  // 10a) Volume-гистограмма: draw с нормировкой по видимой области
  //      (значение под курсором — только в легенде «Объем»)
  const volRects = [];
  const volCtx = {
    fillStyle: null,
    fillRect: (x, y, w, h) => volRects.push([x, y, w, h, volCtx.fillStyle]),
  };
  const volList = [
    { volume: 100, close: 10, open: 9 }, // свеча вверх
    { volume: 200, close: 8, open: 11 }, // свеча вниз
    { volume: 0, close: 5, open: 5 },    // нулевой объём — столбика нет
  ];
  const volDraw = ({ from, to }) => registeredIndicator.draw({
    ctx: volCtx,
    kLineDataList: volList,
    visibleRange: { from, to },
    bounding: { top: 0, width: 300, height: 100 },
    barSpace: { bar: 10, halfBar: 5, gapBar: 8, halfGapBar: 4 },
    xAxis: { convertToPixel: i => i * 10 },
  });
  volDraw({ from: 0, to: 2 });
  assert(volRects.length === 2, 'volume: нарисовано 2 столбика, нулевой объём пропущен');
  assert(JSON.stringify(volRects[0]) === JSON.stringify([-4, 90, 8, 10, 'rgba(38, 166, 154, 0.5)']),
    'volume: столбик вверх — полупрозрачный зелёный, высота 10px из 20% панели');
  assert(JSON.stringify(volRects[1]) === JSON.stringify([6, 80, 8, 20, 'rgba(239, 83, 80, 0.5)']),
    'volume: столбик вниз — полупрозрачный красный, высота по максимуму видимой области');
  volRects.length = 0;
  volDraw({ from: 0, to: 0 }); // виден один бар — нормировка по нему
  assert(JSON.stringify(volRects[0]) === JSON.stringify([-4, 80, 8, 20, 'rgba(38, 166, 154, 0.5)']),
    'volume: нормировка пересчитана по максимуму видимой области');

  // Значение под курсором показывает только строка «Объем» легенды OHLCV —
  // метки на оси цены у объёма больше нет (дублировала легенду)
  assert(els['tc-vol-axis'] === undefined,
    'volume: метки на оси цены нет — значение объёма только в легенде');

  sandbox.window.tcRemoveIndicator('VOL_MAIN');
  assert(JSON.stringify(removedIndicators[removedIndicators.length - 1]) ===
      JSON.stringify(['candle_pane', 'VOL_MAIN']),
    'volume: удаление передаёт (candle_pane, VOL_MAIN)');
  assert(els['tc-leg-volume-row'].style.display === 'none' && els['tc-leg-volume-close'].style.display === 'none',
    'volume: строка «Объем» с × скрыта, пока гистограмма выключена');
  sandbox.window.tcAddIndicator('VOL_MAIN');
  assert(createdIndicators['VOL_MAIN'] && createdIndicators['VOL_MAIN'].id === 'candle_pane' &&
    statusOf().text.includes('Гистограмма объёма включена'),
    'volume: включается обратно через dropdown в главном окне');
  assert(els['tc-leg-volume-row'].style.display === '' && els['tc-leg-volume-close'].style.display === '',
    'volume: строка «Объем» с × вернулась вместе с гистограммой');
  // × в строке «Объем» — закрытие гистограммы прямо с легенды на графике
  els['tc-leg-volume-close']._listeners.click();
  assert(JSON.stringify(removedIndicators[removedIndicators.length - 1]) ===
      JSON.stringify(['candle_pane', 'VOL_MAIN']),
    'volume: × в строке «Объем» убирает гистограмму');
  assert(els['tc-leg-volume-row'].style.display === 'none',
    'volume: строка «Объем» скрыта после закрытия с легенды');
  sandbox.window.tcAddIndicator('VOL_MAIN'); // вернуть для последующих проверок

  // 10c) Дропдаун «Индикаторы» (иконка ƒx + подпись в шапке, select убран):
  //      меню из групп «На графике цены»/«В под-окнах», включённые
  //      подсвечены, клик переключает — добавить и убрать; закрытие по
  //      Escape (клик мимо гасит тот же document-обработчик)
  const indItems = () => els['tc-ind-menu'].children.filter(c => c.dataset.ind);
  // 19 пунктов: 18 прежних + «Объем сбоку (профиль)» (VOL_SIDE) в группе
  // «На графике цены»
  assert(indItems().length === 19 && els['tc-ind-menu'].children.length === 21,
    'дропдаун индикаторов: 19 пунктов в двух группах (+2 заголовка групп)');
  assert(els['tc-ind-menu'].children[0].className === 'tc-ind-menu-title',
    'дропдаун индикаторов: группы обозначены заголовками');
  const activeInds = () => indItems().filter(i => i._classes.has('active')).map(i => i.dataset.ind).sort().join(',');
  assert(activeInds() === 'MA,VOL_MAIN',
    'дропдаун индикаторов: включённые (MA, volume) подсвечены');
  els['tc-ind-toggle']._listeners.click({ stopPropagation: () => {} });
  assert(els['tc-ind-menu']._classes.has('open'), 'дропдаун индикаторов: открыт по клику на триггер');
  const macdItem = indItems().find(i => i.dataset.ind === 'MACD');
  macdItem.closest = () => macdItem; // мини-DOM: closest нужен обработчику меню
  els['tc-ind-menu']._listeners.click({ target: macdItem });
  assert(createdIndicators['MACD'] && createdIndicators['MACD'].id === 'tc_ind_MACD',
    'дропдаун индикаторов: клик по пункту включил MACD в под-окне');
  assert(macdItem._classes.has('active'), 'дропдаун индикаторов: пункт MACD подсвечен');
  els['tc-ind-menu']._listeners.click({ target: macdItem });
  assert(JSON.stringify(removedIndicators[removedIndicators.length - 1])
      === JSON.stringify(['tc_ind_MACD', 'MACD']),
    'дропдаун индикаторов: повторный клик выключил MACD');
  assert(!macdItem._classes.has('active'), 'дропдаун индикаторов: подсветка MACD снята');
  docListeners.keydown({ key: 'Escape' });
  assert(!els['tc-ind-menu']._classes.has('open'), 'дропдаун индикаторов: Escape закрыл меню');

  // 11) Binance: период поллинга 5 с (ближе к потоку TV), UTC-метки парсятся
  fetchQueue = [{
    symbol: 'BINANCE:BTCUSDT', interval: 7, name: 'Bitcoin',
    candles: [{ begin: '2026-11-19T00:00:00Z', open: 95000, high: 96000, low: 94000, close: 95500, volume: 1 }],
  }];
  await sandbox.window.wlChartLoad('BINANCE:BTCUSDT');
  await flush();
  assert(Number.isFinite(applied[applied.length - 1].timestamp), 'Binance: UTC begin парсится в timestamp');
  assert(statusOf().text.includes('5 с'), 'Binance: статус обещает автообновление 5 с');
  assert(els['tc-sym-input'].value === 'BINANCE:BTCUSDT' && els['tc-sym-name'].textContent === 'Bitcoin',
    'шапка: тикер с префиксом BINANCE: в поле (готов к повторному вводу), имя монеты показано');
  assert(els['tc-leg-c'].textContent === '95,500', 'легенда: цена с разделением разрядов');
  assert(els['tc-leg-change'].textContent === '' && !els['tc-leg-change']._classes.has('up'),
    'шапка: дельты нет, когда предыдущей свечи нет');
  assert(precisions.length === 0,
    'точность: BTC с целыми ценами в тестовых данных — пол 2 знака, setPrecision не звался');

  // 11a) Дешёвый инструмент (BINANCE:SHIBUSDT ~0.0000154): точность
  //      определяется по данным — 2 знака давали «O 0.00 H 0.00 …»
  const sat = (day, close) => ({
    begin: `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`,
    open: close, high: close, low: close, close, volume: 1,
  });
  fetchQueue = [{
    symbol: 'BINANCE:SHIBUSDT', interval: 24,
    // 0.0000154 → 7 знаков; 0.000000154 библиотека печатает «1.54e-7» —
    // экспонента: 7 порядков + 2 разряда мантиссы = 9 знаков (максимум)
    candles: [sat(18, 0.000000154), sat(19, 0.0000154)],
  }];
  await sandbox.window.wlChartLoad('BINANCE:SHIBUSDT');
  await flush();
  assert(precisions.length === 1 && precisions[0].price === 9 && precisions[0].volume === 0,
    'точность: для SHIB setPrecision({price: 9}) вызван один раз');
  assert(els['tc-leg-o'].textContent === '0.0000154' && els['tc-leg-c'].textContent === '0.0000154',
    'точность: легенда O/C не схлопывается в нули, хвостовых нулей нет');
  assert(els['tc-leg-change'].textContent.startsWith('+0,000015246'),
    'точность: дельта с теми же знаками, что и цена');

  // 12) Ошибка загрузки неизвестного тикера — статус ошибки
  fetchQueue = [
    { symbol: 'MOEX:ZZZZ', interval: 7, error: 'Тикер не найден' }, // slice
    { symbol: 'MOEX:ZZZZ', interval: 7, error: 'Тикер не найден' }, // фолбэк
  ];
  const toastTimersBefore = timeouts.length;
  await sandbox.window.wlChartLoad('ZZZZ');
  assert(statusOf().err && statusOf().text.includes('не найден'), 'неизвестный тикер: ошибка в статусе');
  // +1 — только info «Загрузка свечей…»; сама ошибка таймер автоскрытия не заводит
  assert(timeouts.length === toastTimersBefore + 1,
    'тост: ошибка сама не гаснет — таймер автоскрытия не заведён');

  // 13) Скрытый раздел: загрузка тикера из списка откладывается до показа
  //     (navigateTo). klinecharts.init при 0×0 ломает раскладку панелей —
  //     свечи сжимаются в полосу у верхнего края и не раскладываются обратно.
  els['watchlist-kline'].offsetParent = null; // watchlist скрыт (другая страница)
  fetchQueue = [];
  const urlsBeforePending = fetchUrls.length;
  await sandbox.window.wlChartLoad('GAZP'); // createChart при скрытом разделе
  await flush();
  assert(applied.length === 2 && applied[applied.length - 1].close === 0.0000154,
    'отложка: старый график ещё на месте (SHIB из шага 11a), свечи не перезагружены');
  assert(fetchUrls.length === urlsBeforePending,
    'отложка: запрос свечей не ушёл, пока раздел скрыт');
  assert(!statusOf().text.includes('GAZP'),
    'отложка: загрузка GAZP не стартовала (статус не тронут)');

  // Показ раздела → navigateTo → wlChartSectionShown → отложенная загрузка
  els['watchlist-kline'].offsetParent = {};
  fetchQueue = [{
    symbol: 'MOEX:GAZP', interval: 24, name: 'Газпром',
    candles: [candle(19, 141), candle(20, 143)],
  }];
  sandbox.window.navigateTo('watchlist');
  await flush();
  assert(applied.length === 2 && applied[applied.length - 1].close === 143,
    'отложка: после показа раздела график GAZP загружен');
  assert(els['tc-sym-name'].textContent === 'Газпром', 'отложка: имя инструмента показано в легенде');
  assert(precisions.length === 2 && precisions[1].price === 2 && precisions[1].volume === 0,
    'точность: возврат к «дорогому» инструменту — setPrecision вернул 2 знака');

  // 14) Сброс вида (как в TradingView): «улетевшие» зум/сдвиг возвращаются
  //     к дефолтам, снятым с инстанса при init, + scrollToRealTime.
  //     Дефолты в fake-инстансе: barSpace 8, offsetRight 50 (на момент init).
  //     Пауза — выходим из guard-окна dblclick после достройки фигуры
  //     в шаге 0b (как в браузере: dblclick приходит через десятки мс)
  await new Promise(r => setTimeout(r, 360));
  barSpace = 25; offsetRight = 180; // масштаб/сдвиг «улетели»
  sandbox.window.tcResetChartView();
  assert(barSpace === 8 && offsetRight === 50, 'сброс: дефолтные масштаб (8) и сдвиг (50) возвращены');
  const names = callOrder.map(c => c[0]);
  const bsI = names.lastIndexOf('setBarSpace');
  const orI = names.lastIndexOf('setOffsetRightDistance');
  const srtI = names.lastIndexOf('scrollToRealTime');
  assert(bsI !== -1 && orI === bsI + 1 && srtI === orI + 1,
    'сброс: порядок setBarSpace → setOffsetRightDistance → scrollToRealTime');
  assert(statusOf().text.includes('сброшен') && !statusOf().err,
    'сброс: статус сообщает об успешном сбросе вида');

  // 14a) Двойной клик по холсту — тот же сброс
  barSpace = 25; offsetRight = 180;
  els['tc-chart-stage']._listeners.dblclick({ preventDefault: () => {} });
  assert(barSpace === 8 && offsetRight === 50, 'сброс: двойной клик возвращает дефолтный вид');

  // 14a2) Двойной клик во время рисования фигуры вид НЕ сбрасывает —
  //       иначе быстрый двухкликовый инструмент (линия/стрелка) сбивал
  //       бы собственное рисование
  barSpace = 25; offsetRight = 180;
  fakeDrawing = true;
  els['tc-chart-stage']._listeners.dblclick({ preventDefault: () => {} });
  assert(barSpace === 25 && offsetRight === 180,
    'сброс: во время рисования фигуры двойной клик не сбрасывает вид');
  fakeDrawing = false;
  els['tc-chart-stage']._listeners.dblclick({ preventDefault: () => {} });
  assert(barSpace === 8 && offsetRight === 50,
    'сброс: после завершения рисования двойной клик снова сбрасывает вид');

  // 14b) Правый клик — своё меню «Reset chart» вместо браузерного
  const stageEl = els['tc-chart-stage'];
  const menuEl = els['tc-ctx-menu'];
  stageEl._listeners.contextmenu({ clientX: 500, clientY: 300, preventDefault: () => {} });
  assert(menuEl._classes.has('show'), 'меню: правый клик открыл контекстное меню');
  assert(menuEl.style.left === '500px' && menuEl.style.top === '300px',
    'меню: без геометрии холста позиция ставится у курсора как есть');
  assert(docListeners.click && docListeners.keydown, 'меню: обработчики закрытия навешены на document');

  // Прижим внутрь холста: курсор у правого/нижнего края — меню не обрезается
  stageEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
  menuEl.offsetWidth = 150; menuEl.offsetHeight = 36;
  stageEl._listeners.contextmenu({ clientX: 900, clientY: 500, preventDefault: () => {} });
  assert(menuEl.style.left === '442px' && menuEl.style.top === '356px',
    'меню: позиция прижата внутрь границ холста (600×400, меню 150×36)');
  assert(menuEl._classes.has('show'), 'меню: повторный правый клик переоткрывает меню');

  // Клик по пункту — сброс вида
  els['tc-ctx-reset']._listeners.click();
  assert(barSpace === 8 && offsetRight === 50 && statusOf().text.includes('сброшен'),
    'меню: клик по «Reset chart» сбросил вид');
  docListeners.click(); // клик всплывает в document — меню закрывается
  assert(!menuEl._classes.has('show'), 'меню: клик по пункту закрыл меню');

  // Escape закрывает, чужая клавиша — нет; клик мимо (document click) тоже
  stageEl._listeners.contextmenu({ clientX: 100, clientY: 100, preventDefault: () => {} });
  assert(menuEl._classes.has('show'), 'меню: переоткрыто для проверки клавиатуры');
  docListeners.keydown({ key: 'a' });
  assert(menuEl._classes.has('show'), 'меню: чужая клавиша меню не закрывает');
  docListeners.keydown({ key: 'Escape' });
  assert(!menuEl._classes.has('show'), 'меню: Escape закрыл меню');
  stageEl._listeners.contextmenu({ clientX: 100, clientY: 100, preventDefault: () => {} });
  docListeners.click();
  assert(!menuEl._classes.has('show'), 'меню: клик вне меню закрыл его');

  // 14c) Правый клик по фигуре удаляет её силами библиотеки (колбэк
  //      onRightClick срабатывает на mousedown непосредственно перед
  //      contextmenu) — «Reset chart» в этом случае не открывается
  const delBtn = new El('button');
  sandbox.window.tcDrawOverlay('segment', delBtn);
  const ovDel = [...overlayStore.values()].reverse().find(o => o.name === 'segment');
  assert(typeof ovDel.opts.onRightClick === 'function',
    'меню: у фигур навешен колбэк onRightClick');
  assert(ovDel.opts.onRightClick({ overlay: ovDel }) === false,
    'меню: onRightClick возвращает false — библиотека удаляет фигуру штатно');
  stageEl._listeners.contextmenu({ clientX: 200, clientY: 200, preventDefault: () => {} });
  assert(!menuEl._classes.has('show'),
    'меню: правый клик по фигуре не открывает «Reset chart»');
  chart.removeOverlay(ovDel.id); // библиотека удалила фигуру этим же кликом

  // Окно подавления истекло — правый клик мимо фигур снова открывает меню
  await new Promise(r => setTimeout(r, 360));
  stageEl._listeners.contextmenu({ clientX: 200, clientY: 200, preventDefault: () => {} });
  assert(menuEl._classes.has('show'),
    'меню: правый клик мимо фигур по-прежнему открывает «Reset chart»');
  docListeners.click();

  // 14d) Ctrl+Z — убрать последнюю нарисованную фигуру (как в TradingView)
  const undoBtn = new El('button');
  sandbox.window.tcDrawOverlay('segment', undoBtn);
  const ovUndo = [...overlayStore.values()].reverse().find(o => o.name === 'segment');
  ovUndo.points = [
    { timestamp: Date.UTC(2026, 10, 19), value: 140, dataIndex: 0 },
    { timestamp: Date.UTC(2026, 10, 20), value: 145, dataIndex: 1 },
  ];
  ovUndo.opts.onDrawEnd({ overlay: ovUndo });
  const beforeUndo = liveOverlays().length;
  docListeners.keydown({ ctrlKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  assert(liveOverlays().length === beforeUndo - 1 && statusOf().text.includes('удалена'),
    'Ctrl+Z: последняя фигура удалена, статус сообщает об этом');
  // Фокус в поле ввода (диалог настроек/заметки) — сочетание не должно
  // трогать разметку
  docListeners.keydown({
    ctrlKey: true, key: 'z', code: 'KeyZ',
    target: els['tc-settings-input'], preventDefault: () => {},
  });
  assert(liveOverlays().length === beforeUndo - 1,
    'Ctrl+Z: при фокусе в поле ввода разметка не тронута');
  // Без Ctrl — тоже
  docListeners.keydown({ key: 'z', preventDefault: () => {} });
  assert(liveOverlays().length === beforeUndo - 1,
    'Ctrl+Z: без Ctrl разметка не тронута');

  // 14e) Escape как в TradingView: снимает режим рисования — недостроенная
  //      фигура удаляется (removeOverlay по id прогресс-объекта 9.6 сам
  //      сбрасывает _progressInstanceInfo), инструмент отжимается;
  //      взведённая кисть разоружается; без активного рисования — no-op
  const escBtn = btnTool();
  sandbox.window.tcDrawOverlay('segment', escBtn);
  assert(escBtn._classes.has('active') && fakeProgressInfo !== null,
    'Esc: рисование сегмента ждёт точки');
  const segsBeforeEsc = liveOverlays().filter(o => o.name === 'segment').length;
  docListeners.keydown({ key: 'Escape', preventDefault: () => {} });
  assert(liveOverlays().filter(o => o.name === 'segment').length === segsBeforeEsc - 1,
    'Esc: недостроенная фигура удалена с холста');
  assert(fakeProgressInfo === null,
    'Esc: прогресс-режим библиотеки сброшен — рисование не «застревает»');
  assert(!escBtn._classes.has('active'), 'Esc: подсветка инструмента снята');
  assert(statusOf().text.includes('отменено'), 'Esc: статус сообщает об отмене рисования');
  const brushEsc = btnTool();
  sandbox.window.tcDrawOverlay('tc-brush', brushEsc);
  assert(brushEsc._classes.has('active'), 'Esc: кисть взведена');
  docListeners.keydown({ key: 'Escape', preventDefault: () => {} });
  assert(!brushEsc._classes.has('active'), 'Esc: взведённая кисть разоружена');
  assert(!liveOverlays().find(o => o.name === 'tc-brush' && o.points.length === 2),
    'Esc: кисть без пути ничего не создала');
  const statusBeforeEscNoop = statusOf().text;
  docListeners.keydown({ key: 'Escape', preventDefault: () => {} });
  assert(statusOf().text === statusBeforeEscNoop,
    'Esc: без активного рисования и меню — ничего не происходит');

  // 15) Полный инструментарий разметки (как в TradingView): кастомные
  //     шаблоны зарегистрированы, встроенные создаются своими именами
  assert(registeredOverlays['tc-arrow'] && registeredOverlays['tc-arrow'].totalStep === 3,
    'стрелка: кастомный overlay (2 точки) зарегистрирован');
  assert(registeredOverlays['tc-brush'] && registeredOverlays['tc-brush'].totalStep === 2,
    'кисть: кастомный overlay зарегистрирован');
  assert(registeredOverlays['tc-measure'] && registeredOverlays['tc-measure'].totalStep === 3,
    'измеритель: кастомный overlay (2 точки) зарегистрирован');

  const gazpMarkup = () => (JSON.parse(store.get('wl_chart_markup') || '{}')['GAZP'] || []);
  // press-drag на Pointer Events: pointerdown ловится на холсте (capture),
  // pointermove/pointerup — на window (мышь, тач и стилус одним потоком)
  const stageMDn = (ev) => els['tc-chart-stage']._listeners.pointerdown({
    button: 0, preventDefault: () => {}, stopPropagation: () => {}, ...ev,
  });
  const stageMMove = (ev) => winListeners.pointermove(ev);
  const stageMUp = (ev) => winListeners.pointerup(ev);

  const btnH = btnTool();
  sandbox.window.tcDrawOverlay('horizontalStraightLine', btnH);
  assert(liveOverlays().some(o => o.name === 'horizontalStraightLine')
    && btnH._classes.has('active') && statusOf().text.includes('по всей ширине'),
    'горизонтальная линия: встроенный overlay создан, иконка активна, подсказка про ширину');
  chart.removeOverlay(liveOverlays().find(o => o.name === 'horizontalStraightLine').id);

  const btnV = btnTool();
  sandbox.window.tcDrawOverlay('verticalStraightLine', btnV);
  assert(liveOverlays().some(o => o.name === 'verticalStraightLine')
    && statusOf().text.includes('по всей высоте'),
    'вертикальная линия: создана, подсказка про высоту');
  chart.removeOverlay(liveOverlays().find(o => o.name === 'verticalStraightLine').id);

  const btnC = btnTool();
  sandbox.window.tcDrawOverlay('priceChannelLine', btnC);
  assert(liveOverlays().some(o => o.name === 'priceChannelLine') && statusOf().text.includes('3 раза'),
    'канал: priceChannelLine создан, подсказка про 3 точки');
  chart.removeOverlay(liveOverlays().find(o => o.name === 'priceChannelLine').id);

  const btnA = btnTool();
  sandbox.window.tcDrawOverlay('tc-arrow', btnA);
  const arrowOv = liveOverlays().find(o => o.name === 'tc-arrow');
  assert(arrowOv && statusOf().text.includes('стрелка'),
    'стрелка: кастомный overlay создан через tcDrawOverlay');
  chart.removeOverlay(arrowOv.id);

  // 16) Геометрия figures шаблонов
  const arrowFigs = registeredOverlays['tc-arrow'].createPointFigures({
    coordinates: [{ x: 100, y: 200 }, { x: 180, y: 120 }],
  });
  const arrowTip = arrowFigs.find(f => f.type === 'polygon');
  assert(arrowFigs.length === 2 && arrowFigs[0].type === 'line' && arrowTip,
    'стрелка: figures — линия + наконечник-многоугольник');
  assert(arrowTip.attrs.coordinates[0].x === 180 && arrowTip.attrs.coordinates[0].y === 120,
    'стрелка: наконечник при конечной точке');

  const brushFigs = registeredOverlays['tc-brush'].createPointFigures({
    coordinates: [{ x: 1, y: 1 }, { x: 5, y: 2 }, { x: 9, y: 4 }],
  });
  assert(brushFigs.length === 1 && brushFigs[0].type === 'line'
    && brushFigs[0].attrs.coordinates.length === 3,
    'кисть: figures — ломаная через все точки');

  const measFigs = registeredOverlays['tc-measure'].createPointFigures({
    coordinates: [{ x: 100, y: 200 }, { x: 180, y: 120 }],
    overlay: { points: [
      { timestamp: Date.UTC(2026, 10, 18), value: 100 },
      { timestamp: Date.UTC(2026, 10, 21), value: 110 },
    ] },
    barSpace: { bar: 8 }, precision: 2, thousandsSeparator: ' ',
  });
  const measRect = measFigs.find(f => f.type === 'rect');
  const measTexts = measFigs.filter(f => f.type === 'text').map(f => f.attrs.text);
  assert(measRect && measRect.attrs.x === 100 && measRect.attrs.y === 120
    && measRect.attrs.width === 80 && measRect.attrs.height === 80,
    'измеритель: прямоугольник растянут между двумя точками');
  assert(measRect && measRect.styles.borderColor === '#26a69a',
    'измеритель: рост цены — зелёная рамка');
  assert(measTexts.some(t => t.includes('+10 (+10.00%)')),
    'измеритель: дельта цены (без хвостовых нулей) и проценты в подписи');
  assert(measTexts.some(t => t.includes('10 баров') && t.includes('3д')),
    'измеритель: число баров и длительность в подписи');

  // 17) Кисть: press-drag — зажали, повели, отпустили
  const brushBtn = btnTool();
  sandbox.window.tcDrawOverlay('tc-brush', brushBtn);
  assert(brushBtn._classes.has('active') && statusOf().text.includes('Кисть'),
    'кисть: инструмент активирован с подсказкой');
  stageMDn({ clientX: 100, clientY: 200 });
  const brushOv = liveOverlays().find(o => o.name === 'tc-brush');
  assert(brushOv && brushOv.points.length === 2,
    'кисть: при нажатии создана с двумя стартовыми точками');
  stageMMove({ clientX: 110, clientY: 210 });
  assert(brushOv.points.length === 3 && updatePaneCalls > 0,
    'кисть: движение добавляет точку и перерисовывает панель');
  stageMMove({ clientX: 111, clientY: 210 });
  assert(brushOv.points.length === 3,
    'кисть: сдвиг меньше порога (2 px) точку не добавляет');
  stageMMove({ clientX: 130, clientY: 180 });
  assert(brushOv.points.length === 4,
    'кисть: следующее движение добавляет ещё точку');
  stageMUp({});
  assert(!brushBtn._classes.has('active'),
    'кисть: после отпускания иконка отжалась');
  assert(gazpMarkup().length === 1 && gazpMarkup()[0].name === 'tc-brush'
    && gazpMarkup()[0].points.length === 4,
    'кисть: путь сохранён в localStorage по тикеру GAZP');
  assert(Number.isFinite(gazpMarkup()[0].points[0].timestamp)
    && Number.isFinite(gazpMarkup()[0].points[0].value),
    'кисть: точки сериализованы как timestamp/value');

  // 18) Кисть: клик без движения — объект удаляется, хлам не сохраняется
  const brushBtn2 = btnTool();
  sandbox.window.tcDrawOverlay('tc-brush', brushBtn2);
  stageMDn({ clientX: 100, clientY: 200 });
  const degId = liveOverlays().find(o => o.name === 'tc-brush' && o.id !== brushOv.id).id;
  stageMUp({});
  assert(chart.getOverlayById(degId) === null,
    'кисть: клик без движения удалил объект');
  assert(gazpMarkup().length === 1 && gazpMarkup()[0].points.length === 4,
    'кисть: пустой клик не изменил сохранённую разметку');
  assert(statusOf().text.includes('зажмите кнопку'),
    'кисть: подсказка при пустом клике');

  // 19) Измеритель: растягивание, временный характер, удаление кликом
  const measBtn = btnTool();
  sandbox.window.tcDrawOverlay('tc-measure', measBtn);
  assert(measBtn._classes.has('active'), 'измеритель: инструмент активирован');
  stageMDn({ clientX: 100, clientY: 150 });
  const measOv = liveOverlays().find(o => o.name === 'tc-measure');
  assert(measOv, 'измеритель: при нажатии создан');
  stageMMove({ clientX: 180, clientY: 120 });
  assert(measOv.points.length === 2 && measOv.points[1].value === 300 - 120,
    'измеритель: вторая точка следует за курсором');
  stageMUp({});
  assert(!measBtn._classes.has('active') && liveOverlays().find(o => o.name === 'tc-measure'),
    'измеритель: построен, иконка отжалась, объект ещё живёт');
  // Клик по холсту — измерение исчезает и в localStorage не попадает
  stageMDn({ clientX: 100, clientY: 150 });
  assert(!liveOverlays().find(o => o.name === 'tc-measure'),
    'измеритель: следующий клик по холсту убрал его (как в TradingView)');
  assert(gazpMarkup().length === 1 && gazpMarkup()[0].name === 'tc-brush',
    'измеритель: в localStorage не сохраняется — разметка состоит только из кисти');

  // 20) Переключение инструмента снимает активную кисть/измеритель:
  //     mousedown после выбора другого инструмента кисть не рисует
  const brushBtn3 = btnTool();
  sandbox.window.tcDrawOverlay('tc-brush', brushBtn3);
  assert(brushBtn3._classes.has('active'), 'кисть: повторная активация');
  const segBtn = btnTool();
  sandbox.window.tcDrawOverlay('segment', segBtn);
  stageMDn({ clientX: 200, clientY: 200 });
  stageMMove({ clientX: 220, clientY: 220 });
  stageMUp({});
  assert(!liveOverlays().find(o => o.name === 'tc-brush' && o.id !== brushOv.id),
    'переключение: активная кисть снята, mousedown рисует обычный segment');
  chart.removeOverlay(liveOverlays().find(o => o.name === 'segment').id);

  // 21) Точки за последней свечой (правое поле графика): захват идёт по
  //     dataIndex (timestamp за границами данных библиотека не отдаёт),
  //     сериализация синтезирует время с флагом f:1, восстановление
  //     переводит время обратно в dataIndex — точка остаётся «в будущем»
  const brushBtn4 = btnTool();
  sandbox.window.tcDrawOverlay('tc-brush', brushBtn4);
  stageMDn({ clientX: 100, clientY: 200 }); // dataIndex 13 — правее 2 свечей GAZP
  // только что созданная кисть — ровно 2 точки (кисть из теста 17 уже с 4)
  const futureOv = liveOverlays().find(o => o.name === 'tc-brush'
    && o.points.length === 2 && o.points[0].dataIndex === 13);
  assert(futureOv && futureOv.points[0].timestamp === undefined
    && Number.isFinite(futureOv.points[0].vts),
  'кисть: точка за последней свечой — dataIndex + синтезированное время, без timestamp');
  stageMMove({ clientX: 130, clientY: 190 });
  assert(futureOv.points.length === 3 && futureOv.points[2].dataIndex === 16,
    'кисть: движение в правом поле добавляет точку с dataIndex 16');
  stageMUp({});
  const brushSpecs = gazpMarkup().filter(s => s.name === 'tc-brush');
  const fSpec = brushSpecs[brushSpecs.length - 1];
  const gazpLast = applied[applied.length - 1];
  assert(fSpec && fSpec.points.length === 3 && fSpec.points.every(p => p.f === 1),
    'кисть: путь целиком в правом поле сохранён с флагами f:1');
  assert(fSpec.points[0].timestamp === gazpLast.timestamp + (13 - (applied.length - 1)) * 86400000,
    'кисть: синтезированное время = последняя свеча + (dataIndex - lastIndex) * интервал ТФ');

  // Измеритель у точек без timestamp считает длительность по vts
  const measVtsFigs = registeredOverlays['tc-measure'].createPointFigures({
    coordinates: [{ x: 0, y: 200 }, { x: 80, y: 240 }],
    overlay: { points: [
      { dataIndex: 0, vts: Date.UTC(2026, 10, 18), value: 100 },
      { dataIndex: 10, vts: Date.UTC(2026, 10, 28), value: 90 },
    ] },
    barSpace: { bar: 8 }, precision: 2, thousandsSeparator: ' ',
  });
  const measVtsTexts = measVtsFigs.filter(f => f.type === 'text').map(f => f.attrs.text);
  assert(measVtsTexts.some(t => t.includes('-10')),
    'измеритель: дельта цены считается у точек без timestamp (по vts)');
  assert(measVtsTexts.some(t => t.includes('10д')),
    'измеритель: длительность считается у точек без timestamp (по vts)');

  // Восстановление: f:1 → dataIndex, точка остаётся в правом поле
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, candles: [candle(19, 315)] }];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(19, 141), candle(20, 143)] }];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  const restoredFuture = liveOverlays().find(o => o.name === 'tc-brush'
    && o.points.some(p => p.dataIndex === 16 && p.timestamp === undefined));
  assert(restoredFuture, 'кисть: f-точки восстановлены как dataIndex (16) без timestamp');
  assert(statusOf().text.includes('разметка восстановлена'),
    'статус: разметка GAZP с правопольными точками восстановлена');

  // 22) Тип графика и режим шкалы цены (как в TradingView): сегмент типов
  //     (candle.type 9.6), дропдаун шкалы (yAxis.type) с сохранением выбора
  styleCalls.length = 0;
  sandbox.window.tcSetChartType('line');
  const lineStyles = styleCalls[styleCalls.length - 1].candle;
  assert(lineStyles.type === 'area' &&
    lineStyles.area.backgroundColor.every(g => g.color === 'rgba(41, 98, 255, 0)'),
    'тип «Линия»: area-тип по close с полностью прозрачной заливкой');
  assert(lineStyles.priceMark.high.show === false && lineStyles.priceMark.low.show === false,
    'тип «Линия»: метки max/min свечи скрыты (как в TradingView)');
  assert(els['tc-type-line']._classes.has('active') && !els['tc-type-candles']._classes.has('active'),
    'тип «Линия»: кнопка сегмента активна, свечи отжаты');
  assert(JSON.parse(store.get('wl_chart_view')).type === 'line',
    'тип графика сохранён в localStorage');

  sandbox.window.tcSetChartType('bars');
  assert(styleCalls[styleCalls.length - 1].candle.type === 'ohlc', 'тип «Бары»: candle.type=ohlc');
  sandbox.window.tcSetChartType('area');
  const areaStyles22 = styleCalls[styleCalls.length - 1].candle;
  assert(areaStyles22.type === 'area' &&
    areaStyles22.area.backgroundColor[1].color === 'rgba(41, 98, 255, 0.22)',
    'тип «Области»: заливка TV-синим видна');
  sandbox.window.tcSetChartType('candles');
  const candleStyles22 = styleCalls[styleCalls.length - 1].candle;
  assert(candleStyles22.type === 'candle_solid' && candleStyles22.priceMark.high.show === true,
    'тип «Свечи»: candle_solid, метки max/min возвращены');
  assert(JSON.parse(store.get('wl_chart_view')).type === 'candles',
    'тип графика сохранён в localStorage');

  // Шкала цены: log и % взаимоисключающие режимы (yAxis.type 9.6, как в TV)
  sandbox.window.tcSetScaleMode('log');
  assert(styleCalls[styleCalls.length - 1].yAxis.type === 'log', 'шкала: log через yAxis.type');
  assert(els['tc-scale-log']._classes.has('active') && !els['tc-scale-pct']._classes.has('active'),
    'шкала: активен только log');
  sandbox.window.tcSetScaleMode('percentage');
  assert(styleCalls[styleCalls.length - 1].yAxis.type === 'percentage', 'шкала: проценты');
  assert(els['tc-scale-pct']._classes.has('active') && !els['tc-scale-log']._classes.has('active'),
    'шкала: переключение на % сняло активность log');
  assert(JSON.parse(store.get('wl_chart_view')).scale === 'percentage',
    'режим шкалы сохранён в localStorage');

  // Автомасштаб: перетаскивание шкалы цены сняло автоподгонку (ручной
  // масштаб, как в TV) — отпускание кнопки гасит «авто»; кнопка «авто» —
  // переключатель: возвращает автоподгонку и, что важнее, выключает её
  // (тем же флагом, что и перетаскивание оси — шкала фиксируется)
  autoCalcTickFlag = false;
  winListeners.pointerup();
  assert(!els['tc-scale-auto']._classes.has('active'),
    'автоскейл: перетаскивание шкалы сняло автоподгонку, кнопка «авто» отжалась');
  styleCalls.length = 0;
  sandbox.window.tcAutoSizeScale(); // выключена → включить
  assert(styleCalls.length === 1 && styleCalls[0].yAxis.type === 'percentage',
    'автоскейл: «авто» возвращает автоподгонку setStyles с текущим режимом шкалы');
  autoCalcTickFlag = true; // setStyles в 9.6 сам возвращает флаг оси
  sandbox.window.tcAutoSizeScale(); // включена → выключить
  assert(autoCalcTickFlag === false && !els['tc-scale-auto']._classes.has('active')
    && statusOf().text.includes('выключен'),
    'автоскейл: повторный клик по «авто» выключает автоподгонку (шкала зафиксирована)');
  sandbox.window.tcAutoSizeScale(); // выключена → снова включить
  assert(styleCalls[styleCalls.length - 1].yAxis.type === 'percentage'
    && statusOf().text.includes('включён'),
    'автоскейл: зафиксированную шкалу можно вернуть под автоподгонку');
  autoCalcTickFlag = true; // setStyles в 9.6 сам возвращает флаг оси
  winListeners.pointerup(); // отпускание кнопки актуализирует состояние «авто»
  assert(els['tc-scale-auto']._classes.has('active'),
    'автоскейл: после возврата автоподгонки кнопка снова активна');

  // Дропдаун шкалы: шестерёнка открывает меню (пункты auto/log/% больше не
  // стоят столбиком на оси цены), клик мимо и Escape закрывают
  els['tc-scale-toggle']._listeners.click({ stopPropagation: () => {} });
  assert(els['tc-scale-menu']._classes.has('open'), 'шкала: шестерёнка открыла меню настроек');
  docListeners.click(); // клик мимо (target без closest — вне дропдауна)
  assert(!els['tc-scale-menu']._classes.has('open'), 'шкала: клик мимо закрыл меню');
  els['tc-scale-toggle']._listeners.click({ stopPropagation: () => {} });
  assert(els['tc-scale-menu']._classes.has('open'), 'шкала: меню снова открыто');
  docListeners.keydown({ key: 'Escape' });
  assert(!els['tc-scale-menu']._classes.has('open'), 'шкала: Escape закрыл меню');

  // 22a) Выбор переживает «перезагрузку»: повторный DOMContentLoaded
  //      подтягивает тип/шкалу из localStorage и синхронизирует кнопки
  sandbox.window.tcSetChartType('area');
  sandbox.window.tcSetScaleMode('log');
  els['tc-type-area']._classes.delete('active');
  els['tc-scale-log']._classes.delete('active');
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(20, 143)] }];
  domReadyCb(); // повторная инициализация страницы
  await flush();
  assert(els['tc-type-area']._classes.has('active') && els['tc-scale-log']._classes.has('active')
    && els['tc-scale-auto']._classes.has('active'),
    'вид: после «перезагрузки» восстановлены область + log из localStorage');

  // 23) Фигуры без меток на осях (как в TradingView): встроенные шаблоны
  //     пере-регистрированы — осевые метки выключены, ручки точек остались;
  //     геометрия фигур совпадает с библиотечной
  for (const name of ['segment', 'horizontalStraightLine', 'verticalStraightLine',
    'horizontalRayLine', 'priceChannelLine', 'fibonacciLine']) {
    const tpl = registeredOverlays[name];
    assert(tpl && tpl.needDefaultPointFigure === true
      && tpl.needDefaultXAxisFigure === false && tpl.needDefaultYAxisFigure === false,
      `оси: ${name} без осевых меток (синие теги при выделении), с ручками точек`);
  }
  const segFigs23 = registeredOverlays['segment'].createPointFigures({
    coordinates: [{ x: 10, y: 20 }, { x: 60, y: 80 }],
  });
  assert(segFigs23.length === 1 && segFigs23[0].type === 'line',
    'оси: segment — линия между двумя точками');
  const rayFigs23 = registeredOverlays['horizontalRayLine'].createPointFigures({
    coordinates: [{ x: 100, y: 50 }, { x: 200, y: 50 }],
    bounding: { width: 300, height: 100 },
  });
  assert(rayFigs23[0].attrs.coordinates[1].x === 300,
    'оси: горизонтальный луч тянется к правому краю');
  const pclFigs23 = registeredOverlays['priceChannelLine'].createPointFigures({
    coordinates: [{ x: 0, y: 100 }, { x: 100, y: 0 }, { x: 0, y: 60 }],
    bounding: { width: 200, height: 200 },
  });
  assert(pclFigs23.length === 1 && pclFigs23[0].attrs.length === 3,
    'оси: канал — граница, параллель и продолжение по третьей точке');
  const fibFigs23 = registeredOverlays['fibonacciLine'].createPointFigures({
    coordinates: [{ x: 100, y: 50 }, { x: 300, y: 100 }],
    overlay: { points: [{ timestamp: 1, value: 100 }, { timestamp: 2, value: 50 }] },
    bounding: { width: 400, height: 200 },
    precision: { price: 2 }, thousandsSeparator: ' ',
  });
  assert(fibFigs23.length === 2 && fibFigs23[0].type === 'line' && fibFigs23[1].type === 'text'
    && fibFigs23[0].attrs.length === 7 && fibFigs23[1].attrs.length === 7,
    'оси: уровни Фибоначчи — 7 линий с подписями');
  assert(fibFigs23[1].attrs[0].text.includes('100 (100.0%)'),
    'оси: подпись уровня Фибоначчи 100% с ценой (хвостовые нули срезаны)');

  // 24) Догоняющий клик: быстрый последний клик фигуры (9.6 глотает его в
  //     окне dblclick — ни click, ни dblclick) достраивает фигуру без
  //     лишнего клика «мимо»: точка ставится тем же кликом, объект
  //     переводится в готовые, инструмент отжимается, разметка сохраняется
  //     (две свечи: точка клика уйдёт в правое поле, как в живом графике)
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(19, 141), candle(20, 143)] }];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  const btnQ = btnTool();
  sandbox.window.tcDrawOverlay('segment', btnQ);
  const ovQ = liveOverlays().find(o => o.name === 'segment' && o.currentStep !== undefined);
  assert(ovQ && btnQ._classes.has('active'), 'догоняющий клик: инструмент активен, рисование ждёт точек');
  // клик 1 библиотека приняла: первая точка встала, шаг продвинулся
  ovQ.points.push({ timestamp: Date.UTC(2026, 10, 19), value: 140, dataIndex: 1 });
  ovQ.currentStep = 2;
  // клик 2 — проглочен (окно dblclick): нажатие и отпускание в одном месте
  // (клик), дальше 6 px от нажатия он бы считался перетаскиванием холста
  els['tc-chart-stage']._listeners.pointerdown({ button: 0, clientX: 420, clientY: 160, preventDefault: () => {}, stopPropagation: () => {} });
  els['tc-chart-stage']._listeners.pointerup({ button: 0, clientX: 421, clientY: 161 });
  const swallowedTimer = timeouts.filter(t => t.ms === 60).pop();
  assert(swallowedTimer, 'догоняющий клик: проверка проглоченного клика запланирована');
  swallowedTimer.cb();
  assert(ovQ.points.length === 2, 'догоняющий клик: вторая точка поставлена тем же кликом');
  assert(ovQ.currentStep === -1, 'догоняющий клик: рисование завершено');
  assert(progressCompleted === 1 && fakeProgressInfo === null,
    'догоняющий клик: объект переведён из progress-режима в готовые');
  assert(!btnQ._classes.has('active'), 'догоняющий клик: инструмент отжался без клика «мимо»');
  const gazpSegs24 = gazpMarkup().filter(s => s.name === 'segment');
  assert(gazpSegs24.length === 1 && gazpSegs24[0].points.length === 2,
    'догоняющий клик: разметка сохранена сразу после последнего клика');
  // 26) Двойной клик сразу после достроенной фигуры — часть рисования,
  //     вид не сбрасывает (вне guard-окна сбрасывает — см. 14a)
  barSpace = 25; offsetRight = 180;
  els['tc-chart-stage']._listeners.dblclick({ preventDefault: () => {} });
  assert(barSpace === 25 && offsetRight === 180,
    'сброс: dblclick сразу после достроенной фигуры вид не сбрасывает');
  chart.removeOverlay(ovQ.id);

  // 25) Догоняющий клик — негативные сценарии
  const progressCompleted25 = progressCompleted;
  // a) клик дошёл до библиотеки (точка уже встала) — дубля не будет
  const btnR25 = btnTool();
  sandbox.window.tcDrawOverlay('segment', btnR25);
  const ovR25 = liveOverlays().find(o => o.name === 'segment' && o.currentStep !== undefined && o !== ovQ);
  els['tc-chart-stage']._listeners.pointerdown({ button: 0, clientX: 100, clientY: 100, preventDefault: () => {}, stopPropagation: () => {} });
  els['tc-chart-stage']._listeners.pointerup({ button: 0, clientX: 101, clientY: 101 });
  ovR25.points.push({ timestamp: Date.UTC(2026, 10, 19), value: 140, dataIndex: 1 });
  ovR25.currentStep = 2;
  timeouts.filter(t => t.ms === 60).pop().cb();
  assert(ovR25.points.length === 1 && progressCompleted === progressCompleted25,
    'догоняющий клик: обработанный библиотекой клик не дублируется');
  chart.removeOverlay(ovR25.id);
  // b) перетаскивание холста (drag дальше 6 px) кликом не считается
  const btnS25 = btnTool();
  sandbox.window.tcDrawOverlay('segment', btnS25);
  const ovS25 = liveOverlays().find(o => o.name === 'segment' && o.currentStep !== undefined && o !== ovQ);
  ovS25.points.push({ timestamp: Date.UTC(2026, 10, 19), value: 140, dataIndex: 1 });
  ovS25.currentStep = 2;
  const timeoutsBefore25 = timeouts.length;
  els['tc-chart-stage']._listeners.pointerdown({ button: 0, clientX: 100, clientY: 100, preventDefault: () => {}, stopPropagation: () => {} });
  els['tc-chart-stage']._listeners.pointerup({ button: 0, clientX: 260, clientY: 100 });
  assert(timeouts.length === timeoutsBefore25,
    'догоняющий клик: перетаскивание холста точку не ставит');
  chart.removeOverlay(ovS25.id);
  // c) клик вне панели свечей (ось времени/под-окно) точкой фигуры не будет:
  //    шаг не продвинулся (клик проглочен), но панель чужая — не кормим
  const btnT25 = btnTool();
  sandbox.window.tcDrawOverlay('segment', btnT25);
  const ovT25 = liveOverlays().find(o => o.name === 'segment' && o.currentStep !== undefined && ![ovQ, ovR25, ovS25].includes(o));
  ovT25.points.push({ timestamp: Date.UTC(2026, 10, 19), value: 140, dataIndex: 1 });
  ovT25.currentStep = 2;
  els['tc-chart-stage']._listeners.pointerdown({ button: 0, clientX: 300, clientY: 415, preventDefault: () => {}, stopPropagation: () => {} });
  els['tc-chart-stage']._listeners.pointerup({ button: 0, clientX: 301, clientY: 415 });
  timeouts.filter(t => t.ms === 60).pop().cb();
  assert(ovT25.points.length === 1 && ovT25.currentStep === 2 && progressCompleted === progressCompleted25,
    'догоняющий клик: клик вне панели свечей фигуру не достраивает');
  chart.removeOverlay(ovT25.id);

  // 27) Точность осей под-окон: размах шкалы MACD ~8000 → целые подписи
  //     (библиотечная точность 4 печатала «4,000.0000», читавшееся как
  //     «±4,000,000»); настройка — после первого кадра с экстремумом оси
  chart._drawPanes.push({
    _id: 'tc_ind_MACD', getId: () => 'tc_ind_MACD',
    _axis: { getExtremum: () => ({ min: -4000, max: 4000 }) },
  });
  sandbox.window.tcAddIndicator('MACD');
  assert(createdIndicators['MACD'] && createdIndicators['MACD'].id === 'tc_ind_MACD',
    'MACD: создан в собственном под-окне');
  const overridesBefore27 = overrides.length;
  timeouts.filter(t => t.ms === 400).forEach(t => t.cb()); // «первый кадр»
  assert(overrides.length > overridesBefore27,
    'точность оси: отложенная настройка выполнена после раскладки');
  assert(overrides.some(o => o.name === 'MACD' && o.precision === 0),
    'точность оси: MACD ±4000 → подписи без дробной части (precision 0)');

  // 28) Undo/redo разметки (стрелки в шапке как в TradingView): стек
  //     операций создать/удалить/сдвинуть/очистить; Ctrl+Z / Ctrl+Y /
  //     Ctrl+Shift+Z; смена тикера сбрасывает историю; пункты контекстного
  //     меню (копия цены, снимок PNG, очистка) и их undo-ability
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, candles: [candle(19, 315)] }];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(19, 141), candle(20, 143)] }];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();

  // a) создать → в стеке; стрелки в шапке: undo активна, redo пуста
  const segBtn28 = btnTool();
  sandbox.window.tcDrawOverlay('segment', segBtn28);
  const ov28 = liveOverlays().find(o => o.name === 'segment' && o.currentStep !== undefined);
  ov28.points = [
    { timestamp: Date.UTC(2026, 10, 19), value: 140, dataIndex: 0 },
    { timestamp: Date.UTC(2026, 10, 20), value: 145, dataIndex: 1 },
  ];
  ov28.opts.onDrawEnd({ overlay: ov28 });
  assert(!els['tc-undo'].disabled && els['tc-redo'].disabled,
    'undo/redo: создание в стеке — стрелка undo активна, redo погашена');

  // b) Ctrl+Z удаляет созданное, стек пустеет, redo готова
  docListeners.keydown({ ctrlKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  assert(chart.getOverlayById(ov28.id) === null && statusOf().text.includes('удалена'),
    'undo: Ctrl+Z удалил созданную фигуру, статус об отмене создания');
  assert(els['tc-undo'].disabled && !els['tc-redo'].disabled,
    'undo: стек пуст — undo погасла, redo активна');

  // c) Ctrl+Y возвращает фигуру с точками
  docListeners.keydown({ ctrlKey: true, key: 'y', code: 'KeyY', preventDefault: () => {} });
  const redo28 = liveOverlays().find(o => o.name === 'segment');
  assert(redo28 && redo28.points.length === 2 && redo28.points[1].value === 145,
    'redo: Ctrl+Y вернул фигуру с точками');
  assert(!els['tc-undo'].disabled && els['tc-redo'].disabled,
    'redo: операция вернулась в стек undo, redo снова пуста');

  // d) сдвинуть: onPressedMoveStart/End пишут операцию с до/после-снимками
  const beforeMove28 = JSON.stringify(redo28.points);
  redo28.opts.onPressedMoveStart({ overlay: redo28 });
  redo28.points = [
    { timestamp: Date.UTC(2026, 10, 19), value: 150, dataIndex: 0 },
    { timestamp: Date.UTC(2026, 10, 20), value: 155, dataIndex: 1 },
  ];
  redo28.opts.onPressedMoveEnd({ overlay: redo28 });
  docListeners.keydown({ ctrlKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  assert(JSON.stringify(redo28.points) === beforeMove28,
    'undo: перетаскивание отменено — точки вернулись на место');
  docListeners.keydown({ ctrlKey: true, shiftKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  assert(redo28.points[0].value === 150 && redo28.points[1].value === 155,
    'redo (Ctrl+Shift+Z): перетаскивание повторено');

  // e) удалить правым кликом (силами библиотеки) → Ctrl+Z возвращает
  const hlineBtn28 = btnTool();
  sandbox.window.tcDrawOverlay('horizontalStraightLine', hlineBtn28);
  const hline28 = liveOverlays().find(o => o.name === 'horizontalStraightLine' && o.currentStep !== undefined);
  hline28.points = [{ timestamp: Date.UTC(2026, 10, 20), value: 143, dataIndex: 1 }];
  hline28.opts.onDrawEnd({ overlay: hline28 });
  chart.removeOverlay(hline28.id);
  assert(chart.getOverlayById(hline28.id) === null,
    'undo/redo: фигура удалена правым кликом (как в браузере)');
  docListeners.keydown({ ctrlKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  const back28 = liveOverlays().find(o => o.name === 'horizontalStraightLine');
  assert(back28 && back28.points.length === 1 && back28.points[0].value === 143
    && statusOf().text.includes('возвращена'),
    'undo: удалённая правым кликом фигура возвращена');

  // f) очистить: операция «очистить» целиком обратима кнопками шапки
  const markupCnt28 = gazpMarkup().length;
  const liveCnt28 = liveOverlays().length;
  assert(liveCnt28 > 0, 'undo/redo: к очистке есть разметка (кисти + фигуры)');
  sandbox.window.tcClearOverlays();
  assert(liveOverlays().length === 0 && gazpMarkup().length === 0,
    'очистка: холст и хранилище пусты');
  sandbox.window.tcUndo(); // кнопка undo в шапке (onclick="tcUndo()")
  assert(liveOverlays().length === liveCnt28 && gazpMarkup().length === markupCnt28,
    'undo (кнопка шапки): очистка отменена — разметка восстановлена в холст и хранилище');
  sandbox.window.tcRedo(); // кнопка redo (onclick="tcRedo()")
  assert(liveOverlays().length === 0 && gazpMarkup().length === 0,
    'redo (кнопка шапки): разметка снова удалена');

  // g) контекстное меню богаче одного «Reset chart»: копия цены, снимок
  //    PNG, очистка (возвратная через Ctrl+Z); без цены под курсором
  //    пункт копирования гасится
  stageEl._listeners.contextmenu({ clientX: 300, clientY: 150, preventDefault: () => {} });
  assert(menuEl._classes.has('show') && !els['tc-ctx-copy'].disabled,
    'меню: открыто, цена под курсором найдена — «Скопировать цену» активна');
  els['tc-ctx-copy']._listeners.click();
  assert(statusOf().err && statusOf().text.includes('Буфер'),
    'меню: без clipboard API — честная ошибка копирования');
  els['tc-ctx-shot']._listeners.click();
  assert(statusOf().text.includes('Снимок'),
    'меню: снимок PNG — без canvas-ов (мини-DOM) честный статус');
  els['tc-ctx-clear']._listeners.click();
  assert(liveOverlays().length === 0 && statusOf().text.includes('Разметка удалена'),
    'меню: «Удалить всю разметку» очистило холст');
  docListeners.keydown({ ctrlKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  assert(liveOverlays().length === liveCnt28,
    'меню: очистка из контекстного меню возвращается Ctrl+Z');
  docListeners.click(); // закрыть меню

  // h) смена тикера сбрасывает историю undo/redo (стек чужой разметки
  //    не переезжает на новый график)
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, candles: [candle(19, 315)] }];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  assert(els['tc-undo'].disabled && els['tc-redo'].disabled,
    'undo/redo: смена тикера сбросила историю — обе стрелки погашены');
  docListeners.keydown({ ctrlKey: true, key: 'z', code: 'KeyZ', preventDefault: () => {} });
  assert(statusOf().text.includes('Отменять нечего'),
    'undo/redo: пустой стек — статус «Отменять нечего»');

  // 28i) Поле тикера в шапке: Enter загружает введённый код тем же путём,
  //      что клик по строке списка (нормализация регистра/пробелов),
  //      Escape возвращает загруженный тикер, пустой ввод — подсказка
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, name: 'Газпром', candles: [candle(19, 141)] }];
  els['tc-sym-input'].value = '  gazp '; // регистр и пробелы срезает нормализация
  els['tc-sym-input']._listeners.keydown({ key: 'Enter', preventDefault: () => {} });
  await flush();
  assert(applied.length === 1 && applied[applied.length - 1].close === 141,
    'поле тикера: Enter загрузил GAZP тем же путём, что выбор в списке');
  assert(els['tc-sym-input'].value === 'GAZP', 'поле тикера: ввод нормализован (регистр, пробелы)');
  els['tc-sym-input'].value = 'MTSS';
  els['tc-sym-input']._listeners.keydown({ key: 'Escape' });
  assert(els['tc-sym-input'].value === 'GAZP', 'поле тикера: Escape вернул загруженный тикер');
  els['tc-sym-input'].value = '   ';
  els['tc-sym-input']._listeners.keydown({ key: 'Enter', preventDefault: () => {} });
  assert(statusOf().err && statusOf().text.includes('Введите тикер'),
    'поле тикера: пустой ввод — подсказка в статусе, загрузки нет');

  // 12) Источник свечей (source из ответа бэкенда): статус и период
  //     поллинга MOEX подстраиваются — apim (токен Algopack, без
  //     задержки) 15 с, анонимный ISS 60 с; смена источника на тике
  //     поллинга перезапускает таймер (ISS не дёргают каждые 15 с)
  fetchQueue = [{
    symbol: 'MOEX:SBER', interval: 24, name: 'Сбербанк', source: 'apim',
    candles: [candle(19, 315)],
  }];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  assert(statusOf().text.includes('данные MOEX Algopack (реальное время)'),
    'source apim: статус показывает «MOEX Algopack (реальное время)» вместо ISS');
  assert(statusOf().text.includes('автообновление каждые 15 с'),
    'source apim: период поллинга в статусе — 15 с');
  assert(timers[timers.length - 1].ms === 15000,
    'source apim: таймер поллинга заведён на 15 с');
  const apimPollTimer = timers[timers.length - 1];

  fetchQueue = [{
    symbol: 'MOEX:SBER', interval: 24, source: 'iss',
    candles: [candle(19, 315), candle(20, 316)],
  }];
  const timersBeforeFlip = timers.length;
  await apimPollTimer.cb(); await flush();
  assert(timers.length === timersBeforeFlip + 1,
    'source iss на тике: поллинг перезапущен — заведён новый таймер');
  assert(timers[timers.length - 1].ms === 60000,
    'source iss: таймер поллинга заведён на 60 с');
  assert(statusOf().text.includes('данные ISS с задержкой ~15 мин'),
    'source iss: статус снова показывает задержку ISS');

  // 13) Плотность меток оси цены: klinecharts 9.6 делит диапазон шкалы
  //     на 8 частей (жёсткий делитель в Axis._calcTickInterval) — 6-8
  //     редких подписей. densifyPriceAxisTicks перекрывает метод на
  //     инстансе оси делителем 16: подписей вдвое больше, вид шага
  //     (1/2/…/8 × 10^k) сохранён — log/% и малые цены не поедут
  assert(fakeYAxis._tcDensified === true,
    'шкала цены: инстанс оси помечен — перекрытие установлено один раз');
  assert(Object.prototype.hasOwnProperty.call(fakeYAxis, '_calcTickInterval'),
    'шкала цены: _calcTickInterval перекрыт own-свойством инстанса');
  const [iSber] = fakeYAxis._calcTickInterval(7.8);      // SBER 285.4…293.2
  const [iBtc] = fakeYAxis._calcTickInterval(2600);      // BTCUSDT 94800…97400
  const [iShib] = fakeYAxis._calcTickInterval(1.9e-6);   // SHIB, размах долей цента
  assert(iSber === 0.5, `шкала цены: шаг SBER 0.5 вместо 0.8 (получено ${iSber})`);
  assert(iBtc === 200, `шкала цены: шаг BTC 200 вместо 300 (получено ${iBtc})`);
  assert(iShib === 1e-7, `шкала цены: шаг SHIB 1e-7 вместо 2e-7 (получено ${iShib})`);

  // 14) Отсчёт до закрытия бара на всех ТФ, как в TradingView: часовой
  //     тикает и после разрыва сессий (проекция к началу следующего часа),
  //     недельный — до понедельника, месячный — до 1-го числа; у баров
  //     длиннее суток в остатке дни с часами («6д15ч»)
  const localBeginAt = (d) => {
    const p2 = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} `
      + `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  };
  const loadWithCandle = async (tf, begin) => {
    fetchQueue = [{
      symbol: 'MOEX:SBER', interval: parseInt(tf, 10), name: 'Сбербанк',
      candles: [{ begin, open: 314, high: 316, low: 313, close: 315, volume: 10 }],
    }];
    await sandbox.window.tcSetInterval(tf); // смена ТФ перезагружает текущий тикер (SBER)
    await flush();
    timers[0].cb(); // секундный тик отсчёта
  };

  // 1ч: последняя свеча — вчера в 18:00 (данные «замерли» между
  // сессиями). Наивный lastTs+интервал ушёл бы в минус и тик пропал;
  // проекция календарно шагает к началу ближайшего будущего часа
  const yestEvening = new Date(Date.now() - 86400000);
  yestEvening.setHours(18, 0, 0, 0);
  await loadWithCandle('60', localBeginAt(yestEvening));
  assert(/^\d+м\d{2}с$/.test(els['tc-sym-countdown'].textContent),
    'отсчёт 1ч: тикает после разрыва сессий — к началу следующего часа («ММмССс»)');

  // 1н: недельный бар открыт в понедельник — закрытие в следующий
  // понедельник, остаток больше суток → префикс дней
  const monday = new Date();
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  await loadWithCandle('7', localBeginAt(monday));
  assert(/^\d+д\d{1,2}ч$/.test(els['tc-sym-countdown'].textContent),
    'отсчёт 1н: до закрытия недельного бара — дни с часами («NдЧЧч»)');

  // 1М: месячный бар открыт 1-го числа — закрытие 1-го числа следующего
  // месяца (наивный интервал 28–31 день дрейфовал бы на несколько дней).
  // Формат отсчёта зависит от даты прогона: до закрытия больше суток —
  // «NдЧЧч», меньше суток (конец месяца) — «ЧЧчММм».
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  await loadWithCandle('31', localBeginAt(monthStart));
  const nextMonthStart = new Date(monthStart);
  nextMonthStart.setMonth(nextMonthStart.getMonth() + 1);
  const monthRemainHours = (nextMonthStart.getTime() - Date.now()) / 3600e3;
  const monthPattern = monthRemainHours >= 24 ? /^\d+д\d{1,2}ч$/ : /^\d{1,2}ч\d{2}м$/;
  assert(monthPattern.test(els['tc-sym-countdown'].textContent),
    'отсчёт 1М: до 1-го числа следующего месяца — две старшие единицы');

  // 15) Пересчёт размеров холста (у klinecharts 9.6 нет слежения за
  //     контейнером): после загрузки данных шапка могла сменить высоту
  //     переноса строк, при resize окна — окно изменилось; в обоих случаях
  //     холст догоняет контейнер отложенным chart.resize()
  const runPendingResize = () => {
    const t = timeouts.filter(x => x.ms === 50 && !x.done).pop();
    if (t) t.cb();
    return !!t;
  };
  const r0 = resizeCalls;
  assert(runPendingResize(), 'размер холста: после загрузки данных запланирован отложенный resize()');
  assert(resizeCalls === r0 + 1, 'размер холста: chart.resize() вызван после загрузки данных');
  const r1 = resizeCalls;
  winListeners.resize(); // событие resize окна
  assert(runPendingResize(), 'размер холста: на resize окна запланирован отложенный resize()');
  assert(resizeCalls === r1 + 1, 'размер холста: chart.resize() вызван после resize окна');

  // 16) Объем сбоку (VOL_SIDE — профиль объёма по видимой области):
  //     регистрации нет в под-окнах (figures пусты — ось цены не растягивают),
  //     столбики горизонтальные, от правого края панели влево, цвета
  //     бычий/медвежий объём; переключение через дропдаун индикаторов
  assert(registeredIndicators['VOL_SIDE'] && JSON.stringify(registeredIndicators['VOL_SIDE'].calc()) === '[]'
    && JSON.stringify(registeredIndicators['VOL_SIDE'].figures) === '[]',
    'VOL_SIDE: зарегистрирован без figures/result — ось цены не растягивает');
  const sideRects = [];
  const sideCtx = {
    fillStyle: null,
    fillRect: (x, y, w, h) => sideRects.push({ x, y, w, h, color: sideCtx.fillStyle }),
  };
  // Свечи: перекрывающиеся диапазоны с бычьим и медвежьим объёмом.
  // Диапазон видимой области 0..100, 24 уровня по ~4.17 цены
  const sideList = [
    { low: 0, high: 40, volume: 100, close: 30, open: 5 },  // up: уровни 0..9
    { low: 60, high: 100, volume: 100, close: 65, open: 95 }, // down: уровни 14..23
    { low: 20, high: 80, volume: 200, close: 70, open: 25 },  // up: уровни 4..19
  ];
  registeredIndicators['VOL_SIDE'].draw({
    ctx: sideCtx,
    kLineDataList: sideList,
    visibleRange: { from: 0, to: 2 },
    bounding: { top: 0, width: 300, height: 100 },
    yAxis: { convertToPixel: v => 100 - v },
  });
  assert(sideRects.length > 0, 'VOL_SIDE: столбики нарисованы');
  // Бычий объём прижат к правому краю (up-часть каждого уровня достигает
  // границы панели); ни один столбик не выходит за панель
  assert(sideRects.every(r => r.x + r.w <= 300.01)
    && sideRects.some(r => Math.abs(r.x + r.w - 300) < 0.01),
    'VOL_SIDE: столбики растут от правого края панели влево');
  const maxSideW = Math.max(...sideRects.map(r => r.w));
  assert(Math.abs(maxSideW - 300 * 0.18) < 0.5,
    `VOL_SIDE: самый длинный уровень — ${Math.round(300 * 0.18)}px (18% ширины по умолчанию)`);
  assert(sideRects.some(r => r.color === 'rgba(38, 166, 154, 0.45)')
    && sideRects.some(r => r.color === 'rgba(239, 83, 80, 0.45)'),
    'VOL_SIDE: бычий и медвежий объём — разными цветами');
  // Настройки ширины через extendData: 40% панели → самый длинный столбик шире
  sideRects.length = 0;
  registeredIndicators['VOL_SIDE'].draw({
    ctx: sideCtx,
    kLineDataList: sideList,
    visibleRange: { from: 0, to: 2 },
    bounding: { top: 0, width: 300, height: 100 },
    yAxis: { convertToPixel: v => 100 - v },
    indicator: { extendData: { maxWidth: 0.4, bins: 24 } },
  });
  assert(Math.abs(Math.max(...sideRects.map(r => r.w)) - 300 * 0.4) < 0.5,
    'VOL_SIDE: ширина профиля управляется extendData.maxWidth');
  // Включение через дропдаун: главный окна стеком (isStack), как у volume
  const sideItem = indItems().find(i => i.dataset.ind === 'VOL_SIDE');
  sideItem.closest = () => sideItem;
  els['tc-ind-menu']._listeners.click({ target: sideItem });
  assert(createdIndicators['VOL_SIDE'] && createdIndicators['VOL_SIDE'].id === 'candle_pane'
    && createdStacks['VOL_SIDE'] === true,
    'VOL_SIDE: включён в главное окно стеком (isStack)');
  assert(JSON.parse(store.get('wl_chart_indicators')).enabled.includes('VOL_SIDE'),
    'VOL_SIDE: включение сохранено в localStorage');
  sandbox.window.tcRemoveIndicator('VOL_SIDE');

  // 17) VOL_MAIN в диалоге настроек индикатора: ⚙ в строке «Объем» легенды
  //     открывает окно (высота % панели + цвета), применяется extendData
  //     через overrideIndicator и сохраняется в localStorage
  els['tc-leg-volume-gear']._listeners.click();
  assert(indModalEl._classes.has('active')
    && els['tc-ind-modal-title'].textContent.includes('VOL_MAIN'),
    'volume: ⚙ в строке «Объем» открыл диалог настроек гистограммы');
  assert(indFieldCount(els['tc-ind-tab-inputs']) === 1
    && indFieldInput(els['tc-ind-tab-inputs'], 0).value === '20',
    'volume: поле «Высота % панели» с текущим значением 20');
  assert(indFieldCount(els['tc-ind-tab-style']) === 2,
    'volume: на вкладке «Стиль» — цвета роста и падения');
  indFieldInput(els['tc-ind-tab-inputs'], 0).value = '30';
  els['tc-ind-modal-apply']._listeners.click();
  const volOverride = overrides[overrides.length - 1];
  assert(volOverride && volOverride.name === 'VOL_MAIN'
    && Math.abs(volOverride.extendData.maxHeight - 0.3) < 1e-9,
    'volume: высота применена через extendData (30% → 0.3)');
  assert(JSON.parse(store.get('wl_chart_indicators')).settings.VOL_MAIN.extendData.maxHeight === 0.3,
    'volume: высота сохранена в localStorage (переживёт перезагрузку)');

  // 18) Сравнение инструментов (как «Сравнить» в TradingView): линия SVCB
  //     нормируется к масштабу основного графика (SBER), легенда со
  //     значениями/%, ×-удаление, сохранение по тикеру и восстановление
  //     при возврате к нему
  const errNoFetch = await sandbox.window.tcAddCompare('SVCB');
  assert(typeof errNoFetch === 'string' && errNoFetch.length > 0,
    'сравнение: сбой сети — текст ошибки, линия не добавлена');
  assert(await sandbox.window.tcAddCompare('SBER') === 'Основной график уже показывает этот тикер',
    'сравнение: с самим основным тикером сравнивать нечего');
  // SVCB c общей датой: close 91 против SBER close 315 → фактор = 315/91,
  // линия сравнения в масштабе SBER
  fetchQueue = [
    { symbol: 'MOEX:SVCB', interval: 31, name: 'Совкомфлот',
      candles: [{ begin: localBeginAt(monthStart), open: 88, high: 92, low: 87, close: 91, volume: 5 }] },
  ];
  assert(await sandbox.window.tcAddCompare('SVCB') === null,
    'сравнение: SVCB добавлен (свечи загружены и нормированы)');
  const cmpName = [...createdIndicators && Object.keys(createdIndicators)]
    .filter(n => n.startsWith('TC_CMP_')).pop();
  assert(!!cmpName && createdIndicators[cmpName].id === 'candle_pane'
    && createdStacks[cmpName] === true,
    'сравнение: линия SVCB в главном окне стеком');
  assert(registeredIndicators[cmpName] && registeredIndicators[cmpName].shortName === 'SVCB'
    && JSON.stringify(registeredIndicators[cmpName].figures) === '[{"key":"value","title":"","type":"line"}]',
    'сравнение: индикатор с именем SVCB и figure «value»');
  const cmpRow = els['tc-ind-legends'].children.find(c => c.dataset.compare === '1');
  assert(cmpRow && cmpRow.children[0].textContent === 'SVCB',
    'сравнение: строка «SVCB значения ×» в легендах на графике');
  const cmpVal = cmpRow.children[1].textContent;
  assert(cmpVal.includes('315') && !cmpVal.includes('315.00'), `сравнение: значение линии — в масштабе SBER (${cmpVal})`);
  const cmpCalc = registeredIndicators[cmpName].calc(applied);
  assert(cmpCalc.length === applied.length
    && Math.abs(cmpCalc[0].value - 315) < 1e-9,
    'сравнение: calc нормирует close SVCB к цене SBER (91 → 315)');
  assert((await sandbox.window.tcAddCompare('SVCB', { silent: true })) === 'SVCB уже на графике',
    'сравнение: повторное добавление отбивается');
  assert(JSON.parse(store.get('wl_chart_compares') || '{}').SBER
    && JSON.parse(store.get('wl_chart_compares')).SBER[0].ticker === 'SVCB',
    'сравнение: спецификация сохранена по тикеру основного графика');
  // Восстановление при повторной загрузке тикера (как разметка): линии
  // снимаются с прежнего графика и возвращаются поверх свежих данных
  fetchQueue = [
    { symbol: 'MOEX:SBER', interval: 31, name: 'Сбербанк',
      candles: [{ begin: localBeginAt(monthStart), open: 314, high: 316, low: 313, close: 315, volume: 10 }] },
    { symbol: 'MOEX:SVCB', interval: 31, name: 'Совкомфлот',
      candles: [{ begin: localBeginAt(monthStart), open: 88, high: 92, low: 87, close: 91, volume: 5 }] },
  ];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  const cmpRow2 = els['tc-ind-legends'].children.find(c => c.dataset.compare === '1');
  assert(cmpRow2 && cmpRow2.children[0].textContent === 'SVCB',
    'сравнение: при перезагрузке тикера линия SVCB восстановлена из localStorage');
  assert(fetchUrls.some(u => String(u).includes('/api/candles/SVCB')),
    'сравнение: свечи SVCB дозапрошены при восстановлении');
  // × в легенде убирает сравнение и чистит хранилище
  cmpRow2.children[2]._listeners.click();
  assert(!els['tc-ind-legends'].children.find(c => c.dataset.compare === '1'),
    'сравнение: × на легенде убрал строку сравнения');
  assert(JSON.stringify(removedIndicators[removedIndicators.length - 1]) ===
    JSON.stringify(['candle_pane', cmpRow2.dataset.ind]),
    'сравнение: удаление передаёт (candle_pane, TC_CMP_N)');
  assert(!((JSON.parse(store.get('wl_chart_compares') || '{}').SBER || []).length),
    'сравнение: хранилище очищено после удаления');

  // Диалог «Сравнить»: кнопка в шапке открывает окно, «Добавить» читает
  // поле (ошибка тикера — inline), список активных сравнений с ×
  els['tc-compare-btn']._listeners.click();
  assert(els['tc-compare-modal']._classes.has('active'),
    'сравнение: кнопка «Сравнить» в шапке открыла окно');
  els['tc-compare-input'].value = '';
  els['tc-compare-add']._listeners.click();
  await flush();
  assert(els['tc-compare-error'].style.display !== 'none'
    && els['tc-compare-error'].textContent.length > 0,
    'сравнение: пустой тикер — inline-ошибка в окне');
  els['tc-compare-cancel']._listeners.click();
  assert(!els['tc-compare-modal']._classes.has('active'),
    'сравнение: «Закрыть» спрятало окно');

  // ---- Панель настроек выбранной разметки (как строка настроек фигуры
  // в TradingView): три дропдауна — цвет (палитра + «Свой цвет…»),
  // толщина и стиль линии (триггер показывает текущее значение иконкой)
  // + корзина. Показ при выделении (onSelected) и достройке (onDrawEnd),
  // закрытие при снятии выделения (onDeselected) и удалении (onRemoved).
  // Кнопки строит buildDrawSettings на DOMContentLoaded.
  // Полные данные: press-drag измерителя ниже конвертирует координаты —
  // нужны минимум две свечи (после блока сравнения на графике 1 месячная)
  fetchQueue = [{
    symbol: 'MOEX:SBER', interval: 24, name: 'Сбербанк',
    candles: [candle(18, 305), candle(19, 308)],
  }];
  await sandbox.window.wlChartLoad('SBER');
  await flush();
  assert(els['tc-ds-colors'].children.length === 12, 'панель настроек: палитра из 12 свотчей построена');
  assert(els['tc-ds-widths'].children.length === 4, 'панель настроек: в меню толщины 4 опции построено');
  assert(els['tc-ds-styles'].children.length === 3, 'панель настроек: в меню стиля 3 опции (сплошная/пунктир/точки)');

  // Новая фигура: панель показывается сразу после достройки (onDrawEnd),
  // меню стартуют закрытыми, триггеры отражают дефолты шаблона
  const dsToolBtn = new El('button');
  sandbox.window.tcDrawOverlay('segment', dsToolBtn);
  const ovDs = [...overlayStore.values()].reverse().find(o => o.name === 'segment' && !o.removed);
  ovDs.points = [
    { timestamp: Date.UTC(2026, 10, 18), value: 300, dataIndex: 0 },
    { timestamp: Date.UTC(2026, 10, 19), value: 310, dataIndex: 1 },
  ];
  ovDs.opts.onDrawEnd({ overlay: ovDs });
  assert(els['tc-draw-settings']._classes.has('show'),
    'панель настроек: показана сразу после достройки фигуры (onDrawEnd)');
  assert(!els['tc-ds-color-menu']._classes.has('open') && !els['tc-ds-widths']._classes.has('open')
    && !els['tc-ds-styles']._classes.has('open'),
    'панель настроек: меню дропдаунов стартуют закрытыми');
  assert(els['tc-ds-color-input'].value === '#1677FF'
    && els['tc-ds-color-dot'].style.background === '#1677FF'
    && els['tc-ds-width-toggle'].dataset.width === '1'
    && els['tc-ds-style-toggle'].dataset.style === 'solid',
    'панель настроек: триггеры показывают текущие значения (цвет/толщина/стиль дефолта)');

  // Выделение/снятие выделения: onSelected показывает, onDeselected прячет
  ovDs.opts.onDeselected();
  assert(!els['tc-draw-settings']._classes.has('show'),
    'панель настроек: onDeselected (клик мимо фигуры) спрятал панель');
  ovDs.opts.onSelected({ overlay: ovDs });
  assert(els['tc-draw-settings']._classes.has('show'),
    'панель настроек: onSelected (клик по фигуре) показал панель');

  // Дропдаун цвета: триггер открывает меню, свотч красит все типы фигур,
  // сохраняется в localStorage и закрывает меню (как выбор палитры в TV)
  els['tc-ds-color-toggle']._listeners.click();
  assert(els['tc-ds-color-menu']._classes.has('open'),
    'панель настроек: триггер цвета открыл меню с палитрой');
  const swatch = els['tc-ds-colors'].children.find(c => c.dataset.color === '#089981');
  swatch._listeners.click();
  assert(ovDs.styles.line.color === '#089981'
    && ovDs.styles.rect.borderColor === '#089981'
    && ovDs.styles.rect.color === 'rgba(8, 153, 129, 0.12)'
    && ovDs.styles.polygon.color === '#089981'
    && ovDs.styles.point.color === '#089981'
    && ovDs.styles.text.backgroundColor === '#089981',
    'панель настроек: свотч покрасил line/rect(+заливка)/polygon/point/text фигуры');
  assert(!els['tc-ds-color-menu']._classes.has('open'),
    'панель настроек: выбор свотча закрыл меню цвета');
  assert(els['tc-ds-color-input'].value === '#089981'
    && els['tc-ds-color-dot'].style.background === '#089981'
    && swatch._classes.has('active'),
    'панель настроек: свотч подсвечен, кружок/поле цвета показывают выбор');
  const savedDs = JSON.parse(store.get('wl_chart_markup')).SBER
    .find(s => s.name === 'segment' && s.styles && s.styles.line);
  assert(savedDs && savedDs.styles.line.color === '#089981',
    'панель настроек: styles сериализованы в localStorage разметки');

  // Дропдаун толщины: триггер открывает меню, опция красит линию и
  // границы прямоугольника, меню закрывается, триггер перерисовался
  els['tc-ds-width-toggle']._listeners.click();
  assert(els['tc-ds-widths']._classes.has('open') && !els['tc-ds-color-menu']._classes.has('open'),
    'панель настроек: триггер толщины открыл своё меню (чужое закрыто)');
  const widthBtn = els['tc-ds-widths'].children.find(c => c.dataset.width === '3');
  widthBtn._listeners.click();
  assert(ovDs.styles.line.size === 3 && ovDs.styles.rect.borderSize === 3
    && ovDs.styles.polygon.borderSize === 3,
    'панель настроек: толщина применилась к линии и границам фигур');
  assert(!els['tc-ds-widths']._classes.has('open'),
    'панель настроек: выбор толщины закрыл меню');
  assert(widthBtn._classes.has('active') && els['tc-ds-width-toggle'].dataset.width === '3',
    'панель настроек: опция толщины 3 подсвечена, триггер показывает 3');

  // Дропдаун стиля: «точки» — dashed с dashedValue [1,3] у линии и границ
  // (style — значение LineType из klinecharts 9.6: Dashed='dashed', не
  // 'dash' — с 'dash' библиотека рисует сплошную)
  els['tc-ds-style-toggle']._listeners.click();
  assert(els['tc-ds-styles']._classes.has('open'),
    'панель настроек: триггер стиля открыл меню');
  const dottedBtn = els['tc-ds-styles'].children.find(c => c.dataset.style === 'dotted');
  dottedBtn._listeners.click();
  assert(ovDs.styles.line.style === 'dashed'
    && JSON.stringify(ovDs.styles.line.dashedValue) === '[1,3]'
    && ovDs.styles.rect.borderStyle === 'dashed'
    && JSON.stringify(ovDs.styles.rect.borderDashedValue) === '[1,3]',
    'панель настроек: стиль «точки» — dashed с dashedValue [1,3] у линии и границ');
  assert(!els['tc-ds-styles']._classes.has('open'),
    'панель настроек: выбор стиля закрыл меню');
  assert(dottedBtn._classes.has('active') && els['tc-ds-style-toggle'].dataset.style === 'dotted',
    'панель настроек: опция стиля «точки» подсвечена, триггер показывает dotted');

  // Клик мимо панели и Escape закрывают открытые меню панели
  els['tc-ds-color-toggle']._listeners.click();
  assert(els['tc-ds-color-menu']._classes.has('open'), 'панель настроек: меню цвета снова открыто');
  docListeners.click({ target: new El('div') });
  assert(!els['tc-ds-color-menu']._classes.has('open'),
    'панель настроек: клик мимо панели закрыл меню');
  els['tc-ds-color-toggle']._listeners.click();
  assert(els['tc-ds-color-menu']._classes.has('open'), 'панель настроек: меню цвета снова открыто');
  docListeners.keydown({ key: 'Escape' });
  assert(!els['tc-ds-color-menu']._classes.has('open'),
    'панель настроек: Escape закрыл меню');

  // Измеритель — временный объект с семантическими цветами: панели
  // настроек у него нет. tc-measure не создаёт объект по клику инструмента —
  // press-drag захват строит его на pointerdown (как в тестах измерителя)
  ovDs.opts.onDeselected(); // снимаем выделение segment — панель закрыта
  const measDsBtn = new El('button');
  sandbox.window.tcDrawOverlay('tc-measure', measDsBtn);
  els['tc-chart-stage']._listeners.pointerdown({
    button: 0, clientX: 100, clientY: 150, preventDefault: () => {}, stopPropagation: () => {},
  });
  const ovMeasureDs = liveOverlays().find(o => o.name === 'tc-measure');
  assert(!!ovMeasureDs, 'панель настроек: измеритель создан press-drag захватом');
  ovMeasureDs.opts.onSelected({ overlay: ovMeasureDs });
  assert(!els['tc-draw-settings']._classes.has('show'),
    'панель настроек: измерителю строки настроек нет (цвета семантические)');
  winListeners.pointerup({ clientX: 180, clientY: 120 });

  // Кастомные шаблоны читают стили инстанса (прямоугольник/стрелка/кисть)
  const rectFig = registeredOverlays['tc-rect'].createPointFigures({
    coordinates: [{ x: 0, y: 0 }, { x: 10, y: 10 }],
    overlay: { styles: { rect: { borderColor: '#ef5350', borderSize: 2, borderStyle: 'dashed', borderDashedValue: [6, 4], color: 'rgba(239, 83, 80, 0.12)' } } },
  })[0];
  assert(rectFig.styles.borderColor === '#ef5350' && rectFig.styles.borderSize === 2
    && rectFig.styles.borderStyle === 'dashed'
    && JSON.stringify(rectFig.styles.borderDashedValue) === '[6,4]',
    'кастомный прямоугольник: фигура рисуется стилями инстанса (цвет/толщина/пунктир)');
  const rectFigDefault = registeredOverlays['tc-rect'].createPointFigures({
    coordinates: [{ x: 0, y: 0 }, { x: 10, y: 10 }],
  })[0];
  assert(rectFigDefault.styles.borderColor === '#2962ff' && rectFigDefault.styles.borderSize === 1,
    'кастомный прямоугольник: без styles инстанса — прежний дефолт (синий TV, 1px)');
  const arrowFig = registeredOverlays['tc-arrow'].createPointFigures({
    coordinates: [{ x: 0, y: 0 }, { x: 10, y: -10 }],
    overlay: { styles: { line: { color: '#f5c451', size: 3 } } },
  });
  assert(arrowFig[0].styles.color === '#f5c451' && arrowFig[0].styles.size === 3
    && arrowFig[1].styles.color === '#f5c451',
    'кастомная стрелка: линия и наконечник — цветом/толщиной инстанса');
  const brushFig = registeredOverlays['tc-brush'].createPointFigures({
    coordinates: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }],
    overlay: { styles: { line: { color: '#c86fd1', size: 4, style: 'dashed', dashedValue: [6, 4] } } },
  })[0];
  assert(brushFig.styles.color === '#c86fd1' && brushFig.styles.size === 4
    && brushFig.styles.style === 'dashed',
    'кастомная кисть: цвет/толщина/стиль — из инстанса');

  // Корзина: удаляет выделенную фигуру (в стек undo), панель прячет;
  // Ctrl+Z возвращает фигуру ВМЕСТЕ со стилями
  ovDs.opts.onSelected({ overlay: ovDs });
  assert(els['tc-draw-settings']._classes.has('show'), 'панель настроек: снова показана перед удалением');
  els['tc-ds-trash']._listeners.click();
  assert(ovDs.removed === true && !els['tc-draw-settings']._classes.has('show'),
    'корзина: фигура удалена, панель настроек спрятана');
  assert(!JSON.parse(store.get('wl_chart_markup')).SBER
    .some(s => s.styles && s.styles.line && s.styles.line.color === '#089981'),
    'корзина: удаление сохранено в localStorage (стилизованного segment больше нет)');
  assert(!els['tc-undo'].disabled, 'корзина: удаление — операция в стеке (undo доступен)');
  sandbox.window.tcUndo();
  const restoredDs = [...overlayStore.values()].filter(o => o.name === 'segment' && !o.removed).pop();
  assert(!!restoredDs && restoredDs.styles && restoredDs.styles.line.color === '#089981'
    && restoredDs.styles.line.size === 3,
    'корзина: Ctrl+Z вернул фигуру вместе со стилями (цвет/толщина)');

  // Очистка всей разметки тоже прячет панель настроек
  restoredDs.opts.onSelected({ overlay: restoredDs });
  assert(els['tc-draw-settings']._classes.has('show'),
    'панель настроек: показана для восстановленной фигуры');
  sandbox.window.tcClearOverlays();
  assert(!els['tc-draw-settings']._classes.has('show'),
    'очистка разметки: панель настроек спрятана');

  // ---- Миграция styles старых сборок: разметка с line.style 'dash'
  // (неверное значение LineType до фикса — в klinecharts 9.6
  // LineType.Dashed = 'dashed', с 'dash' линия рисуется сплошной)
  // нормализуется в 'dashed' при восстановлении И при записи
  delete fakeApp.markups['default|MOEX:SBER']; // в БД пусто — legacy-снимок только в буфере
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, name: 'Газпром',
    candles: [candle(18, 103), candle(19, 104)] }];
  await sandbox.window.wlChartLoad('GAZP'); // уходим с SBER — его хранилище пусто
  await flush();
  store.set('wl_chart_markup', JSON.stringify({
    SBER: [{
      name: 'segment',
      styles: { line: { color: '#089981', size: 3, style: 'dash', dashedValue: [6, 4] } },
      points: [
        { timestamp: Date.UTC(2026, 10, 18), value: 300 },
        { timestamp: Date.UTC(2026, 10, 19), value: 310 },
      ],
    }],
  }));
  fetchQueue = [{ symbol: 'MOEX:SBER', interval: 24, name: 'Сбербанк',
    candles: [candle(18, 305), candle(19, 308)] }];
  await sandbox.window.wlChartLoad('SBER'); // возврат: восстановление с миграцией
  await flush();
  const migrated = liveOverlays().find(o => o.name === 'segment' && !o.removed && o.styles && o.styles.line);
  assert(!!migrated && migrated.styles.line.style === 'dashed'
    && JSON.stringify(migrated.styles.line.dashedValue) === '[6,4]',
    'миграция styles: line.style «dash» из старых сборок → «dashed» при восстановлении');
  // Запись тоже нормализует: «старые» styles живого объекта не утекут в localStorage
  migrated.styles.line.style = 'dash';
  migrated.opts.onDeselected(); // persistOverlays → serializeOverlays
  assert(JSON.parse(store.get('wl_chart_markup')).SBER[0].styles.line.style === 'dashed',
    'миграция styles: «dash» → «dashed» при записи разметки в localStorage');
  // Чистим за собой разметку тестовых тикеров
  const markupCleanup = JSON.parse(store.get('wl_chart_markup'));
  delete markupCleanup.SBER;
  delete markupCleanup.GAZP;
  store.set('wl_chart_markup', JSON.stringify(markupCleanup));

  // ---- Захват шкалы цены не срывается при уходе курсора с полосы оси
  // (как в TV: шкала тянется, пока зажата кнопка, где бы ни был курсор).
  // pinYAxisDragCapture перекрывает _findWidgetByEvent инстанса событий:
  // без привязки виджет под курсором переставал совпадать с нажатым,
  // и перетаскивание замирало при зажатой кнопке
  const evInst = chart._chartEvent;
  assert(evInst._tcAxisDragPinned === true
    && Object.prototype.hasOwnProperty.call(evInst, '_findWidgetByEvent'),
    'шкала цены: _findWidgetByEvent перекрыт own-свойством инстанса событий');
  evInst._mouseDownWidget = evInst._testWidgets.yAxis; // нажатие на полосе оси цены
  const pinned = evInst._findWidgetByEvent({ x: 100 }); // курсор уже над графиком
  assert(pinned.widget === evInst._testWidgets.yAxis && pinned.pane.getId() === 'candle_pane',
    'шкала цены: при зажатой оси виджет под курсором подменяется нажатым — захват не срывается');
  evInst._mouseDownWidget = evInst._testWidgets.main; // нажатие не на оси
  assert(evInst._findWidgetByEvent({ x: 100 }).widget === evInst._testWidgets.main
    && evInst._findWidgetByEvent({ x: 850 }).widget === evInst._testWidgets.yAxis,
    'шкала цены: нажатие вне оси живёт по прежним правилам библиотеки');
  evInst._mouseDownWidget = null; // кнопка отпущена — привязки нет
  assert(evInst._findWidgetByEvent({ x: 100 }).widget === evInst._testWidgets.main,
    'шкала цены: без нажатия поиск виджета — обычный, по координатам курсора');

  // ---- Плашка последней цены уступает метке цены кроссхейра (как в TV:
  // цена под курсором не прячется за тегом текущей цены — тег отъезжает на
  // минимальный зазор, а у края панели, где обе метки не помещаются,
  // прячется целиком: DOM-плашка стоит поверх канваса библиотеки)
  els['tc-axis-price-tag'] = new El('div');
  els['watchlist-kline'].getBoundingClientRect = () => ({ left: 0, top: 0 });
  els['tc-chart-stage'].clientWidth = 900;
  els['tc-chart-stage'].clientHeight = 400;
  // цена 200 → y 200 (ось-двойник отдаёт пиксель = цене), плашка y 182…218
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, name: 'Газпром',
    candles: [candle(19, 200), candle(20, 200)] }];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  const tagEl = els['tc-axis-price-tag'];
  assert(tagEl.style.top === '182px' && tagEl.style.visibility === '',
    'плашка цены: центрирована на последней цене (200 − 18), видима');
  // Курсор над областью свечей у цены (метка кроссхейра на y 205 пересекает
  // плашку): отступает вверх — центр не ближе 29 px (18 + 11) к метке
  els['watchlist-kline']._listeners.pointermove({ clientX: 400, clientY: 205 });
  assert(tagEl.style.top === '158px',
    'плашка цены: уступила метке кроссхейра — отступила на минимальный зазор');
  // Курсор ушёл с холста: кроссхейр скрыт, плашка вернулась на свою цену
  els['watchlist-kline']._listeners.pointerleave();
  assert(tagEl.style.top === '182px' && tagEl.style.visibility === '',
    'плашка цены: после ухода курсора вернулась на свою цену');
  // Курсор над осью цены (правее главной области): на оси панели метки
  // кроссхейра нет — плашка не двигается
  els['watchlist-kline']._listeners.pointermove({ clientX: 850, clientY: 205 });
  assert(tagEl.style.top === '182px',
    'плашка цены: курсор над осью — метки кроссхейра нет, плашка на месте');
  els['watchlist-kline']._listeners.pointerleave();
  // У верхнего края панели обе метки не помещаются: цена y 12, курсор y 30 —
  // плашку прижало к границе панели, она снова перекрыла бы метку → видимость
  // уступает цене под курсором
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, name: 'Газпром',
    candles: [candle(19, 12), candle(20, 12)] }];
  await sandbox.window.wlChartLoad('GAZP');
  await flush();
  els['watchlist-kline']._listeners.pointermove({ clientX: 400, clientY: 30 });
  assert(tagEl.style.visibility === 'hidden',
    'плашка цены: у края панели прячется целиком — метка кроссхейра видима');
  els['watchlist-kline']._listeners.pointerleave();
  assert(tagEl.style.visibility === '',
    'плашка цены: кроссхейр ушёл — плашка снова видима');

  // ---- 19) Цена графика = цена строки списка ----
  // Свечи и котировки строк — разные ленты бэкенда (у MOEX свечи без
  // задержки, marketdata в /api/prices отстаёт), поэтому close последней
  // свечи расходился с ценой в списке. ui.js пушит цены отрисованных строк
  // (wlChartApplyListPrices): график подтягивает к ним последнюю свечу.
  sandbox.window.wlChartApplyListPrices({ 'MOEX:GAZP': { price: 205.5 } });
  assert(els['tc-sym-price'].textContent === '205.5',
    'цена строки: плашка на оси показывает цену из списка, а не close свечи (12)');
  assert(els['tc-leg-c'].textContent === '205.5',
    'цена строки: «Закр» легенды — то же число, что в списке');
  const lastBar = applied[applied.length - 1];
  assert(lastBar.close === 205.5 && lastBar.high === 205.5 && lastBar.low === 5,
    'цена строки: последняя свеча подтянута к цене — пунктир last-price на её уровне, high/low расширены');
  assert(tagEl.style.top === '188px',
    'цена строки: плашка цены переехала на цену из списка (205.5 − 18)');

  // Тикер ушёл из списка (карта заменяется целиком): привязки нет — свеча
  // возвращается к close источника на ближайшем тике поллинга
  sandbox.window.wlChartApplyListPrices({ 'MOEX:SBER': { price: 310 } });
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(20, 12)] }];
  await timers[timers.length - 1].cb(); await flush();
  assert(els['tc-sym-price'].textContent === '12',
    'цена строки: тикера нет в списке — снова close последней свечи');

  // Пока тикер в списке, тик поллинга не сбивает цену: источник обновил
  // свечу (150), плашка остаётся на цене строки
  sandbox.window.wlChartApplyListPrices({ 'MOEX:GAZP': { price: 205.5 } });
  fetchQueue = [{ symbol: 'MOEX:GAZP', interval: 24, candles: [candle(20, 150)] }];
  await timers[timers.length - 1].cb(); await flush();
  assert(els['tc-sym-price'].textContent === '205.5'
    && applied[applied.length - 1].close === 205.5,
    'цена строки: на тике поллинга свеча «тикнула» из источника, а цена осталась из списка');

  // ---- 20) Тикер вне списков: разметка живёт в буфере localStorage ----
  // LKOH отсутствует во всех списках (fakeApp.lists): строк watchlist_items
  // для него нет — писать в БД некуда. Разметка из буфера восстанавливается,
  // POST не уходит, буферная запись сохраняется (иначе разметка терялась бы).
  store.set('wl_chart_markup', JSON.stringify({
    LKOH: [{ name: 'segment', points: [
      { timestamp: Date.UTC(2026, 10, 18), value: 500 },
      { timestamp: Date.UTC(2026, 10, 19), value: 520 },
    ] }],
  }));
  fetchQueue = [{ symbol: 'MOEX:LKOH', interval: 24, name: 'ЛУКОЙЛ',
    candles: [candle(18, 600), candle(19, 610)] }];
  await sandbox.window.wlChartLoad('LKOH');
  await flush();
  assert(liveOverlays().length === 1 && statusOf().text.includes('разметка восстановлена: 1'),
    'тикер вне списков: разметка восстановлена из буфера localStorage');
  assert(markupDbCalls.every(c => c.symbol !== 'MOEX:LKOH'),
    'тикер вне списков: POST разметки не уходит (в БД нет строки тикера)');
  assert(JSON.parse(store.get('wl_chart_markup'))['LKOH'],
    'тикер вне списков: буферная запись сохраняется');

  if (failures) { console.error(`\n${failures} FAILURES`); process.exit(1); }
  console.log('\nALL PASS');
})().catch(e => { console.error('ERROR:', e); process.exit(1); });
