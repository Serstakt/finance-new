# === СТАТУС МОСБИРЖИ (индикатор в навбаре терминала) ===
#
# Точный признак идущей сессии — поле TRADINGSESSION в marketdata любой
# бумаги доски TQBR (запрашиваем SBER — бумага с обычным режимом торгов):
#   0 — торги не проводятся (выходной/праздник/межсессионный перерыв);
#   1 — основная сессия;
#   2 — вечерняя сессия;
#   3 — утренняя сессия.
# Поле отражает фактическое расписание, включая праздники и сокращённые
# дни, поэтому отдельная проверка календаря не нужна. Прямо указанный в
# задаче /iss/engines/stock/schedules проверен и НЕ годится: он отдаёт
# расписание на уровне всего engine «stock» (валюты торгуют в праздники,
# выходные помечены рабочими) — статус акций TQBR по нему врёт.
#
# Границы сессий для таймера («до закрытия») — стандартный распорядок
# акций T+ МОСКОВСКОЙ БИРЖИ по московскому времени (MSK = UTC+3, без
# перехода на летнее время):
#   утренняя  06:50–10:00, основная 10:00–18:50 (аукцион закрытия
#   18:40–18:50), вечерняя 19:00–23:50.
#
# Три состояния индикатора:
#   open    — идёт основная сессия (🟢 «Открыта»);
#   auction — утренняя/вечерняя сессия или аукцион открытия/закрытия (🟡);
#   closed  — торгов нет (🔴), в until — время следующего открытия.
#
# Ответ кэшируется на 60 секунд: фронт пере-опрашивает раз в 5 минут и
# считает отсчёт локально. При недоступности ISS отдаём последний известный
# снимок (degraded=true); снимка нет вовсе — status='unknown', фронт
# прячет индикатор.

import time
from datetime import datetime, timedelta, timezone

import aiohttp

# MSK без перехода на летнее время (с 2011 г. фиксированный UTC+3)
MSK = timezone(timedelta(hours=3))

# Эталонная бумага для опроса состояния доски TQBR
REF_SECURITY = "SBER"

# URL marketdata одной бумаги: только нужные колонки
MARKETDATA_URL = (
    "https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR"
    f"/securities/{REF_SECURITY}.json"
    "?iss.meta=off&iss.only=marketdata"
    "&marketdata.columns=SECID,TRADINGSTATUS,TRADINGSESSION,UPDATETIME"
)

# Границы сессий (MSK) и окна аукционов — минуты от полуночи
MORNING = (6 * 60 + 50, 10 * 60)          # 06:50–10:00
MAIN = (10 * 60, 18 * 60 + 50)            # 10:00–18:50
CLOSING_AUCTION = (18 * 60 + 40, 18 * 60 + 50)  # 18:40–18:50
EVENING = (19 * 60, 23 * 60 + 50)         # 19:00–23:50
OPENING_AUCTION = (9 * 60 + 50, 10 * 60)  # 09:50–10:00

# TTL кэшей
SESSION_CACHE_TTL = 60          # опрос TRADINGSESSION
FALLBACK_TTL = 15 * 60          # как долго «последний известный статус» считается пригодным

_session_cache = {"fetched_at": 0.0, "session": None, "error": None}


async def _fetch_trading_session() -> int | None:
    """TRADINGSESSION эталонной бумаги: 0/1/2/3; None — ответ не распознан."""
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
        async with session.get(MARKETDATA_URL) as response:
            if response.status != 200:
                raise RuntimeError(f"HTTP {response.status}")
            data = await response.json(content_type=None)
    rows = (data.get("marketdata") or {}).get("data") or []
    if not rows:
        return None
    raw = rows[0][2] if len(rows[0]) > 2 else None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def _mm(now: datetime) -> int:
    return now.hour * 60 + now.minute


def _at(now: datetime, minutes: int) -> datetime:
    """Сегодняшние HH:MM (MSK) в aware datetime."""
    return now.replace(hour=minutes // 60, minute=minutes % 60, second=0, microsecond=0)


def _next_workday_opening(now: datetime) -> datetime:
    """Начало следующей ОСНОВНОЙ сессии (10:00 ближайшего рабочего дня).
    Выходные (сб/вс) пропускаются; праздники закрывает сам сигнал
    TRADINGSESSION (в праздники бэкенд не отдаёт 1/2/3) — здесь выбор
    ближайшего будня достаточно точен для отсчёта «до открытия»."""
    day = now
    for _ in range(8):
        is_today = day.date() == now.date()
        # Сегодня — только если основная сессия ещё не закончилась;
        # будни дальше — всегда кандидаты
        if day.weekday() < 5 and ((not is_today) or _mm(now) < MAIN[1]):
            return day.replace(hour=MAIN[0] // 60, minute=MAIN[0] % 60,
                               second=0, microsecond=0)
        day = (day + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return now


def _status_from_session(session: int | None, now: datetime) -> dict:
    """Состояние биржи по номеру активной сессии (0/1/2/3/None)."""
    if session is None:
        return {"status": "unknown", "label": "Нет данных", "session_kind": None,
                "until": None, "next": None}

    minutes = _mm(now)

    if session == 1:
        # Основная сессия; окно аукциона закрытия — жёлтая ступень
        if CLOSING_AUCTION[0] <= minutes < CLOSING_AUCTION[1]:
            return {"status": "auction", "label": "Аукцион закрытия",
                    "session_kind": "auction",
                    "until": _at(now, CLOSING_AUCTION[1]).isoformat(), "next": None}
        until = _at(now, MAIN[1])
        # После 18:50 фактического признака нет (сессия ещё числится активной
        # только в момент запроса) — till границы аукциона статус уже не случится
        if minutes >= MAIN[1]:
            return {"status": "closed", "label": "Мосбиржа закрыта",
                    "session_kind": None,
                    "until": _at(now, EVENING[0]).isoformat(),
                    "next": _at(now, EVENING[0]).isoformat()}
        return {"status": "open", "label": "Мосбиржа открыта",
                "session_kind": "main", "until": until.isoformat(), "next": None}

    if session == 3:
        return {"status": "auction", "label": "Утренняя сессия",
                "session_kind": "morning",
                "until": _at(now, MORNING[1]).isoformat(), "next": None}

    if session == 2:
        return {"status": "auction", "label": "Вечерняя сессия",
                "session_kind": "evening",
                "until": _at(now, EVENING[1]).isoformat(), "next": None}

    # session == 0 — торги не проводятся. До ближайшего окна активности:
    #   06:50 утренняя (сбор заявок) · 10:00 основная · 19:00 вечерняя.
    # Окна 09:50–09:59 (аукцион открытия) и 18:40–18:59 (аукцион закрытия и
    # перерыв) показываем жёлтым со своей подписью. Окна — только в будни:
    # в выходные сессия 0 весь день.
    workday = now.weekday() < 5
    if workday and MORNING[0] <= minutes < MORNING[1]:
        label = "Аукцион открытия" if minutes >= OPENING_AUCTION[0] else "Предоткрытие"
        return {"status": "auction", "label": label, "session_kind": "auction",
                "until": _at(now, MORNING[1]).isoformat(), "next": None}
    if workday and CLOSING_AUCTION[0] <= minutes < EVENING[0]:
        label = "Аукцион закрытия" if minutes < CLOSING_AUCTION[1] else "Перерыв"
        return {"status": "auction", "label": label, "session_kind": "auction",
                "until": _at(now, EVENING[0]).isoformat(), "next": None}

    opening = _next_workday_opening(now)
    return {"status": "closed", "label": "Мосбиржа закрыта",
            "session_kind": None,
            "until": opening.isoformat(),
            "next": opening.isoformat()}


async def get_market_status() -> dict:
    """Статус биржи для индикатора навбара (кэш 60 с, деградация честная)."""
    now = datetime.now(MSK)
    now_monotonic = time.monotonic()
    error = None

    if now_monotonic - _session_cache["fetched_at"] > SESSION_CACHE_TTL:
        try:
            session = await _fetch_trading_session()
            if session is not None:
                _session_cache["session"] = session
            _session_cache["fetched_at"] = now_monotonic
            _session_cache["error"] = None
        except Exception as e:  # noqa: BLE001 — сеть/таймаут не роняют endpoint
            error = str(e)
            if _session_cache["error"] is None:
                _session_cache["error"] = error

    stale = (now_monotonic - _session_cache["fetched_at"]) > FALLBACK_TTL
    session = _session_cache["session"]

    if session is None or stale:
        return {
            "status": "unknown",
            "label": "Нет данных",
            "session_kind": None,
            "until": None,
            "next": None,
            "degraded": True,
            "error": error or _session_cache["error"],
            "updated_at": now.isoformat(),
        }

    result = _status_from_session(session, now)
    result["degraded"] = bool(error or _session_cache["error"])
    if error:
        result["error"] = error
    result["updated_at"] = now.isoformat()
    return result
