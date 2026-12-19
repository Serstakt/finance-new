# === ИНДЕКС СТРАХА И ЖАДНОСТИ (вкладка «Индекс страха» правой колонки
# нижней панели «Графика», рядом с «Алерты») ===
#
# Три рынка под один формат ответа {value, label, history, ...}:
#   crypto — Alternative.me (https://api.alternative.me/fng/, без ключа):
#            дневной индекс крипторынка, history — последние 30 дней
#            (API отдаёт их тем же ответом, value/label — текущий день).
#   stocks — неофициальный JSON CNN Fear & Greed
#            (https://production.dataviz.cnn.io/index/fearandgreed/graphdata).
#            Эндпоинт отдаёт данные только с браузерными заголовками и без
#            CORS-заголовка, поэтому фронт получает его через этот прокси.
#            Из fear_and_greed_historical.data берём дневные точки (последний
#            снапшот каждого UTC-дня, до 30) — по ним фронт при желании
#            посчитает динамику; previous_* отдаём как есть.
#   moex   — СОБСТВЕННЫЙ индекс Мосбиржи (официального аналога нет), принцип
#            тот же, что у CNN: несколько наблюдаемых рыночных величин,
#            каждая переведена в шкалу 0–100 относительно фиксированных
#            опорных точек, и усреднена с равными весами (по 25%):
#              * Моментум IMOEX       — IMOEX против своей 125-дневной MA
#                (−20% → 0 … 0% → 50 … +20% → 100);
#              * Ширина рынка         — доля ликвидных акций выше своей
#                50-дневной MA (0% → 0 … 100% → 100);
#              * Волатильность        — ст. отклонение дневных доходностей
#                IMOEX за 20 дней (0,5%/день → 100 … 4%/день → 0);
#              * Спрос на защиту      — доходность RGBI за 20 дней минус
#                доходность IMOEX за 20 дней (облигации обгоняют акции
#                на +5% → 0 … акции обгоняют на +5% → 100).
#            Сырьё — дневные свечи через moex_service.fetch_moex_candles
#            (ISS), история компонентов за ~30 торговых дней считается по
#            тем же формулам на скользящем окне. Опоры нормализации —
#            экспертные константы (ANCHORS), при желании их можно уточнять.
#
# Ответы кэшируются на 10 минут: крипто-индекс пересчитывается раз в сутки,
# CNN — по закрытию рынка США, MOEX-компоненты меняются только с новой
# дневной свечой.

import asyncio
import math
import time
from datetime import date, timedelta

import aiohttp

from . import moex_service

FNG_URL = "https://api.alternative.me/fng/?limit=30"
CNN_URL = "https://production.dataviz.cnn.io/index/fearandgreed/graphdata"
# CNN отсекает «не-браузерные» клиенты (curl получает HTTP 418 «I'm a teapot»)
# — нужен UA настоящего браузера и Referer страницы, куда встроен их виджет.
CNN_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json",
    "Referer": "https://edition.cnn.com/",
}

CACHE_TTL = 10 * 60  # секунды

_cache = {
    "crypto": {"at": 0.0, "data": None},
    "stocks": {"at": 0.0, "data": None},
    "moex": {"at": 0.0, "data": None},
    # сырьё MOEX-индекса: дневные закрытия тикеров, живут до конца дня
    "moex_closes": {"at": 0.0, "closes": None},
}

# Ликвидное ядро рынка акций для «ширины рынка»: список компонентовых
# бумаг фиксирован, чтобы состав выборки не зависел от содержимого
# watchlist-списков пользователя.
MOEX_UNIVERSE = (
    "SBER", "GAZP", "LKOH", "GMKN", "ROSN", "TATN", "MGNT", "PLZL",
    "NLMK", "YNDX", "MTSS", "ALRS", "SNGSP", "VTBR", "MOEX", "AFLT",
    "CHMF", "AKRN",
)

# Дневная свеча = интервал 24 в fetch_moex_candles. Горизонт истории:
# MA125 + окно волатильности + 30 точек истории компонент ≈ 180 торговых
# дней → 280 календарных с запасом.
MOEX_FROM_DAYS = 280
MOEX_CANDLES_TTL = 6 * 3600  # закрытия меняются раз в сутки

# Опорные точки нормализации компонент (см. шапку модуля)
MOEX_ANCHORS = {
    "momentum": (-0.20, 0.20),      # IMOEX к MA125: -20%…+20%
    "breadth": (0.0, 1.0),          # доля акций выше MA50: 0…1
    "volatility": (0.005, 0.040),   # ст. отклонение дневной доходности: 0,5%…4%
    "bonds": (-0.05, 0.05),         # RGBI за 20д минус IMOEX за 20д: -5%…+5%
}


def _score_anchors(value: float, low: float, high: float) -> float:
    """Линейная нормализация value из [low; high] в [0; 100] с клампом."""
    if high <= low:
        return 50.0
    score = (value - low) / (high - low) * 100.0
    return max(0.0, min(100.0, score))


def _zone_label(score: float) -> str:
    """Классификация зоны — те же пороги, что у alternative.me/CNN."""
    if score <= 24:
        return "Extreme Fear"
    if score <= 44:
        return "Fear"
    if score <= 55:
        return "Neutral"
    if score <= 75:
        return "Greed"
    return "Extreme Greed"


async def _moex_daily_closes() -> dict:
    """Дневные закрытия IMOEX/RGBI и вселенной акций: {ticker: {date: close}}.

    Свечи почти вечны (история), поэтому кэшируем на 6 часов; первый
    запрос — ~20 страниц ISS истории (по одной на тикер), дальше отдаём
    из памяти.
    """
    cached = _cache["moex_closes"]
    if cached["closes"] is not None and time.monotonic() - cached["at"] < MOEX_CANDLES_TTL:
        return cached["closes"]

    from_date = (date.today() - timedelta(days=MOEX_FROM_DAYS)).isoformat()
    tickers = ("IMOEX", "RGBI") + MOEX_UNIVERSE

    async def one(ticker: str) -> tuple[str, dict]:
        try:
            result = await moex_service.fetch_moex_candles(ticker, 24, from_date)
            candles = result.get("candles") or []
        except Exception:
            candles = []
        closes: dict[str, float] = {}
        for candle in candles:
            end = str(candle.get("end") or "")[:10]  # 'YYYY-MM-DD HH:MM:SS'
            close = candle.get("close")
            if end and close is not None:
                closes[end] = float(close)
        return ticker, closes

    results = await asyncio.gather(*(one(t) for t in tickers))
    closes = {ticker: series for ticker, series in results if series}
    if "IMOEX" not in closes:
        raise RuntimeError("moex: нет истории IMOEX")
    _cache["moex_closes"] = {"at": time.monotonic(), "closes": closes}
    return closes


def _sma(series: list[float], window: int, pos: int) -> float | None:
    """Простая средняя по последним `window` точкам до pos включительно."""
    if pos + 1 < window:
        return None
    return sum(series[pos + 1 - window: pos + 1]) / window


def _ret_n(series: list[float], pos: int, window: int) -> float | None:
    """Доходность за window точек до pos (close[pos]/close[pos-window] - 1)."""
    if pos < window or series[pos - window] == 0:
        return None
    return series[pos] / series[pos - window] - 1.0


def _compute_moex_components(closes: dict) -> dict:
    """Компоненты и итоговый индекс по каждому дню истории IMOEX.

    Возвращает {"dates": [...], "scores": [...], "components": {имя: [...]}} —
    последний элемент массивов соответствует текущему дню.
    """
    dates = sorted(closes["IMOEX"])
    imoex = [closes["IMOEX"][d] for d in dates]
    rgb_dates = closes.get("RGBI", {})
    rgb_series = [rgb_dates.get(d) for d in dates]  # None там, где нет торга

    # Серии закрытий вселенной, выровненные по датам IMOEX
    universe_series = []
    for ticker in MOEX_UNIVERSE:
        series = closes.get(ticker)
        if not series:
            continue
        universe_series.append([series.get(d) for d in dates])

    def component_at(pos: int) -> dict | None:
        # Моментум IMOEX к MA125
        sma125 = _sma(imoex, 125, pos)
        if not sma125:
            return None
        momentum = imoex[pos] / sma125 - 1.0
        # Волатильность: ст. отклонение дневных доходностей за 20 дней
        if pos < 20:
            return None
        returns = [imoex[i] / imoex[i - 1] - 1.0 for i in range(pos - 19, pos + 1)
                   if imoex[i - 1]]
        if len(returns) < 15:
            return None
        mean = sum(returns) / len(returns)
        vol = math.sqrt(sum((r - mean) ** 2 for r in returns) / len(returns))
        # Спрос на защиту: RGBI за 20 дней минус IMOEX за 20 дней
        ret20_imoex = _ret_n(imoex, pos, 20)
        rgb_here = rgb_series[pos]
        rgb_back = next((rgb_series[i] for i in range(pos - 20, -1, -1)
                         if rgb_series[i] is not None), None)
        if ret20_imoex is None or rgb_here is None or not rgb_back:
            return None
        bonds = rgb_here / rgb_back - 1.0 - ret20_imoex
        # Ширина рынка: доля бумаг вселенной выше своей 50-дневной MA
        above = total = 0
        for series in universe_series:
            here = series[pos]
            if here is None:
                continue
            window_vals = [series[i] for i in range(max(0, pos - 49), pos + 1)
                           if series[i] is not None]
            if len(window_vals) < 30:  # существенная часть окна должна быть
                continue
            ma50 = sum(window_vals) / len(window_vals)
            total += 1
            if here > ma50:
                above += 1
        if not total:
            return None
        breadth = above / total
        scores = {
            "momentum": _score_anchors(momentum, *MOEX_ANCHORS["momentum"]),
            "breadth": _score_anchors(breadth, *MOEX_ANCHORS["breadth"]),
            "volatility": _score_anchors(vol, *MOEX_ANCHORS["volatility"]),
            "bonds": _score_anchors(bonds, *MOEX_ANCHORS["bonds"]),
        }
        return scores

    out_dates, out_scores, out_components = [], [], {
        "momentum": [], "breadth": [], "volatility": [], "bonds": [],
    }
    for pos in range(len(dates)):
        scores = component_at(pos)
        if scores is None:
            continue
        total = sum(scores.values()) / len(scores)
        out_dates.append(dates[pos])
        out_scores.append(round(total, 1))
        for name, value in scores.items():
            out_components[name].append(round(value, 1))

    last = len(out_scores)
    if not last:
        raise RuntimeError("moex: недостаточно истории для расчёта")
    return {
        "dates": out_dates[-30:],
        "scores": out_scores[-30:],
        "components": {k: v[-30:] for k, v in out_components.items()},
        "last": last,
    }


async def get_moex_index() -> dict:
    """Собственный индекс страха/жадности Мосбиржи + история за 30 дней."""
    cached = _cache["moex"]
    if cached["data"] is not None and time.monotonic() - cached["at"] < CACHE_TTL:
        return cached["data"]
    closes = await _moex_daily_closes()
    computed = _compute_moex_components(closes)
    value = computed["scores"][-1]
    history = [
        {
            "value": score,
            "label": _zone_label(score),
            # датасет строкой — фронту достаточно; epoch считаем от даты
            "timestamp": int(time.mktime(
                time.strptime(computed["dates"][i], "%Y-%m-%d"))),
            "date": computed["dates"][i],
            "components": {
                name: computed["components"][name][i]
                for name in computed["components"]
            },
        }
        for i, score in enumerate(computed["scores"])
    ]
    return _stash("moex", {"value": value, "label": _zone_label(value), "history": history})


def _stash(kind: str, data: dict) -> dict:
    _cache[kind] = {"at": time.monotonic(), "data": data}
    return data


async def get_crypto_index() -> dict:
    """Индекс крипторынка Alternative.me + история за 30 дней (по возрастанию)."""
    cached = _cache["crypto"]
    if cached["data"] is not None and time.monotonic() - cached["at"] < CACHE_TTL:
        return cached["data"]
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
        async with session.get(FNG_URL) as response:
            if response.status != 200:
                raise RuntimeError(f"alternative.me: HTTP {response.status}")
            payload = await response.json(content_type=None)
    entries = payload.get("data") or []
    if not entries:
        raise RuntimeError("alternative.me: пустой ответ")

    def _point(entry: dict) -> dict:
        return {
            "value": int(entry["value"]),
            "label": str(entry.get("value_classification", "")),
            "timestamp": int(entry.get("timestamp", 0)),
        }

    history = [_point(e) for e in entries]
    history.sort(key=lambda p: p["timestamp"])  # API отдаёт от свежего к старому
    current = history[-1]
    return _stash("crypto", {"value": current["value"], "label": current["label"], "history": history})


async def get_stocks_index() -> dict:
    """Индекс рынка США (неофициальный CNN) + история (до 30 дневных точек)."""
    cached = _cache["stocks"]
    if cached["data"] is not None and time.monotonic() - cached["at"] < CACHE_TTL:
        return cached["data"]
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
        async with session.get(CNN_URL, headers=CNN_HEADERS) as response:
            if response.status != 200:
                raise RuntimeError(f"cnn.io: HTTP {response.status}")
            payload = await response.json(content_type=None)
    fg = payload.get("fear_and_greed") or {}
    if not fg:
        raise RuntimeError("cnn.io: в ответе нет fear_and_greed")

    # Дневные точки: x — мс (float), y — значение. Точек несколько в день
    # (индекс пересчитывается внутри торгового дня), оставляем последнюю.
    by_day: dict[int, dict] = {}
    for point in (payload.get("fear_and_greed_historical") or {}).get("data") or []:
        try:
            ts = int(float(point["x"]) // 1000)
            value = round(float(point["y"]), 1)
        except (KeyError, TypeError, ValueError):
            continue
        by_day[ts // 86400] = {"value": value, "timestamp": ts}
    history = sorted(by_day.values(), key=lambda p: p["timestamp"])[-30:]

    def _prev(key: str) -> float:
        try:
            return round(float(fg.get(key, 0)), 1)
        except (TypeError, ValueError):
            return 0.0

    # rating у CNN в нижнем регистре («fear») — приводим к виду классификаций
    # alternative.me («Fear»), фронт маппит оба набора в русские подписи.
    return _stash("stocks", {
        "value": round(float(fg.get("score", 0)), 1),
        "label": str(fg.get("rating", "")).capitalize(),
        "previous_close": _prev("previous_close"),
        "previous_1_week": _prev("previous_1_week"),
        "previous_1_month": _prev("previous_1_month"),
        "previous_1_year": _prev("previous_1_year"),
        "history": history,
    })
