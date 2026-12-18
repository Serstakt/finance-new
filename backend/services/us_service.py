"""Котировки и свечи NYSE/NASDAQ через публичный API Yahoo Finance.

Yahoo Finance — неофициальный API без ключей: обязательный заголовок
User-Agent (без него отдаётся страница-заглушка), а «прямой» эндпоинт
котировок v7/quote требует crumb-механику — поэтому цены берутся из meta
графика v8/finance/chart и батч-эндпоинта v7/finance/spark (оба отдают
regularMarketPrice без крошек и cookie). Поиск тикеров — v1/finance/search
(сервис symbol_search_service).

Префикс символов — 'US:' (единый для обеих бирж: Yahoo ищет тикер
независимо от NYSE/NASDAQ). Второй префикс — 'USIDX:' для индексов,
валютных пар и фьючерсов ('^GSPC', 'RUB=X', 'ES=F') — тот же API, для
этих групп эндпоинты работают идентично (проверено), поэтому все функции
параметризованы префиксом. Коды таймфреймов те же, что у ISS/Binance:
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


# === Каталог USIDX: индексы / форекс / фьючерсы Yahoo Finance ===
# Второй префикс Yahoo-инструментов (в дополнение к 'US:' для акций):
# '^GSPC' (индексы), 'RUB=X' (валютные пары), 'ES=F' (фьючерсы),
# 'DX-Y.NYB' (долларовый индекс ICE), '000001.SS' (Шанхай). Все символы
# содержат '^', '=' или '.', поэтому с тикерами акций не пересекаются
# (в т.ч. в кэше имён fetch_us_name, ключ — голый тикер).
#
# Статический справочник нужен по двум причинам:
#  1) поиск v1/finance/search по названиям индексов/валют работает плохо
#     («10 year treasury» не находится вовсе) — подсказки строятся из
#     каталога (symbol_search_service._search_usidx);
#  2) fullExchangeName Yahoo для этих групп ('SNP', 'CCY', 'CME') — не код
#     TradingView: код для виджета карты статически ('^GSPC' -> 'SP:SPX').
#
# Значение: (название, тип подсказки, код TradingView или None). Типы те же,
# что у подсказок поиска: index | currency | future.
#
# Коды TV — проверенные ПРЯМО В ВИДЖЕТЕ (tv-advanced-chart, декабрь 2026):
# бесплатный виджет обслуживает только часть symbol-базы TradingView —
# сайты SP:SPX/DJ:DJI/CBOE:VIX/COMEX:GC1!/FX_IDC:USDRUB существуют, но
# виджет отдаёт «Инструмент недоступен». Работающие фиды (проверено
# скриншотами): FOREXCOM (index/коммодити CFD — SPXUSD, US30, NAS100,
# US2000, JP225, HK50, UK100, WHEAT, CORN, SOYBEAN, COFFEE, SUGAR, COTTON,
# COPPER, PLATINUM, PALLADIUM), TVC (только DXY, GOLD, USOIL, UKOIL —
# VIX/SPX/DJI/RUT/US10Y/IXIC закрыты), OANDA (металлы/форекс), биржевые
# фиды XETR/STOXX/EURONEXT/BSE/TASE/TSX/BMFBOVESPA/SSE/SZSE-индексы,
# NASDAQ (только акции/ETF, индексы закрыты) и RUS (MOEX:IMOEX,
# RUS:USDRUB_TOM). Инструменты, которых в обслуживаемом наборе нет
# (VIX, доходности Treasuries, NYSE FANG+, NASDAQ Composite, газ,
# фьючерсы ставок), несут None — виджет покажет свою заглушку.
# Состав — только символы, проверенные живым запросом v8/chart: 1d-история
# с ~2000 (индексы — с 1927), volume есть у фьючерсов и «биржевых» индексов,
# нет у форекса и расчётных (^VIX/^TNX). НЕ работают/не включены: VX=F,
# DX=F (404), ^MOVE (у Yahoo это Northern Trust iBoxx, не ICE BofA MOVE),
# IMOEX.ME/RTSI.ME/RGBI.ME (Yahoo удалил данные Мосбиржи), CNYRUB=X и
# INRRUB=X (история — 1 бар, график не построить).
USIDX_SYMBOLS: dict[str, tuple[str, str, str | None]] = {
    # Индексы США (+ доходности Treasuries)
    "^GSPC": ("S&P 500", "index", "FOREXCOM:SPXUSD"),
    "^DJI": ("Промышленный индекс Доу-Джонса", "index", "FOREXCOM:US30"),
    "^IXIC": ("NASDAQ Composite", "index", None),
    "^NDX": ("NASDAQ-100", "index", "FOREXCOM:NAS100"),
    "^RUT": ("Индекс Расселла 2000", "index", "FOREXCOM:US2000"),
    "^VIX": ("Индекс волатильности CBOE (VIX)", "index", None),
    "^VIX3M": ("Индекс волатильности CBOE, 3 месяца", "index", None),
    "^VIX9D": ("Индекс волатильности CBOE, 9 дней", "index", None),
    "^NYA": ("NYSE Composite", "index", None),
    "^XAX": ("NYSE American Composite", "index", None),
    "^OEX": ("S&P 100", "index", None),
    "^DJT": ("Индекс Доу-Джонса (транспорт)", "index", None),
    "^TNX": ("Доходность 10-летних U.S. Treasuries", "index", None),
    "^FVX": ("Доходность 5-летних U.S. Treasuries", "index", None),
    "^TYX": ("Доходность 30-летних U.S. Treasuries", "index", None),
    "^IRX": ("Доходность 13-недельных векселей США", "index", None),
    "^NYFANG": ("Индекс NYSE FANG+", "index", None),

    # Мировые индексы
    "^GDAXI": ("Индекс DAX (Германия)", "index", "XETR:DAX"),
    "^FTSE": ("Индекс FTSE 100 (Великобритания)", "index", "FOREXCOM:UK100"),
    "^FCHI": ("Индекс CAC 40 (Франция)", "index", "EURONEXT:PX1"),
    "^STOXX50E": ("Euro Stoxx 50", "index", "STOXX:SX5E"),
    "^SSMI": ("Швейцарский индекс SMI", "index", None),
    "^AEX": ("Индекс AEX (Нидерланды)", "index", "EURONEXT:AEX"),
    "^IBEX": ("Индекс IBEX 35 (Испания)", "index", None),
    "^ATX": ("Австрийский индекс ATX", "index", None),
    "^OMX": ("Индекс OMX Stockholm 30 (Швеция)", "index", None),
    "^N225": ("Индекс Никкей 225 (Япония)", "index", "FOREXCOM:JP225"),
    "^HSI": ("Индекс Hang Seng (Гонконг)", "index", "FOREXCOM:HK50"),
    "^KS11": ("Индекс KOSPI (Южная Корея)", "index", None),
    "^TWII": ("Индекс Taiwan Weighted", "index", None),
    "^AXJO": ("Индекс S&P/ASX 200 (Австралия)", "index", None),
    "^NZ50": ("Индекс S&P/NZX 50 (Новая Зеландия)", "index", None),
    "^GSPTSE": ("Индекс S&P/TSX Composite (Канада)", "index", "TSX:TSX"),
    "^BVSP": ("Индекс IBOVESPA (Бразилия)", "index", "BMFBOVESPA:IBOV"),
    "^MERV": ("Индекс Merval (Аргентина)", "index", None),
    "^TA125.TA": ("Индекс TA-125 (Израиль)", "index", "TASE:TA125"),
    "^BSESN": ("Индекс S&P BSE SENSEX (Индия)", "index", "BSE:SENSEX"),
    "^JKSE": ("Индекс IDX Composite (Индонезия)", "index", None),
    "^KLSE": ("Индекс FTSE Bursa Malaysia KLCI", "index", None),
    "^STI": ("Индекс Straits Times (Сингапур)", "index", None),
    "000001.SS": ("Индекс SSE Composite (Шанхай)", "index", "SSE:000001"),
    "399001.SZ": ("Индекс SZSE Component (Шэньчжэнь)", "index", "SZSE:399001"),

    # Валютные пары (форекс): RUB=X — дублирующий источник USD/RUB к MOEX
    # CETS (USD000UTSTOM) вне торговой сессии: Yahoo обновляется 24/5,
    # направление котировки то же (рублей за доллар). В виджете USD/RUB
    # обслуживается только родным фидом Мосбиржи (RUS:USDRUB_TOM — проверено);
    # FX_IDC/FX/ICE-коды виджет не отдаёт. CNY/RUB и INR/RUB на Yahoo
    # без истории — не включены, дублем быть не могут.
    "RUB=X": ("Курс USD/RUB (дубль MOEX CETS вне сессии)", "currency", "RUS:USDRUB_TOM"),
    "EURRUB=X": ("Курс EUR/RUB", "currency", None),
    "GBPRUB=X": ("Курс GBP/RUB", "currency", None),
    "RUBUSD=X": ("Курс RUB/USD (обратный к USD/RUB)", "currency", None),
    "EURUSD=X": ("Курс EUR/USD", "currency", "OANDA:EURUSD"),
    "GBPUSD=X": ("Курс GBP/USD", "currency", "OANDA:GBPUSD"),
    "USDJPY=X": ("Курс USD/JPY", "currency", "OANDA:USDJPY"),
    "USDCHF=X": ("Курс USD/CHF", "currency", "OANDA:USDCHF"),
    "AUDUSD=X": ("Курс AUD/USD", "currency", "OANDA:AUDUSD"),
    "USDCAD=X": ("Курс USD/CAD", "currency", "OANDA:USDCAD"),
    "NZDUSD=X": ("Курс NZD/USD", "currency", "OANDA:NZDUSD"),
    "USDCNY=X": ("Курс USD/CNY", "currency", None),
    "USDKRW=X": ("Курс USD/KRW", "currency", None),
    "USDINR=X": ("Курс USD/INR", "currency", None),
    "USDBRL=X": ("Курс USD/BRL", "currency", None),
    "USDMXN=X": ("Курс USD/MXN", "currency", None),
    "USDTRY=X": ("Курс USD/TRY", "currency", None),
    "USDKZT=X": ("Курс USD/KZT", "currency", None),
    "USDUAH=X": ("Курс USD/UAH", "currency", None),
    "USDAED=X": ("Курс USD/AED", "currency", None),
    # Индекс доллара — считаем индексом (instrumentType=INDEX у Yahoo)
    "DX-Y.NYB": ("Индекс доллара США (ICE)", "index", "TVC:DXY"),

    # Фьючерсы: =F — непрерывный фронт-месяц, Yahoo роллирует контракт сам.
    # Биржевые коды CME/COMEX/NYMEX/CBOT виджет не обслуживает — вместо них
    # непрерывные аналоги: TVC-спот-композиты (золото/нефть) и FOREXCOM-CFD
    # (медь/платина/палладий/агро) — проверены в виджете.
    "ES=F": ("Фьючерс S&P 500 E-mini (CME)", "future", "FOREXCOM:SPXUSD"),
    "NQ=F": ("Фьючерс NASDAQ-100 E-mini (CME)", "future", "FOREXCOM:NAS100"),
    "YM=F": ("Фьючерс Dow Jones Mini (CBOT)", "future", "FOREXCOM:US30"),
    "RTY=F": ("Фьючерс Russell 2000 E-mini (CME)", "future", "FOREXCOM:US2000"),
    "NKD=F": ("Фьючерс Никкей 225 в долларах (CME)", "future", "FOREXCOM:JP225"),
    "GC=F": ("Фьючерс на золото (COMEX)", "future", "TVC:GOLD"),
    "SI=F": ("Фьючерс на серебро (COMEX)", "future", "OANDA:XAGUSD"),
    "HG=F": ("Фьючерс на медь (COMEX)", "future", "FOREXCOM:COPPER"),
    "PL=F": ("Фьючерс на платину (NYMEX)", "future", "FOREXCOM:PLATINUM"),
    "PA=F": ("Фьючерс на палладий (NYMEX)", "future", "FOREXCOM:PALLADIUM"),
    "CL=F": ("Фьючерс на нефть WTI (NYMEX)", "future", "TVC:USOIL"),
    "BZ=F": ("Фьючерс на нефть Brent (NYMEX)", "future", "TVC:UKOIL"),
    "NG=F": ("Фьючерс на природный газ (NYMEX)", "future", None),
    "RB=F": ("Фьючерс на бензин RBOB (NYMEX)", "future", None),
    "HO=F": ("Фьючерс на дизельное топливо (NYMEX)", "future", None),
    "ZC=F": ("Фьючерс на кукурузу (CBOT)", "future", "FOREXCOM:CORN"),
    "ZW=F": ("Фьючерс на пшеницу (CBOT)", "future", "FOREXCOM:WHEAT"),
    "ZS=F": ("Фьючерс на соевые бобы (CBOT)", "future", "FOREXCOM:SOYBEAN"),
    "ZM=F": ("Фьючерс на соевый шрот (CBOT)", "future", None),
    "ZL=F": ("Фьючерс на соевое масло (CBOT)", "future", None),
    "KC=F": ("Фьючерс на кофе (ICE)", "future", "FOREXCOM:COFFEE"),
    "SB=F": ("Фьючерс на сахар №11 (ICE)", "future", "FOREXCOM:SUGAR"),
    "CT=F": ("Фьючерс на хлопок (ICE)", "future", "FOREXCOM:COTTON"),
    "CC=F": ("Фьючерс на какао (ICE)", "future", None),
    "OJ=F": ("Фьючерс на апельсиновый сок (ICE)", "future", None),
    "LE=F": ("Фьючерс на живой скот (CME)", "future", None),
    "HE=F": ("Фьючерс на постных свиней (CME)", "future", None),
    "GF=F": ("Фьючерс на племенной скот (CME)", "future", None),
    "ZN=F": ("Фьючерс на 10-летние ноты (CBOT)", "future", None),
    "ZB=F": ("Фьючерс на 30-летние облигации (CBOT)", "future", None),
    "ZF=F": ("Фьючерс на 5-летние ноты (CBOT)", "future", None),
    "ZT=F": ("Фьючерс на 2-летние ноты (CBOT)", "future", None),
    "ZQ=F": ("Фьючерс на ставку Fed Funds (CBOT)", "future", None),
}


def usidx_tv_symbol(ticker: str) -> Optional[str]:
    """Код TradingView для тикера USIDX ('^GSPC' -> 'SP:SPX') или None.

    В отличие от акций (US:), где код биржи выводится из fullExchangeName,
    здесь fullExchangeName Yahoo ('SNP', 'CCY', 'CME') кодом TV не является —
    сопоставление только статическое.
    """
    entry = USIDX_SYMBOLS.get(ticker.upper().strip())
    return entry[2] if entry else None


async def fetch_usidx_name(ticker: str) -> Optional[str]:
    """Русское название инструмента USIDX из каталога (без сети) — шапка графика."""
    entry = USIDX_SYMBOLS.get(ticker.upper().strip())
    return entry[0] if entry else None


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


def _begin_to_epoch(begin_str: Optional[str]) -> Optional[int]:
    """'YYYY-MM-DD HH:MM:SSZ' -> эпоха UTC (сек); None на мусор/пустоту."""
    if not begin_str:
        return None
    try:
        dt = datetime.strptime(str(begin_str)[:19], "%Y-%m-%d %H:%M:%S")
        return int(dt.replace(tzinfo=timezone.utc).timestamp())
    except ValueError:
        return None


def _normalize_forming_bar(bars: list[dict], epochs: list[int], interval: int,
                           prev_begin: Optional[str], bar_seconds: int) -> None:
    """Стабилизирует begin последнего (формирующегося) бара Yahoo.

    Yahoo штампует формирующийся бар моментом последней котировки
    ('2026-12-17 16:04:24Z' среди баров с сеткой ':00:00/:30:00'), и штамп
    «ползёт» с каждым тиком цены. Хранилище upsert-ит по (тикер, ТФ, begin):
    у каждого опроса момент свой — в candle_bars встают новые свечи-дубли,
    хвост графика зарастает «кривыми свечами» (плоские свечи на часовке,
    десятки копий дневного/недельного бара).

    Разбираем только ПОСЛЕДНИЙ бар ответа:
    * 60 (час): псевдобар — плоский срез последней цены (O=H=L=C) вне сетки
      часов; живой час в ответе есть отдельным выровненным баром — псевдобар
      выбрасываем;
    * 24/7/31: псевдобар несёт реальные OHLCV текущего дня/недели/месяца,
      выбрасывать нельзя. begin заменяем стабильным слотом: дата псевдобара
      (для недели — понедельник, для месяца — первое число) со временем
      суток предыдущего бара. Завершившись, бар приходит от Yahoo с этим же
      штампом сессии — upsert обновит ту же строку, а не добавит копию.
    Предыдущий штамп берём из ответа, а когда в нём один бар (инкрементальный
    дозапрос одного дня) — из prev_begin (last_begin хранилища). Если prev_begin —
    уже этот же формирующийся бар (тот же день/неделя/месяц), его begin не
    меняется: upsert обновит существующую строку без дублей.
    """
    if not bars:
        return
    last_epoch = epochs[-1]
    prev_epoch = epochs[-2] if len(epochs) >= 2 else _begin_to_epoch(prev_begin)
    if prev_epoch is None or last_epoch <= prev_epoch:
        return
    last = bars[-1]
    day_delta = (last_epoch - prev_epoch) % 86400

    if interval == 60:
        off_grid = (last_epoch - prev_epoch) % 3600 != 0
        if off_grid and last["open"] == last["high"] == last["low"] == last["close"]:
            bars.pop()
        return

    cur_dt = datetime.fromtimestamp(last_epoch, tz=timezone.utc)
    prev_dt = datetime.fromtimestamp(prev_epoch, tz=timezone.utc)

    def _anchor(dt):
        """Начало периода штампа: день / понедельник недели / 1-е число месяца."""
        if interval == 24:
            return dt.date()
        if interval == 7:
            return dt.date() - timedelta(days=dt.weekday())
        return dt.date().replace(day=1)

    if interval == 24:
        # ±1 час в остатке суток — законный сдвиг сессии через DST (13:30/14:30),
        # не псевдобар
        off_grid = day_delta not in (0, 3600, 86300)
    elif interval == 7:
        week = 7 * 86400
        off_grid = (last_epoch - prev_epoch) % week not in (0, 3600, week - 3600)
    else:  # 31 — сетка календарная (штампы Yahoo — 1-е число, 04:00/05:00 UTC)
        tod = (cur_dt.hour, cur_dt.minute, cur_dt.second)
        prev_tod = (prev_dt.hour, prev_dt.minute, prev_dt.second)
        tod_ok = (abs(tod[0] - prev_tod[0]) in (0, 1)
                  and (tod[1], tod[2]) == (prev_tod[1], prev_tod[2]))
        off_grid = not (cur_dt.day == prev_dt.day == 1 and tod_ok)
    if not off_grid:
        return

    # Одиночный дозапрос (в ответе один бар), а хранилище уже держит бар этого
    # же периода — это и есть формирующийся бар: обновляем его родной begin,
    # иначе слот от prev породил бы дубль существующей строки
    if len(epochs) < 2 and prev_begin and _anchor(prev_dt) == _anchor(cur_dt):
        last["begin"] = prev_dt.strftime("%Y-%m-%d %H:%M:%S") + "Z"
        return

    slot_dt = datetime.combine(_anchor(cur_dt), prev_dt.time(), tzinfo=timezone.utc)
    begin, end = _ts_to_iso(int(slot_dt.timestamp()), bar_seconds)
    twin = next((b for b in bars[:-1] if b["begin"] == begin), None)
    if twin is None:
        last["begin"], last["end"] = begin, end
        return
    # В ответе уже есть бар этого слота — вливаем срез цены в него
    twin["close"] = last["close"]
    if last["high"] is not None:
        twin["high"] = max(twin["high"], last["high"]) if twin["high"] is not None else last["high"]
    if last["low"] is not None:
        twin["low"] = min(twin["low"], last["low"]) if twin["low"] is not None else last["low"]
    bars.pop()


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
    prefix: str = "US",
    prev_begin: Optional[str] = None,
) -> dict:
    """Свечи OHLCV NYSE/NASDAQ — вся доступная Yahoo история.

    interval: 60 (час), 24 (день), 7 (неделя), 31 (месяц) — те же коды, что
    у ISS/Binance. from/till: даты 'YYYY-MM-DD' (опционально). Часовым
    барам Yahoo не отдаёт глубже ~730 дней — период1 ограничивается этой
    границей (иначе пустой ответ вместо длинного).

    prefix: 'US' (акции NYSE/NASDAQ, по умолчанию) или 'USIDX' (индексы/
    форекс/фьючерсы — каталог USIDX_SYMBOLS); влияет только на символ в
    ответе, у Yahoo оба идут одним API.

    Пропуски между сессиями Yahoo отдаёт как null-строки в quote — они
    отфильтровываются (свеча без close не имеет смысла). Возвращает свечи
    в общем формате проекта: open/close/high/low/volume/value + begin/end.
    У форекса/расчётных индексов volume нулевой (Yahoo не отдаёт), поле
    value None как у акций.
    """
    ticker = ticker.upper().strip()
    yahoo_interval = YAHOO_INTERVALS.get(interval)
    if not yahoo_interval:
        return {"symbol": f"{prefix}:{ticker}", "error": f"Unsupported interval {interval}"}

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
        return {"symbol": f"{prefix}:{ticker}", "error": data["error"]}
    chart = _extract_chart(data)
    if "error" in chart:
        return {"symbol": f"{prefix}:{ticker}", "error": chart["error"]}

    ts_list = chart["timestamps"]
    q = chart["quote"]
    opens, highs, lows, closes = q.get("open") or [], q.get("high") or [], q.get("low") or [], q.get("close") or []
    volumes = q.get("volume") or []

    # Длина бара в секундах — для end (см. _ts_to_iso): 1ч/день/неделя точны,
    # месяц — округление (30 дней), на графиках не влияет.
    bar_seconds = {60: 3600, 24: 86400, 7: 7 * 86400, 31: 30 * 86400}[interval]

    result, epochs = [], []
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
        epochs.append(int(ts))

    _normalize_forming_bar(result, epochs, interval, prev_begin, bar_seconds)

    if not result:
        return {"symbol": f"{prefix}:{ticker}", "error": "No candles data", "candles": []}

    return {
        "symbol": f"{prefix}:{ticker}",
        "interval": interval,
        "source": "yahoo",
        # Код биржи TradingView (NASDAQ/NYSE/NYSEARCA/…) — фронт запоминает
        # его и подставляет в виджет (US:NVDA -> NASDAQ:NVDA)
        "exchange": tv_exchange(chart["meta"].get("fullExchangeName")),
        # У USIDX биржу Yahoo не выводит — код TV берётся из каталога
        # ('^GSPC' -> 'SP:SPX'); для US-акций всегда None (там exchange)
        "tvSymbol": usidx_tv_symbol(ticker),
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


async def fetch_us_price(ticker: str, prefix: str = "US") -> dict:
    """Котировка одного тикера Yahoo — из meta графика v8 (range=5d, interval=1d).

    Meta графика несёт regularMarketPrice, regularMarketChangePercent и
    fulldayChange — этого достаточно для строки watchlist/валидации
    добавления, отдельный (crumb-эндпоинт v7/quote) не нужен. prefix:
    'US' (акции, по умолчанию) или 'USIDX' (индексы/форекс/фьючерсы) —
    у обоих групп meta идентична, работает один код.
    """
    ticker = ticker.upper().strip()
    url = f"{YAHOO_BASE}/v8/finance/chart/{quote(ticker)}?interval=1d&range=5d&includePrePost=false"
    data = await _get_json(url)
    if "error" in data:
        return {"symbol": f"{prefix}:{ticker}", "error": data["error"]}
    chart = _extract_chart(data)
    if "error" in chart:
        return {"symbol": f"{prefix}:{ticker}", "error": chart["error"]}

    meta = chart["meta"]
    price = meta.get("regularMarketPrice")
    if price is None:
        return {"symbol": f"{prefix}:{ticker}", "error": "No price in meta"}

    price = float(price)
    pct, change = _quote_changes(price, meta)

    return {
        "symbol": f"{prefix}:{ticker}",
        "price": price,
        "changeDay": round(float(pct), 4) if pct is not None else None,
        "changeValue": round(float(change), 6) if change is not None else None,
    }


async def fetch_us_prices_batch(tickers: list[str], prefix: str = "US") -> dict[str, dict]:
    """Цены сразу для нескольких тикеров Yahoo — батч-эндпоинт spark (v7).

    Один запрос на список (чанками по 10 символов: Yahoo отклоняет запрос
    с HTTP 400 «Number of symbols needs to be less than or equal to 20» —
    чанк в 25 символов падал ЦЕЛИКОМ, а мелкие чанки заодно снижают радиус
    отказа), ответ той же формы, что у /api/prices: {тикер_без_префикса:
    ответ}. Не найденные/ошибочные тикеры получают {'error': ...}, чтобы
    вызывающий (main.get_prices_batch) показал строку без цены, а не KeyError.
    prefix: 'US' (акции) или 'USIDX' (индексы/форекс/фьючерсы) — spark
    работает для всех групп одинаково; символы '=' в 'RUB=X' обязаны быть
    закодированы (quote ниже), иначе Yahoo парсит их как параметры запроса.
    """
    tickers = list(dict.fromkeys(t.upper().strip() for t in tickers if t and t.strip()))
    if not tickers:
        return {}

    out: dict[str, dict] = {t: {"symbol": f"{prefix}:{t}", "error": "No data"} for t in tickers}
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
                "symbol": f"{prefix}:{t}",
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
