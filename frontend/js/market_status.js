// === СТАТУС БИРЖИ: ЧИП В ПРАВОМ УГЛУ ШАПКИ ГРАФИКА ===
// Единственный экземпляр индикатора — #market-status-chart в шапке графика
// (рядом с тикером/ТФ/«Индикаторы»/«Сравнить»), виден на разделе Watchlist;
// вне раздела его скрывает родительский .page — дополнительной логики
// видимости не требуется.
//
// Индикатор контекстный — следует за ВЫБРАННЫМ тикером watchlist:
//   * BINANCE:* (или *USDT/BTC/ETH) → «Binance · 24/7», оранжевая точка;
//     криптобиржа торгует круглосуточно, статус и таймер не нужны;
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
  let currentMode = null;  // 'moex' | 'binance' — выбранный тикер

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
    const base = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    if (/USDT$|BTC$|ETH$/.test(base)) return 'binance';
    return 'moex';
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
