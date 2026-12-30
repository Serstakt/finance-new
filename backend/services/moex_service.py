import asyncio
import os
import time
from pathlib import Path
from typing import Optional
from urllib.parse import quote

import aiohttp
from dotenv import load_dotenv

# .env ищем рядом с модулем (backend/.env) и в корне проекта — как в
# notification_service. Токен Algopack нужен для авторизованного ISS
# (котировки без задержки ~15 мин анонимного доступа).
for _candidate in (Path(__file__).resolve().parent.parent / ".env",
                   Path(__file__).resolve().parent.parent.parent / ".env"):
    if _candidate.exists():
        load_dotenv(_candidate)


def get_moex_token() -> str:
    """Bearer-токен ISS из .env/окружения; пустая строка, если не задан."""
    return (os.getenv("MOEX_API_TOKEN") or "").strip()


async def _get_json(url: str, headers: Optional[dict] = None) -> dict:
    """GET url -> dict ISS; при сетевой ошибке/не-200 возвращает {'error': …}."""
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
        try:
            async with session.get(url, headers=headers or {}) as response:
                if response.status != 200:
                    return {"error": f"Not found (Status {response.status})"}
                return await response.json()
        except asyncio.TimeoutError:
            return {"error": "Timeout"}
        except Exception as e:
            return {"error": str(e)}


# Доски облигаций, которые терминал запрашивает (fetch_moex_price, свечи и
# снапшоты батча): ОФЗ — TQOB, корпоративные — TQCB, субъектов РФ и
# муниципальные — TQOD. Прочие доски облигаций (negotiated, завершённые
# выпуски) по ним не спрашиваются и в подсказках поиска отсекаются.
_BOND_BOARDS = ("TQOB", "TQCB", "TQOD")

# Кэш классификации тикеров (_resolve_moex_security): {TICKER: ответ}.
# Положительный ответ — {"group": "stock_shares"|"stock_bonds", "board": str} —
# живёт в процессе вечно (SECID и доска бумаги почти вечно); неудача —
# {"group": None, "ts": float} — 10 минут, чтобы опечатки и не-бумаги не гоняли
# справочник ISS на каждом опросе цен.
_moex_security_cache: dict[str, dict] = {}
_SECURITY_NEG_TTL = 600.0


def _cached_security(ticker: str) -> Optional[dict]:
    """Положительная классификация из кэша без сети: {'group','board'} | None.

    None — тикер не классифицирован (нет в кэше или последняя попытка
    провалилась); вызову это не ошибка — идём прежним путём (акции TQBR).
    """
    cached = _moex_security_cache.get(ticker)
    if not cached or cached.get("group") is None:
        return None
    return cached


def _is_bond(security: Optional[dict]) -> bool:
    """Облигация с доской, которую терминал умеет запрашивать."""
    return bool(security
                and security.get("group") == "stock_bonds"
                and security.get("board") in _BOND_BOARDS)


async def _resolve_moex_security(ticker: str) -> Optional[dict]:
    """Группа и доска бумаги по точному SECID: {'group','board'} | None.

    Справочник ISS /iss/securities.json?q=SECID — тот же формат ответа, что
    в поиске (symbol_search_service); q ищет и по подстроке/ISIN/REGNUMBER,
    поэтому строка фильтруется точным равенством secid. Годится только то,
    чью цену терминал запрашивает: акции (TQBR) и облигации (TQOB/TQCB/TQOD,
    is_traded=1) — прочие группы дают None.
    """
    cached = _moex_security_cache.get(ticker)
    if cached and cached.get("group") is not None:
        return cached
    if cached and time.monotonic() - cached["ts"] < _SECURITY_NEG_TTL:
        return None  # недавняя неудача: не бумага / опечатка / ISS не ответил

    url = ("https://iss.moex.com/iss/securities.json"
           f"?q={quote(ticker)}&limit=30&iss.meta=off&iss.only=securities")
    data = await _get_json(url)

    result: Optional[dict] = None
    if "error" not in data:
        sec = data.get("securities") or {}
        columns = sec.get("columns") or []
        rows = sec.get("data") or []

        def idx(name: str) -> int:
            try:
                return columns.index(name)
            except ValueError:
                return -1

        i_sec, i_group, i_traded = idx("secid"), idx("group"), idx("is_traded")
        i_market, i_primary = idx("marketprice_boardid"), idx("primary_boardid")
        for row in rows:
            if i_sec < 0:
                break
            secid = str(row[i_sec] or "").strip().upper()
            if secid != ticker:
                continue
            if i_traded >= 0 and row[i_traded] == 0:
                continue
            group = str(row[i_group]) if i_group >= 0 and row[i_group] is not None else ""
            if group not in ("stock_shares", "stock_bonds"):
                continue
            board = ""
            for i_board in (i_market, i_primary):
                if i_board >= 0 and row[i_board]:
                    board = str(row[i_board]).strip().upper()
                    break
            result = {"group": group, "board": board}
            break

    if result is None:
        _moex_security_cache[ticker] = {"group": None, "ts": time.monotonic()}
    else:
        _moex_security_cache[ticker] = result
    return result

# Свечи ISS: с токеном Algopack — apim.moex.com (данные без задержки),
# без токена — анонимный iss.moex.com (лаг ~15 минут, для тестового графика
# этого достаточно).
async def fetch_moex_candles(
    ticker: str,
    interval: int = 24,
    from_date: Optional[str] = None,
    till_date: Optional[str] = None,
) -> dict:
    """Свечи OHLCV (акции TQBR, облигации TQOB/TQCB/TQOD) — МАКСИМАЛЬНАЯ история.

    interval: 1 (мин), 10, 60 (час), 24 (день), 7 (неделя), 31 (месяц) —
    стандартные интервалы ISS. from/till: даты 'YYYY-MM-DD' (опционально).

    С токеном MOEX_API_TOKEN запрос идёт на apim.moex.com с заголовком
    Authorization: Bearer (котировки без задержки); если токен не принят —
    откат на анонимный iss.moex.com. Какой источник реально отдал данные,
    видно по полю source ответа: 'apim' | 'iss' (фронт показывает его
    в статусе графика и подбирает период поллинга).

    ISS отдаёт не более 500 свечей за запрос, поэтому история собирается
    пагинацией параметром start (0, 500, 1000, …) до конца доступных данных
    (без from это вся история тикера, для GAZP — с 2014 г.). Защита от
    бесконечного цикла — жёсткий лимит MAX_CANDLES.
    Возвращает сырые свечи ISS: open/close/high/low/volume/value + begin/end.
    """
    ticker = ticker.upper().strip()
    token = get_moex_token()
    is_index = ticker in ('IMOEX', 'RTSI', 'RGBI', 'IRUS')
    # Валютные пары (BYNRUB_TOM, CNYRUB_TOM, USD000UTSTOM, EUR_RUB__TOM —
    # все с 'RUB' в коде) живут на валютном рынке SELT, доска CETS: прежде
    # свечи запрашивались в акции TQBR и для валют всегда приходили пустые
    # («No candles data» на графике и в «Неделе/Месяце» тепловой карты).
    # Свечи отдаёт только имя рынка 'selt' — по 'currencies' ISS отвечает
    # «Error while acquiring data». apim-токен (Algopack) на валютный рынок
    # не распространяется — анонимный ISS, как для индексов.
    is_currency = (not is_index
                   and ('RUB' in ticker or ticker in ('USD000UTSTOM', 'EUR_RUB__TOM')))
    # Облигации: доска из тёплого кэша классификации — URL bonds сразу; при
    # холодном кэше сначала пробуем акции TQBR, а пустые свечи/ошибку
    # разрешаем справочником ISS и повторяем с доски облигации (ниже).
    cached_sec = _cached_security(ticker)
    bond_board = cached_sec["board"] if _is_bond(cached_sec) else None

    def base_url(use_apim: bool) -> str:
        if is_index:
            # Индексы живут в рынке index, а не в доске акций TQBR — иначе
            # ISS отвечает пустыми свечами («No candles data» на графике).
            # apim-токен на индексный рынок не распространяется — анонимный ISS
            url = (
                f"https://iss.moex.com/iss/engines/stock/markets/index/"
                f"securities/{ticker}/candles.json"
                f"?interval={interval}"
            )
        elif bond_board:
            # Облигации — рынок bonds со своей доской; apim-токен Algopack
            # распространяется и на облигации (доска в нижнем регистре),
            # при отказе — откат на анонимный ISS
            host = "apim.moex.com" if use_apim else "iss.moex.com"
            board = bond_board.lower() if use_apim else bond_board
            url = (
                f"https://{host}/iss/engines/stock/markets/bonds/"
                f"boards/{board}/securities/{ticker}/candles.json"
                f"?interval={interval}"
            )
        elif is_currency:
            url = (
                f"https://iss.moex.com/iss/engines/currency/markets/selt/"
                f"boards/CETS/securities/{ticker}/candles.json"
                f"?interval={interval}"
            )
        else:
            host = "apim.moex.com" if use_apim else "iss.moex.com"
            board = "tqbr" if use_apim else "TQBR"
            url = (
                f"https://{host}/iss/engines/stock/markets/shares/"
                f"boards/{board}/securities/{ticker}/candles.json"
                f"?interval={interval}"
            )
        if from_date:
            url += f"&from={from_date}"
        if till_date:
            url += f"&till={till_date}"
        return url

    headers = {"Authorization": f"Bearer {token}"} if token else {}
    use_apim = bool(token)   # при отказе apim падаем на анонимный ISS

    PAGE_SIZE = 500          # максимум свечей в одном ответе ISS
    MAX_CANDLES = 50000      # страховка от бесконечной пагинации

    columns = None
    rows = []

    async def _collect() -> Optional[dict]:
        """Полная пагинация истории с текущего base_url. Ответ-ошибка
        (первая страница не отдалась и после отката apim → ISS) либо None."""
        nonlocal columns, rows, use_apim
        columns = None
        rows = []
        use_apim = bool(token)   # при отказе apim падаем на анонимный ISS
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30)) as session:
            start = 0
            while start < MAX_CANDLES:
                try:
                    async with session.get(f"{base_url(use_apim)}&start={start}",
                                           headers=headers if use_apim else {}) as response:
                        if response.status != 200:
                            if not rows and use_apim:
                                # apim не принял токен / недоступен — откат на
                                # анонимный ISS (данные с задержкой ~15 мин)
                                use_apim = False
                                continue
                            if not rows:  # ошибка на первой странице — сообщаем
                                return {"symbol": f"MOEX:{ticker}", "error": f"Not found (Status {response.status})"}
                            break       # ошибка в середине — отдаём что успели собрать
                        data = await response.json()
                except asyncio.TimeoutError:
                    if not rows and use_apim:
                        use_apim = False
                        continue
                    if not rows:
                        return {"symbol": f"MOEX:{ticker}", "error": "Timeout"}
                    break
                except Exception as e:
                    if not rows and use_apim:
                        use_apim = False
                        continue
                    if not rows:
                        return {"symbol": f"MOEX:{ticker}", "error": str(e)}
                    break

                candles = data.get("candles") or {}
                if columns is None:
                    columns = candles.get("columns") or []
                page = candles.get("data") or []
                rows.extend(page)
                if len(page) < PAGE_SIZE:
                    break  # последняя страница истории
                start += PAGE_SIZE
        return None

    error_result = await _collect()
    if not rows and not is_index and not is_currency and bond_board is None:
        # В акциях TQBR свечей нет — возможно, это облигация: разрешаем тикер
        # по справочнику ISS и повторяем с её доски (кэш тёплый — дальше URL
        # bonds выбирается сразу, без холостого запроса акций)
        sec = await _resolve_moex_security(ticker)
        if _is_bond(sec):
            bond_board = sec["board"]
            error_result = await _collect()
    if error_result:
        return error_result

    if not columns or not rows:
        return {"symbol": f"MOEX:{ticker}", "error": "No candles data", "candles": []}

    def get_col(row, name):
        try:
            return row[columns.index(name)]
        except ValueError:
            return None

    result = []
    for row in rows:
        result.append({
            "open": get_col(row, "open"),
            "close": get_col(row, "close"),
            "high": get_col(row, "high"),
            "low": get_col(row, "low"),
            "volume": get_col(row, "volume"),
            "value": get_col(row, "value"),
            "begin": get_col(row, "begin"),
            "end": get_col(row, "end"),
        })

    return {
        "symbol": f"MOEX:{ticker}",
        "interval": interval,
        # индексы и валюты всегда анонимный ISS (apim-токен на их рынки не
        # ходит) — от метки зависит период поллинга фронта (moexApim 15 с / moex 60 с)
        "source": "apim" if (use_apim and not is_index and not is_currency) else "iss",
        "candles": result,
    }


async def fetch_moex_price(ticker: str) -> dict:
    ticker = ticker.upper().strip()
    token = get_moex_token()

    # 1. Индексы (IMOEX, RTSI, RGBI, IRUS) — свой snapshot у каждого: прежде
    # URL был захардкожен на IMOEX (с мусорными query-параметрами) — RTSI,
    # RGBI и IRUS в списке показывали цену индекса Мосбиржи
    if ticker in ['IMOEX', 'RTSI', 'RGBI', 'IRUS']:
        url = f"https://iss.moex.com/iss/engines/stock/markets/index/securities/{ticker}.json"
        routed = "index"
    # 2. Облигации с известной доской (кэш классификации тёплый — см.
    # _resolve_moex_security): ОФЗ — TQOB, корпоративные — TQCB, муниципальные —
    # TQOD. Проверяем ДО валютной эвристики «'RUB' в коде»: доска из ISS
    # точнее подстроки в SECID
    elif _is_bond(_cached_security(ticker)):
        return await _fetch_bond_price(ticker, _cached_security(ticker)["board"])
    # 3. Валюты (BYNRUB_TOM, CNYRUB_TOM, USD000UTSTOM и любые с RUB).
    # Рынок 'selt' — единственное имя ISS, чей снапшот отдаёт данные и вне
    # торгов (итоги последней сессии): по имени 'currencies' ответ пуст
    # в выходные/до открытия — валидация «ценой» отвечала «Тикер не найден»
    # на любую валютную пару, добавленную не в торговый день
    elif 'RUB' in ticker or ticker in ['USD000UTSTOM', 'EUR_RUB__TOM']:
        url = f"https://iss.moex.com/iss/engines/currency/markets/selt/boards/CETS/securities/{ticker}.json"
        routed = "currency"
    # 4. Акции (по умолчанию)
    else:
        if token:
            # Авторизованный ISS (Algopack): котировки без задержки ~15 мин.
            # Авторизация — Bearer-токен в заголовке самого запроса
            # (отдельного шага логина у ISS нет).
            url = (f"https://apim.moex.com/iss/engines/stock/markets/shares/"
                   f"boards/tqbr/securities/{ticker}.json")
        else:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{ticker}.json"
        routed = "shares"

    headers = {}
    if token and "apim.moex.com" in url:
        headers["Authorization"] = f"Bearer {token}"

    data = await _get_json(url, headers)

    # apim не ответил или не принял токен (401/403) — откат на анонимный ISS,
    # чтобы ручка watchlist не отваливалась (данные будут с задержкой ~15 мин).
    if "error" in data and "apim.moex.com" in url:
        anon_url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{ticker}.json"
        data = await _get_json(anon_url)

    if "error" in data:
        return {"symbol": f"MOEX:{ticker}", "error": data["error"]}

    # MOEX возвращает данные в сложной структуре. Ищем marketdata
    if not data.get('marketdata') or not data['marketdata'].get('data'):
        # В снапшоте акций TQBR бумаги нет (и это не индекс/валюта) —
        # возможно, это облигация: разрешаем тикер по справочнику ISS
        # (_resolve_moex_security) и перезапрашиваем на её доске. После
        # первого раза кэш тёплый — ветка 2 сверху, без холостого запроса.
        if routed == "shares":
            sec = await _resolve_moex_security(ticker)
            if _is_bond(sec):
                return await _fetch_bond_price(ticker, sec["board"])
        return {"symbol": f"MOEX:{ticker}", "error": "No data in marketdata"}

    columns = data['marketdata']['columns']
    row = data['marketdata']['data'][0]

    # Безопасная функция для получения значения по имени колонки
    def get_col(name):
        try:
            return row[columns.index(name)]
        except ValueError:
            return None

    # Текущая цена: у акций/валют — LAST, у индексов LAST нет — текущее
    # значение индекса в CURRENTVALUE (LASTVALUE там опорное значение,
    # от которого считаются LASTCHANGE/LASTCHANGEPRC); VALTODAY — оборот,
    # последний фолбэк для экзотики без обеих колонок
    price = get_col('CURRENTVALUE') or get_col('LAST') or get_col('LASTVALUE') or get_col('VALTODAY')
    change_percent = get_col('LASTTOPREVPRICE') or get_col('LASTCHANGEPRC')
    change_value = get_col('CHANGE') or get_col('LASTCHANGE')
    # Капитализация есть только у акций (в marketdata доски TQBR); у индексов
    # и валют этих колонок нет — get_col вернёт None и поле останется пустым.
    capitalization = get_col('ISSUECAPITALIZATION')
    capitalization_time = get_col('ISSUECAPITALIZATION_UPDATETIME')

    return {
        "symbol": f"MOEX:{ticker}",
        "price": float(price) if price else None,
        "changeDay": float(change_percent) if change_percent else None,
        "changeValue": float(change_value) if change_value else None,
        "ISSUECAPITALIZATION": float(capitalization) if capitalization else None,
        "ISSUECAPITALIZATION_UPDATETIME": capitalization_time,
    }


async def _fetch_bond_price(ticker: str, board: str) -> dict:
    """Цена облигации с её доски (TQOB/TQCB/TQOD) — в РУБЛЯХ за бумагу.

    Котировка ISS идёт в % от номинала (последняя сделка LAST, вне сделок —
    средневзвешенная цена дня WAPRICE); для терминала она пересчитывается в
    рубли умножением на номинал FACEVALUE из securities-блока того же
    снапшота: цена в рублях сопоставима со средней ценой позиции в портфеле
    («купил по 1003,7 ₽») — котировка «100,5%» рядом с ней бессмысленна.
    У неликвидной бумаги без сделок сегодня LAST и WAPRICE пусты — фолбэк
    MARKETPRICE («рыночная цена», % от номинала по итогам предыдущей
    сессии): иначе price=None и позиция портфеля теряла вместе с ценой и
    короткое имя ISS (оно приходит только в ответе с ценой).
    Изменение за день (CHANGE/LASTCHANGE — пункты %) масштабируется так же.
    У облигаций нет колонки капитализации акций — поля ISSUECAPITALIZATION
    остаются пустыми. С токеном — apim.moex.com (без задержки ~15 мин),
    при отказе — анонимный ISS.
    """
    token = get_moex_token()
    host = "apim.moex.com" if token else "iss.moex.com"
    board_name = board.lower() if token else board
    url = (f"https://{host}/iss/engines/stock/markets/bonds/"
           f"boards/{board_name}/securities/{ticker}.json")
    headers = {"Authorization": f"Bearer {token}"} if token else {}

    data = await _get_json(url, headers)
    # apim не ответил или не принял токен (401/403) — откат на анонимный ISS
    if "error" in data and token:
        anon_url = (f"https://iss.moex.com/iss/engines/stock/markets/bonds/"
                    f"boards/{board}/securities/{ticker}.json")
        data = await _get_json(anon_url)

    if "error" in data:
        return {"symbol": f"MOEX:{ticker}", "error": data["error"]}

    if not data.get('marketdata') or not data['marketdata'].get('data'):
        return {"symbol": f"MOEX:{ticker}", "error": "No data in marketdata"}

    columns = data['marketdata']['columns']
    row = data['marketdata']['data'][0]

    def get_col(name):
        try:
            return row[columns.index(name)]
        except ValueError:
            return None

    # % от номинала: последняя сделка, средневзвешенная цена дня; в день без
    # сделок обе пусты — «рыночная цена» по итогам предыдущей сессии
    price_pct = get_col('LAST') or get_col('WAPRICE') or get_col('MARKETPRICE')
    change_percent = get_col('LASTTOPREVPRICE') or get_col('LASTCHANGEPRC')
    change_value = get_col('CHANGE') or get_col('LASTCHANGE')

    # Номинал и короткое имя — из securities-блока того же снапшота
    # (дополнительного запроса не требуется); без номинала цена остаётся в %
    face, name = _bond_securities_meta(data).get(ticker, (None, None))
    scale = face / 100.0 if face else None
    price = float(price_pct) if price_pct else None
    change_val = float(change_value) if change_value else None

    return {
        "symbol": f"MOEX:{ticker}",
        "price": round(price * scale, 4) if (price is not None and scale) else price,
        "changeDay": float(change_percent) if change_percent else None,
        "changeValue": round(change_val * scale, 4) if (change_val is not None and scale) else change_val,
        # Короткое имя ISS («Сибур Х1Р06») — только у облигаций: SECID
        # «RU000A10B4X6» нечитаем, а тикеры акций читаемы сами по себе
        "name": name,
        "ISSUECAPITALIZATION": None,
        "ISSUECAPITALIZATION_UPDATETIME": None,
    }


def _bond_securities_meta(data: dict) -> dict[str, tuple]:
    """{SECID: (номинал FACEVALUE, короткое имя SHORTNAME)} из securities-блока
    снапшота доски облигаций — для пересчёта цены в рубли и подписи позиции
    в портфеле. Колонки блока в ВЕРХНЕМ регистре (в отличие от строчных в
    /iss/securities.json, где ищет _resolve_moex_security)."""
    sec = data.get("securities") or {}
    columns = sec.get("columns") or []
    rows = sec.get("data") or []

    def idx(name):
        try:
            return columns.index(name)
        except ValueError:
            return -1

    i_sec, i_face, i_short = idx("SECID"), idx("FACEVALUE"), idx("SHORTNAME")
    if i_sec < 0:
        return {}
    out: dict[str, tuple] = {}
    for row in rows:
        secid = str(row[i_sec] or "").strip().upper()
        if not secid:
            continue
        face = None
        if i_face >= 0 and row[i_face]:
            try:
                face = float(row[i_face])
            except (TypeError, ValueError):
                face = None
        short = str(row[i_short]).strip() if i_short >= 0 and row[i_short] else None
        if face is not None or short:
            out[secid] = (face, short or None)
    return out


# Кэш названий бумаг (шапка «Тест график»): {TICKER: {"name": str|None, "ts": float}}.
# Имя бумаги почти вечно — положительный результат живёт в процессе; неудача
# (ISS недоступен) кэшируется на 10 минут, чтобы не тормозить каждый запрос.
_moex_name_cache: dict[str, dict] = {}
_NAME_NEG_TTL = 600.0


def _shortname_from(data: dict) -> Optional[str]:
    """SHORTNAME из securities-блока снапшота ISS (None — блок/колонки пусты)."""
    sec = data.get("securities") or {}
    cols = sec.get("columns") or []
    rows = sec.get("data") or []
    if cols and rows:
        try:
            v = rows[0][cols.index("SHORTNAME")]
            return str(v).strip() if v else None
        except ValueError:
            pass
    return None


async def fetch_moex_name(ticker: str) -> Optional[str]:
    """Короткое название бумаги (SHORTNAME ISS, напр. «Сбербанк», «ОФЗ 26238»)
    для шапки графика.

    Запрашивается securities.json той же доски, что и котировки: акции —
    TQBR, облигации — доска из кэша классификации (см. fetch_moex_price),
    с тем же откатом apim → анонимный ISS.
    """
    ticker = ticker.upper().strip()
    cached = _moex_name_cache.get(ticker)
    now = time.monotonic()
    if cached and (cached["name"] is not None or now - cached["ts"] < _NAME_NEG_TTL):
        return cached["name"]

    token = get_moex_token()

    def bonds_url(board: str, use_apim: bool) -> str:
        host = "apim.moex.com" if use_apim else "iss.moex.com"
        board_name = board.lower() if use_apim else board
        return (f"https://{host}/iss/engines/stock/markets/bonds/"
                f"boards/{board_name}/securities/{ticker}.json")

    cached_sec = _cached_security(ticker)
    bond_board = cached_sec["board"] if _is_bond(cached_sec) else None

    if bond_board:
        url = bonds_url(bond_board, bool(token))
    else:
        host = "apim.moex.com" if token else "iss.moex.com"
        board = "tqbr" if token else "TQBR"
        url = (f"https://{host}/iss/engines/stock/markets/shares/"
               f"boards/{board}/securities/{ticker}.json")
    headers = {"Authorization": f"Bearer {token}"} if token else {}

    data = await _get_json(url, headers)
    if "error" in data and token:
        # apim не ответил или не принял токен — откат на анонимный ISS,
        # чтобы имя не пропадало вместе с токеном (как в fetch_moex_price)
        if bond_board:
            data = await _get_json(bonds_url(bond_board, False))
        else:
            data = await _get_json(
                f"https://iss.moex.com/iss/engines/stock/markets/shares/"
                f"boards/TQBR/securities/{ticker}.json")

    name = _shortname_from(data)
    if name is None and bond_board is None:
        # В снапшоте акций TQBR бумаги нет — возможно, это облигация:
        # разрешаем тикер по справочнику ISS и берём SHORTNAME с её доски
        sec = await _resolve_moex_security(ticker)
        if _is_bond(sec):
            data = await _get_json(bonds_url(sec["board"], bool(token)), headers)
            if "error" in data and token:
                data = await _get_json(bonds_url(sec["board"], False))
            name = _shortname_from(data)

    _moex_name_cache[ticker] = {"name": name, "ts": now}
    return name


def _parse_board_marketdata(data: dict, tickers: list[str],
                            bond_meta: Optional[dict[str, tuple]] = None) -> dict[str, dict]:
    """Достаём цены запрошенных тикеров из снапшота целой доски ISS.

    Формат блоков тот же, что у одиночного ответа (marketdata/columns/data),
    но строк несколько, а первой колонкой идёт SECID — по нему и выбираем.
    bond_meta ({SECID: (номинал, короткое имя)}, см. _bond_securities_meta)
    передаётся для досок облигаций: цена в % от номинала пересчитывается в
    рубли (× номинал / 100), короткое имя идёт в поле name.
    """
    md = data.get('marketdata') or {}
    columns = md.get('columns') or []
    rows = md.get('data') or []
    if not columns or not rows:
        return {}
    try:
        i_sec = columns.index('SECID')
    except ValueError:
        return {}

    wanted = set(tickers)
    by_secid = {row[i_sec]: row for row in rows if row[i_sec] in wanted}

    out: dict[str, dict] = {}
    for t in tickers:
        row = by_secid.get(t)
        if row is None:
            continue

        def get_col(name):
            try:
                return row[columns.index(name)]
            except ValueError:
                return None

        # Для индексов иногда используется LASTVALUE, для акций LAST,
        # для облигаций WAPRICE (средневзвешенная цена, % от номинала).
        # MARKETPRICE — фолбэк неликвидных облигаций: в день без сделок
        # LAST и WAPRICE пусты, а «рыночная цена» считается по итогам
        # предыдущей сессии (у акций TQBR этой колонки нет — не просится)
        price = (get_col('LAST') or get_col('WAPRICE') or get_col('MARKETPRICE')
                 or get_col('LASTVALUE') or get_col('VALTODAY'))
        change_percent = get_col('LASTTOPREVPRICE') or get_col('LASTCHANGEPRC')
        change_value = get_col('CHANGE') or get_col('LASTCHANGE')
        capitalization = get_col('ISSUECAPITALIZATION')
        capitalization_time = get_col('ISSUECAPITALIZATION_UPDATETIME')

        face, name = (bond_meta or {}).get(t, (None, None))
        scale = face / 100.0 if face else None
        price_val = float(price) if price else None
        change_val = float(change_value) if change_value else None
        out[t] = {
            "symbol": f"MOEX:{t}",
            # Облигации — цена в рублях за бумагу (% от номинала × номинал),
            # как её вводят в позиции портфеля и показывают брокерские приложения
            "price": round(price_val * scale, 4) if (price_val is not None and scale) else price_val,
            "changeDay": float(change_percent) if change_percent else None,
            "changeValue": round(change_val * scale, 4) if (change_val is not None and scale) else change_val,
            # Короткое имя ISS — только у облигаций (тикеры акций читаемы сами)
            "name": name,
            "ISSUECAPITALIZATION": float(capitalization) if capitalization else None,
            "ISSUECAPITALIZATION_UPDATETIME": capitalization_time,
        }
    return out


# Наборы колонок marketdata для снапшотов досок: у акций есть капитализация
# (TQBR), у облигаций вместо неё средневзвешенная цена WAPRICE — у рынков
# разные наборы колонок, поэтому фильтр marketdata.columns свой на рынок.
_MD_COLS_SHARES = ("SECID,LAST,LASTVALUE,LASTCHANGE,LASTCHANGEPRC,"
                   "LASTTOPREVPRICE,CHANGE,VALTODAY,"
                   "ISSUECAPITALIZATION,ISSUECAPITALIZATION_UPDATETIME")
# MARKETPRICE («рыночная цена», % от номинала по итогам предыдущей сессии) —
# фолбэк цены для неликвидных облигаций: в день без сделок LAST и WAPRICE
# пусты, и без него позиция портфеля теряла и цену, и короткое имя ISS
_MD_COLS_BONDS = ("SECID,LAST,WAPRICE,MARKETPRICE,LASTCHANGE,LASTCHANGEPRC,"
                  "LASTTOPREVPRICE,CHANGE,VALTODAY")


async def _fetch_board_prices(engine: str, market: str, board: str,
                              tickers: list[str]) -> dict[str, dict]:
    """Цены одним снапшотом доски ISS (marketdata всех бумаг доски).

    Акции — engine=stock, market=shares, board=TQBR; облигации — тот же
    engine, market=bonds и доска TQOB/TQCB/TQOD (кэш классификации уже
    подсказал доску, см. fetch_moex_prices_batch). С токеном — apim.moex.com
    (без задержки ~15 мин), при отказе — откат на анонимный iss.moex.com.
    marketdata.columns сужает ответ до нужных колонок — снапшот доски
    остаётся лёгким даже при частом real-time-опросе.
    """
    token = get_moex_token()
    host = "apim.moex.com" if token else "iss.moex.com"
    board_name = board.lower() if token else board
    cols = _MD_COLS_BONDS if market == "bonds" else _MD_COLS_SHARES
    url = (f"https://{host}/iss/engines/{engine}/markets/{market}/"
           f"boards/{board_name}/securities.json?marketdata.columns={cols}")
    headers = {"Authorization": f"Bearer {token}"} if token else {}

    data = await _get_json(url, headers)
    if "error" in data and token:
        anon_url = (f"https://iss.moex.com/iss/engines/{engine}/markets/{market}/"
                    f"boards/{board}/securities.json?marketdata.columns={cols}")
        data = await _get_json(anon_url)
    if "error" in data:
        return {}
    # Для досок облигаций — номиналы и короткие имена из securities-блока
    # того же снапшота: цена в рублях и подпись позиции в портфеле
    bond_meta = _bond_securities_meta(data) if market == "bonds" else None
    return _parse_board_marketdata(data, tickers, bond_meta)


async def fetch_moex_prices_batch(tickers: list[str]) -> dict[str, dict]:
    """Цены сразу для нескольких тикеров Мосбиржи — минимум HTTP-запросов.

    Группа «акции TQBR» берётся одним снапшотом доски (один запрос на весь
    список), поэтому real-time-опрос watchlist акций создаёт 1 запрос к MOEX
    вместо запроса на каждый тикер. Облигации: тикеры, которых не оказалось
    в снапшоте акций, разрешаются по справочнику ISS (_resolve_moex_security)
    и забираются снапшотами своих досок TQOB/TQCB/TQOD — один запрос на доску.
    Валюты и индексы ISS снапшотом доски не отдаёт (анонимный список бумаг
    пустой / у индексов особый URL) — тянутся параллельными одиночными
    запросами через fetch_moex_price.
    Возвращает {тикер_без_префикса: ответ той же формы, что у /api/prices}.
    """
    tickers = list(dict.fromkeys(t.upper().strip() for t in tickers if t and t.strip()))
    if not tickers:
        return {}

    index_tickers = [t for t in tickers if t in ('IMOEX', 'RTSI', 'RGBI', 'IRUS')]
    currency_tickers = [t for t in tickers if t not in index_tickers
                        and ('RUB' in t or t in ('USD000UTSTOM', 'EUR_RUB__TOM'))]
    share_tickers = [t for t in tickers
                     if t not in index_tickers and t not in currency_tickers]

    tasks = []
    if share_tickers:
        tasks.append(_fetch_board_prices("stock", "shares", "TQBR", share_tickers))
    single_tickers = index_tickers + currency_tickers
    if single_tickers:
        tasks.append(asyncio.gather(
            *(fetch_moex_price(t) for t in single_tickers), return_exceptions=True))

    out: dict[str, dict] = {t: {"symbol": f"MOEX:{t}", "error": "No data"} for t in tickers}
    results = await asyncio.gather(*tasks, return_exceptions=True)
    for res in results:
        if isinstance(res, BaseException):
            continue
        if isinstance(res, dict):
            out.update(res)                       # снапшот доски: {тикер: ответ}
        elif isinstance(res, (list, tuple)):      # индексы: список ответов
            for r in res:
                if isinstance(r, dict) and str(r.get("symbol", "")).startswith("MOEX:"):
                    out[str(r["symbol"]).replace("MOEX:", "")] = r

    # Облигации: тикеры, которых не оказалось в снапшоте акций TQBR.
    # Разрешаем по справочнику ISS (кэш; тёплые облигации — сразу, без
    # повторного resolve) и забираем их доски снапшотами — по одному запросу
    # на доску (TQOB/TQCB/TQOD), с апим-откатом внутри _fetch_board_prices.
    missing = [t for t in share_tickers if "error" in out[t]]
    if missing:
        async def _sec_of(t: str) -> Optional[dict]:
            cached = _cached_security(t)
            return cached if cached is not None else await _resolve_moex_security(t)

        secs = await asyncio.gather(*(_sec_of(t) for t in missing))
        bond_boards: dict[str, list[str]] = {}
        for t, sec in zip(missing, secs):
            if _is_bond(sec):
                bond_boards.setdefault(sec["board"], []).append(t)
        if bond_boards:
            bond_results = await asyncio.gather(
                *(_fetch_board_prices("stock", "bonds", board, group)
                  for board, group in bond_boards.items()),
                return_exceptions=True)
            for res in bond_results:
                if isinstance(res, dict):
                    out.update(res)
    return out
