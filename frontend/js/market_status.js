// === СТАТУС БИРЖИ: ЧИП В ПРАВОМ УГЛУ ШАПКИ ГРАФИКА ===
// Единственный экземпляр индикатора — #market-status-chart в шапке графика
// (рядом с тикером/ТФ/«Индикаторы»/«Сравнить»), виден на разделе Watchlist;
// вне раздела его скрывает родительский .page — дополнительной логики
// видимости не требуется.
//
// Индикатор контекстный — следует за ВЫБРАННЫМ тикером watchlist:
//   * BINANCE:* (или *USDT/BTC/ETH) → «Binance · 24/7», оранжевая точка;
//     криптобиржа торгует круглосуточно, статус и таймер не нужны;
//   * US:AAPL и прочие NYSE/NASDAQ → «NYSE/NASDAQ · Открыта/Закрыта» + таймер.
//     Расписание считается локально (09:30–16:00 ET, пн–пт) — отдать его
//     бэкендом нечему: /api/market/status — только MOEX;
//   * USIDX:^GSPC (индексы/форекс/фьючерсы Yahoo) → «США · Открыта/Закрыта»
//     + таймер по тому же расписанию 09:30–16:00 ET: у индексов оно точное,
//     форекс (24/5) и фьючерсы (~23/5) торгуют шире — усреднение честно
//     описано в подсказке чипа;
//   * остальное (и пустой выбор) → «MOEX · Открыта/Аукцион/Закрыта»
//     + таймер. MOEX — основной источник терминала, поэтому показывается
//     и без выбранного тикера.
//
// MOEX-данные — бэкенд GET /api/market/status (состояние сессии доски TQBR
// по MOEX ISS, кэш 5 минут на сервере). Фронт пере-опрашивает раз в 5 минут
// и в промежутках считает отсчёт ЛОКАЛЬНО от until: тик каждую секунду не
// грузит сеть. До первого ответа и при недоступности бэкенда чип остаётся
// скрытым — пустая точка хуже, чем её отсутствие.
(function () {
  'use strict';

  const REFRESH_MS = 5 * 60 * 1000;  // пере-опрос /api/market/status
  const TICK_MS = 1000;              // локальный тик таймера
  // Когда until прошёл — состояние устарело: не ждём 5 минут до планового
  // опроса, обновляемся через 60 с (бэкенд к тому же успеет перечитать ISS).
  const OVERDUE_RECHECK_MS = 60 * 1000;

  const SHORT_LABELS = {
    open: 'Открыта',
    auction: 'Аукцион',
    closed: 'Закрыта',
    unknown: '—',
  };

  let pollTimer = null;
  let tickTimer = null;
  let untilTs = null;      // timestamp конца текущего окна (мс) или null
  let currentState = null; // 'open' | 'auction' | 'closed' | 'unknown'
  let lastData = null;     // последний ответ /api/market/status
  let currentMode = null;  // 'moex' | 'binance' | 'us' | 'usidx' — выбранный тикер

  function el(id) { return document.getElementById(id); }

  // Биржа выбранного тикера. Признак крипты — тот же, что в buildLogoHtml
  // (api.js): префикс BINANCE: либо суффикс USDT/BTC/ETH у базового тикера.
  function activeExchange() {
    let sym = '';
    try {
      const cur = typeof window.getCurrentList === 'function' ? window.getCurrentList() : null;
      sym = (cur && cur.activeSymbol) || '';
    } catch (e) { sym = ''; }
    const s = String(sym).trim().toUpperCase();
    if (!s || s.startsWith('SECTION:')) return 'moex';
    if (s.startsWith('BINANCE:')) return 'binance';
    if (s.startsWith('US:')) return 'us';
    if (s.startsWith('USIDX:')) return 'usidx';
    const base = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    if (/USDT$|BTC$|ETH$/.test(base)) return 'binance';
    return 'moex';
  }

  // === СЕССИЯ NYSE/NASDAQ (локальный расчёт) ===
  // Основные сессии: 09:30–16:00 ET, пн–пт. Часовой пояс Нью-Йорка берём
  // через Intl (DST учитывается браузером); праздники и сокращённые дни
  // не учитываем — в такие дни чип покажет «Открыта» с пустой сессией,
  // график просто не будет тикать (заметка об источнике это не скрывает).
  const US_OPEN_MIN = 9 * 60 + 30;   // 09:30 ET
  const US_CLOSE_MIN = 16 * 60;      // 16:00 ET

  function nyNow() {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', weekday: 'short',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date());
    const get = (t) => { const p = parts.find(p => p.type === t); return p ? p.value : ''; };
    const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    // hour12:false на полночь может вернуть «24» — нормализуем в 0
    const hour = parseInt(get('hour'), 10) % 24;
    return { day: days[get('weekday')] ?? 0, min: hour * 60 + parseInt(get('minute'), 10) };
  }

  function usSession() {
    const { day, min } = nyNow();
    const weekend = day === 0 || day === 6;
    const open = !weekend && min >= US_OPEN_MIN && min < US_CLOSE_MIN;
    let remainMs;
    if (open) {
      remainMs = (US_CLOSE_MIN - min) * 60000;             // до закрытия сессии
    } else {
      // Минуты до ближайшего открытия 09:30 ET в рабочий день
      let daysAhead = 0;
      let d = day;
      if (!weekend && min < US_OPEN_MIN) {
        daysAhead = 0;                                     // сегодня до открытия
      } else {
        daysAhead = 1;
        d = (d + 1) % 7;
        while (d === 0 || d === 6) { daysAhead++; d = (d + 1) % 7; }
      }
      remainMs = (daysAhead * 24 * 60 + US_OPEN_MIN - min) * 60000;
    }
    return { open, remainMs };
  }

  // «2:14:05» (> часа) / «14:05» — компактный отсчёт в чипе.
  function formatDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  }

  // ЧЧ:ММ по местным часам — «до 10:00» для закрытой биржи.
  function formatClock(ts) {
    try {
      return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  function render(data) {
    const wrap = el('market-status-chart');
    if (!wrap) return;
    lastData = data || null;
    const mode = activeExchange();
    // currentMode синхронен отрисовке: без этого localTick сравнивал бы
    // актуальную биржу со значением на момент start(), и возврат на исходную
    // биржу (US-список -> MOEX-список) пропускал бы перерисовку — чип висел
    // со «NYSE/NASDAQ» до планового опроса/перезагрузки страницы.
    currentMode = mode;

    let text;
    let timerText = '';
    let state;
    let title;

    if (mode === 'binance') {
      // Крипта: круглосуточная торговля — статус MOEX не показываем вовсе,
      // иначе «Закрыта» рядом с открытым графиком BTC вводила бы в заблуждение.
      currentState = 'open';
      untilTs = null;
      state = 'open';
      text = 'Binance · 24/7';
      title = 'Криптобиржа Binance: торги идут круглосуточно, 7 дней в неделю';
    } else if (mode === 'us' || mode === 'usidx') {
      // NYSE/NASDAQ и USIDX (индексы/форекс/фьючерсы Yahoo): сессия
      // считается локально (см. usSession) — /api/market/status отдаёт
      // только статус Мосбиржи.
      const sess = usSession();
      currentState = sess.open ? 'open' : 'closed';
      state = currentState;
      text = mode === 'usidx'
        ? `США · ${sess.open ? 'Открыта' : 'Закрыта'}`
        : `NYSE/NASDAQ · ${sess.open ? 'Открыта' : 'Закрыта'}`;
      if (sess.open) {
        // Таймер до закрытия: до nextTs локальный тик считает сам
        untilTs = Date.now() + sess.remainMs;
        timerText = formatDuration(sess.remainMs);
      } else {
        // Закрыта: до открытия — компактный отсчёт (в выходные уйдёт за
        // сутки — форматDuration покажет «48:14:05»), часовой стрелки нет.
        untilTs = null;
        timerText = `открытие ${formatDuration(sess.remainMs)}`;
      }
      title = mode === 'usidx'
        ? 'USIDX (Yahoo): индексы — сессия NYSE/NASDAQ 09:30–16:00 ET, '
          + 'форекс — 24/5, фьючерсы — ~23/5; расписание усреднено по '
          + 'американской сессии, праздники не учитываются'
        : 'NYSE/NASDAQ: основные сессии 09:30–16:00 ET '
          + '(16:30–23:00 МСК летом / 17:30–00:00 зимой), пн–пт; '
          + 'праздники и сокращённые дни не учитываются';
    } else {
      currentState = data && data.status ? data.status : 'unknown';
      const short = SHORT_LABELS[currentState] || '—';
      state = currentState;
      // Имя биржи — в самом тексте чипа: без подписи неочевидно,
      // чей статус показан (терминал ведёт и MOEX, и крипту).
      text = currentState === 'unknown' ? short : `MOEX · ${short}`;
      if (data && data.until) {
        const until = Date.parse(data.until);
        if (!Number.isNaN(until)) {
          untilTs = until;
          if (currentState === 'closed') {
            // Закрыта: таймер бессмысленно длинный — показываем время открытия.
            timerText = `до ${formatClock(until)}`;
          } else {
            timerText = formatDuration(until - Date.now());
          }
        } else {
          untilTs = null;
        }
      } else {
        untilTs = null;
      }
      // Полный лейбл бэкенда («Утренняя сессия», «Аукцион закрытия»…)
      const degraded = data && data.degraded;
      const fullLabel = (data && data.label) || short;
      title = degraded
        ? `MOEX: ${fullLabel} — данные могли устареть (сервер ISS недоступен)`
        : `MOEX (доска TQBR): ${fullLabel} · расписание торгов Мосбиржи`;
    }

    wrap.dataset.state = state;
    wrap.dataset.exchange = mode;
    const textEl = wrap.querySelector('.market-status-text');
    if (textEl && textEl.textContent !== text) textEl.textContent = text;
    const timerEl = wrap.querySelector('.market-status-timer');
    if (timerEl && timerEl.textContent !== timerText) timerEl.textContent = timerText;
    wrap.title = title;
    wrap.hidden = false;
  }

  async function refresh() {
    try {
      const res = await window.fetchWithTimeout(
        `${window.API_BASE}/api/market/status`, {}, 15000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
    } catch (e) {
      // Бэкенд недоступен: оставляем последний статус, но помечаем подсказку
      const wrap = el('market-status-chart');
      if (wrap) wrap.title = `Статус биржи недоступен (${e.message})`;
    }
  }

  function localTick() {
    // Смена выбранного тикера (например, перешли с SBER на BTCUSDT) —
    // чип переключается на биржу тикера без ожидания опроса.
    if (activeExchange() !== currentMode) { render(lastData); return; }
    // Крипта: 24/7, отсчёта нет.
    if (currentMode === 'binance') return;
    if (untilTs == null || currentState === 'closed') return;
    const remain = untilTs - Date.now();
    if (remain < -OVERDUE_RECHECK_MS) { refresh(); return; } // окно кончилось — пере-опрос
    const wrap = el('market-status-chart');
    const timerEl = wrap && typeof wrap.querySelector === 'function'
      ? wrap.querySelector('.market-status-timer') : null;
    const text = formatDuration(remain);
    if (timerEl && timerEl.textContent !== text) timerEl.textContent = text;
  }

  function start() {
    if (currentMode != null) return; // старт идемпотентен
    if (!el('market-status-chart')) return; // чипа нет — работать нечему
    currentMode = activeExchange();
    refresh();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refresh, REFRESH_MS);
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(localTick, TICK_MS);
  }

  // Скрипты подключены defer — DOM уже разобран к моменту выполнения,
  // стартуем сразу; navigateTo и прочие таймеры не требуются.
  start();
})();
