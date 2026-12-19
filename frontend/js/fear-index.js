// === ВКЛАДКА «ИНДЕКС СТРАХА» (правая колонка нижней панели «Графика») ===
//
// Один полукруглый датчик Fear & Greed, данные которого привязаны к
// АКТИВНОМУ СПИСКУ тикеров (кейс: выбрали CRYPTO в дропдауне списков —
// датчик крипторынка; переключили на USA — тот же датчик для акций США):
//   список крипты (тикеры BINANCE:...)  -> /api/fear-greed/crypto (Alternative.me)
//   список акций США (US:...)           -> /api/fear-greed/stocks  (CNN)
//   список RUS (MOEX:…)                 -> /api/fear-greed/moex    (собственный
//       индекс Мосбиржи: моментум IMOEX к MA125 + ширина рынка + волатильность
//       + RGBI-vs-IMOEX, поровну; расчёт на бэкенде — fear_greed_service.py)
// Вкладка видна ТОЛЬКО на этих двух рынках: на списках Мосбиржи (RUS,
// Красный), Индексах, фьючерсах/валютах источников индекса нет — кнопка
// скрывается целиком, а если вкладка была открыта, колонка возвращается
// на «Алерты» (updateFearTabVisibility, вызывают switchList/syncListWithDb
// в state.js и navigateTo в main.js).
// CNN отдаёт JSON только с браузерными заголовками и без CORS, поэтому оба
// индекса приходят через прокси backend/main.py (TTL-кэш в сервисе).
// Рынок списка — по тикерам: преобладают BINANCE: — крипта, преобладают
// US: — акции США, иначе рынок не поддержан. Пока состав списка не загружен
// (tickers пуст до syncListWithDb), работает эвристика по названию списка
// (CRYPTO/КРИПТ → крипта, USA/США → акции, остальное — вкладка скрыта).
//
// Перерисовка: при открытии вкладки (switchRightTab в ui.js) и при смене
// списка (state.js, только если вкладка активна).

(function () {
  'use strict';

  // TTL клиентского кэша — тот же интервал, что на сервере
  // (CACHE_TTL в services/fear_greed_service.py): оба индекса обновляются
  // максимум раз в сутки, чаще опрашивать незачем.
  const CACHE_TTL = 10 * 60 * 1000;

  // Палитра шкалы — конвенция alternative.me/CNN; токенов для «страх»-оранжевого
  // и «жадность»-салатового в styles.css нет, поэтому цвета заданы явно.
  const SCALE = [
    { max: 24, label: 'Крайний страх', color: '#ef5350' },
    { max: 44, label: 'Страх', color: '#f7931b' },
    { max: 55, label: 'Нейтрально', color: '#ffca28' },
    { max: 75, label: 'Жадность', color: '#8bc34a' },
    { max: 100, label: 'Крайняя жадность', color: '#26a69a' },
  ];
  // Классификации источников (alternative.me и CNN, нижний регистр) → подпись
  // по шкале; неизвестное значение отдаём на усмотрение зоны.
  const LABELS_RU = {
    'extreme fear': 'Крайний страх',
    'fear': 'Страх',
    'neutral': 'Нейтрально',
    'greed': 'Жадность',
    'extreme greed': 'Крайняя жадность',
  };

  const cache = { crypto: null, stocks: null }; // { at, data }
  const inflight = {};

  function zoneOf(value) {
    const v = Number(value) || 0;
    return SCALE.find(z => v <= z.max) || SCALE[SCALE.length - 1];
  }

  function labelRu(data) {
    const fromSource = LABELS_RU[String(data.label || '').toLowerCase()];
    return fromSource || zoneOf(data.value).label;
  }

  // 12 → «12», 40.4 → «40.4» (плавающее приходит из CNN)
  function fmt(value) {
    return Number.isInteger(+value) ? String(value) : (+value).toFixed(1);
  }

  // Рынок активного списка: 'crypto' | 'stocks' | 'moex' | null (не поддержан
  // — вкладка «Индекс страха» скрывается). Крипта — преобладание BINANCE:,
  // акции США — преобладание US:. Собственный MOEX-индекс — только для списка
  // RUS (по требованию): тикеры MOEX-акций в списках хранятся БЕЗ префикса
  // (SBER, а не MOEX:SBER — префикс добавляет normalizeSymbol при запросах
  // данных), поэтому рынок MOEX определяем по имени списка. «Индексы»,
  // «Красный» и прочие списки вкладки не получают.
  function listMarket(list) {
    const tickers = (list && list.tickers) || [];
    const real = tickers.filter(s => typeof s === 'string' && !s.startsWith('SECTION:'));
    const name = String((list && list.name) || '');
    if (real.length) {
      if (real.filter(s => s.startsWith('BINANCE:')).length * 2 >= real.length) return 'crypto';
      if (real.filter(s => s.startsWith('US:')).length * 2 >= real.length) return 'stocks';
      if (/\brus\b/i.test(name)) return 'moex';
      return null;
    }
    const lower = name.toLowerCase();
    if (/крипт|crypto/.test(lower)) return 'crypto';
    if (/usa|сша|америк|stock/.test(lower)) return 'stocks';
    if (/\brus\b/i.test(name)) return 'moex';
    return null;
  }

  function fetchData(market) {
    const hit = cache[market];
    if (hit && Date.now() - hit.at < CACHE_TTL) return Promise.resolve(hit.data);
    if (inflight[market]) return inflight[market];
    const url = market === 'crypto'
      ? `${API_BASE}/api/fear-greed/crypto`
      : market === 'moex'
        ? `${API_BASE}/api/fear-greed/moex`
        : `${API_BASE}/api/fear-greed/stocks`;
    inflight[market] = fetchWithTimeout(url, {}, 15000)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then(data => {
        cache[market] = { at: Date.now(), data };
        return data;
      })
      .finally(() => { delete inflight[market]; });
    return inflight[market];
  }

  function gaugeSvg(value) {
    const W = 200, H = 118, CX = 100, CY = 100, R = 80;
    const v = Math.max(0, Math.min(100, Number(value) || 0));
    const angle = 180 * (v / 100) - 90; // -90…+90 от вертикали
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Индекс ${fmt(v)} из 100">
      <defs><linearGradient id="fear-gauge-grad" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#ef5350"/><stop offset="25%" stop-color="#f7931b"/>
        <stop offset="50%" stop-color="#ffca28"/><stop offset="75%" stop-color="#8bc34a"/>
        <stop offset="100%" stop-color="#26a69a"/></linearGradient></defs>
      <path d="M ${CX - R} ${CY} A ${R} ${R} 0 0 1 ${CX + R} ${CY}" fill="none" stroke="url(#fear-gauge-grad)" stroke-width="13" stroke-linecap="round"/>
      <g transform="rotate(${angle} ${CX} ${CY})">
        <line x1="${CX}" y1="${CY}" x2="${CX}" y2="${CY - R + 16}" stroke="var(--text-strong)" stroke-width="3" stroke-linecap="round"/>
        <circle cx="${CX}" cy="${CY}" r="5.5" fill="var(--text-strong)"/>
      </g>
    </svg>`;
  }

  function renderWidget(market, data) {
    const zone = zoneOf(data.value);
    const marketName = market === 'crypto' ? 'Крипторынок'
      : market === 'moex' ? 'Акции Мосбиржи' : 'Акции США';
    const source = market === 'crypto' ? 'Alternative.me'
      : market === 'moex' ? 'собственный индекс' : 'CNN';
    return `<div class="fear-widget">
      <div class="fear-card">
        <div class="fear-gauge">
          ${gaugeSvg(data.value)}
          <div class="fear-gauge-value" style="color:${zone.color}">${fmt(data.value)}<small>/100</small></div>
          <span class="fear-chip" style="color:${zone.color};background:${zone.color}22">${labelRu(data)}</span>
          <div class="fear-gauge-name">${marketName} · ${source}</div>
          <div class="fear-gauge-scale"><span>0</span><span>25</span><span>50</span><span>75</span><span>100</span></div>
        </div>
      </div>
    </div>`;
  }

  // Пустые состояния — те же классы, что у заглушки алертов (единый вид колонки)
  function renderLoading() {
    return '<div class="alert-empty"><div class="alert-empty-title">Загружаю индекс страха…</div></div>';
  }

  function renderError(message) {
    return `<div class="alert-empty">
      <div class="alert-empty-title">Не удалось загрузить индекс</div>
      <div class="alert-empty-hint">${escapeHtml(message || 'Источник недоступен')}</div>
      <button type="button" class="alert-empty-cta" onclick="renderFearIndexTab()">Повторить</button>
    </div>`;
  }

  // Подпись в шапке колонки (на месте кнопки «+ Добавить», см. index.html)
  function updateMeta(market, list) {
    const meta = document.getElementById('fear-updated');
    if (!meta) return;
    const hit = cache[market];
    const time = hit ? new Date(hit.at).toTimeString().slice(0, 5) : '—';
    meta.textContent = `Список: ${(list && list.name) || '—'} · обновлено ${time}`;
  }

  // Защита от гонок: пока летит запрос, вкладку могли переключить или сменить
  // список — устаревший ответ не должен перерисовать панель.
  let renderSeq = 0;
  window.renderFearIndexTab = async function () {
    const pane = document.getElementById('fear-index-panel');
    if (!pane) return;
    const seq = ++renderSeq;
    const market = listMarket(typeof getCurrentList === 'function' ? getCurrentList() : null);
    if (!market) return; // рынок списка не поддержан — вкладка скрыта (updateFearTabVisibility)

    // Есть кэш — рисуем сразу (даже устаревший: источники обноваются раз в
    // сутки, «Загружаю…» при каждом открытии вкладки только мигал бы), затем
    // fetchData в фоне обновит данные, если TTL истёк.
    if (cache[market]) {
      pane.innerHTML = renderWidget(market, cache[market].data);
      updateMeta(market, typeof getCurrentList === 'function' ? getCurrentList() : null);
    } else {
      pane.innerHTML = renderLoading();
    }

    let data;
    try {
      data = await fetchData(market);
    } catch (e) {
      // Сеть/прокси недоступны: свежих данных нет — показываем ошибку,
      // при живом кэше оставляем последний датчик как есть.
      if (seq !== renderSeq) return;
      if (!cache[market]) {
        pane.innerHTML = renderError(e && e.message ? e.message : String(e));
      }
      return;
    }
    if (seq !== renderSeq) return;
    // Список сменился, пока грузились данные, — перерисовываем под актуальный
    const listNow = typeof getCurrentList === 'function' ? getCurrentList() : null;
    if (listMarket(listNow) !== market) return window.renderFearIndexTab();
    pane.innerHTML = renderWidget(market, data);
    updateMeta(market, listNow);
  };

  // Для switchList/syncListWithDb (state.js) и navigateTo (main.js): кнопка
  // вкладки видна только на поддерживаемых рынках; если вкладка была открыта,
  // а список сменился на неподдерживаемый — колонка возвращается на «Алерты»,
  // на поддерживаемом — датчик перерисовывается под новый список.
  window.updateFearTabVisibility = function () {
    const btn = document.querySelector('.bottom-tabs-right .tab-btn[data-tab="fear"]');
    const supported = window.fearIndexAvailable();
    if (btn) btn.style.display = supported ? '' : 'none';
    if (window.fearIndexTabActive()) {
      if (!supported) {
        if (typeof switchRightTab === 'function') switchRightTab('alerts');
      } else if (typeof renderFearIndexTab === 'function') {
        renderFearIndexTab();
      }
    }
  };

  // Поддержан ли рынок активного списка (для гварда switchRightTab в ui.js)
  window.fearIndexAvailable = function () {
    return listMarket(typeof getCurrentList === 'function' ? getCurrentList() : null) !== null;
  };

  // Для switchRightTab (ui.js): вкладка активна?
  window.fearIndexTabActive = function () {
    const btn = document.querySelector('.bottom-tabs-right .tab-btn.active');
    return !!(btn && btn.dataset.tab === 'fear');
  };
})();
