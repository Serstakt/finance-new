"""Котировки и свечи NYSE/NASDAQ через публичный API Yahoo Finance.

Yahoo Finance — неофициальный API без ключей: обязательный заголовок
User-Agent (без него отдаётся страница-заглушка), а «прямой» эндпоинт
котировок v7/quote требует crumb-механику — поэтому цены берутся из meta
графика v8/finance/chart и батч-эндпоинта v7/finance/spark (оба отдают
regularMarketPrice без крошек и cookie). Поиск тикеров — v1/finance/search
(сервис symbol_search_service).

Префикс символов — 'US:' (единый для обеих бирж: Yahoo ищет тикер
независимо от NYSE/NASDAQ). Коды таймфреймов те же, что у ISS/Binance:
60 (час) → '1h', 24 (день) → '1d', 7 (неделя) → '1wk', 31 (месяц) → '1mo'.

Свечи Yahoo приходят эпохой UTC (время открытия бара) — конвертируются в
ISO-строки 'YYYY-MM-DD HH:MM:SSZ' (та же конвенция, что у Binance в
crypto_service: 'Z' на фронте парсится как UTC). Оборота в деньгах Yahoo
не отдаёт — поле value остаётся None (фронт рисует объём в акциях).
"""
import asyncio
import time
from datetime import datetime, timedelta, timezone
from typing import Optional
from urllib.parse import quote

import aiohttp

YAHOO_BASE = "https://query1.finance.yahoo.com"

# Заголовок обязателен: без него Yahoo отвечает страницей anti-bot заглушкой.
_YA_HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/126.0 Safari/537.36"),
    "Accept": "application/json",
}

# Коды интервалов ISS/Binance -> коды Yahoo. 1h у Yahoo ограничен глубиной
# 730 дней (ровно на границе Yahoo отвечает 422 — берём 700 с запасом).
YAHOO_INTERVALS = {60: "1h", 24: "1d", 7: "1wk", 31: "1mo"}
_MAX_RANGE_DAYS = {60: 700}

# Полное имя биржи Yahoo -> код TradingView: виджет раздела понимает только
# биржевые префиксы («NASDAQ:NVDA», голый тикер он не резолвит), а ETF
# торгуются на Arca/American — их коды для TV отличны от NYSE. Понадобится
# и фронту («память бирж» для tvSymbolCode), поэтому функция публичная.
TV_EXCHANGE_MAP = {
    "nasdaqgs": "NASDAQ", "nasdaqgm": "NASDAQ", "nasdaqcm": "NASDAQ",
    "nasdaq": "NASDAQ", "nyse": "NYSE", "nysearca": "NYSEARCA",
    "nyse arca": "NYSEARCA", "nyse american": "NYSEMKT",
    "nyseamerican": "NYSEMKT", "bats trading": "BATS", "bats": "BATS",
    "cboe": "BATS",
}


def tv_exchange(full_exchange_name):
    """'NasdaqGS'/'NYSE'/'NYSEArca' -> 'NASDAQ'/'NYSE'/'NYSEARCA' (или None)."""
    return TV_EXCHANGE_MAP.get(str(full_exchange_name or "").strip().lower())


async def _get_json(url: str) -> dict:
    """GET url -> dict Yahoo; при сетевой ошибке/не-200 возвращает {'error': …}."""
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as session:
        try:
            async with session.get(url, headers=_YA_HEADERS) as response:
                if response.status != 200:
                    return {"error": f"Not found (Status {response.status})"}
                return await response.json(content_type=None)
        except asyncio.TimeoutError:
            return {"error": "Timeout"}
        except Exception as e:
            return {"error": str(e)}


def _extract_chart(payload: dict) -> dict:
    """Сырой ответ v8/finance/chart -> {meta, timestamps, quote} | {'error'}.

    Ошибки Yahoo двух форм: chart.error ('Invalid Input' на неизвестный
    тикер) или пустой result. Нормализуем в {'error': str} — callers выше
    проверяют только это поле.
    """
    chart = (payload or {}).get("chart") or {}
    if chart.get("error"):
        desc = chart["error"].get("description") or chart["error"].get("code") or "error"
        return {"error": str(desc)}
    results = chart.get("result") or []
    if not results:
        return {"error": "No chart data"}
    res = results[0]
    quote_obj = ((res.get("indicators") or {}).get("quote") or [{}])[0]
    return {"meta": res.get("meta") or {}, "timestamps": res.get("timestamp") or [],
            "quote": quote_obj}


def _ts_to_iso(ts: int, bar_seconds: int) -> tuple[str, str]:
    """Эпоха UTC -> (begin, end) в формате 'YYYY-MM-DD HH:MM:SSZ'.

    end — приблизительный: для 1ч/дневных это открытие следующего бара,
    для недельных/месячных Yahoo отдаёт только точку открытия, точную
    границу не считает ни фронт (toKline берёт begin), ни хранилище.
    """
    start = datetime.fromtimestamp(int(ts), tz=timezone.utc)
    end = start + timedelta(seconds=bar_seconds)
    fmt = "%Y-%m-%d %H:%M:%S"
    return start.strftime(fmt) + "Z", end.strftime(fmt) + "Z"


def _date_to_epoch(date_str: str, end_of_day: bool = False) -> int:
    """'YYYY-MM-DD' -> эпоха UTC (сек). end_of_day=True — конец суток."""
    d = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    if end_of_day:
        d += timedelta(days=1) - timedelta(seconds=1)
    return int(d.timestamp())


async def fetch_us_candles(
    ticker: str,
    interval: int = 24,
    from_date: Optional[str] = None,
    till_date: Optional[str] = None,
) -> dict:
    """Свечи OHLCV NYSE/NASDAQ — вся доступная Yahoo история.

    interval: 60 (час), 24 (день), 7 (неделя), 31 (месяц) — те же коды, что
    у ISS/Binance. from/till: даты 'YYYY-MM-DD' (опционально). Часовым
    барам Yahoo не отдаёт глубже ~730 дней — период1 ограничивается этой
    границей (иначе пустой ответ вместо длинного).

    Пропуски между сессиями Yahoo отдаёт как null-строки в quote — они
    отфильтровываются (свеча без close не имеет смысла). Возвращает свечи
    в общем формате проекта: open/close/high/low/volume/value + begin/end.
    """
    ticker = ticker.upper().strip()
    yahoo_interval = YAHOO_INTERVALS.get(interval)
    if not yahoo_interval:
        return {"symbol": f"US:{ticker}", "error": f"Unsupported interval {interval}"}

    period2 = _date_to_epoch(till_date, end_of_day=True) if till_date else int(time.time())
    if from_date:
        period1 = _date_to_epoch(from_date)
    elif interval in _MAX_RANGE_DAYS:
        period1 = int(time.time()) - _MAX_RANGE_DAYS[interval] * 86400
    else:
        period1 = 0  # вся история (у Yahoo это датировка первого тика)

    url = (f"{YAHOO_BASE}/v8/finance/chart/{quote(ticker)}"
           f"?interval={yahoo_interval}&period1={period1}&period2={period2}"
           f"&includePrePost=false")

    data = await _get_json(url)
    if "error" in data:
        return {"symbol": f"US:{ticker}", "error": data["error"]}
    chart = _extract_chart(data)
    if "error" in chart:
        return {"symbol": f"US:{ticker}", "error": chart["error"]}

    ts_list = chart["timestamps"]
    q = chart["quote"]
    opens, highs, lows, closes = q.get("open") or [], q.get("high") or [], q.get("low") or [], q.get("close") or []
    volumes = q.get("volume") or []

    # Длина бара в секундах — для end (см. _ts_to_iso): 1ч/день/неделя точны,
    # месяц — округление (30 дней), на графиках не влияет.
    bar_seconds = {60: 3600, 24: 86400, 7: 7 * 86400, 31: 30 * 86400}[interval]

    result = []
    for i, ts in enumerate(ts_list):
        if ts is None or i >= len(closes) or closes[i] is None:
            continue
        begin, end = _ts_to_iso(ts, bar_seconds)
        result.append({
            "open": float(opens[i]) if opens[i] is not None else None,
            "close": float(closes[i]),
            "high": float(highs[i]) if highs[i] is not None else None,
            "low": float(lows[i]) if lows[i] is not None else None,
            "volume": float(volumes[i]) if i < len(volumes) and volumes[i] is not None else 0.0,
            "value": None,  # оборота в деньгах Yahoo не отдаёт
            "begin": begin,
            "end": end,
        })

    if not result:
        return {"symbol": f"US:{ticker}", "error": "No candles data", "candles": []}

    return {
        "symbol": f"US:{ticker}",
        "interval": interval,
        "source": "yahoo",
        # Код биржи TradingView (NASDAQ/NYSE/NYSEARCA/…) — фронт запоминает
        # его и подставляет в виджет (US:NVDA -> NASDAQ:NVDA)
        "exchange": tv_exchange(chart["meta"].get("fullExchangeName")),
        "candles": result,
    }


def _quote_changes(price: float, meta: dict, prev_close=None):
    """(changeDay %, changeValue) из meta Yahoo — общий расчёт котировок.

    changeDay — regularMarketChangePercent. Абсолютное изменение дня —
    fulldayChange (к вчерашнему закрытию); его нет — выводим из процента
    (price*pct/(100+pct)). prev_close подставляйте только когда он
    ГАРАНТИРОВАННО вчерашний (spark range=1d): у chart с окном 5д
    chartPreviousClose — закрытие ДО начала окна, не вчерашнее.
    """
    pct = meta.get("regularMarketChangePercent")
    change = meta.get("fulldayChange")
    if change is None and prev_close is not None and price:
        change = price - float(prev_close)
    if change is None and pct is not None and (100 + pct):
        change = price * pct / (100 + pct)
    if pct is None and change is not None and price and (price - change):
        pct = change / (price - change) * 100
    return pct, change


async def fetch_us_price(ticker: str) -> dict:
    """Котировка одной акции США — из meta графика v8 (range=5d, interval=1d).

    Meta графика несёт regularMarketPrice, regularMarketChangePercent и
    fulldayChange — этого достаточно для строки watchlist/валидации
    добавления, отдельный (crumb-эндпоинт v7/quote) не нужен.
    """
    ticker = ticker.upper().strip()
    url = f"{YAHOO_BASE}/v8/finance/chart/{quote(ticker)}?interval=1d&range=5d&includePrePost=false"
    data = await _get_json(url)
    if "error" in data:
        return {"symbol": f"US:{ticker}", "error": data["error"]}
    chart = _extract_chart(data)
    if "error" in chart:
        return {"symbol": f"US:{ticker}", "error": chart["error"]}

    meta = chart["meta"]
    price = meta.get("regularMarketPrice")
    if price is None:
        return {"symbol": f"US:{ticker}", "error": "No price in meta"}

    price = float(price)
    pct, change = _quote_changes(price, meta)

    return {
        "symbol": f"US:{ticker}",
        "price": price,
        "changeDay": round(float(pct), 4) if pct is not None else None,
        "changeValue": round(float(change), 6) if change is not None else None,
    }


async def fetch_us_prices_batch(tickers: list[str]) -> dict[str, dict]:
    """Цены сразу для нескольких тикеров США — батч-эндпоинт spark (v7).

    Один запрос на список (чанками по 10 символов: Yahoo отклоняет запрос
    с HTTP 400 «Number of symbols needs to be less than or equal to 20» —
    чанк в 25 символов падал ЦЕЛИКОМ, а мелкие чанки заодно снижают радиус
    отказа), ответ той же формы, что у /api/prices: {тикер_без_префикса:
    ответ}. Не найденные/ошибочные тикеры получают {'error': ...}, чтобы
    вызывающий (main.get_prices_batch) показал строку без цены, а не KeyError.
    """
    tickers = list(dict.fromkeys(t.upper().strip() for t in tickers if t and t.strip()))
    if not tickers:
        return {}

    out: dict[str, dict] = {t: {"symbol": f"US:{t}", "error": "No data"} for t in tickers}
    CHUNK = 10
    for i in range(0, len(tickers), CHUNK):
        chunk = tickers[i:i + CHUNK]
        url = (f"{YAHOO_BASE}/v7/finance/spark?symbols={quote(','.join(chunk))}"
               f"&range=1d&interval=1d&includePrePost=false")
        data = await _get_json(url)
        if "error" in data:
            continue  # чанк не удался — тикеры остаются с 'No data'

        results = (data.get("spark") or {}).get("result") or []
        for entry in results:
            t = str(entry.get("symbol") or "").upper()
            meta = ((entry.get("response") or [{}])[0].get("meta") or {})
            price = meta.get("regularMarketPrice")
            if price is None:
                continue
            price = float(price)
            # В spark range=1d chartPreviousClose — вчерашнее закрытие:
            # годится как база, если fulldayChange не пришёл
            prev_close = meta.get("chartPreviousClose")
            prev_close = float(prev_close) if prev_close is not None else None
            pct, change = _quote_changes(price, meta, prev_close=prev_close)
            out[t] = {
                "symbol": f"US:{t}",
                "price": price,
                "changeDay": round(float(pct), 4) if pct is not None else None,
                "changeValue": round(float(change), 6) if change is not None else None,
            }
    return out


# Кэш названий (шапка «Тест график»): {TICKER: {"name": str|None, "ts": float}}.
# Название компании почти вечно — положительный результат живёт в процессе;
# неудача кэшируется на 10 минут (Yahoo недоступен), чтобы не тормозить
# каждый запрос графика.
_us_name_cache: dict[str, dict] = {}
_NAME_NEG_TTL = 600.0


async def fetch_us_name(ticker: str) -> Optional[str]:
    """Короткое название компании (shortName meta графика) для шапки графика."""
    ticker = ticker.upper().strip()
    cached = _us_name_cache.get(ticker)
    now = time.monotonic()
    if cached and (cached["name"] is not None or now - cached["ts"] < _NAME_NEG_TTL):
        return cached["name"]

    url = f"{YAHOO_BASE}/v8/finance/chart/{quote(ticker)}?interval=1d&range=5d&includePrePost=false"
    data = await _get_json(url)
    name = None
    if "error" not in data:
        chart = _extract_chart(data)
        if "error" not in chart:
            meta = chart["meta"]
            name = (meta.get("shortName") or meta.get("longName") or None)
            if name:
                name = str(name).strip()
    _us_name_cache[ticker] = {"name": name, "ts": now}
    return name
