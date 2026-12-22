"""
Поиск инструментов для автодополнения ввода тикеров (аналог поиска
TradingView: совпадения по тикеру и названию, тип актива в подсказке).

Источники:
  * MOEX ISS — /iss/securities.json?q=... (совпадения по SECID/SHORTNAME/NAME).
    В выдачу попадают только инструменты, цены которых терминал умеет
    запрашивать: акции доски TQBR, облигации досок TQOB/TQCB/TQOD
    (fetch_moex_price), валюты CETS и четыре известных индекса (IMOEX, RTSI,
    RGBI, IRUS). Прочие группы отфильтровываются — иначе подсказка
    гарантированно падала бы на валидации цены при добавлении.
  * Крипта — справочник пар Binance /api/v3/exchangeInfo (кэш на сутки):
    подсказка обязана быть реальной торгуемой парой, иначе по ней не
    построятся свечи (/api/v3/klines). Полное имя монеты и логотип
    добираются через общие кэши CoinGecko (crypto_service.resolve_coin_id +
    _fetch_markets) — после первой загрузки это вызовы только из памяти.
  * Индексы/форекс/фьючерсы Yahoo ('USIDX:') — статический каталог
    us_service.USIDX_SYMBOLS (без сети): Yahoo v1/finance/search по
    названиям индексов работает плохо («10 year treasury» не находится
    вовсе), а состав инструментов каталога проверен живым запросом —
    по каждому строятся цены и свечи.

Формат ответа: {"results": [{symbol, ticker, name, type, exchange, logo}]}.
type: stock | bond | etf | currency | index | future | crypto — фронтенд рисует
по нему бейдж.
"""
import asyncio
import re
import time
from typing import Optional
from urllib.parse import quote

import aiohttp

from . import crypto_service
from . import moex_service
from . import us_service

# Группы ISS, которые терминал умеет показывать (см. fetch_moex_price):
# акции — доска TQBR, облигации — TQOB/TQCB/TQOD, валюты — CETS,
# индексы — только известный набор.
_MOEX_GROUPS = {"stock_shares", "currency_selt", "stock_bonds", "stock_index"}

# Доски облигаций, цены которых терминал запрашивает (moex_service,
# _fetch_bond_price): ОФЗ — TQOB, корпоративные — TQCB, субъектов РФ и
# муниципальные — TQOD. Прочие доски облигаций (negotiated, завершённые
# выпуски) не подсказываем — цена по ним не запросится.
_MOEX_BOND_BOARDS = {"TQOB", "TQCB", "TQOD"}

# Индексы, поддерживаемые fetch_moex_price (там особый URL): остальные
# группы stock_index молча пропускаем — цена по ним не запросится.
_MOEX_INDICES = {
    "IMOEX": "Индекс МосБиржи",
    "RTSI": "Индекс РТС",
    "RGBI": "Индекс гособлигаций МосБиржи RGBI",
    "IRUS": "Индекс МосБиржи России",
}

# Приоритет котируемых активов Binance при дедупликации по базовой монете
# (BTC -> BTCUSDT, а не BTCUSDC/BTCBTC): первые — самые ликвидные.
_QUOTE_PRIORITY = ("USDT", "FDUSD", "USDC", "TUSD", "BUSD", "BTC", "ETH",
                   "TRY", "EUR", "BNB", "DAI")

# --- кэши -------------------------------------------------------------------
# Пары Binance: SYMBOL -> (baseAsset, quoteAsset). exchangeInfo весит ~17 МБ,
# поэтому тянется один раз в сутки и сразу прореживается до торгуемых пар.
_binance_pairs_cache: dict = {"ts": 0.0, "pairs": {}}
_BINANCE_INFO_TTL = 24 * 3600
_binance_info_lock = asyncio.Lock()


def _match_score(q: str, ticker: str, *names: Optional[str]) -> Optional[int]:
    """Релевантность совпадения запроса: 0 — точный тикер, 1 — начало тикера,
    2 — вхождение в тикер, 3 — начало названия, 4 — вхождение в название.
    None — запрос в тикере/названии не найден (ISS q ищет ещё и по ISIN/REGNUMBER
    — такие результаты показывать не нужно)."""
    t = (ticker or "").upper()
    if t == q:
        return 0
    if t.startswith(q):
        return 1
    if q in t:
        return 2
    for n in names:
        nu = (n or "").upper()
        if not nu:
            continue
        if nu.startswith(q):
            return 3
        if q in nu:
            return 4
    return None


def _get_col_index(columns: list, name: str) -> int:
    try:
        return columns.index(name)
    except ValueError:
        return -1


def _parse_moex_securities(data: dict, query: str) -> list[dict]:
    """Сырой ответ ISS -> отфильтрованные и оценённые подсказки MOEX."""
    sec = data.get("securities") or {}
    columns = sec.get("columns") or []
    rows = sec.get("data") or []

    i_sec = _get_col_index(columns, "secid")
    i_short = _get_col_index(columns, "shortname")
    i_name = _get_col_index(columns, "name")
    i_group = _get_col_index(columns, "group")
    i_traded = _get_col_index(columns, "is_traded")
    i_primary = _get_col_index(columns, "primary_boardid")
    i_market_board = _get_col_index(columns, "marketprice_boardid")
    # columns пустые = ответ не той формы (ошибка ISS) — выходим; ПУСТОЙ rows
    # — валидный ответ без совпадений: ниже по строкам ещё добавятся
    # статические индексы (IMOEX и др. в ISS-поиске отсутствуют)
    if i_sec < 0 or not columns:
        return []

    q = query.upper()
    out: list[dict] = []
    seen: set[str] = set()
    for row in rows:
        secid = str(row[i_sec] or "").strip().upper()
        if not secid or secid in seen:
            continue
        group = str(row[i_group]) if i_group >= 0 and row[i_group] is not None else ""
        if group not in _MOEX_GROUPS:
            continue
        # is_traded может быть None у инструментов без торгов — берём только 1
        if i_traded >= 0 and row[i_traded] == 0:
            continue

        # Известные индексы ISS-поиском не находятся — их добавляем отдельным
        # статическим списком ниже; прочие индексы пропускаем (цены не взять).
        if group == "stock_index":
            continue
        if group == "stock_shares":
            market_board = str(row[i_market_board]) if i_market_board >= 0 and row[i_market_board] is not None else ""
            if market_board != "TQBR":
                continue
        if group == "currency_selt":
            primary_board = str(row[i_primary]) if i_primary >= 0 and row[i_primary] is not None else ""
            if primary_board != "CETS":
                continue
            # Цену валюты fetch_moex_price берёт из ветки CETS только при
            # 'RUB' в тикере или явных USD000UTSTOM/EUR_RUB__TOM: прочие
            # валютные коды (TOD/TOM/AED-варианты) ушли бы в акции TQBR и
            # гарантированно упали на валидации цены — не подсказываем.
            if "RUB" not in secid and secid not in ("USD000UTSTOM", "EUR_RUB__TOM"):
                continue
        if group == "stock_bonds":
            # Доска облигации: рыночная (TQOB ОФЗ / TQCB корпоративные /
            # TQOD муниципальные), фолбэк — основная. Прочие доски не
            # подсказываем — fetch_moex_price по ним цену не запросит.
            board = (str(row[i_market_board]) if i_market_board >= 0 and row[i_market_board] else "") \
                or (str(row[i_primary]) if i_primary >= 0 and row[i_primary] else "")
            if board not in _MOEX_BOND_BOARDS:
                continue

        shortname = str(row[i_short]).strip() if i_short >= 0 and row[i_short] else ""
        fullname = str(row[i_name]).strip() if i_name >= 0 and row[i_name] else ""
        score = _match_score(q, secid, shortname, fullname)
        if score is None:
            continue

        seen.add(secid)
        stype = ("currency" if group == "currency_selt"
                 else "bond" if group == "stock_bonds" else "stock")
        out.append({
            "symbol": f"MOEX:{secid}",
            "ticker": secid,
            "name": shortname or fullname or secid,
            "type": stype,
            "exchange": "MOEX",
            "logo": None,
            "score": score,
        })

    # Статические индексы: точное совпадение тикера или вхождение в название
    for secid, title in _MOEX_INDICES.items():
        score = _match_score(q, secid, title)
        if score is None or secid in seen:
            continue
        seen.add(secid)
        out.append({
            "symbol": f"MOEX:{secid}",
            "ticker": secid,
            "name": title,
            "type": "index",
            "exchange": "MOEX",
            "logo": None,
            "score": score,
        })

    out.sort(key=lambda r: (r["score"], r["ticker"]))
    return out


# Лимит строк ISS-поиска: выдача q= сортируется НЕ по релевантности, и при
# лимите 30 запрос «ОФЗ 29030» упирался в первые 30 бумаг «ОФЗ …» — целевая
# серия не попадала в ответ вовсе. 100 покрывает все торгуемые ОФЗ разом.
_MOEX_ISS_LIMIT = 100


async def _search_moex_iss(query: str, limit: int) -> list[dict]:
    """Один запрос к ISS-поиску: ответ -> отфильтрованные и оценённые
    подсказки (Ошибка сети/ISS — пустой список)."""
    url = ("https://iss.moex.com/iss/securities.json"
           f"?q={quote(query)}&limit={_MOEX_ISS_LIMIT}&iss.meta=off&iss.only=securities")
    data = await moex_service._get_json(url)
    if "error" in data:
        return []
    return _parse_moex_securities(data, query)[:limit]


async def _search_moex(query: str, limit: int) -> list[dict]:
    """Поиск по ISS (q ищет по SECID/SHORTNAME/NAME/ISIN). Ошибка сети/ISS —
    пустой список: крипта и статические индексы остаются рабочими.

    ISS ищет literal-подстроку: «ОФЗ29030» без пробела не встречается ни в
    SECID (SU29030RMFS2), ни в SHORTNAME («ОФЗ 29030») — в выдаче пусто.
    Если первый запрос ничего не нашёл, повторяем с нормализованными
    вариантами запроса: с пробелом на границе букв и цифр, затем с самым
    длинным цифровым хвостом («29030» находит серию ОФЗ по SECID).
    """
    items = await _search_moex_iss(query, limit)
    if not items:
        spaced = re.sub(r"(?<=[A-ZА-ЯЁ])(?=\d)", " ", query)
        if spaced != query:
            items = await _search_moex_iss(spaced, limit)
    if not items:
        digit_runs = re.findall(r"\d{2,}", query)
        if digit_runs:
            items = await _search_moex_iss(max(digit_runs, key=len), limit)
    return items


async def _ensure_binance_pairs(session: aiohttp.ClientSession) -> dict:
    """Торгуемые пары Binance (status=TRADING) с суточным кэшем. При
    недоступности справочника отдаём последний кэш (даже просроченный) —
    лучше чуть устаревший список пар, чем отсутствие крипто-подсказок."""
    now = time.time()
    if _binance_pairs_cache["pairs"] and now - _binance_pairs_cache["ts"] < _BINANCE_INFO_TTL:
        return _binance_pairs_cache["pairs"]

    async with _binance_info_lock:
        # повторная проверка: пока ждали блокировку, справочник мог загрузить
        # параллельный запрос поиска
        now = time.time()
        if _binance_pairs_cache["pairs"] and now - _binance_pairs_cache["ts"] < _BINANCE_INFO_TTL:
            return _binance_pairs_cache["pairs"]

        try:
            url = "https://api.binance.com/api/v3/exchangeInfo?permissions=SPOT"
            async with session.get(url) as resp:
                if resp.status != 200:
                    return _binance_pairs_cache["pairs"]
                data = await resp.json(content_type=None)
            pairs: dict[str, tuple[str, str]] = {}
            for s in data.get("symbols") or []:
                if s.get("status") != "TRADING":
                    continue
                base, quote = s.get("baseAsset"), s.get("quoteAsset")
                if base and quote:
                    pairs[s["symbol"]] = (str(base).upper(), str(quote).upper())
            if pairs:
                _binance_pairs_cache.update(ts=time.time(), pairs=pairs)
        except Exception:  # noqa: BLE001 — сеть/таймаут: работаем без крипты
            pass
        return _binance_pairs_cache["pairs"]


# «Стабильные» квоты: пары с ними участвуют в поиске и по вхождению запроса
# в символ пары. Для экзотических квот (BTC, ETH, TRY, EUR…) — только точные
# совпадения по базовому активу (или точный код пары): иначе запрос «btc»
# заваливается парами вида ADABTC/AVAXBTC, где BTC — лишь котируемый актив.
_STABLE_QUOTES = {"USDT", "FDUSD", "USDC", "TUSD", "BUSD", "DAI"}


def _rank_binance_pairs(pairs: dict, q: str, limit: int) -> list[tuple[str, str]]:
    """Лучшие пары по запросу: [(SYMBOL, baseAsset)]. Одна строка на монету
    (дедупликация по base с приоритетом котируемого актива) — как в
    TradingView, где поиск показывает инструмент, а не все его рынки."""
    quote_rank = {qt: i for i, qt in enumerate(_QUOTE_PRIORITY)}
    scored = []
    for sym, (base, quote) in pairs.items():
        if quote in _STABLE_QUOTES:
            if base == q:
                score = 0.0
            elif sym == q:
                score = 0.1
            elif base.startswith(q):
                score = 1.0
            elif sym.startswith(q):
                score = 1.5
            elif q in base:
                score = 2.0
            elif q in sym:
                score = 2.5
            else:
                continue
        else:
            if sym == q:
                score = 0.3      # точный код пары вводят осознанно — показываем
            elif base == q:
                score = 0.2
            elif base.startswith(q):
                score = 1.0
            elif q in base:
                score = 2.0
            else:
                continue
        scored.append((score, quote_rank.get(quote, 99), sym, base))

    scored.sort(key=lambda t: (t[0], t[1], t[2]))
    out: list[tuple[str, str]] = []
    seen_base: set[str] = set()
    for _score, _qr, sym, base in scored:
        if base in seen_base:
            continue
        seen_base.add(base)
        out.append((sym, base))
        if len(out) >= limit:
            break
    return out


async def _coin_meta(session: aiohttp.ClientSession, base: str) -> tuple[Optional[str], Optional[str]]:
    """(имя, логотип) монеты через общие кэши CoinGecko (crypto_service).
    Некритичная приправа: сбой -> (None, None), подсказка остаётся по тикеру."""
    try:
        coin_id = await crypto_service.resolve_coin_id(session, base)
        if not coin_id:
            return None, None
        markets = await crypto_service._fetch_markets(session, [coin_id])
        m = markets.get(coin_id) or {}
        return m.get("name"), m.get("image")
    except Exception:  # noqa: BLE001 — имя/логотип не критичны
        return None, None


async def _search_crypto(session: aiohttp.ClientSession, query: str, limit: int) -> list[dict]:
    pairs = await _ensure_binance_pairs(session)
    if not pairs:
        return []
    top = _rank_binance_pairs(pairs, query.upper(), limit)
    if not top:
        return []
    metas = await asyncio.gather(
        *(_coin_meta(session, base) for _, base in top), return_exceptions=True)
    items = []
    for (sym, base), meta in zip(top, metas):
        name, logo = meta if isinstance(meta, tuple) else (None, None)
        items.append({
            "symbol": f"BINANCE:{sym}",
            "ticker": sym,
            "name": name,
            "type": "crypto",
            "exchange": "BINANCE",
            "logo": logo,
            # база совпадает с запросом — так же релевантно, как точный тикер MOEX;
            # остальные вхождения — немного ниже точных совпадений MOEX
            "score": 0.0 if base == query.upper() else (0.4 if sym == query.upper() else 2.2),
        })
    return items


# Типы Yahoo, которые терминал умеет показывать (цены/свечи через us_service):
# акции и ETF. Фьючерсы (CME), форекс, опционы и прочее не подсказываем —
# их цена через v8-график либо не запросится, либо бессмысленна для терминала.
_US_QUOTE_TYPES = {"EQUITY": "stock", "ETF": "etf"}

# Только американские биржи: Yahoo-поиск по «apple» отдаёт и листинги той же
# компании в Торонто/Франкфурте/Гонконге (AAPL-TO, APC-DE) — задача терминала
# ограничена NYSE/NASDAQ. Коды: NMS/NGM/NCM — сегменты NASDAQ, NYQ — NYSE,
# ASE — NYSE American, PCX — NYSE Arca (там торгуются ETF), BTS — BATS.
_US_EXCHANGES = {"NASDAQ", "NYSE", "NMS", "NYQ", "NGM", "NCM", "ASE", "PCX",
                 "BTS", "BATS", "CBOE"}
# Варианты читаемого имени (exchDisp), когда кода exchange не хватает
_US_EXCH_DISPS = {"NYSEARCA", "NYSE ARCA", "NYSEAMERICAN", "NYSE MKT",
                  "AMEX", "BATS TRADING", "BATS"}

# Код exchange -> человекочитаемый бейдж подсказки
_US_EXCHANGE_LABELS = {"NMS": "NASDAQ", "NGM": "NASDAQ", "NCM": "NASDAQ",
                       "NYQ": "NYSE", "PCX": "NYSE Arca", "BTS": "BATS",
                       "ASE": "NYSE MKT"}

# Код exchange -> код TradingView (см. us_service.TV_EXCHANGE_MAP) — фронт
# запоминает его из подсказок и подставляет в виджет (US:NVDA -> NASDAQ:NVDA)
_US_TV_CODES = {"NMS": "NASDAQ", "NGM": "NASDAQ", "NCM": "NASDAQ",
                "NYQ": "NYSE", "PCX": "NYSEARCA", "BTS": "BATS",
                "ASE": "NYSEMKT", "NASDAQ": "NASDAQ", "NYSE": "NYSE",
                "NYSEARCA": "NYSEARCA", "BATS": "BATS"}


def _us_exchange_meta(qy: dict) -> tuple[str, str | None]:
    """(бейдж для подсказки, код TradingView) из ответа Yahoo-поиска."""
    code = str(qy.get("exchange") or "").upper()
    disp = str(qy.get("exchDisp") or "").upper()
    if code not in _US_EXCHANGES and disp not in _US_EXCH_DISPS:
        return "", None
    label = _US_EXCHANGE_LABELS.get(code)
    if not label:
        label = (qy.get("exchDisp") or code or "").strip()
        label = label.title() if label in ("NYSEARCA", "BATS TRADING") else label
    return (label or "US"), _US_TV_CODES.get(code)


async def _search_us(query: str, limit: int) -> list[dict]:
    """Поиск тикеров NYSE/NASDAQ через Yahoo v1/finance/search (без ключей).

    Yahoo сам ранжирует выдачу; здесь она фильтруется по типу (EQUITY/ETF)
    и переоценивается той же шкалой, что у MOEX (_match_score), чтобы слияние
    трёх источников ранжировалось согласованно. Ошибка сети/Yahoo — пустой
    список: MOEX и крипта остаются рабочими.
    """
    url = (f"{us_service.YAHOO_BASE}/v1/finance/search"
           f"?q={quote(query)}&quotesCount={max(limit * 3, 10)}&newsCount=0&listsCount=0")
    data = await us_service._get_json(url)
    if "error" in data:
        return []

    out: list[dict] = []
    seen: set[str] = set()
    for qy in data.get("quotes") or []:
        sym = str(qy.get("symbol") or "").strip().upper()
        if not sym:
            continue
        stype = _US_QUOTE_TYPES.get(str(qy.get("quoteType") or "").upper())
        if stype is None:
            continue
        # Класс-акции Yahoo отдаёт с точкой (BRK.B), а график/цены v8 ждут
        # тире (BRK-B) — нормализуем заранее, чтобы подсказка не падала
        ticker = sym.replace(".", "-")
        if ticker in seen:
            continue
        shortname = qy.get("shortname") or qy.get("longname")
        score = _match_score(query, ticker, shortname)
        if score is None:
            continue
        exchange, tv_code = _us_exchange_meta(qy)
        if not exchange:
            continue
        seen.add(ticker)
        out.append({
            "symbol": f"US:{ticker}",
            "ticker": ticker,
            "name": (str(shortname).strip() if shortname else None) or ticker,
            "type": stype,
            "exchange": exchange,
            # Код TradingView для «памяти бирж» фронта (NASDAQ/NYSE/NYSEARCA/…)
            "tvExchange": tv_code,
            "logo": None,
            "score": score,
        })
        if len(out) >= limit:
            break
    return out


async def _search_usidx(query: str, limit: int) -> list[dict]:
    """Поиск по статическому каталогу USIDX (us_service.USIDX_SYMBOLS):
    индексы/форекс/фьючерсы Yahoo с проверенной историей свечей. Совпадения
    той же шкалой _match_score по тикеру ('^GSPC' содержит 'GSPC') и
    названию ('S&P 500'). Данные локальные — ни сети, ни задержки; корутина
    (а не вызов на месте) — собралась в общий asyncio.gather четырёх
    источников, который принимает только awaitable.
    Подсказка несёт tvSymbol (полный код TradingView вида 'SP:SPX') — фронт
    запоминает его для виджета, как tvExchange у US-акций."""
    q = query.upper()
    out: list[dict] = []
    for ticker, (name, stype, tv_symbol) in us_service.USIDX_SYMBOLS.items():
        score = _match_score(q, ticker, name)
        if score is None:
            continue
        out.append({
            "symbol": f"USIDX:{ticker}",
            "ticker": ticker,
            "name": name,
            "type": stype,
            "exchange": "USIDX",
            # Полный код TradingView для «памяти» фронта (может быть None —
            # тогда виджет покажет свою заглушку вместо графика)
            "tvSymbol": tv_symbol,
            "logo": None,
            "score": score,
        })
    out.sort(key=lambda r: (r["score"], r["ticker"]))
    return out[:limit]


async def search_symbols(query: str, limit: int = 8) -> dict:
    """Объединённый поиск MOEX + крипта + NYSE/NASDAQ + USIDX (индексы/
    форекс/фьючерсы Yahoo), отсортированный по релевантности (при равной
    оценке MOEX первее). Сети недоступны -> пустая выдача без ошибки."""
    query = (query or "").strip().upper()
    if len(query) < 2:
        return {"results": []}

    # Сессия с запасом на разовую загрузку справочника exchangeInfo (~17 МБ):
    # фронтенд отвалится по своему таймауту, но сервер докачает и закэширует
    # справочник — следующая подсказка будет мгновенной
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30)) as session:
        moex_res, crypto_res, us_res, usidx_res = await asyncio.gather(
            _search_moex(query, limit),
            _search_crypto(session, query, limit),
            _search_us(query, limit),
            _search_usidx(query, limit),
            return_exceptions=True,
        )

    moex_items = moex_res if isinstance(moex_res, list) else []
    crypto_items = crypto_res if isinstance(crypto_res, list) else []
    us_items = us_res if isinstance(us_res, list) else []
    usidx_items = usidx_res if isinstance(usidx_res, list) else []
    merged = sorted(
        moex_items + crypto_items + us_items + usidx_items,
        key=lambda r: (r["score"], 0 if r["exchange"] == "MOEX" else 1, r["ticker"]),
    )
    for r in merged:
        r.pop("score", None)
    return {"results": merged[:limit]}
