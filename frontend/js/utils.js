// === ОБЩИЕ ХЕЛПЕРЫ ТЕРМИНАЛА ===
// js/utils.js подключён в index.html ПЕРВЫМ из скриптов приложения (раньше
// theme.js/state.js): здесь живут функции, которыми пользуются сразу
// несколько модулей. История переезда:
//   — escapeHtml раньше жил в state.js, а до того был в четырёх копиях
//     (ui.js, api.js, escAttr в state.js, esc в symbol_search.js) с разной
//     обработкой null — источник багов;
//   — форматирование чисел (formatNumber/autoPriceDecimals/trimTrailingZeros/
//     formatPriceAuto/formatChange) раньше было window.* из ui.js, а
//     однотипные копии — ещё в watchlist_chart.js (fmtListNum/fmtListChange)
//     и portfolio.js (formatQuantity/formatPctRu);
//   — каркас кастомных дропдаунов (open/close, aria-expanded, «клик мимо —
//     закрыть», Escape): шесть однотипных копий — селектор списков, селектор
//     портфелей, меню «Настройки», дропдауны шапки графика (тип/шкала/
//     индикаторы) и панель настроек разметки;
//   — каркас перетаскиваемых ресайзеров (mousedown → mousemove → mouseup):
//     четыре копии в main.js (ширина watchlist, высота панели новостей,
//     ширины колонок, высота debug-панели).
// Модуль без зависимостей: чистые функции и фабрики обработчиков; DOM
// трогается в момент вызова, а не при загрузке — файл удобно подключать
// и в vm-песочницы тестов (frontend/tests/*_test.js).

// === ЭКРАНИРОВАНИЕ HTML ===
// null/undefined → пустая строка; экранируются & < > " '. Кавычки тоже,
// поэтому функция безопасна и для HTML-атрибутов (отдельный escAttr больше
// не нужен).
window.escapeHtml = function(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
};

// === ФОРМАТИРОВАНИЕ ЧИСЕЛ ===

// Число с фиксированным числом знаков в ru-формате («42 315,50»);
// null/undefined → «—».
window.formatNumber = function(num, decimals = 2) {
  if (num === null || num === undefined) return '—';
  return num.toLocaleString('ru-RU', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
};

// === АДАПТИВНАЯ ТОЧНОСТЬ ЦЕНЫ (как в TradingView) ===
// Раньше цены писались жёстко с 2 знаками: дешёвая крипта (SHIB ~0.0000154,
// XRP в сатоши) показывалась «0,00». Число знаков подстраивается под
// величину инструмента:
//   >= 1000 — 2 знака (BTC, индексы, дорогие акции);
//   1..1000 — 2..4 знака (акции MOEX дают 2, валютные котировки CETS — 4);
//   < 1 — 4 значащих цифры, не меньше 4 и не больше 10 знаков
//   (SHIB 0.00001541 → 8, PEPE 0.0000055 → 9 — как в TradingView).
const countDecimalsOf = (n) => {
  const s = String(Math.abs(n));
  // Малые числа JS печатает экспонентой («1.54e-7» → 5 порядков + 2 разряда мантиссы)
  if (s.includes('e-')) {
    const [mantissa, exp] = s.split('e-');
    const mantissaDecimals = mantissa.includes('.') ? mantissa.split('.')[1].length : 0;
    return Number(exp) + mantissaDecimals;
  }
  return s.includes('.') ? s.split('.')[1].length : 0;
};

window.autoPriceDecimals = function(num) {
  const n = Math.abs(Number(num));
  if (!Number.isFinite(n) || n === 0) return 2;
  if (n >= 1000) return 2;
  if (n >= 1) return Math.min(Math.max(countDecimalsOf(n), 2), 4);
  // < 1: первая ненулевая цифра + ещё 3 значащих
  const d = Math.ceil(-Math.log10(n)) + 3;
  return Math.min(Math.max(d, 4), 10);
};

// Срез хвостовых нулей у уже отформатированного числа: «0,1200» → «0,12»,
// «308,00» → «308». Хвостовые нули дробной части не несут информации
// (цена 0,12 печаталась «0,1200», 0,0007 — «0,0007000»); значащие цифры
// не режем — «0,0007768» остаётся собой. decimalSep — разделитель дробной
// части формата (ru «,», en «.»); lastIndexOf — разделители разрядов у
// en-формата тоже запятые («1,234.50»), десятичный — всегда последний.
window.trimTrailingZeros = function(formatted, decimalSep = ',') {
  const i = formatted.lastIndexOf(decimalSep);
  if (i === -1) return formatted;
  const frac = formatted.slice(i + 1).replace(/0+$/, '');
  return frac ? formatted.slice(0, i + 1) + frac : formatted.slice(0, i);
};

// Цена с адаптивной точностью и ru-форматом (запятая, разделители разрядов),
// без хвостовых нулей: 0.12 → «0,12», 0.0007 → «0,0007», 308 → «308».
window.formatPriceAuto = function(num) {
  if (num === null || num === undefined) return '—';
  const n = Number(num);
  if (!Number.isFinite(n)) return '—';
  const d = window.autoPriceDecimals(n);
  return window.trimTrailingZeros(n.toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d }));
};

// Текст дельты со знаком без обёртки («+2,35», «-0,8%») — общее ядро для
// formatChange (span в строках списка) и легенды графика (watchlist_chart.js,
// раньше — собственные копии fmtListNum/fmtListChange):
//   проценты — фикс. 2 знака; абсолютная дельта — адаптивная точность
//   инструмента (autoPriceDecimals: у SHIB изменение ~0.0000001 при фикс.
//   4 знаках печаталось «0,0000»); хвостовые нули срезаются, кроме нуля —
//   голое «+0» читается хуже. decimals — явная десятичность (фолбэк легенды
//   печатает дельту с точностью инструмента); percentSuffix — дописывать «%»
//   (график дописывает его сам — вызывающий код решает); empty — что
//   возвращать для нечислового входа (null — вернуть null, как было в
//   fmtListChange: вызывающий код различает «нет данных»).
window.formatChangeText = function(value, isPercent = true, opts = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return opts.empty !== undefined ? opts.empty : '—';
  const decimals = opts.decimals != null
    ? opts.decimals
    : (isPercent ? 2 : window.autoPriceDecimals(n));
  const fixed = window.formatNumber(n, decimals);
  const text = isPercent || n === 0 ? fixed : window.trimTrailingZeros(fixed);
  const sign = n >= 0 ? '+' : '';
  return `${sign}${text}${isPercent && opts.percentSuffix !== false ? '%' : ''}`;
};

// Дельта для строк списка: со знаком и цветной обёрткой. Абсолютная дельта —
// с той же адаптивной точностью, что и цена (см. formatChangeText).
window.formatChange = function(change, isPercent = true) {
  if (change === null || change === undefined) return '<span class="loading">—</span>';
  return `<span>${window.formatChangeText(change, isPercent)}</span>`;
};

// Количество в ru-формате без хвостовых нулей: 230 → «230», 2,5 → «2,5»,
// 0,0001 → «0,0001» (шаг «any» у поля — дробные лоты крипты). Раньше было
// quantity.toFixed(2): в одной строке с ценами «42,415 ₽» стояло «230.00»
// с точкой, а целым лотам приписывались лишние «,00»
window.formatQuantityRu = function(q, maxFractionDigits = 6) {
  const n = Number(q);
  if (!Number.isFinite(n)) return '—';
  return window.trimTrailingZeros(n.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: maxFractionDigits }));
};

// Проценты в ru-формате («-5,53»): toFixed(2) печатал точку — «-5.53%»
// рядом с ценами через запятую. Нулевому значению хвостовые нули оставляем:
// голое «+0%» читается хуже (как в formatChange)
window.formatPctRu = function(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '—';
  const fixed = n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n === 0 ? fixed : window.trimTrailingZeros(fixed);
};

// === КАСТОМНЫЙ ДРОПДАУН: ОБЩИЙ КАРКАС ===
// Все дропдауны терминала построены по одной схеме: элемент-«меню» получает
// класс .open (CSS показывает его), триггер синхронизирует aria-expanded,
// закрытие — по выбору пункта, клику мимо и Escape. Специфическое (пункты
// меню, взаимное гашение соседей, drag&drop) остаётся в вызывающих модулях.

// Контроллер состояния: открытие/закрытие меню + aria-expanded на триггере.
// close() возвращает true, только если меню БЫЛО открыто, — на этом строятся
// Escape-каскады («Escape закрыл меню и не провалился дальше»).
window.makeDropdownController = function({ menu, toggle, openClass = 'open' }) {
  const syncAria = (open) => {
    if (toggle && typeof toggle.setAttribute === 'function') {
      toggle.setAttribute('aria-expanded', String(open));
    }
  };
  const ctrl = {
    isOpen: () => !!(menu && menu.classList.contains(openClass)),
    open: () => {
      if (!menu) return;
      menu.classList.add(openClass);
      syncAria(true);
    },
    close: () => {
      if (!ctrl.isOpen()) return false;
      menu.classList.remove(openClass);
      syncAria(false);
      return true;
    },
    toggle: () => {
      if (ctrl.isOpen()) { ctrl.close(); return false; }
      ctrl.open();
      return true;
    },
  };
  return ctrl;
};

// Единый document-обработчик «клик мимо — закрыть» для группы дропдаунов.
// items: [{ root, ctrl }] — root определяет «внутри» (клики по триггеру и
// пунктам не доходят до document — они глушат всплытие, а «внутренние»
// клики по прочим местам меню считаются «внутри» root).
window.bindDropdownOutsideClose = function(items) {
  document.addEventListener('click', (e) => {
    for (const it of items) {
      if (!it.ctrl.isOpen()) continue;
      const inside = !!(e.target && typeof e.target.closest === 'function'
        && it.root && e.target.closest(it.root));
      if (!inside) it.ctrl.close();
    }
  });
};

// Селектор-дропдаун «триггер + меню пунктов (.list-option) + строки-действия
// (.list-action)»: общий каркас селектора списков и селектора портфелей
// (в main.js было два клона; пункты рисует вызывающий модуль — state.js/
// portfolio.js). close() — внешняя функция закрытия (window.closeListSelector/
// closePortfolioSelector): её зовут и пункты меню перед действием.
// onBeforeToggle — крючок перед открытием/закрытием (селектор списков гасит
// дропдауны шапки графика: их триггеры тоже глушат всплытие, и общий
// «клик мимо — закрыть» на них не действует).
window.bindSelectorDropdown = function({ wrap, toggle, menu, close, onBeforeToggle, onAction, onPick }) {
  if (!wrap || !toggle || !menu) return;
  const ctrl = window.makeDropdownController({ menu, toggle });
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    if (onBeforeToggle) onBeforeToggle();
    ctrl.toggle();
  });
  menu.addEventListener('click', (e) => {
    // Строки-действия внизу меню (data-action): «Добавить секцию», создать/
    // переименовать/удалить — меню закрываем перед действием
    const row = e.target.closest('.list-action');
    if (row) {
      e.stopPropagation();
      close();
      if (onAction) onAction(row);
      return;
    }
    const opt = e.target.closest('.list-option');
    if (!opt) return;
    e.stopPropagation();
    close();
    if (onPick) onPick(opt);
  });
  // закрытие по клику вне и по Escape (клики по триггеру/пунктам не доходят
  // до document — stopPropagation)
  document.addEventListener('click', () => close());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
};

// === РЕСАЙЗЕРЫ: ОБЩИЙ КАРКАС ПЕРЕТАСКИВАНИЯ ===
// Общая схема четырёх ресайзеров main.js: mousedown по рукоятке начинает
// drag (рукоятка получает класс активности, тексту выключается выделение),
// document-mousemove тянет (пока drag активен), document-mouseup завершает
// (класс снимается, выделение возвращается, вызывающий код сохраняет размер).
//
// options:
//   handle — рукоятка или массив рукояток (null-элементы пропускаются);
//   activeClass — класс на активной рукоятке (по умолчанию 'active');
//   preventDefault/stopPropagation — на mousedown (колонкам нужно, чтобы
//     клик по ячейке заголовка не переключил сортировку);
//   onStart(e, handle) — начало drag: может вернуть состояние (дошло в
//     onMove/onEnd) или false, чтобы не начинать;
//   onMove(e, state, handle) — тянем; вернуть false — завершить drag
//     досрочно (ресайз панели сам скрывает панель при потягивании слишком
//     узко);
//   onEnd(e, state, handle) — завершение (обычно сохранение размера).
window.makeDragResizer = function({ handle, activeClass = 'active', preventDefault = false, stopPropagation = false, onStart, onMove, onEnd }) {
  const handles = (Array.isArray(handle) ? handle : [handle]).filter(Boolean);
  let drag = null; // { handle, state }

  const finish = (e) => {
    if (!drag) return;
    drag.handle.classList.remove(activeClass);
    document.body.style.userSelect = '';
    const { handle: h, state } = drag;
    drag = null;
    if (onEnd) onEnd(e, state, h);
  };

  for (const h of handles) {
    h.addEventListener('mousedown', (e) => {
      if (preventDefault) e.preventDefault();
      if (stopPropagation) e.stopPropagation();
      const state = onStart ? onStart(e, h) : undefined;
      if (state === false) return;
      drag = { handle: h, state: state === undefined ? {} : state };
      h.classList.add(activeClass);
      document.body.style.userSelect = 'none';
    });
  }
  document.addEventListener('mousemove', (e) => {
    if (!drag || !onMove) return;
    if (onMove(e, drag.state, drag.handle) === false) finish(e);
  });
  document.addEventListener('mouseup', (e) => finish(e));
};
