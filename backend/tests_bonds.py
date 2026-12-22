"""Проверка поддержки облигаций MOEX (services/moex_service.py).

Покрывает (БЕЗ сети — ответы ISS подменяются фиксатурами через _get_json):
  * классификация тикера (_resolve_moex_security): точный SECID (совпадения
    по подстроке/ISIN игнорируются), группы stock_shares/stock_bonds, доска
    marketprice_boardid, кэш (положительный — в процессе, отрицательный — 10 мин);
  * цена облигации (fetch_moex_price): тёплый кэш — сразу доска TQOB/TQCB без
    холостого запроса акций; холодный — акции TQBR -> справочник ISS -> доска;
    котировка LAST/WAPRICE (% от номинала) пересчитывается в рубли по
    номиналу FACEVALUE, короткое имя ISS идёт в поле name;
  * батч цен (fetch_moex_prices_batch): смесь акций и облигаций — снапшот TQBR
    + один снапшот доски облигаций TQOB (у акций name остаётся None);
  * свечи (fetch_moex_candles): URL рынка bonds, разбор свечей, источник;
  * имя бумаги (fetch_moex_name): SHORTNAME «ОФЗ 26238» с доски облигаций.
"""
import asyncio
from contextlib import contextmanager

from backend.services import moex_service as msvc

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# --- Фикстуры ISS (структура реального API) ----------------------------------
SEC_COLUMNS = ["secid", "shortname", "regnumber", "name", "isin", "is_traded",
               "emitent_id", "emitent_title", "emitent_inn", "emitent_okpo",
               "type", "group", "primary_boardid", "marketprice_boardid"]


def sec_row(secid, shortname, name, group, primary, market_board, is_traded=1):
    return [secid, shortname, None, name, None, is_traded, None, None, None,
            None, "common_share", group, primary, market_board]


def securities_block(rows):
    return {"columns": SEC_COLUMNS, "data": rows}


OFZ_ROW = sec_row("SU26238RMFS4", "ОФЗ 26238", "ОФЗ-ПД 26238", "stock_bonds",
                  "TQOB", "TQOB")
CORP_ROW = sec_row("RU000A10DS74", "Сбер Sb51R", "Сбербанк ПАО 001Р-SBER51",
                   "stock_bonds", "TQCB", "TQCB")
SHARE_ROW = sec_row("SBER", "Сбербанк", "Сбербанк России ПАО ао", "stock_shares",
                    "TQBR", "TQBR")

# marketdata одиночного снапшота доски облигаций (_fetch_bond_price)
MD_COLUMNS = ["SECID", "LAST", "WAPRICE", "LASTCHANGE", "LASTCHANGEPRC",
              "LASTTOPREVPRICE", "CHANGE", "VALTODAY"]


def bond_md(secid, last=98.5, waprice=98.2):
    return {"columns": MD_COLUMNS,
            "data": [[secid, last, waprice, 0.05, 0.02, 0.03, -0.1, 1234567]]}


CANDLE_COLUMNS = ["open", "close", "high", "low", "value", "volume", "begin", "end"]


def candles_block(close=98.6):
    return {"columns": CANDLE_COLUMNS,
            "data": [[98.0, close, 98.7, 97.9, 12300000, 125000,
                      "2026-12-18 00:00:00", "2026-12-18 23:59:59"]]}


# securities-блок снапшота доски (bonds/TQOB securities.json) — колонки в
# ВЕРХНЕМ регистре (в отличие от /iss/securities.json, где они строчные)
SNAP_SEC_COLUMNS = ["SECID", "BOARDID", "SHORTNAME", "NAME", "ISIN",
                    "FACEVALUE", "IS_TRADED"]


def snap_sec_row(secid, shortname, face=1000):
    return [secid, "TQOB", shortname, shortname, None, face, 1]


def snapshot_securities(rows):
    return {"columns": SNAP_SEC_COLUMNS, "data": rows}


@contextmanager
def fake_iss(routes):
    """_get_json без сети: routes — [(подстрока URL, ответ)]. Ответ-функция
    вычисляется на каждый вызов; все посещённые URL записываются в calls."""
    calls = []

    async def fake_get_json(url, headers=None):
        calls.append(url)
        for substr, resp in routes:
            if substr in url:
                return resp() if callable(resp) else resp
        return {"error": f"unrouted: {url}"}

    saved = msvc._get_json
    msvc._get_json = fake_get_json
    try:
        yield calls
    finally:
        msvc._get_json = saved


@contextmanager
def fake_iss_session(routes):
    """aiohttp.ClientSession без сети — для fetch_moex_candles (она ходит
    своей сессией, мимо _get_json). routes — как в fake_iss; целое число
    в ответе трактуется как HTTP-статус пустого тела."""
    calls = []

    class FakeResponse:
        def __init__(self, payload, status=200):
            self.status = status
            self._payload = payload

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        async def json(self):
            return self._payload

    class FakeSession:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        def get(self, url, headers=None):
            calls.append(url)
            payload, status = {"error": f"unrouted: {url}"}, 200
            for substr, resp in routes:
                if substr in url:
                    r = resp() if callable(resp) else resp
                    if isinstance(r, int):
                        status, r = r, {}
                    payload = r
                    break
            return FakeResponse(payload, status)

    saved = msvc.aiohttp.ClientSession
    msvc.aiohttp.ClientSession = FakeSession
    try:
        yield calls
    finally:
        msvc.aiohttp.ClientSession = saved


# Токен фиксированно пуст: все URL — анонимный ISS (доски в верхнем регистре).
_saved_token_fn = msvc.get_moex_token
msvc.get_moex_token = lambda: ""

try:
    # --- 1. Классификация тикера -------------------------------------------------
    msvc._moex_security_cache.clear()
    with fake_iss([
        ("securities.json?q=SU26238RMFS4",
         # ISS отдаёт бумагу с нескольких досок и посторонние совпадения
         # по подстроке запроса — берётся только точный SECID
         lambda: {"securities": securities_block([
             sec_row("SU26238RMFS9", "ОФЗ чужая", "Совпадение по подстроке",
                     "stock_bonds", "TQCB", "TQCB"),
             OFZ_ROW,
         ])}),
    ]) as calls:
        sec = asyncio.run(msvc._resolve_moex_security("SU26238RMFS4"))
        calls_used = list(calls)
    check(sec == {"group": "stock_bonds", "board": "TQOB"},
          f"ОФЗ классифицируется bonds/TQOB, чужие SECID игнорируются: {sec}")
    check(len(calls_used) == 1 and "iss.moex.com/iss/securities.json?q=SU26238RMFS4" in calls_used[0],
          f"Классификация ходит в справочник /iss/securities.json: {calls_used}")
    check(msvc._moex_security_cache.get("SU26238RMFS4") == sec,
          "Положительная классификация сохранена в кэш")

    with fake_iss([
        ("securities.json?q=BADTICKER", {"securities": securities_block([])}),
    ]) as calls:
        sec_none = asyncio.run(msvc._resolve_moex_security("BADTICKER"))
        asyncio.run(msvc._resolve_moex_security("BADTICKER"))
        neg_calls = len(calls)
    check(sec_none is None, f"Неизвестный тикер -> None: {sec_none}")
    check(neg_calls == 1,
          f"Отрицательный результат кэшируется — второй вызов без сети ({neg_calls} запросов)")

    # --- 2. Цена: тёплый кэш -> сразу доска облигаций ----------------------------
    msvc._moex_security_cache.clear()
    msvc._moex_security_cache["SU26238RMFS4"] = {"group": "stock_bonds", "board": "TQOB"}
    with fake_iss([
        ("markets/bonds/boards/TQOB/securities/SU26238RMFS4.json",
         {"securities": snapshot_securities([snap_sec_row("SU26238RMFS4", "ОФЗ 26238")]),
          "marketdata": bond_md("SU26238RMFS4")}),
        ("markets/shares/", {"marketdata": {"columns": MD_COLUMNS, "data": []}}),
    ]) as calls:
        price = asyncio.run(msvc.fetch_moex_price("SU26238RMFS4"))
    check(price.get("price") == 985.0 and price.get("symbol") == "MOEX:SU26238RMFS4",
          f"Цена облигации в рублях: LAST 98.5% x номинал 1000 = 985: {price}")
    check(price.get("changeDay") == 0.03,
          f"Изменение за день (%) из LASTTOPREVPRICE: {price.get('changeDay')}")
    check(price.get("changeValue") == -1.0,
          f"Изменение за день в рублях масштабируется номиналом: {price.get('changeValue')}")
    check(price.get("name") == "ОФЗ 26238",
          f"Короткое имя ISS в поле name: {price.get('name')}")
    check(price.get("ISSUECAPITALIZATION") is None,
          "Капитализация акций у облигации пустая")
    check(any("markets/bonds/boards/TQOB/securities/SU26238RMFS4.json" in u for u in calls),
          f"Цена запрошена на рынке bonds доски TQOB: {calls}")
    check(not any("markets/shares/" in u for u in calls),
          "Тёплый кэш не тратит холостой запрос акций TQBR")

    # Без номинала в снапшоте цена остаётся в % от номинала (безопасный фолбэк)
    msvc._moex_security_cache["RU000A10DS74"] = {"group": "stock_bonds", "board": "TQCB"}
    with fake_iss([
        ("markets/bonds/boards/TQCB/securities/RU000A10DS74.json",
         {"securities": snapshot_securities([snap_sec_row("RU000A10DS74", "Сбер Sb51R", face=None)]),
          "marketdata": bond_md("RU000A10DS74")}),
    ]):
        price_pct = asyncio.run(msvc.fetch_moex_price("RU000A10DS74"))
    check(price_pct.get("price") == 98.5,
          f"Без FACEVALUE цена остаётся в % от номинала: {price_pct.get('price')}")

    # --- 3. Цена: холодный кэш -> акции TQBR -> справочник -> доска ---------------
    msvc._moex_security_cache.clear()
    with fake_iss([
        ("markets/shares/boards/TQBR/securities/RU000A10DS74.json",
         {"securities": snapshot_securities([]),
          "marketdata": {"columns": MD_COLUMNS, "data": []}}),
        ("securities.json?q=RU000A10DS74",
         {"securities": securities_block([CORP_ROW])}),
        ("markets/bonds/boards/TQCB/securities/RU000A10DS74.json",
         {"securities": snapshot_securities([snap_sec_row("RU000A10DS74", "Сбер Sb51R")]),
          "marketdata": bond_md("RU000A10DS74", last=None, waprice=99.1)}),
    ]) as calls:
        price = asyncio.run(msvc.fetch_moex_price("RU000A10DS74"))
    check(price.get("price") == 991.0,
          f"WAPRICE-фолбэк при пустой LAST, в рублях (99.1% x 1000): {price}")
    check(price.get("name") == "Сбер Sb51R",
          f"Имя корпоративной облигации в поле name: {price.get('name')}")
    check(any("markets/shares/" in u for u in calls)
          and any("markets/bonds/boards/TQCB/" in u for u in calls),
          f"Холодный кэш: сначала акции TQBR, затем доска облигаций: {calls}")
    check(msvc._cached_security("RU000A10DS74") == {"group": "stock_bonds", "board": "TQCB"},
          "Классификация закэширована после холодного прохода")

    # --- 4. Батч: акции + облигации ------------------------------------------------
    msvc._moex_security_cache.clear()
    tqbr_snapshot = {"securities": securities_block([SHARE_ROW]),
                     "marketdata": {"columns": MD_COLUMNS,
                                    "data": [["SBER", 315.4, None, 1.2, 0.4, 0.38, 1.1, 9000000000]]}}
    tqob_snapshot = {"securities": snapshot_securities([snap_sec_row("SU26238RMFS4", "ОФЗ 26238")]),
                     "marketdata": {"columns": MD_COLUMNS,
                                    "data": [["SU26238RMFS4", 98.5, 98.2, None, None, 0.03, None, 5000000000]]}}
    with fake_iss([
        ("markets/shares/boards/TQBR/securities.json", tqbr_snapshot),
        ("securities.json?q=SU26238RMFS4", {"securities": securities_block([OFZ_ROW])}),
        ("markets/bonds/boards/TQOB/securities.json", tqob_snapshot),
    ]) as calls:
        batch = asyncio.run(
            msvc.fetch_moex_prices_batch(["SBER", "SU26238RMFS4", "BADTICKER"]))
    check(batch["SBER"].get("price") == 315.4, f"Акция из снапшота TQBR: {batch['SBER']}")
    check(batch["SBER"].get("name") is None,
          f"У акции поле name пустое (контракт: имя только у облигаций): {batch['SBER'].get('name')}")
    check(batch["SU26238RMFS4"].get("price") == 985.0
          and batch["SU26238RMFS4"].get("name") == "ОФЗ 26238",
          f"Облигация из снапшота доски TQOB — цена в рублях и имя: {batch['SU26238RMFS4']}")
    check("error" in batch["BADTICKER"], "Неизвестный тикер остаётся с ошибкой")
    check(any("markets/bonds/boards/TQOB/securities.json" in u for u in calls),
          "Доска облигаций забрана одним снапшотом (не одиночными запросами)")

    # --- 5. Свечи облигации ---------------------------------------------------------
    msvc._moex_security_cache.clear()
    msvc._moex_security_cache["SU26238RMFS4"] = {"group": "stock_bonds", "board": "TQOB"}
    with fake_iss_session([
        ("markets/bonds/boards/TQOB/securities/SU26238RMFS4/candles.json",
         {"candles": candles_block()}),
    ]) as calls:
        candles = asyncio.run(msvc.fetch_moex_candles("SU26238RMFS4", interval=24))
    check(any("markets/bonds/boards/TQOB/securities/SU26238RMFS4/candles.json" in u for u in calls),
          f"Свечи запрошены на рынке bonds: {calls}")
    check(candles.get("source") == "iss",
          f"Без токена источник анонимный ISS: {candles.get('source')}")
    check(bool(candles.get("candles")) and candles["candles"][0]["close"] == 98.6,
          f"Свечи облигации разобраны: {candles.get('candles', [])[:1]}")

    # холодный кэш: пустые свечи акций -> справочник -> доска облигаций
    msvc._moex_security_cache.clear()
    with fake_iss([
        ("securities.json?q=SU26238RMFS4", {"securities": securities_block([OFZ_ROW])}),
    ]):
        with fake_iss_session([
            ("markets/shares/boards/TQBR/securities/SU26238RMFS4/candles.json",
             {"candles": {"columns": CANDLE_COLUMNS, "data": []}}),
            ("markets/bonds/boards/TQOB/securities/SU26238RMFS4/candles.json",
             {"candles": candles_block()}),
        ]):
            candles = asyncio.run(msvc.fetch_moex_candles("SU26238RMFS4", interval=24))
    check(bool(candles.get("candles")) and candles["candles"][0]["close"] == 98.6,
          "Холодный кэш: пустые свечи акций -> resolve -> доска облигаций")

    # --- 6. Имя бумаги для шапки графика --------------------------------------------
    msvc._moex_security_cache.clear()
    msvc._moex_name_cache.clear()
    msvc._moex_security_cache["SU26238RMFS4"] = {"group": "stock_bonds", "board": "TQOB"}
    with fake_iss([
        ("markets/bonds/boards/TQOB/securities/SU26238RMFS4.json",
         {"securities": snapshot_securities([snap_sec_row("SU26238RMFS4", "ОФЗ 26238")]),
          "marketdata": bond_md("SU26238RMFS4")}),
    ]):
        name = asyncio.run(msvc.fetch_moex_name("SU26238RMFS4"))
    check(name == "ОФЗ 26238", f"SHORTNAME облигации для шапки графика: {name}")

    # холодный кэш имени: в акциях TQBR бумаги нет -> справочник -> доска облигаций
    msvc._moex_name_cache.clear()
    with fake_iss([
        ("markets/shares/boards/TQBR/securities/RU000A10DS74.json",
         {"securities": snapshot_securities([]),
          "marketdata": {"columns": MD_COLUMNS, "data": []}}),
        ("securities.json?q=RU000A10DS74", {"securities": securities_block([CORP_ROW])}),
        ("markets/bonds/boards/TQCB/securities/RU000A10DS74.json",
         {"securities": snapshot_securities([snap_sec_row("RU000A10DS74", "Сбер Sb51R")])}),
    ]):
        name2 = asyncio.run(msvc.fetch_moex_name("RU000A10DS74"))
    check(name2 == "Сбер Sb51R", f"Холодный кэш: имя с доски облигаций: {name2}")
finally:
    msvc.get_moex_token = _saved_token_fn
    msvc._moex_security_cache.clear()
    msvc._moex_name_cache.clear()

print("\nALL TESTS PASSED" if not failures else f"\n{failures} TEST(S) FAILED")
raise SystemExit(1 if failures else 0)
