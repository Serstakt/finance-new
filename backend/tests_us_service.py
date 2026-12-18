"""Проверка NYSE/NASDAQ через Yahoo Finance (services/us_service.py).

Покрывает (БЕЗ сети — сырые ответы Yahoo подменяются фиксатурами):
  * разбор v8/finance/chart: meta-котировка (regularMarketPrice/previousClose),
    фильтр null-баров (пропуски сессий), конвертация эпохи UTC в '…Z',
    ошибки chart.error и HTTP, ограничение глубины 1ч (граница 730 дней
    у Yahoo отвечает 422 — берём 700);
  * маппинг интервалов 60/24/7/31 -> 1h/1d/1wk/1mo и неподдерживаемый ТФ;
  * батч-цены v7/finance/spark: парсинг, отсутствие previousClose, чанк
    при ошибке — тикеры остаются с 'No data';
  * кэш названий (fetch_us_name) — повторный вызов не дёргает сеть;
  * роутинг источников в main (_symbol_source) и группировку батча цен
    get_prices_batch (MOEX / BINANCE / US);
  * поиск _search_us: фильтр типов (EQUITY/ETF, без фьючерсов), фильтр
    бирж (только NASDAQ/NYSE — без Торонто/XETRA), нормализация класс-акций
    (BRK.B -> BRK-B), слияние трёх источников с MOEX-приоритетом.
"""
import asyncio

from backend import main as app_main
from backend.services import us_service as svc
from backend.services import symbol_search_service as search_svc

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# --- Фикстуры: сырые ответы Yahoo (структура реального API) ------------------

def yahoo_chart(meta_overrides=None, with_null_bar=True, chart_error=None):
    ts = [1765300200, 1765303800] + ([None] if with_null_bar else []) + [1765311000]
    quotes = {
        "open": [62.02, 62.03] + ([None] if with_null_bar else []) + [62.05],
        "high": [62.10, 62.11] + ([None] if with_null_bar else []) + [62.12],
        "low": [61.94, 61.95] + ([None] if with_null_bar else []) + [61.96],
        "close": [62.01, 62.02] + ([None] if with_null_bar else []) + [62.03],
        "volume": [100.0, 200.0] + ([None] if with_null_bar else []) + [300.0],
    }
    meta = {"symbol": "KO", "currency": "USD", "fullExchangeName": "NYSE",
            "shortName": "Coca-Cola Company (The)", "regularMarketPrice": 93.34,
            "fulldayChange": -0.01, "regularMarketChangePercent": -0.01}
    meta.update(meta_overrides or {})
    result = {"meta": meta, "timestamp": ts, "indicators": {"quote": [quotes]}}
    return {"chart": {"result": [result] if chart_error is None else [],
                      "error": chart_error}}


def yahoo_spark(rows):
    """rows: [(symbol, price, chartPreviousClose|None, changePercent|None,
    fulldayChange|None)]"""
    result = []
    for sym, price, prev, pct, fullday in rows:
        meta = {"symbol": sym, "regularMarketPrice": price}
        if prev is not None:
            meta["chartPreviousClose"] = prev
        if pct is not None:
            meta["regularMarketChangePercent"] = pct
        if fullday is not None:
            meta["fulldayChange"] = fullday
        result.append({"symbol": sym, "response": [{"meta": meta}]})
    return {"spark": {"result": result}}


US_SEARCH_FIXTURE = {"quotes": [
    {"symbol": "AAPL", "shortname": "Apple Inc.", "quoteType": "EQUITY",
     "exchange": "NMS", "exchDisp": "NASDAQ"},
    {"symbol": "APLE", "shortname": "Apple Hospitality REIT", "quoteType": "EQUITY",
     "exchange": "NYQ", "exchDisp": "NYSE"},
    {"symbol": "SPY", "shortname": "SPDR S&P 500 ETF", "quoteType": "ETF",
     "exchange": "PCX", "exchDisp": "NYSEArca"},
    {"symbol": "AAPL.TO", "shortname": "Apple Inc Toronto", "quoteType": "EQUITY",
     "exchange": "TOR", "exchDisp": "Toronto"},
    {"symbol": "SAAPL=F", "shortname": "Apple futures", "quoteType": "FUTURE",
     "exchange": "CME", "exchDisp": "CME"},
    {"symbol": "AAPW", "shortname": "Alpha Widget ETF", "quoteType": "ETF",
     "exchange": "NYQ", "exchDisp": "NYSE"},
]}


# --- 1. Свечи: разбор, null-бары, конвертация времени -------------------------

captured_urls = []


def mock_candles(payload):
    async def fake_get_json(url):
        captured_urls.append(url)
        return payload
    return fake_get_json


svc._get_json = mock_candles(yahoo_chart())

res = asyncio.run(svc.fetch_us_candles("KO", interval=60))
bars = res.get("candles") or []
check(res.get("symbol") == "US:KO", f"Символ свечей с префиксом: {res.get('symbol')}")
check(res.get("source") == "yahoo", "Источник свечей — 'yahoo'")
check(res.get("interval") == 60, "Код ТФ продублирован в ответе")
check(res.get("exchange") == "NYSE", f"Код TV-биржи из fullExchangeName: {res.get('exchange')}")
check(len(bars) == 3, f"null-бар (пропуск сессии) отфильтрован: {len(bars)} свечей")
check(bars[0]["begin"].endswith("Z") and bars[0]["end"].endswith("Z"),
      f"Время баров — ISO UTC с 'Z': {bars[0]['begin']}")
check(bars[0]["begin"].startswith("2025-"), f"Дата эпохи 1765300200 — конец 2025: {bars[0]['begin']}")
check(bars[0]["close"] == 62.01 and bars[0]["volume"] == 100.0, "OHLCV разобраны")
check(bars[0]["value"] is None, "Оборот в деньгах Yahoo не отдаёт — value None")
check("interval=1h" in captured_urls[0] and "includePrePost=false" in captured_urls[0],
      "URL: интервал 1h и только основная сессия")
check("period1=" in captured_urls[0], "URL содержит период1")

# 1ч ограничен 700 днями (граница 730 у Yahoo отвечает 422 — тест живьём)
svc._get_json = mock_candles(yahoo_chart())
captured_urls.clear()
asyncio.run(svc.fetch_us_candles("KO", interval=60))
p1 = int(captured_urls[0].split("period1=")[1].split("&")[0])
depth_days = (__import__("time").time() - p1) / 86400
check(depth_days <= 701, f"1ч-история запрошена не глубже ~700 дней: {depth_days:.0f}")

# --- 2. Маппинг интервалов и ошибки -------------------------------------------

for interval, code in ((24, "1d"), (7, "1wk"), (31, "1mo")):
    captured_urls.clear()
    asyncio.run(svc.fetch_us_candles("KO", interval=interval))
    check(f"interval={code}" in captured_urls[0], f"ТФ {interval} -> {code}")

res = asyncio.run(svc.fetch_us_candles("KO", interval=10))
check("error" in res, f"Неподдерживаемый ТФ — ошибка: {res.get('error')}")

svc._get_json = mock_candles(yahoo_chart(chart_error={"code": "Not Found",
                                                      "description": "No data found, symbol invalid"}))
res = asyncio.run(svc.fetch_us_candles("ZZZZ", interval=24))
check("error" in res and "symbol" in res, "chart.error — ошибка с символом, без исключения")

svc._get_json = mock_candles({"error": "Not found (Status 404)"})
res = asyncio.run(svc.fetch_us_candles("ZZZZ", interval=24))
check(res.get("error") == "Not found (Status 404)", "HTTP-ошибка пробрасывается в ответ")

# --- 3. Котировка из meta графика ---------------------------------------------

svc._get_json = mock_candles(yahoo_chart())
price = asyncio.run(svc.fetch_us_price("KO"))
check(price.get("symbol") == "US:KO", "Символ котировки с префиксом")
check(price.get("price") == 93.34, f"Цена из regularMarketPrice: {price.get('price')}")
check(price.get("changeDay") == -0.01, "changeDay из regularMarketChangePercent")
check(price.get("changeValue") == -0.01, "changeValue из fulldayChange (день к вчерашнему закрытию)")

# Нет neither changePercent, ни fulldayChange — обе дельты пустые (у chart с
# окном 5д chartPreviousClose — не вчерашний close, как база не используется)
svc._get_json = mock_candles(yahoo_chart(meta_overrides={
    "regularMarketChangePercent": None, "fulldayChange": None,
    "chartPreviousClose": 132.82}))
price = asyncio.run(svc.fetch_us_price("KO"))
check(price.get("changeDay") is None and price.get("changeValue") is None,
      "Нет дельт в meta — пусто; chartPreviousClose окна 5д не подставляется")

# Нет процента, но есть fulldayChange — changeDay выводится из него
svc._get_json = mock_candles(yahoo_chart(meta_overrides={
    "previousClose": None, "regularMarketChangePercent": None}))
price = asyncio.run(svc.fetch_us_price("KO"))
check(abs(price.get("changeDay") - (-0.0107)) < 1e-3,
      "changeDay считается от fulldayChange")
check(price.get("changeValue") == -0.01, "changeValue из fulldayChange")

svc._get_json = mock_candles(yahoo_chart(meta_overrides={"regularMarketPrice": None}))
price = asyncio.run(svc.fetch_us_price("KO"))
check("error" in price, "Нет цены в meta — ошибка без исключения")

# --- 4. Батч цен spark ---------------------------------------------------------

svc._get_json = mock_candles(yahoo_spark([
    ("AAPL", 327.5, 327.68, -0.055, None),   # есть вчерашний close — changeValue = разница
    ("KO", 93.25, None, None, None),         # нет ни close, ни дельт — обе пустые
    ("MSFT", 425.5, None, None, 2.1),        # только fulldayChange — changeValue из него
    ("TSLA", None, 350.0, None, None),       # нет цены — тикер остаётся 'No data'
]))
batch = asyncio.run(svc.fetch_us_prices_batch(["aapl", "KO", "MSFT", "tsla"]))
check(set(batch.keys()) == {"AAPL", "KO", "MSFT", "TSLA"},
      f"Дедуп и ключи без префикса: {sorted(batch)}")
check(batch["AAPL"]["price"] == 327.5 and batch["AAPL"]["changeDay"] == -0.055,
      "Батч: цена и changeDay")
check(abs(batch["AAPL"]["changeValue"] - (-0.18)) < 1e-6,
      "Батч: changeValue от chartPreviousClose (вчерашний close)")
check(batch["KO"]["price"] == 93.25 and batch["KO"]["changeDay"] is None
      and batch["KO"]["changeValue"] is None,
      "Батч: нет баз — дельты пустые, цена на месте")
check(abs(batch["MSFT"]["changeValue"] - 2.1) < 1e-6
      and abs(batch["MSFT"]["changeDay"] - 0.496) < 1e-2,
      "Батч: fulldayChange -> changeValue, changeDay выводится из него")
check("error" in batch["TSLA"], "Батч: тикер без цены — 'No data'")

svc._get_json = mock_candles({"error": "Timeout"})
batch = asyncio.run(svc.fetch_us_prices_batch(["AAPL"]))
check("error" in batch["AAPL"], "Батч: упал чанк — тикеры остаются с 'No data'")

# --- 4а. Чанкирование: Yahoo spark принимает не более 20 символов на запрос ---

captured_urls.clear()
svc._get_json = mock_candles(yahoo_spark([
    ("T00", 10.0, None, None, None),
    ("T26", 20.0, None, None, None),
]))
many = [f"T{i:02d}" for i in range(27)]   # 27 тикеров -> 3 чанка 10/10/7
batch_many = asyncio.run(svc.fetch_us_prices_batch(many))
check(len(captured_urls) == 3, f"27 тикеров идут тремя чанками (лимит spark 20): {len(captured_urls)}")
check(batch_many["T00"]["price"] == 10.0 and batch_many["T26"]["price"] == 20.0,
      "Каждый чанк наполняет свои тикеры (первый и последний)")

# --- 5. Кэш названий -----------------------------------------------------------

calls = []


async def counting_get_json(url):
    calls.append(url)
    return yahoo_chart()


svc._us_name_cache.clear()
svc._get_json = counting_get_json
name1 = asyncio.run(svc.fetch_us_name("KO"))
name2 = asyncio.run(svc.fetch_us_name("KO"))
check(name1 == "Coca-Cola Company (The)" and name2 == name1, "Имя берётся из shortName")
check(len(calls) == 1, f"Второй вызов из кэша (1 сетевой запрос): {len(calls)}")

# --- 6. Роутинг источников в main ----------------------------------------------

check(app_main._symbol_source("BINANCE:BTCUSDT") == ("binance", "BTCUSDT"),
      "Роутинг: BINANCE:")
check(app_main._symbol_source("US:AAPL") == ("us", "AAPL"), "Роутинг: US:")
check(app_main._symbol_source("MOEX:SBER") == ("moex", "SBER"), "Роутинг: MOEX:")
check(app_main._symbol_source("SBER") == ("moex", "SBER"), "Роутинг: без префикса -> MOEX")

groups = {}


def mock_group(source, answer):
    async def fake_batch(tickers):
        groups[source] = list(tickers)
        return {t: answer for t in tickers}
    return fake_batch


svc._get_json = mock_candles({})  # сеть не нужна — батчи подменены
svc.fetch_us_prices_batch = mock_group("us", {"symbol": "US:AAPL", "price": 1.0})
svc.fetch_crypto_prices_batch = None  # защита от случайного вызова ниже
from backend.services import crypto_service, moex_service  # noqa: E402
crypto_service.fetch_crypto_prices_batch = mock_group("binance", {"symbol": "BINANCE:BTCUSDT", "price": 2.0})
moex_service.fetch_moex_prices_batch = mock_group("moex", {"symbol": "MOEX:SBER", "price": 3.0})

prices = asyncio.run(app_main.get_prices_batch("US:AAPL,BINANCE:BTCUSDT,MOEX:SBER"))
check(groups.get("us") == ["AAPL"], f"Батч цен: US-группа выделена: {groups.get('us')}")
check(groups.get("binance") == ["BTCUSDT"], "Батч цен: BINANCE-группа выделена")
check(groups.get("moex") == ["SBER"], "Батч цен: MOEX-группа выделена")
check(prices["prices"]["US:AAPL"]["price"] == 1.0, "Ответ батча содержит US-тикер")
check(prices["prices"]["BINANCE:BTCUSDT"]["price"] == 2.0, "Ответ батча содержит BINANCE-тикер")

# --- 7. Поиск _search_us --------------------------------------------------------

search_svc.us_service._get_json = mock_candles(US_SEARCH_FIXTURE)
us = asyncio.run(search_svc._search_us("AAP", 8))
symbols = {r["symbol"] for r in us}
check("US:AAPL" in symbols, f"Тикер с префиксом US: в выдаче: {symbols}")
check("US:AAPW" in symbols, "ETF попадает в выдачу")
check(not any("TORONTO" in (r["exchange"] or "") for r in us),
      f"Листинги неамериканских бирж отфильтрованы: {[r['exchange'] for r in us]}")
by_symbol = {r["symbol"]: r for r in us}
check(by_symbol["US:AAPL"]["exchange"] == "NASDAQ", "NMS -> NASDAQ в бейдже")
check(by_symbol["US:AAPL"]["tvExchange"] == "NASDAQ", "NMS -> TV-код NASDAQ")
check(by_symbol["US:AAPW"]["type"] == "etf", "ETF-тип для бейджа")
check(all(r["type"] != "future" for r in us), "Фьючерсы отфильтрованы")

# ETF на Arca: бейдж человекочитаемый, TV-код для виджета — NYSEARCA
us = asyncio.run(search_svc._search_us("SPY", 8))
by_symbol = {r["symbol"]: r for r in us}
check("US:SPY" in by_symbol, "ETF с NYSEArca проходит фильтр бирж")
check(by_symbol.get("US:SPY", {}).get("exchange") == "NYSE Arca",
      f"PCX -> 'NYSE Arca' в бейдже: {by_symbol.get('US:SPY', {}).get('exchange')}")
check(by_symbol.get("US:SPY", {}).get("tvExchange") == "NYSEARCA",
      "PCX -> TV-код NYSEARCA")

# Поиск по точному тикеру: NYSE-бумага с NYSE-бейджем
us = asyncio.run(search_svc._search_us("APLE", 8))
by_symbol = {r["symbol"]: r for r in us}
check(by_symbol.get("US:APLE", {}).get("exchange") == "NYSE", "NYQ -> NYSE в бейдже")
check(by_symbol.get("US:APLE", {}).get("type") == "stock", "EQUITY -> stock")
check(by_symbol.get("US:APLE", {}).get("tvExchange") == "NYSE", "NYQ -> TV-код NYSE")

search_svc.us_service._get_json = mock_candles(
    {"quotes": [{"symbol": "BRK.B", "shortname": "Berkshire Hathaway",
                 "quoteType": "EQUITY", "exchange": "NYQ", "exchDisp": "NYSE"}]})
us = asyncio.run(search_svc._search_us("BRK", 8))
check(us and us[0]["ticker"] == "BRK-B", f"Класс-акция BRK.B нормализована в BRK-B: {[r['ticker'] for r in us]}")

search_svc.us_service._get_json = mock_candles({"error": "Timeout"})
check(asyncio.run(search_svc._search_us("AAP", 8)) == [], "Ошибка Yahoo — пустая выдача без исключения")

# --- 8. Слияние трёх источников -------------------------------------------------

async def empty_moex(query, limit):
    return []


async def empty_crypto(session, query, limit):
    return []


orig_moex, orig_crypto = search_svc._search_moex, search_svc._search_crypto
search_svc._search_moex = empty_moex
search_svc._search_crypto = empty_crypto
search_svc.us_service._get_json = mock_candles(US_SEARCH_FIXTURE)
merged = asyncio.run(search_svc.search_symbols("AAP", 8))
search_svc._search_moex, search_svc._search_crypto = orig_moex, orig_crypto
check(all(r["symbol"].startswith("US:") for r in merged["results"]),
      f"Слияние: US-подсказки доходят до ответа: {[r['symbol'] for r in merged['results']]}")
check(all("score" not in r for r in merged["results"]), "Служебный score вырезан из ответа")

# --- 9. Короткий запрос ----------------------------------------------------------

check(asyncio.run(search_svc.search_symbols("A", 8)) == {"results": []},
      "Запрос из 1 символа не порождает поиск")

# --- 10. Нормализация формирующегося бара (_normalize_forming_bar) -------------
# Yahoo штампует формирующийся бар моментом последней котировки — без правки
# хранилище плодит свечи-дубли («кривые свечи» в хвосте графика).
from datetime import datetime, timezone

E = lambda s: int(datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp())

def flat_bar(begin, price):
    return {"open": price, "high": price, "low": price, "close": price,
            "volume": 0.0, "value": None, "begin": begin, "end": begin}

def ohlc_bar(begin, o, h, l, c):
    return {"open": o, "high": h, "low": l, "close": c, "volume": 5.0,
            "value": None, "begin": begin, "end": begin}

# Часовой: плоский срез цены вне сетки часов выбрасывается (живой час —
# отдельный выровненный бар в том же ответе)
bars = [flat_bar("2026-12-17 15:30:00Z", 7128.6), flat_bar("2026-12-17 16:02:00Z", 7132.3)]
svc._normalize_forming_bar(bars, [E("2026-12-17 15:30:00"), E("2026-12-17 16:02:00")], 60, None, 3600)
check(len(bars) == 1 and bars[-1]["begin"] == "2026-12-17 15:30:00Z",
      f"Часовой: плоский псевдобар тика выброшен: {len(bars)} бар(ов)")

# Часовой: выровненный формирующийся бар не тронут
bars = [flat_bar("2026-12-17 15:30:00Z", 7128.6),
        ohlc_bar("2026-12-17 16:30:00Z", 7130.0, 7139.0, 7127.0, 7135.0)]
svc._normalize_forming_bar(bars, [E("2026-12-17 15:30:00"), E("2026-12-17 16:30:00")], 60, None, 3600)
check(len(bars) == 2 and bars[-1]["begin"] == "2026-12-17 16:30:00Z",
      "Часовой: выровненный бар остался")

# Дневной: формирующийся день со штампом-моментом котировки -> сессионный слот
bars = [flat_bar("2026-12-16 14:30:00Z", 7000.0),
        ohlc_bar("2026-12-17 16:04:24Z", 7055.47, 7138.02, 7055.47, 7132.37)]
svc._normalize_forming_bar(bars, [E("2026-12-16 14:30:00"), E("2026-12-17 16:04:24")], 24, None, 86400)
check(bars[-1]["begin"] == "2026-12-17 14:30:00Z",
      f"Дневной: begin стабилизирован сессионным штампом: {bars[-1]['begin']}")

# Дневной: DST-сдвиг сессии (±1ч в остатке суток) — легитимный бар не тронут
bars = [flat_bar("2026-10-30 13:30:00Z", 100.0), flat_bar("2026-11-03 14:30:00Z", 101.0)]
svc._normalize_forming_bar(bars, [E("2026-10-30 13:30:00"), E("2026-11-03 14:30:00")], 24, None, 86400)
check(bars[-1]["begin"] == "2026-11-03 14:30:00Z",
      "Дневной: DST-сдвиг штампа сессии не считается псевдобаром")

# Дневной: ответ из одного бара — слот от prev_begin (last_begin хранилища)
bars = [ohlc_bar("2026-12-17 20:07:31Z", 7055.47, 7138.02, 7055.47, 7132.37)]
svc._normalize_forming_bar(bars, [E("2026-12-17 20:07:31")], 24, "2026-12-16 14:30:00Z", 86400)
check(bars[-1]["begin"] == "2026-12-17 14:30:00Z",
      "Дневной: одиночный бар — слот от prev_begin хранилища")

# Дневной: prev_begin — уже этот же формирующийся день: begin не меняется,
# upsert обновит существующую строку без дубля
bars = [ohlc_bar("2026-12-17 20:07:31Z", 7055.47, 7138.02, 7055.47, 7132.37)]
svc._normalize_forming_bar(bars, [E("2026-12-17 20:07:31")], 24, "2026-12-17 14:30:00Z", 86400)
check(bars[-1]["begin"] == "2026-12-17 14:30:00Z",
      "Дневной: формирующийся день уже в хранилище — begin сохранён")

# Недельный: слот = понедельник недели псевдобара со временем prev
bars = [flat_bar("2026-12-07 04:00:00Z", 100.0),
        ohlc_bar("2026-12-17 20:07:39Z", 110.0, 112.0, 109.0, 111.0)]
svc._normalize_forming_bar(bars, [E("2026-12-07 04:00:00"), E("2026-12-17 20:07:39")], 7, None, 7 * 86400)
check(bars[-1]["begin"] == "2026-12-14 04:00:00Z",
      f"Недельный: слот — понедельник недели: {bars[-1]['begin']}")

# Месячный: слот = 1-е число месяца со временем prev
bars = [flat_bar("2026-11-01 05:00:00Z", 100.0),
        ohlc_bar("2026-12-17 20:07:31Z", 110.0, 112.0, 109.0, 111.0)]
svc._normalize_forming_bar(bars, [E("2026-11-01 05:00:00"), E("2026-12-17 20:07:31")], 31, None, 30 * 86400)
check(bars[-1]["begin"] == "2026-12-01 05:00:00Z",
      f"Месячный: слот — 1-е число: {bars[-1]['begin']}")

# Месячный: DST-сдвиг (04:00 -> 05:00) — легитимный бар не тронут
bars = [flat_bar("2026-10-01 04:00:00Z", 100.0), flat_bar("2026-11-01 05:00:00Z", 101.0)]
svc._normalize_forming_bar(bars, [E("2026-10-01 04:00:00"), E("2026-11-01 05:00:00")], 31, None, 30 * 86400)
check(bars[-1]["begin"] == "2026-11-01 05:00:00Z",
      "Месячный: DST-сдвиг штампа не считается псевдобаром")

print("\nALL TESTS PASSED" if not failures else f"\n{failures} TEST(S) FAILED")
raise SystemExit(1 if failures else 0)
