// === ТЕПЛОВАЯ КАРТА «ГЛАВНАЙ» (treemap тикеров всех watchlist-списков) ===
//
// Finviz-style treemap: плитка = тикер (площадь равная), цвет = % изменения
// за выбранный период (День/Неделя/Месяц), зоны = типы активов
// (Акции России / Акции США / Крипта / Валюты / Индексы) — российские и
// американские акции раскладываются в РАЗНЫЕ зоны, чтобы списки RUS и USA
// не перемешивались в одной сетке. Клик по плитке — открыть тикер в Watchlist.
//
// Данные:
//   * состав тикеров — GET /api/watchlists/symbols (все списки одним запросом);
//   * период «день» — changeDay из /api/prices/batch (fetchPricesBatch, заодно
//     греет общий ticker_cache для Watchlist);
//   * «неделя»/«месяц» — GET /api/heatmap/changes: бэкенд считает из дневных
//     свечей (interval=24) с накоплением в candle_store и TTL-кэшем.
//
// Раскладка: зоны — squarified treemap (Bruls et al.), плитки внутри зоны —
// детерминированная сетка (hmTileLayout): равновесные плитки читаются в одном
// направлении во всех зонах. Без внешних зависимостей, в духе vanilla-JS
// проекта. DOM обновляется двумя путями: полная пересборка
// при изменении СОСТАВА тикеров (renderHeatmap) и точечная перекраска при
// обновлении цен (updateHeatmapColors) — чтобы не сбрасывать hover/tooltip.

(function () {
  'use strict';

  // Интервал опроса берём из state.js (глобальная lexical-константа classic-
  // скриптов); фолбэк — на случай запуска heatmap.js в изоляции (тесты).
  const REFRESH_MS = (typeof AUTO_REFRESH_INTERVAL !== 'undefined')
    ? AUTO_REFRESH_INTERVAL : 15000;
  // Неделя/месяц меняются медленно — опрашиваем раз в ~60 с (каждый 4-й тик).
  const SLOW_PERIOD_TICKS = 4;

  const PERIODS = ['day', 'week', 'month'];
  const PERIOD_LABELS = { day: 'За день', week: 'За неделю', month: 'За месяц' };
  // Размах окраски по периодам (Finviz тоже масштабирует шкалу).
  const PERIOD_COLOR_LIMIT = { day: 2, week: 7, month: 15 };
  const HM_PERIOD_KEY = 'heatmap_period';
  // Сортировка плиток внутри зон: 'list' — как в списках, 'gainers' —
  // от самых растущих к падающим, 'losers' — от самых падающих к растущим.
  const HM_SORT_KEY = 'heatmap_sort';
  const SORTS = ['list', 'gainers', 'losers'];
  // Минимальный вес зоны (в эквивалентах плиток): зоны короче 6 тикеров
  // («Фьючерсы · 3», «Валюты · 2») получают площадь, как у 6-тикерной, —
  // иначе их плитки сжимаются в нечитаемую полоску (см. renderHeatmap).
  const MIN_ZONE_WEIGHT = 6;

  // Порядок зон на карте — ФИКСИРОВАННЫЙ (hmSquarify вызывается с
  // preserveOrder и не переворачивает его сортировкой по весу): слева
  // «неакционные» зоны — индексы (сверху колонки), ниже фьючерсы, валюты
  // и крипта, в центре акции России, справа акции США. Положение зоны не
  // зависит от числа тикеров: раскладка стабильна, зоны не меняются
  // местами при росте списков (раньше порядок задавала сортировка
  // squarify по убыванию веса).
  const GROUP_ORDER = ['index', 'future', 'currency', 'crypto', 'bond', 'stock', 'us-stock'];
  const GROUP_LABELS = {
    stock: 'Акции России',
    'us-stock': 'Акции США',
    future: 'Фьючерсы',
    crypto: 'Крипта',
    currency: 'Валюты',
    index: 'Индексы',
    bond: 'Облигации',
  };

  // Высота полоски-заголовка зоны группы (зеркалит .hm-group-label в CSS).
  const GROUP_HEADER_H = 24;

  // Пороги читаемости плитки (px): на маленьких прячем цену (нижний угол),
  // ещё меньших — %, на совсем мелких — и тикер тоже (как в Finviz:
  // у мелких плиток остаётся только цвет). Пороги подстроены под размер
  // шрифта плитки (тикер 15px / % 13px / цена 12px).
  const HIDE_PRICE_W = 70, HIDE_PRICE_H = 48;
  const HIDE_CHANGE_W = 62, HIDE_CHANGE_H = 42;
  const HIDE_LABEL_W = 42, HIDE_LABEL_H = 26;
  // Ниже этой высоты плитка «короткая»: тикер/%/цена полным шрифтом (15+13px)
  // не помещаются в 2 ряда раскладки — включается компактный ярус 12/11px
  // (css .hm-short). Полный ярус требует 57.2px (строки+паддинги+рамки),
  // порог 58 оставляет зазор: на экранах с масштабом 125% (DPR 1.25)
  // субпиксельное округление превратило бы точное совпадение в срез 1px.
  const SHORT_TILE_H = 58;

  // Мобильное упрощение карты (≤768px — тот же брейкпоинт, что в css/styles.css
  // раздел «21. Мобильная адаптация» и в inline-виджетах index.html): ~90
  // тикеров на экране телефона превращаются в нечитаемую мозаику. В каждой
  // зоне оставляем топ-N по модулю изменения за текущий период — плитки
  // становятся в 3–4 раза крупнее, тикер и % читаются без зума.
  const HM_MOBILE_MQL = window.matchMedia('(max-width: 768px)');
  const HM_MOBILE_ZONE_LIMIT = 6;

  // --- состояние карты ---
  let hmPeriod = (() => {
    try { return localStorage.getItem(HM_PERIOD_KEY) || 'day'; } catch (e) { return 'day'; }
  })();
  let hmSort = (() => {
    try { return localStorage.getItem(HM_SORT_KEY) || 'list'; } catch (e) { return 'list'; }
  })();
  if (!SORTS.includes(hmSort)) hmSort = 'list';
  let hmSymbols = [];        // [{symbol, lists: [listId]}] — все тикеры всех списков
  let hmPrices = {};         // {symbol: ответ /api/prices/batch} — цены + changeDay
  let hmPeriodChanges = {};  // {symbol: {changePct, partial}} — данные week/month
  // Фолбэк «последней сессии» для периода «День» ({symbol: {changePct}}):
  // вне торгов (вечер/выходные/до открытия) changeDay в батче цен пуст —
  // цвет плитки берём от последнего прошедшего торгового дня
  // (/api/heatmap/changes?period=day, свечной расчёт бэкенда).
  let hmSessionChanges = {};
  let hmSessionCalls = 0;    // счётчик вызовов fetchHeatmapData (каденс докачки фолбэка)
  let hmTimer = null;
  let hmTicks = 0;
  let hmLoadSeq = 0;         // защита от гонок: устаревший ответ не перекрашивает карту
  let hmResizeTimer = null;
  const hmTileEls = new Map();   // symbol -> плитка (для точечной перекраски)
  // Порядок тикеров, в котором зоны были разложены при последнем рендере:
  // {тип актива: [symbol, ...]}. По нему решаем, пора ли пересортировать
  // плитки после прихода свежих данных (см. fetchHeatmapData).
  const hmBuiltOrder = new Map();
  // Полный (до мобильной срезки) состав зон последнего рендера — нужен, чтобы
  // заметить изменение САМОГО набора топ-N на телефоне (см. heatmapMembershipStale).
  const hmBuiltFull = new Map();
  // Мобильный пейджинг: свайп по зоне листает «страницы» её рейтинга по
  // |изменению| (стр. k показывает движков k*6+1…(k+1)*6 этой зоны) — зоны
  // листаются НЕЗАВИСИМО, свайп по Акциям не двигает Крипту.
  const hmMobilePages = new Map();  // тип зоны -> текущая страница
  const hmZoneMaxPage = new Map();  // тип зоны -> последняя страница (по числу тикеров)
  // Режим последнего рендера (была ли мобильная срезка): сверяется с media
  // query на каждом опросе — на случай, если смена вьюпорта прошла без
  // resize/mql-событий (бывает во встроенных вьюпортах и эмуляциях).
  let hmBuiltMobile = false;

  // === ТИП АКТИВА (группировка зон) ===
  // US-тикеры (NYSE/NASDAQ) — отдельная зона «Акции США»: в одной зоне со
  // «Акциями России» списки RUS и USA перемешивались в общую сетку.
  // Зеркало классификации бэкенда (moex_service.fetch_moex_prices_batch):
  // BINANCE: -> крипта; US: -> акции США (своя зона); USIDX: — по маркеру
  // символа Yahoo ('=F' фьючерс, '=X'/'DX-Y.NYB' валюта/индекс доллара,
  // остальное — индекс); известные индексы -> индексы; *RUB и валютные
  // пары -> валюты; остальное с Мосбиржи — акции, кроме облигаций,
  // запомненных из поиска (память api.js -> отдельная зона «Облигации»).
  window.classifyAssetType = function (symbol) {
    const s = String(symbol || '').toUpperCase();
    if (s.startsWith('BINANCE:')) return 'crypto';
    if (s.startsWith('US:')) return 'us-stock';
    if (s.startsWith('USIDX:')) {
      const t = s.slice(6);
      if (t.endsWith('=F')) return 'future';
      if (t.endsWith('=X') || t === 'DX-Y.NYB') return 'currency';
      return 'index';
    }
    const t = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    if (['IMOEX', 'RTSI', 'RGBI', 'IRUS'].includes(t)) return 'index';
    if (t.includes('RUB') || ['USD000UTSTOM', 'EUR_RUB__TOM'].includes(t)) return 'currency';
    // Облигации: у SECID нет префиксных маркеров — тип запоминается при
    // выборе из поиска (api.js isBondTicker); не запомненные тикеры
    // остаются в зоне акций (безопасный фолбэк)
    if (typeof window.isBondTicker === 'function' && window.isBondTicker(t)) return 'bond';
    return 'stock';
  };

  // Подпись тикера на плитке — те же лаконичные названия, что в строках
  // Watchlist (buildRowElement в ui.js): словарь USIDX_DISPLAY из api.js
  // разворачивает коды Yahoo в тикеры TradingView ('USIDX:^GSPC' -> 'SPX',
  // 'USIDX:GC=F' -> 'GC1!', 'USIDX:DX-Y.NYB' -> 'DXY'). Криптопары Binance
  // коротко base'ом ('BTCUSDT' -> 'BTC' — котировка USDT на плитке шумела и
  // клиппилась). Валютные пары Мосбиржи — кодом пары, как их пишет
  // TradingView: settlement-суффиксы и исторические имена ('BYNRUB_TOM',
  // 'EUR_RUB__TOM', 'USD000UTSTOM') на плитке клиппились/ужимались до
  // нечитаемого мелкого шрифта. Признак пары — тот же, что у загрузчика
  // цен MOEX и getFxFlags (api.js): три буквы базы + RUB. Остальные тикеры —
  // код после биржевого префикса ('MOEX:SBER' -> SBER). Словарь/стрижка —
  // только отображение: данные и клик-переход остаются на сыром символе
  // (в тултипе имя полное).
  function hmTickerLabel(symbol) {
    const s = String(symbol || '').toUpperCase();
    let base = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    const disp = (typeof window.getUsidxDisplay === 'function')
      ? window.getUsidxDisplay(base) : null;
    if (disp) return disp.label;
    if (s.startsWith('BINANCE:')) {
      const m = /^(.+?)(?:USDT|USDC|FDUSD|TUSD|BUSD|USD)$/.exec(base);
      if (m && m[1]) return m[1];
    }
    if (base === 'USD000UTSTOM' || base === 'EUR_RUB__TOM') {
      return base.slice(0, 3) + 'RUB'; // исторические имена USD/RUB и EUR/RUB
    }
    const fx = /^([A-Z]{3})_?RUB/.exec(base);
    if (fx) return fx[1] + 'RUB'; // 'BYNRUB_TOM' -> 'BYNRUB', 'CNYRUB_TOM' -> 'CNYRUB'
    return base;
  }

  // === SQUARIFIED TREEMAP (Bruls, Huizing, van Wijk) ===
  // entries: [{key, weight}]; rect: {x, y, w, h}. Возвращает [{key, x, y, w, h}]
  // без пересечений и пустот, aspect ratios близки к 1. У эвристики простое
  // правило: очередной элемент добавляется к «ряду», пока это улучшает
  // (уменьшает) худшее соотношение сторон в ряду.
  // По умолчанию элементы сортируются по убыванию веса — крупные открывают
  // первый ряд слева. opts.preserveOrder отменяет пересортировку: ряды
  // заполняются в ПОРЯДКЕ entries, так зоны карты кладутся в заданном
  // GROUP_ORDER, а не по весу (позиция зоны перестаёт зависеть от числа
  // её тикеров).
  window.hmSquarify = function (entries, rect, opts) {
    const items = (entries || [])
      .filter(e => e && e.weight > 0)
      .map(e => ({ key: e.key, weight: e.weight, area: 0 }));
    if (!opts || !opts.preserveOrder) items.sort((a, b) => b.weight - a.weight);
    const totalWeight = items.reduce((s, e) => s + e.weight, 0);
    if (!items.length || !(rect && rect.w > 0 && rect.h > 0)) return [];

    const fullArea = rect.w * rect.h;
    for (const e of items) e.area = fullArea * (e.weight / totalWeight);

    const out = [];
    // Текущий незакрытый прямоугольник раскладки (сжимается после каждого ряда).
    let rx = rect.x, ry = rect.y, rw = rect.w, rh = rect.h;
    let row = [];

    // Худшее соотношение сторон ряда: длина ряда L (короткая сторона незакрытого
    // прямоугольника), толщина ряда T = площадь ряда / L; элемент в ряду —
    // T × (a_i / T), сравниваем его стороны между собой.
    const rowWorst = (areas, L) => {
      const sum = areas.reduce((s, a) => s + a, 0);
      if (sum <= 0 || L <= 0) return Infinity;
      const thickness = sum / L;
      let worst = 0;
      for (const a of areas) {
        const len = a / thickness;
        if (len <= 0) return Infinity;
        worst = Math.max(worst, len / thickness, thickness / len);
      }
      return worst;
    };

    // Фиксирует ряд вдоль короткой стороны незакрытого прямоугольника.
    const flushRow = () => {
      if (!row.length) return;
      const sum = row.reduce((s, e) => s + e.area, 0);
      if (rw >= rh) { // широкий остаток: ряд — вертикальная полоса слева
        const stripW = sum / rh;
        let cy = ry;
        for (const e of row) {
          const ih = e.area / stripW;
          out.push({ key: e.key, x: rx, y: cy, w: stripW, h: ih });
          cy += ih;
        }
        rx += stripW; rw -= stripW;
      } else {        // высокий остаток: ряд — горизонтальная полоса сверху
        const stripH = sum / rw;
        let cx = rx;
        for (const e of row) {
          const iw = e.area / stripH;
          out.push({ key: e.key, x: cx, y: ry, w: iw, h: stripH });
          cx += iw;
        }
        ry += stripH; rh -= stripH;
      }
      row = [];
    };

    for (const item of items) {
      const L = Math.min(rw, rh);
      if (!row.length) { row.push(item); continue; }
      const withItem = row.map(e => e.area).concat(item.area);
      if (rowWorst(withItem, L) <= rowWorst(row.map(e => e.area), L)) {
        row.push(item);
      } else {
        flushRow();
        row.push(item);
      }
    }
    flushRow(); // последний ряд
    return out;
  };

  // === РАСКЛАДКА ПЛИТОК ВНУТРИ ЗОНЫ (равные площади) ===
  // Плитки зоны равновесны, поэтому squarify здесь избыточен, а его выбор
  // направления «ряда» по форме остатка читался по-разному в разных зонах:
  // у RUS (59 плиток) сортировка шла сверху вниз, у USA (54) — иначе, изредка
  // с изломом посередине зоны (остаток менял пропорцию). Детерминированная
  // сетка читается ВСЕГДА одинаково — слева направо, сверху вниз, как текст, —
  // независимо от пропорции зоны и её положения на карте. Число колонок
  // подбирается под пропорцию зоны (плитки близки к квадрату).
  // Остаток деления n на ряды РАСПРЕДЕЛЯЕТСЯ по рядам (базовое число плиток
  // в ряду, первые ряды на одну длиннее), а не собирается в растянутый
  // последний ряд: плитка в 3–4 раза шире соседок читалась как «важнее»,
  // хотя в равновесной карте размер ничего не значит.
  window.hmTileLayout = function (symbols, rect) {
    const n = Array.isArray(symbols) ? symbols.length : 0;
    if (!n || !(rect && rect.w > 0 && rect.h > 0)) return [];
    const cols = Math.min(n, Math.max(1, Math.round(Math.sqrt(n * rect.w / rect.h))));
    const rows = Math.ceil(n / cols);
    const tileH = rect.h / rows;
    const base = Math.floor(n / rows);
    const extra = n % rows; // первые `extra` рядов идут с base+1 плитками
    const out = [];
    let i = 0;
    for (let row = 0; row < rows; row++) {
      const inRow = base + (row < extra ? 1 : 0);
      const tileW = rect.w / inRow;
      for (let col = 0; col < inRow; col++, i++) {
        out.push({
          key: symbols[i],
          x: rect.x + col * tileW,
          y: rect.y + row * tileH,
          w: tileW,
          h: tileH,
        });
      }
    }
    return out;
  };

  // === ЦВЕТ ПЛИТКИ ===
  // Интерполяция красный (падение) -> нейтральный -> зелёный (рост).
  // |v| нормируется на размах периода; корень делает мелкие движения
  // заметными (Finviz-подобная насыщенность). Палитра зависит от темы:
  // на светлой нейтраль — светло-серый, цели — как в TradingView Light.
  function hmPalette() {
    return (window.getTheme && window.getTheme() === 'light')
      ? // Светлая тема: soften сдвигает цель интерполяции к белому — максимум
        // шкалы не доходит до полной насыщенности (на белом фоне мягче)
        { nodata: '#c6cad2', green: [0x08, 0x99, 0x81], red: [0xf2, 0x36, 0x45], base: [0xd1, 0xd4, 0xdc], soften: 0.10, softenTo: [255, 255, 255] }
      : // Тёмная тема: аналогично, но к тёмной нейтрали базы — максимум
        // приглушается без «свечения» на тёмном фоне
        { nodata: '#454b59', green: [0x26, 0xa6, 0x9a], red: [0xef, 0x53, 0x50], base: [0x3e, 0x43, 0x4f], soften: 0.07, softenTo: [0x3e, 0x43, 0x4f] };
  }

  window.hmColor = function (changePct, period) {
    const v = Number(changePct);
    if (changePct === null || changePct === undefined || !Number.isFinite(v)) {
      return hmPalette().nodata; // нет данных — серая плитка
    }
    const lim = PERIOD_COLOR_LIMIT[period] || 2;
    const clamped = Math.max(-lim, Math.min(lim, v));
    const t = Math.sqrt(Math.abs(clamped) / lim);
    const pal = hmPalette();
    const target = (clamped >= 0 ? pal.green : pal.red)
      .map((c, i) => Math.round(c * (1 - pal.soften) + pal.softenTo[i] * pal.soften));
    const base = pal.base;
    const mixed = target.map((c, i) => Math.round(base[i] + (c - base[i]) * t));
    return `rgb(${mixed[0]}, ${mixed[1]}, ${mixed[2]})`;
  };

  // Значение окраски тикера для ТЕКУЩЕГО периода (null — данных нет).
  // «День»: live changeDay из батча цен; если его нет (вне торгов) —
  // изменение последней сессии из свечного расчёта бэкенда (hmSessionChanges),
  // чтобы карта в выходные и до открытия оставалась живой, а не серой.
  window.hmPeriodChangeOf = function (symbol) {
    if (hmPeriod === 'day') {
      const d = hmPrices[symbol];
      if (d && d.changeDay !== null && d.changeDay !== undefined) return Number(d.changeDay);
      const s = hmSessionChanges[symbol];
      return (s && s.changePct !== null && s.changePct !== undefined) ? Number(s.changePct) : null;
    }
    const c = hmPeriodChanges[symbol];
    return (c && c.changePct !== null && c.changePct !== undefined) ? Number(c.changePct) : null;
  };

  // Окраска «Дня» этого тикера сейчас идёт от фолбэка последней сессии
  // (live changeDay недоступен, но свечное значение есть) — для бейджа
  // «Рынки закрыты» и пометки в тултипе.
  function hmSessionFallbackInUse(symbol) {
    if (hmPeriod !== 'day') return false;
    const d = hmPrices[symbol];
    if (d && d.changeDay !== null && d.changeDay !== undefined) return false;
    const s = hmSessionChanges[symbol];
    return !!(s && s.changePct !== null && s.changePct !== undefined);
  }

  // Сортировка тикеров одной зоны под текущий режим hmSort. Тикеры без данных
  // всегда в конце — их значение окраски неизвестно.
  function hmSortedSymbols(symbols) {
    if (hmSort === 'list') return symbols;
    const known = [];
    const unknown = [];
    for (const sym of symbols) {
      const val = window.hmPeriodChangeOf(sym);
      (val === null || val === undefined ? unknown : known).push({ sym, val });
    }
    known.sort((a, b) => (hmSort === 'gainers') ? (b.val - a.val) : (a.val - b.val));
    return [...known, ...unknown].map(e => e.sym);
  }

  // Рейтинг зоны для пейджинга под текущий режим сортировки:
  //   «рост»    — от самых прибыльных к убыточным;
  //   «падение» — от самых убыточных к прибыльным;
  //   «по списку» — порядок как в watchlist-списках.
  // Тикеры без данных — в хвосте рейтинга (их значение окраски неизвестно).
  // Границы страниц сквозные: стр. 1 (плитки 7–12) продолжает стр. 0, так что
  // в «росте» листом вниз видна монотонная последовательность «прибыльнее -> хуже».
  function hmRankedZone(symbols) {
    if (hmSort !== 'gainers' && hmSort !== 'losers') return symbols;
    const asc = hmSort === 'losers';
    const known = [];
    const unknown = [];
    for (const sym of symbols) {
      const v = window.hmPeriodChangeOf(sym);
      (v === null || v === undefined ? unknown : known).push({ sym, v: Number(v) });
    }
    known.sort((a, b) => asc ? a.v - b.v : b.v - a.v);
    return [...known, ...unknown].map(e => e.sym);
  }

  // Мобильная срезка зоны: страница hmRankedZone-рейтинга, вне мобильного
  // режима список как есть. Зона короче запрошенной страницы — показываем
  // её последнюю страницу.
  function hmCapZone(type, symbols) {
    if (!HM_MOBILE_MQL.matches || symbols.length <= HM_MOBILE_ZONE_LIMIT) return symbols;
    const ranked = hmRankedZone(symbols);
    const start = (hmMobilePages.get(type) || 0) * HM_MOBILE_ZONE_LIMIT;
    const page = start < ranked.length
      ? ranked.slice(start, start + HM_MOBILE_ZONE_LIMIT)
      : ranked.slice(-HM_MOBILE_ZONE_LIMIT);
    return page; // hmRankedZone уже вернул массив тикеров-строк
  }

  // === ДАННЫЕ ===

  // Состав тикеров всех списков: GET /api/watchlists/symbols (без SECTION,
  // дедуп: один тикер в нескольких списках -> карта symbol -> [listId] для клика).
  window.collectHeatmapSymbols = async function () {
    const res = await window.fetchWithTimeout(`${window.API_BASE}/api/watchlists/symbols`, {}, 15000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const byList = data.symbols_by_list || {};
    const map = new Map();
    for (const [listId, symbols] of Object.entries(byList)) {
      for (const sym of symbols || []) {
        if (!map.has(sym)) map.set(sym, []);
        if (!map.get(sym).includes(listId)) map.get(sym).push(listId);
      }
    }
    hmSymbols = Array.from(map.entries()).map(([symbol, lists]) => ({ symbol, lists }));
    return hmSymbols;
  };

  // Цена тикера для плитки/тултипа: из свежего батча цен, иначе из общего
  // кэша Watchlist (localStorage ticker_cache, туда пишет fetchPricesBatch).
  function hmPriceOf(symbol) {
    const d = hmPrices[symbol];
    if (d && d.price !== null && d.price !== undefined) return d.price;
    try {
      const cache = JSON.parse(localStorage.getItem(window.CACHE_KEY || 'ticker_cache') || '{}');
      const rec = cache[symbol];
      if (rec && rec.data && rec.data.price !== null && rec.data.price !== undefined) return rec.data.price;
    } catch (e) { /* битый кэш — цены просто не будет */ }
    return null;
  }

  // === БЕЙДЖ «ДАННЫЕ УСТАРЕЛИ» (P12) ===
  // Раньше отказ fetchHeatmapData уходил только в debug-лог: плитки молча
  // показывали устаревшие цвета, неотличимые от свежих. Теперь это видимый
  // сигнал — бейдж в шапке карты «Данные от 16:14 · обновление не удалось»,
  // клик по нему повторяет обновление. Показ до первого успешного ответа.
  let hmLastDataAt = 0; // время последней успешной загрузки данных окраски

  function showHeatmapStaleBadge() {
    const badge = document.getElementById('heatmap-stale-badge');
    if (!badge) return;
    const timeText = hmLastDataAt
      ? new Date(hmLastDataAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      : null;
    const next = timeText
      ? `Данные от ${timeText} · обновление не удалось — повторить`
      : 'Обновление не удалось — повторить';
    if (badge.textContent !== next) badge.textContent = next;
    badge.hidden = false;
  }

  function hideHeatmapStaleBadge() {
    const badge = document.getElementById('heatmap-stale-badge');
    if (badge) badge.hidden = true;
  }

  // === БЕЙДЖ «РЫНКИ ЗАКРЫТЫ» ===
  // «День» в выходные/до открытия: changeDay в батче цен пуст, плитки крашены
  // фолбэком последней сессии — объясняем это видимой плашкой, иначе серые
  // (но заполненные) плитки выглядят как ошибка данных. Когда торги идут
  // хотя бы у половины тикеров — плашка не нужна.
  function updateSessionBadge() {
    const badge = document.getElementById('heatmap-session-badge');
    if (!badge) return;
    if (hmPeriod !== 'day') { badge.hidden = true; return; }
    let live = 0, fallback = 0;
    for (const { symbol } of hmSymbols) {
      if (hmSessionFallbackInUse(symbol)) fallback++; else live++;
    }
    if (!fallback || fallback < live) { badge.hidden = true; return; }
    const next = live
      ? 'Часть рынков закрыта · цвет по последней сессии'
      : 'Рынки закрыты · цвет по последней сессии';
    if (badge.textContent !== next) badge.textContent = next;
    badge.hidden = false;
  }

  // Загрузка данных окраски под текущий период + точечная перекраска.
  window.fetchHeatmapData = async function () {
    if (!hmSymbols.length) return;
    const seq = ++hmLoadSeq;
    const sessionCall = ++hmSessionCalls;
    let failed = false;
    try {
      // Цены нужны во ВСЕХ периодах: текущая цена показывается на плитке
      // (правый нижний угол) и в тултипе. Это тот же один батч-запрос на все
      // тикеры — он заодно греет общий ticker_cache для Watchlist.
      const prices = await window.fetchPricesBatch(hmSymbols.map(e => e.symbol));
      if (seq !== hmLoadSeq) return; // пока шли — период/состав сменился
      hmPrices = Object.assign({}, hmPrices, prices);

      if (hmPeriod !== 'day') {
        const url = `${window.API_BASE}/api/heatmap/changes`
          + `?symbols=${encodeURIComponent(hmSymbols.map(e => e.symbol).join(','))}`
          + `&period=${hmPeriod}`;
        // Первый запрос недели/месяца может докачивать историю свечей —
        // таймаут щедрее, чем у price-batch (дальше отдаёт TTL-кэш бэкенда).
        const res = await window.fetchWithTimeout(url, {}, 60000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== hmLoadSeq) return;
        hmPeriodChanges = data.changes || {};
      } else {
        // Фолбэк последней сессии для «Дня»: свечной расчёт медленный и
        // кэшируется бэкендом — первое обновление сразу, дальше раз в ~60 с
        // (каждый 4-й вызов fetchHeatmapData, как неделя/месяц).
        if (!Object.keys(hmSessionChanges).length || sessionCall % SLOW_PERIOD_TICKS === 0) {
          const url = `${window.API_BASE}/api/heatmap/changes`
            + `?symbols=${encodeURIComponent(hmSymbols.map(e => e.symbol).join(','))}`
            + `&period=day`;
          const res = await window.fetchWithTimeout(url, {}, 60000);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (seq !== hmLoadSeq) return;
          hmSessionChanges = data.changes || {};
        }
      }
      // Успех: данные окраски текущего периода свежие — сигнал ошибки не нужен
      hmLastDataAt = Date.now();
      hideHeatmapStaleBadge();
    } catch (e) {
      failed = true;
      if (typeof log === 'function') log(`Тепловая карта: не удалось загрузить данные (${e.message})`, 'error');
    }
    // P12: неудачное обновление — видимый бейдж поверх молча устаревших плиток
    if (failed) showHeatmapStaleBadge();
    updateSessionBadge();
    // Смена режима (мобильная срезка ↔ полная карта) без событий resize/mql:
    // приводим раскладку в соответствие вьюпорту не позже ближайшего опроса.
    if (hmBuiltMobile !== HM_MOBILE_MQL.matches) {
      window.renderHeatmap();
    // Активная сортировка: если свежие данные изменили порядок тикеров —
    // пересобираем раскладку (один «прыжок» вместо дёргания каждый опрос).
    // На мобильном ещё и смену самого набора топ-N (heatmapMembershipStale).
    } else if ((hmSort !== 'list' && heatmapOrderStale()) || heatmapMembershipStale()) {
      window.renderHeatmap();
    } else {
      window.updateHeatmapColors();
    }
  };

  // Изменился ли отсортированный порядок хоть одной зоны с последнего рендера.
  function heatmapOrderStale() {
    if (!hmBuiltOrder.size) return false;
    for (const [type, built] of hmBuiltOrder) {
      if (hmSortedSymbols(built).join('|') !== built.join('|')) return true;
    }
    return false;
  }

  // Мобильная срезка: свежие данные могли вывести тикер из топ-N зоны (или
  // ввести нового) — сравниваем пересчитанный набор с построенным при рендере.
  function heatmapMembershipStale() {
    if (!HM_MOBILE_MQL.matches || !hmBuiltFull.size) return false;
    for (const [type, full] of hmBuiltFull) {
      const built = hmBuiltOrder.get(type);
      if (!built || hmSortedSymbols(hmCapZone(type, full)).join('|') !== built.join('|')) return true;
    }
    return false;
  }

  // === РЕНДЕР ===

  window.renderHeatmap = function () {
    const area = document.getElementById('watchlist-heatmap');
    if (!area) return;
    hmTileEls.clear();

    if (!hmSymbols.length) {
      area.innerHTML = '<div class="widget-fallback">В списках нет тикеров — добавьте их в Watchlist, и здесь появится тепловая карта.</div>';
      return;
    }

    const w = area.clientWidth, h = area.clientHeight;
    if (w < 50 || h < 50) {
      // Контейнер ещё не отрисовался (смена страницы) — повтор после layout.
      setTimeout(() => window.renderHeatmap(), 200);
      return;
    }

    // Зоны по типам активов в фиксированном порядке GROUP_ORDER (см. выше):
    // раскладка — hmSquarify c preserveOrder, без сортировки по весу.
    const groups = new Map();
    for (const { symbol } of hmSymbols) {
      const type = window.classifyAssetType(symbol);
      if (!groups.has(type)) groups.set(type, []);
      groups.get(type).push(symbol);
    }
    // Мобильное упрощение: режем состав зон ДО расчёта весов — усечённая зона
    // занимает пропорционально меньше места, оставшиеся плитки крупнее.
    // hmZoneOrig хранит исходные размеры для подписи «1–6 из 61»,
    // hmZoneFull — исходные составы для контроля актуальности топ-N.
    const mobileCap = HM_MOBILE_MQL.matches;
    hmBuiltMobile = mobileCap;
    const hmZoneOrig = new Map();
    const hmZoneFull = new Map();
    if (mobileCap) {
      hmZoneMaxPage.clear();
      for (const [t, arr] of groups) {
        hmZoneOrig.set(t, arr.length);
        hmZoneFull.set(t, arr);
        if (arr.length > HM_MOBILE_ZONE_LIMIT) {
          // Страница зоны клампится под её текущий размер (списки могли
          // поредеть с прошлого рендера)
          const zmax = Math.floor((arr.length - 1) / HM_MOBILE_ZONE_LIMIT);
          hmZoneMaxPage.set(t, zmax);
          hmMobilePages.set(t, Math.min(hmMobilePages.get(t) || 0, zmax));
          groups.set(t, hmCapZone(t, arr));
        }
      }
    } else {
      hmZoneMaxPage.clear();
    }
    const types = Array.from(groups.keys())
      .sort((a, b) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b));

    // Вес зоны для раскладки — СТАБИЛЬНЫЙ, от размера зоны, а не от числа
    // плиток текущей страницы пейджинга: иначе на последней короткой странице
    // (например, 1 плитка из 61) зона «сдувается» и squarify меняет зоны
    // местами. Капим до лимита: у всех зон с пейджингом вес одинаковый,
    // положение зон не зависит от того, какую страницу листает пользователь.
    // Мелкие зоны («Фьючерсы · 3», «Валюты · 2») получают МИНИМАЛЬНЫЙ вес:
    // на честной доле от 130+ тикеров их плитки сжимались до нечитаемых
    // (тикеры «USDR…» и «GC1!» обрезались), а зона вырождалась в полоску.
    // Плитки в маленькой зоне крупнее, чем в большой — это осознанная цена
    // читаемости, как в секторах Finviz.
    const groupRects = window.hmSquarify(
      types.map(t => ({
        key: t,
        weight: mobileCap
          ? Math.max(MIN_ZONE_WEIGHT,
              Math.min(hmZoneOrig.get(t) || groups.get(t).length, HM_MOBILE_ZONE_LIMIT))
          : Math.max(MIN_ZONE_WEIGHT, groups.get(t).length),
      })),
      { x: 0, y: 0, w: w, h: h },
      { preserveOrder: true });

    area.innerHTML = '';
    hmBuiltOrder.clear();
    hmBuiltFull.clear();
    for (const gr of groupRects) {
      const g = document.createElement('div');
      g.className = 'hm-group';
      // data-zone — цель свайпа: по какой зоне провели пальцем, та и листается
      g.dataset.zone = gr.key;
      g.style.left = gr.x + 'px';
      g.style.top = gr.y + 'px';
      g.style.width = gr.w + 'px';
      g.style.height = gr.h + 'px';
      const label = document.createElement('div');
      label.className = 'hm-group-label';
      const zoneName = GROUP_LABELS[gr.key] || gr.key;
      const zoneOrig = hmZoneOrig.get(gr.key);
      if (mobileCap && zoneOrig > HM_MOBILE_ZONE_LIMIT) {
        // Мобильный пейджинг: «Акции · 1–6/61 ›» — стрелки подсказывают,
        // что зона листается свайпом (независимо от других зон). Страница
        // клампится под размер зоны: короткая зона на глубокой странице
        // показывает свой последний лист, стрелки — по СОБСТВЕНному числу
        // страниц. Диапазон компактный («1–6/61», без «из») — полная форма
        // «1–6 из 61» обрезалась на узкой шапке зоны телефона.
        const zoneMaxPage = hmZoneMaxPage.get(gr.key) ?? Math.floor((zoneOrig - 1) / HM_MOBILE_ZONE_LIMIT);
        const zp = Math.min(hmMobilePages.get(gr.key) || 0, zoneMaxPage);
        const from = zp * HM_MOBILE_ZONE_LIMIT + 1;
        const to = Math.min((zp + 1) * HM_MOBILE_ZONE_LIMIT, zoneOrig);
        const left = zp > 0 ? '‹ ' : '';
        const right = zp < zoneMaxPage ? ' ›' : '';
        label.textContent = `${left}${zoneName} · ${from}–${to}/${zoneOrig}${right}`;
      } else {
        label.textContent = `${zoneName} · ${groups.get(gr.key).length}`;
      }
      const inner = document.createElement('div');
      inner.className = 'hm-group-area';
      g.appendChild(label);
      g.appendChild(inner);
      area.appendChild(g);

      const iw = inner.clientWidth, ih = inner.clientHeight;
      if (iw < 10 || ih < 10) continue; // зона вырожденно мала — заголовка достаточно
      // Плитки зоны: под активную сортировку («рост»/«падение») или как в списках.
      // Сетка (hmTileLayout), не squarify: равновесные плитки в сетке читаются
      // в одном направлении во всех зонах (см. комментарий у hmTileLayout).
      const groupSymbols = hmSortedSymbols(groups.get(gr.key));
      hmBuiltOrder.set(gr.key, groupSymbols);
      // Полный состав зоны (до срезки): по нему heatmapMembershipStale замечает
      // смену самого набора топ-N между опросами данных.
      hmBuiltFull.set(gr.key, hmZoneFull.get(gr.key) || groups.get(gr.key));
      const tiles = window.hmTileLayout(groupSymbols, { x: 0, y: 0, w: iw, h: ih });
      for (const tr of tiles) {
        const sym = tr.key;
        const tile = document.createElement('div');
        tile.className = 'hm-tile';
        tile.dataset.symbol = sym;
        tile.style.left = tr.x + 'px';
        tile.style.top = tr.y + 'px';
        tile.style.width = tr.w + 'px';
        tile.style.height = tr.h + 'px';
        const tick = document.createElement('span');
        tick.className = 'hm-ticker';
        tick.textContent = hmTickerLabel(sym);
        const chg = document.createElement('span');
        chg.className = 'hm-change';
        // Текущая цена — правый нижний угол плитки (hmPriceOf + updateHeatmapColors)
        const price = document.createElement('span');
        price.className = 'hm-price';
        tile.appendChild(tick);
        tile.appendChild(chg);
        tile.appendChild(price);
        inner.appendChild(tile);
        hmTileEls.set(sym, tile);
        // Длинный тикер на узкой плитке: второй, уменьшенный ярус шрифта
        // вместо обрезки («BNBUSDT» ужмётся до 12px, «SBER» останется 15px).
        if (tick.scrollWidth > tick.clientWidth) tile.classList.add('tight-ticker');
      }
    }
    window.updateHeatmapColors();
  };

  // Точечная перекраска без пересборки DOM: цвет/тексты/пометки по текущим данным.
  window.updateHeatmapColors = function () {
    for (const [sym, tile] of hmTileEls) {
      const val = window.hmPeriodChangeOf(sym);
      tile.style.background = window.hmColor(val, hmPeriod);
      const chg = tile.querySelector('.hm-change');
      if (chg) {
        chg.innerHTML = (typeof formatChange === 'function')
          ? formatChange(val)
          : `<span>${val === null || val === undefined ? '—' : (val >= 0 ? '+' : '') + Number(val).toFixed(2) + '%'}</span>`;
      }
      const price = hmPriceOf(sym);
      const priceEl = tile.querySelector('.hm-price');
      if (priceEl) {
        // Нет цены — не рисуем ничего (пустой угол читается лучше, чем «—»)
        priceEl.innerHTML = (price !== null && price !== undefined)
          ? (typeof formatPriceAuto === 'function'
              ? formatPriceAuto(price)
              : Number(price).toLocaleString('ru-RU', { maximumFractionDigits: 4 }))
          : '';
      }
      const tw = parseFloat(tile.style.width) || 0;
      const th = parseFloat(tile.style.height) || 0;
      tile.classList.toggle('no-price', tw < HIDE_PRICE_W || th < HIDE_PRICE_H);
      tile.classList.toggle('no-change', tw < HIDE_CHANGE_W || th < HIDE_CHANGE_H);
      tile.classList.toggle('no-label', tw < HIDE_LABEL_W || th < HIDE_LABEL_H);
      tile.classList.toggle('hm-short', th < SHORT_TILE_H);
      const rec = hmPeriodChanges[sym];
      tile.classList.toggle('hm-partial', hmPeriod !== 'day' && !!(rec && rec.partial));
    }
  };

  // === TOOLTIP (hover) ===
  // Делегирование на area: переживёт любую пересборку плиток.
  // Цена берётся из той же hmPriceOf, что и на плитке.

  window.showHeatmapTooltip = function (symbol, x, y) {
    const tip = document.getElementById('heatmap-tooltip');
    if (!tip) return;
    const s = String(symbol || '').toUpperCase();
    const rawBase = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    // Заголовок — короткое имя как на плитке (SPX, BTC, BYNRUB…), у USIDX к
    // нему полное название инструмента, у MOEX-пары — пара 'BASE/QUOTE' и
    // сырой тикер (по нему ищут на MOEX/TV); у остальных тикеров заголовок —
    // полный тикер без префикса биржи.
    const disp = (typeof window.getUsidxDisplay === 'function')
      ? window.getUsidxDisplay(rawBase) : null;
    const base = hmTickerLabel(symbol);
    const fxQuote = (rawBase === 'USD000UTSTOM' || rawBase === 'EUR_RUB__TOM')
      ? rawBase.slice(0, 3)
      : (/^([A-Z]{3})_?RUB/.exec(rawBase) || [])[1];
    const val = window.hmPeriodChangeOf(symbol);
    const rec = hmPeriodChanges[symbol];
    const partial = hmPeriod !== 'day' && rec && rec.partial;
    const bySession = hmSessionFallbackInUse(symbol);
    const valHtml = (typeof formatChange === 'function')
      ? formatChange(val)
      : `<span>${val === null || val === undefined ? '—' : (val >= 0 ? '+' : '') + Number(val).toFixed(2) + '%'}</span>`;
    const valCls = (val !== null && val !== undefined) ? (val >= 0 ? 'text-green' : 'text-red') : '';
    const price = hmPriceOf(symbol);
    const priceHtml = (price !== null && typeof formatPriceAuto === 'function')
      ? formatPriceAuto(price) : '—';

    tip.innerHTML = `
      <div class="hm-tip-symbol">${typeof escapeHtml === 'function' ? escapeHtml(base) : base}</div>
      ${disp ? `<div class="hm-tip-name">${typeof escapeHtml === 'function' ? escapeHtml(disp.name) : disp.name} · ${typeof escapeHtml === 'function' ? escapeHtml(rawBase) : rawBase}</div>`
        : (fxQuote ? `<div class="hm-tip-name">${fxQuote}/RUB · ${typeof escapeHtml === 'function' ? escapeHtml(rawBase) : rawBase}</div>` : '')}
      <div class="hm-tip-row">Цена: <strong>${priceHtml}</strong></div>
      <div class="hm-tip-row">${PERIOD_LABELS[hmPeriod] || ''}: <strong class="${valCls}">${valHtml}</strong></div>
      ${bySession ? '<div class="hm-tip-note">Вне торгов — изменение за последнюю торговую сессию</div>' : ''}
      ${partial ? '<div class="hm-tip-note">Истории не хватает на весь период — расчёт частичный</div>' : ''}`;

    tip.style.display = 'block';
    tip.style.visibility = 'hidden';
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = x + 14, top = y + 14;
    if (left + tw + 8 > window.innerWidth) left = x - tw - 14;
    if (top + th + 8 > window.innerHeight) top = y - th - 14;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = Math.max(4, top) + 'px';
    tip.style.visibility = 'visible';
  };

  window.hideHeatmapTooltip = function () {
    const tip = document.getElementById('heatmap-tooltip');
    if (tip) tip.style.display = 'none';
  };

  function bindHeatmapEvents() {
    const area = document.getElementById('watchlist-heatmap');
    if (!area || area.dataset.hmBound) return;
    area.dataset.hmBound = '1';

    // Тач-устройства (матч '(hover: none)', проверяется в момент события —
    // режим может смениться, например, при подключении мыши к планшету):
    // плитки «только отображение» — без hover-подсказки и без перехода в
    // «График» по тапу (решение по мобильной адаптации). Эмулированный тапом
    // mousemove гасит подсказку, а не просто выходит: иначе на гибридных
    // устройствах (тач + мышь) она «залипнет» без mouseleave.
    const isTouchOnly = () => window.matchMedia('(hover: none)').matches;

    area.addEventListener('mousemove', (e) => {
      if (isTouchOnly()) { window.hideHeatmapTooltip(); return; }
      const tile = e.target.closest ? e.target.closest('.hm-tile') : null;
      if (!tile || !tile.dataset.symbol) { window.hideHeatmapTooltip(); return; }
      window.showHeatmapTooltip(tile.dataset.symbol, e.clientX, e.clientY);
    });
    area.addEventListener('mouseleave', () => window.hideHeatmapTooltip());
    area.addEventListener('click', (e) => {
      if (isTouchOnly()) return;
      const tile = e.target.closest ? e.target.closest('.hm-tile') : null;
      if (tile && tile.dataset.symbol) window.openHeatmapSymbol(tile.dataset.symbol);
    });

    // Мобильный пейджинг: горизонтальный свайп по ЗОНЕ листает страницы её
    // рейтинга (влево — вперёд, вправо — назад); соседние зоны не двигаются.
    // Зону берём из точки начала жеста. Решение «горизонтальность» принимаем
    // по факту жеста, без preventDefault — вертикальный скролл страницы
    // остаётся нативным.
    let touchX = null, touchY = null, touchZone = null;
    area.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { touchX = null; touchZone = null; return; }
      touchX = e.touches[0].clientX;
      touchY = e.touches[0].clientY;
      const g = e.target.closest ? e.target.closest('.hm-group') : null;
      touchZone = g ? g.dataset.zone : null;
    }, { passive: true });
    area.addEventListener('touchend', (e) => {
      if (touchX === null || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - touchX;
      const dy = e.changedTouches[0].clientY - touchY;
      const zone = touchZone;
      touchX = null;
      touchZone = null;
      if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (!HM_MOBILE_MQL.matches || !zone) return;
      const zmax = hmZoneMaxPage.get(zone);
      if (zmax === undefined || zmax <= 0) return; // зона без страниц
      const cur = hmMobilePages.get(zone) || 0;
      const next = Math.min(zmax, Math.max(0, cur + (dx < 0 ? 1 : -1)));
      if (next === cur) return;
      hmMobilePages.set(zone, next);
      window.renderHeatmap();
    }, { passive: true });

    // Перелayout при изменении размера окна (только когда карта видна).
    window.addEventListener('resize', () => {
      if (sessionStorage.getItem('activePage') !== 'home') return;
      clearTimeout(hmResizeTimer);
      hmResizeTimer = setTimeout(() => window.renderHeatmap(), 150);
    });
    // Пересечение брейкпоинта 768 — срезка зон включается/выключается.
    // Слушаем саму media query, а не только resize: в некоторых окружениях
    // (встроенные вьюпорты, эмуляции) смена размера без resize-события
    // молча оставляла карту в прежнем режиме.
    const onHeatmapMobileTierChange = () => {
      if (sessionStorage.getItem('activePage') !== 'home') return;
      window.renderHeatmap();
    };
    if (HM_MOBILE_MQL.addEventListener) {
      HM_MOBILE_MQL.addEventListener('change', onHeatmapMobileTierChange);
    } else if (HM_MOBILE_MQL.addListener) {
      HM_MOBILE_MQL.addListener(onHeatmapMobileTierChange); // старые Safari
    }
  }

  // === КЛИК ПО ПЛИТКЕ -> WATCHLIST ===
  window.openHeatmapSymbol = function (symbol) {
    window.navigateTo('watchlist');
    const cur = window.getCurrentList();
    if (cur && Array.isArray(cur.tickers) && cur.tickers.includes(symbol)) {
      // Тикер уже в активном списке — тот же путь, что клик по строке watchlist.
      cur.activeSymbol = symbol;
      window.setActiveSymbolInDb(window.appState.activeListId, symbol);
      if (typeof createChart === 'function') createChart(symbol);
      if (typeof render === 'function') render();
      return;
    }
    // Иначе — первый список, где тикер лежит (из собранного состава карты).
    const entry = hmSymbols.find(s => s.symbol === symbol);
    const listId = (entry && entry.lists.length)
      ? entry.lists[0]
      : (typeof window.findListWithTicker === 'function' ? window.findListWithTicker(symbol) : null);
    if (!listId || !window.appState.lists[listId]) {
      if (typeof log === 'function') log(`Тикер ${symbol} не найден в списках`, 'error');
      return;
    }
    if (listId !== window.appState.activeListId) {
      window.switchList(listId);
      // switchList запускает syncListWithDb (async): её ответ с БД может
      // перезаписать активный тикер старым значением — переустанавливаем
      // после синхронизации.
      Promise.resolve(window.syncListWithDb(listId)).then(() => {
        const l = window.appState.lists[listId];
        if (l && window.appState.activeListId === listId) l.activeSymbol = symbol;
      });
    } else {
      const l = window.appState.lists[listId];
      if (l) l.activeSymbol = symbol;
    }
    // immediate=true — без дебаунса 400 мс: выбор должен успеть до sync-ответа.
    window.setActiveSymbolInDb(listId, symbol, true);
    if (typeof createChart === 'function') createChart(symbol);
  };

  // === ПЕРИОД ===
  window.setHeatmapPeriod = function (period) {
    if (!PERIODS.includes(period) || period === hmPeriod) return;
    hmPeriod = period;
    try { localStorage.setItem(HM_PERIOD_KEY, hmPeriod); } catch (e) { /* приватный режим */ }
    updateHeatmapPeriodButtons();
    // Мобильная срезка считается от изменений нового периода — возвращаем
    // все зоны к первым страницам и пересобираем раскладку (на десктопе
    // re-layout с теми же данными даёт идентичную сетку — прыжка нет).
    if (HM_MOBILE_MQL.matches) {
      hmMobilePages.clear();
      window.renderHeatmap();
    }
    // Сначала перекраска тем, что в памяти (данные прошлого периода), свежие
    // значения недели/месяца придёт следом — тогда heatmapOrderStale()
    // решит, нужно ли пересортировать плитки (один «прыжок», без дёргания).
    window.updateHeatmapColors();
    updateSessionBadge(); // плашка «Рынки закрыты» — только у периода «День»
    window.fetchHeatmapData();
  };

  function updateHeatmapPeriodButtons() {
    document.querySelectorAll('.hm-period-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.period === hmPeriod);
    });
  }

  // === СОРТИРОВКА ПЛИТОК ===
  window.setHeatmapSort = function (sort) {
    if (!SORTS.includes(sort) || sort === hmSort) return;
    hmSort = sort;
    try { localStorage.setItem(HM_SORT_KEY, hmSort); } catch (e) { /* приватный режим */ }
    updateHeatmapSortButtons();
    // Новый рейтинг пейджинга — начинаем с его начала (стр. 0: в «росте» —
    // самые прибыльные, в «падении» — самые убыточные)
    if (HM_MOBILE_MQL.matches) hmMobilePages.clear();
    window.renderHeatmap(); // раскладка по уже загруженным данным окраски
  };

  function updateHeatmapSortButtons() {
    document.querySelectorAll('.hm-sort-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.sort === hmSort);
    });
  }

  // === ЗАГРУЗКА И ОПРОС ===
  window.loadHeatmap = async function () {
    const area = document.getElementById('watchlist-heatmap');
    if (!area) return;
    bindHeatmapEvents();
    updateHeatmapPeriodButtons();
    updateHeatmapSortButtons();
    // P12: клик по бейджу устаревших данных — повторить обновление
    const badge = document.getElementById('heatmap-stale-badge');
    if (badge && badge.dataset.staleWired !== '1') {
      badge.dataset.staleWired = '1';
      badge.addEventListener('click', () => window.fetchHeatmapData());
    }
    try {
      await window.collectHeatmapSymbols();
    } catch (e) {
      area.innerHTML = `<div class="widget-fallback">⚠️ Не удалось загрузить состав списков (${e.message}). Проверьте, что сервер запущен.</div>`;
      return;
    }
    window.renderHeatmap();
    await window.fetchHeatmapData();
  };

  window.startHeatmapPolling = function () {
    if (hmTimer) clearInterval(hmTimer);
    hmTicks = 0;
    hmTimer = setInterval(() => {
      if (sessionStorage.getItem('activePage') !== 'home') return;
      if (document.hidden) return;
      if (hmPeriod !== 'day') {
        hmTicks++;
        if (hmTicks % SLOW_PERIOD_TICKS !== 0) return; // неделя/месяц — раз в ~60 с
      }
      if (!hmSymbols.length) { window.loadHeatmap(); return; } // первая попытка могла не удаться
      window.fetchHeatmapData();
    }, REFRESH_MS);
  };

  // Смена темы: перекрасить существующие плитки и легенду без пересборки DOM
  // (функции безопасны при пустой карте плиток / отсутствии узлов легенды)
  document.addEventListener('themechange', () => {
    window.updateHeatmapColors();
  });
})();
