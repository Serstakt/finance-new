"""Проверка раздела «Облигации» (services/bonds_service.py).

Покрывает (БЕЗ сети — ответы ISS подменяются фиксатурами через _get_json):
  * снапшот доски (_parse_board): сшивка securities+marketdata по SECID,
    нормализация в camelCase (цена % номинала, купон/ставка, НКД, номинал,
    faceUnit, дюрация, оборот, число сделок, изменение за день, доходность
    к оферте, уровень листинга) и свёртка BONDTYPE в ключ фильтра «Купон»;
  * сводный рынок (fetch_bonds): дедуп по SECID (дубль остаётся на доске
    с бо́льшим оборотом за день), тип только по доске (валюта — отдельное
    поле faceUnit), сортировка по обороту, сбой одной доски ->
    failedBoards, сбой всех -> {'error'};
  * кэши: доски 5 минут и карточки 1 час; force=True пробивает кэш;
  * карточка (fetch_bond_detail): купоны со ставками по возрастанию даты,
    амортизация, оферты (свой набор колонок), ошибка ISS -> пустые блоки;
  * валидация SECID: мусор в пути URL отсекается до сетевого запроса.

Запуск из корня проекта: python -m backend.tests_bonds_section
"""
import asyncio

from backend.services import bonds_service as bsvc

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# --- Фикстуры ISS (структура реального API) ----------------------------------
# securities-блок снапшота доски: колонки в ВЕРХНЕМ регистре (как в API).
SNAP_SEC_COLUMNS = ["SECID", "BOARDID", "SHORTNAME", "SECNAME", "ISIN",
                    "PREVPRICE", "COUPONPERCENT", "COUPONVALUE", "COUPONPERIOD",
                    "NEXTCOUPON", "MATDATE", "OFFERDATE", "ACCRUEDINT",
                    "FACEVALUE", "FACEUNIT", "BONDTYPE", "LISTLEVEL"]
SNAP_MD_COLUMNS = ["SECID", "YIELD", "DURATION", "VALTODAY", "NUMTRADES",
                   "LASTCHANGEPRCNT", "YIELDTOOFFER"]

FIX_BONDTYPE = "Облигация с фиксированным (известным) купоном"
FLOAT_BONDTYPE = "Облигация с плавающим купоном"


def snap_sec_row(secid, shortname, board, prev=99.5, coupon_pct=7.0,
                 coupon_val=62.45, period=182, next_coupon="2026-06-10",
                 mat="2033-06-01", offer=None, accrued=613.05, face=1000,
                 unit="RUB", name=None, isin=None, bond_type=FIX_BONDTYPE,
                 list_level=1):
    return [secid, board, shortname, name or shortname, isin, prev, coupon_pct,
            coupon_val, period, next_coupon, mat, offer, accrued, face, unit,
            bond_type, list_level]


def snap_md_row(secid, ytm=8.05, duration=2530, valtoday=12345678,
                num_trades=120, change_pct=0.5, yto=None):
    return [secid, ytm, duration, valtoday, num_trades, change_pct, yto]


def board_snapshot(sec_rows, md_rows):
    return {"securities": {"columns": SNAP_SEC_COLUMNS, "data": sec_rows},
            "marketdata": {"columns": SNAP_MD_COLUMNS, "data": md_rows}}


# Блоки bondization: купоны/амортизация — строчные колонки, у оферт свой набор.
COUPON_COLUMNS = ["coupondate", "value", "valueprc", "facevalue", "faceunit"]
AMORT_COLUMNS = ["amortdate", "valueprc", "value", "facevalue", "faceunit"]
OFFER_COLUMNS = ["offerdate", "price", "offertype"]


def bondization(coupons, amortizations=(), offers=()):
    return {"coupons": {"columns": COUPON_COLUMNS, "data": list(coupons)},
            "amortizations": {"columns": AMORT_COLUMNS, "data": list(amortizations)},
            "offers": {"columns": OFFER_COLUMNS, "data": list(offers)}}


# --- Заглушка сети ------------------------------------------------------------
def fake_iss(routes):
    """Подмена bonds_service._get_json без сети: routes — [(подстрока URL,
    ответ)]. Ответ-функция вычисляется на каждый вызов; посещённые URL
    пишутся в calls (список возвращается)."""
    calls = []

    async def fake_get_json(url, headers=None, timeout=30.0):
        calls.append(url)
        for substr, resp in routes:
            if substr in url:
                return resp() if callable(resp) else resp
        return {"error": f"unrouted: {url}"}

    return calls, fake_get_json


# Токен фиксированно пуст: все URL — анонимный iss.moex.com (в тестах
# apim-ветка не проверяется — механика отката та же, что в futoi_service).
_saved_token_fn = bsvc.get_moex_token
bsvc.get_moex_token = lambda: ""

try:
    # --- 1. Разбор снапшота доски ------------------------------------------------
    snapshot = board_snapshot(
        [snap_sec_row("SU26238RMFS4", "ОФЗ 26238", "TQOB", prev=92.1,
                      coupon_pct=7.7, coupon_val=38.37, accrued=120.5,
                      mat="2041-05-15", name="ОФЗ-ПД 26238", isin="RU000A0JX0LE")],
        [snap_md_row("SU26238RMFS4", ytm=14.2, duration=5430, valtoday=987654321,
                     num_trades=345, change_pct=-0.8)],
    )
    bonds = bsvc._parse_board(snapshot, "TQOB")
    check(len(bonds) == 1, "снапшот: одна строка -> одна облигация")
    b = bonds[0]
    check(b["secid"] == "SU26238RMFS4" and b["board"] == "TQOB", "снапшот: secid и доска")
    check(b["type"] == "gov" and b["typeLabel"] == "Гос (ОФЗ)", "снапшот: тип ОФЗ")
    check(b["shortname"] == "ОФЗ 26238" and b["name"] == "ОФЗ-ПД 26238", "снапшот: имена")
    check(b["isin"] == "RU000A0JX0LE", "снапшот: ISIN")
    check(b["price"] == 92.1, "снапшот: цена % номинала (PREVPRICE)")
    check(b["ytm"] == 14.2 and b["duration"] == 5430.0, "снапшот: доходность и дюрация из marketdata")
    check(b["couponType"] == "fix", "снапшот: фикс. купон -> ключ 'fix'")
    check(b["numTrades"] == 345 and b["changePct"] == -0.8, "снапшот: сделки и изменение за день")
    check(b["yieldToOffer"] is None and b["listLevel"] == 1, "снапшот: YTC None, уровень листинга")
    check(b["couponPercent"] == 7.7 and b["couponValue"] == 38.37, "снапшот: купон — ставка и сумма")
    check(b["couponPeriod"] == 182 and b["nextCoupon"] == "2026-06-10", "снапшот: период и след. купон")
    check(b["maturityDate"] == "2041-05-15", "снапшот: дата погашения")
    check(b["accruedInt"] == 120.5 and b["faceValue"] == 1000.0, "снапшот: НКД и номинал")
    check(b["faceUnit"] == "RUB", "снапшот: валюта номинала (FACEUNIT)")
    check(b["volumeToday"] == 987654321.0, "снапшот: оборот за день")

    # Свёртка BONDTYPE в ключи фильтра «Купон»
    buckets = bsvc._parse_board(board_snapshot(
        [snap_sec_row("X1", "Флоатер", "TQCB", bond_type=FLOAT_BONDTYPE),
         snap_sec_row("X2", "Структурная", "TQCB", bond_type="Структурная облигация"),
         snap_sec_row("X3", "Дисконт", "TQCB", bond_type="Дисконтная облигация"),
         snap_sec_row("X4", "Линкер", "TQCB", bond_type="Линкер/облигация с индексируемым номиналом"),
         snap_sec_row("X5", "Евро", "TQCB", bond_type="Валютная облигация"),
         snap_sec_row("X6", "Без типа", "TQCB", bond_type=None)],
        []), "TQCB")
    got = {row["secid"]: row["couponType"] for row in buckets}
    check(got["X1"] == "float", "купон: плавающий -> 'float'")
    check(got["X2"] == "struct" and got["X3"] == "discount", "купон: структурная/дисконтная")
    check(got["X4"] == "linker", "купон: линкер")
    check(got["X5"] == "other" and got["X6"] == "other",
          "купон: евробонд и без типа -> 'other' (валюта — отдельный фильтр)")
    # Строка без marketdata: рыночные поля None, выпуск не теряется.
    only_sec = bsvc._parse_board(
        board_snapshot([snap_sec_row("RU000AXXX", "Без сделок", "TQOB")], []), "TQOB")
    check(only_sec[0]["ytm"] is None and only_sec[0]["volumeToday"] is None,
          "снапшот: бумага без сделок — рыночные поля None")

    # --- 1б. Локальный справочник рейтингов ----------------------------------------
    # Подменяем загрузку файла: SECID и ISIN ключи, нормализация шкалы,
    # бумаги вне справочника — без рейтинга.
    saved_load_ratings = bsvc._load_ratings
    bsvc._load_ratings = lambda: {
        "RU000A10DS74": {"rating": "AAA", "agency": "АКРА"},
        "RU000A1038V6": {"rating": "AA-", "agency": "Эксперт РА"},  # ISIN ОФЗ 26238
        "RU000TESTLOW": {"rating": "b", "agency": "НКР"},           # нижний регистр
        # Имя эмитента: покрывает все выпуски по префиксу имени; более
        # длинный префикс («Сбербанк-п») приоритетнее короткого
        "Сбербанк": {"rating": "AAA", "agency": "АКРА"},
        "Сбербанк-п": {"rating": "AA", "agency": "АКРА"},
    }
    try:
        rated = [
            {"secid": "RU000A10DS74", "isin": None},
            {"secid": "SU26238RMFS4", "isin": "RU000A1038V6"},  # ключ по ISIN
            {"secid": "RU000TESTLOW", "isin": None},
            {"secid": "RU000NOBODY", "isin": None},
            {"secid": "RU000A10XXX1", "isin": None,
             "name": "Сбербанк ПАО 001Р-SBER51", "shortname": "Сбер Sb51R"},
            {"secid": "RU000A10XXX2", "isin": None,
             "name": "Сбербанк-п АО 001Р-SBER02P", "shortname": "СберПр Sb02P"},
        ]
        bsvc._attach_ratings(rated)
        by_sec = {b["secid"]: b for b in rated}
        check(by_sec["RU000A10DS74"]["rating"] == "AAA"
              and by_sec["RU000A10DS74"]["ratingScore"] == 21
              and by_sec["RU000A10DS74"]["ratingAgency"] == "АКРА",
              "рейтинг: SECID-ключ, AAA -> score 21")
        check(by_sec["SU26238RMFS4"]["rating"] == "AA-"
              and by_sec["SU26238RMFS4"]["ratingScore"] == 18,
              "рейтинг: ISIN-ключ, AA- -> score 18")
        check(by_sec["RU000TESTLOW"]["rating"] == "b"
              and by_sec["RU000TESTLOW"]["ratingScore"] == 7,
              "рейтинг: нижний регистр нормализуется ('b' -> 7)")
        check(by_sec["RU000NOBODY"]["rating"] is None
              and by_sec["RU000NOBODY"]["ratingScore"] is None,
              "рейтинг: бумаги вне справочника — None")
        check(by_sec["RU000A10XXX1"]["rating"] == "AAA"
              and by_sec["RU000A10XXX1"]["ratingScore"] == 21,
              "рейтинг: имя эмитента матчится префиксом имени бумаги")
        check(by_sec["RU000A10XXX2"]["rating"] == "AA",
              "рейтинг: более длинный префикс («Сбербанк-п») приоритетнее")

        # Автокэш CCI: приоритет ручного справочника, нормализация меток
        saved_auto = bsvc._load_auto_ratings
        bsvc._load_auto_ratings = lambda: {
            "RU000A10DS74": {"rating": "BB", "agency": "НКР"},   # ручной старше — но manual приоритетнее
            "RU000NEWBOND": {"rating": "A-", "agency": "НКР"},
            "RU000UNRATED": {},                                   # проверено — рейтинга нет
        }
        try:
            mixed = [
                {"secid": "RU000A10DS74", "isin": "RU000A10DS74"},
                {"secid": "RU000NEWBOND", "isin": "RU000NEWBOND"},
                {"secid": "RU000UNRATED", "isin": "RU000UNRATED"},
            ]
            bsvc._attach_ratings(mixed)
            got = {b["secid"]: b for b in mixed}
            check(got["RU000A10DS74"]["rating"] == "AAA"
                  and got["RU000A10DS74"]["ratingScore"] == 21,
                  "рейтинг: ручной справочник приоритетнее автокэша CCI")
            check(got["RU000NEWBOND"]["rating"] == "A-"
                  and got["RU000NEWBOND"]["ratingScore"] == 15,
                  "рейтинг: автокэш CCI используется при отсутствии ручного")
            check(got["RU000UNRATED"]["rating"] is None
                  and got["RU000UNRATED"]["ratingScore"] is None,
                  "рейтинг: пустая запись автокэша — «без рейтинга»")
        finally:
            bsvc._load_auto_ratings = saved_auto

        # Выбор лучшего рейтинга из ответа CCI (разные агентства и шкалы)
        best = bsvc._pick_best_cci([
            {"agency_name_short_ru": "АКРА", "rating_level_name_short_ru": "AA+(RU)",
             "rating_date": "2026-05-19 00:00:00"},
            {"agency_name_short_ru": "НКР", "rating_level_name_short_ru": "aaa.ru",
             "rating_date": "2026-10-12 00:00:00"},
            {"agency_name_short_ru": "Эксперт РА", "rating_level_name_short_ru": "-",
             "rating_date": "2026-01-01 00:00:00"},
        ])
        check(best is not None and best["rating"] == "AAA" and best["agency"] == "НКР"
              and best["updated"] == "2026-10-12",
              "рейтинг CCI: нормализация 'aaa.ru'/'AA+(RU)', лучший по score+дате")
        check(bsvc._pick_best_cci([]) is None
              and (bsvc._pick_best_cci([]) or {}) == {},
              "рейтинг CCI: пустой список -> None ({} после or {} в _fetch)")
    finally:
        bsvc._load_ratings = saved_load_ratings

    # --- 2. Сводный рынок: дедуп, тип по доске, сортировка, частичный сбой --------
    bsvc.clear_cache()
    calls, fake_get = fake_iss([
        # TQOB: рублёвая ОФЗ + юаневая ОФЗ (валюта номинала — отдельный фильтр)
        ("boards/TQOB/securities", lambda: board_snapshot(
            [snap_sec_row("SU26238RMFS4", "ОФЗ 26238", "TQOB", prev=92.1),
             snap_sec_row("RU000A10DQA8", "ОФЗ 33 CNY", "TQOB", prev=94.25,
                          unit="CNY")],
            [snap_md_row("SU26238RMFS4", valtoday=5000000),
             snap_md_row("RU000A10DQA8", valtoday=40000000)])),
        # TQCB: корпоративные с бо́льшим оборотом
        ("boards/TQCB/securities", lambda: board_snapshot(
            [snap_sec_row("RU000A10DS74", "Сбер Sb51R", "TQCB", prev=99.8)],
            [snap_md_row("RU000A10DS74", valtoday=800000000)])),
        # TQOD: дубль Сбер Sb51R с МЕНЬШИМ оборотом -> остаётся строка TQCB
        ("boards/TQOD/securities", lambda: board_snapshot(
            [snap_sec_row("RU000A10DS74", "Сбер Sb51R", "TQOD", prev=99.8)],
            [snap_md_row("RU000A10DS74", ytm=1.0, valtoday=1000)])),
        # TQOE/TQOY/TQRD не маршрутизированы -> {"error": "unrouted"} (сбой доски)
    ])
    saved_get_json = bsvc._get_json
    bsvc._get_json = fake_get
    try:
        result = asyncio.run(bsvc.fetch_bonds())
    finally:
        bsvc._get_json = saved_get_json

    check("error" not in result, "рынок: без общей ошибки при частичном сбое")
    by_sec = {bond["secid"]: bond for bond in result["bonds"]}
    check(len(result["bonds"]) == 3, "рынок: дедуп по SECID (3 уникальные бумаги)")
    check(by_sec["RU000A10DS74"]["board"] == "TQCB"
          and by_sec["RU000A10DS74"]["ytm"] != 1.0,
          "рынок: дубль остаётся на доске с бо́льшим оборотом (TQCB)")
    check(by_sec["RU000A10DQA8"]["type"] == "gov"
          and by_sec["RU000A10DQA8"]["faceUnit"] == "CNY",
          "рынок: юаневая ОФЗ — тип по доске (gov), валюта в faceUnit")

    # --- 3. Кэш досок: повторный вызов без сети, force пробивает ------------------
    # Все 6 досок маршрутизированы: упавшие доски не кэшируются (каждый
    # тёплый вызов честно их ретраит), поэтому для «нуля запросов на тёплом
    # вызове» должны отвечать все.
    def _tiny_board(board):
        return lambda: board_snapshot(
            [snap_sec_row("SU26238RMFS4", "ОФЗ 26238", board)],
            [snap_md_row("SU26238RMFS4")])
    calls, fake_get = fake_iss(
        [(f"boards/{board}/securities", _tiny_board(board))
         for board in ("TQOB", "TQCB", "TQOD", "TQOE", "TQOY", "TQRD")])
    saved_get_json = bsvc._get_json
    bsvc._get_json = fake_get
    try:
        asyncio.run(bsvc.fetch_bonds(force=True))  # перезаписать кэш после п.2
        after_first = len(calls)
        warm = asyncio.run(bsvc.fetch_bonds())
        after_warm = len(calls)
        asyncio.run(bsvc.fetch_bonds(force=True))
        after_force = len(calls)
    finally:
        bsvc._get_json = saved_get_json
    check(after_warm == after_first, "кэш досок: тёплый вызов не ходит в сеть")
    check(after_force > after_warm, "кэш досок: force=True перезапрашивает доски")
    check(len(warm["bonds"]) == 1, "кэш досок: тёплый ответ со связными данными")

    # --- 4. Полный сбой: все доски недоступны -------------------------------------
    calls, fake_get = fake_iss([])  # ничего не маршрутизировано
    saved_get_json = bsvc._get_json
    bsvc._get_json = fake_get
    try:
        bsvc.clear_cache()
        failed = asyncio.run(bsvc.fetch_bonds())
    finally:
        bsvc._get_json = saved_get_json
    check("error" in failed and "TQOB" in failed["error"],
          "рынок: все доски упали -> {'error'} с перечнем досок")

    # --- 5. Карточка: купоны, амортизация, оферты ---------------------------------
    bsvc.clear_cache()
    calls, fake_get = fake_iss([
        ("bondization", lambda: bondization(
            coupons=[
                ["2027-06-09", 349.04, 7.0, 10000, "CNY"],
                ["2026-06-10", 352.88, 7.0, 10000, "CNY"],  # до запроса не отсортированы
            ],
            amortizations=[["2033-06-01", 100.0, 10000, 10000, "CNY"]],
            offers=[["2027-03-03", 100.0, "put"]],
        )),
    ])
    saved_get_json = bsvc._get_json
    bsvc._get_json = fake_get
    try:
        detail = asyncio.run(bsvc.fetch_bond_detail("ru000a10dqa8"))
    finally:
        bsvc._get_json = saved_get_json
    check(detail["secid"] == "RU000A10DQA8", "карточка: SECID нормализован к верхнему регистру")
    check([c["date"] for c in detail["coupons"]] == ["2026-06-10", "2027-06-09"],
          "карточка: купоны по возрастанию даты")
    check(detail["coupons"][0]["value"] == 352.88
          and detail["coupons"][0]["valuePrc"] == 7.0, "карточка: сумма и ставка купона")
    check(detail["coupons"][0]["faceUnit"] == "CNY", "карточка: валюта купона")
    check(detail["amortizations"][0]["date"] == "2033-06-01"
          and detail["amortizations"][0]["valuePrc"] == 100.0, "карточка: амортизация")
    check(detail["offers"][0]["date"] == "2027-03-03"
          and detail["offers"][0]["price"] == 100.0
          and detail["offers"][0]["type"] == "put", "карточка: оферта (свои колонки)")

    # --- 6. Кэш карточки + ошибка ISS -> пустые блоки ------------------------------
    calls, fake_get = fake_iss([
        ("bondization", lambda: {"error": "Not found (Status 404)"}),
    ])
    saved_get_json = bsvc._get_json
    bsvc._get_json = fake_get
    try:
        warm_detail = asyncio.run(bsvc.fetch_bond_detail("RU000A10DQA8"))
        check(warm_detail["coupons"][0]["date"] == "2026-06-10"
              and len(calls) == 0, "кэш карточки: тёплый вызов не ходит в сеть")
        bsvc.clear_cache()
        cold = asyncio.run(bsvc.fetch_bond_detail("RU000A10DQA8", force=True))
        check(len(calls) == 1, "кэш карточки: force=True ходит в сеть")
    finally:
        bsvc._get_json = saved_get_json
    check(cold.get("error") and cold["coupons"] == [] and cold["amortizations"] == []
          and cold["offers"] == [], "карточка: ошибка ISS -> {'error'} + пустые блоки")

    # --- 6.1. Постраничная выборка bondization ------------------------------
    # ISS без limit отдаёт по 20 строк блока — график длинных бумаг обрезался
    # по 20-й выплате (Сибур Х1Р06 — 85 месячных купонов). Сервис просит
    # страницы по 100 и листает, пока блок заполняет страницу целиком.
    many_coupons = [[f"{2000 + i // 12}-{i % 12 + 1:02d}-15", 30.0, 7.0, 1000, "RUB"]
                    for i in range(250)]
    paged_calls = []

    async def paged_get_json(url, headers=None, timeout=30.0):
        paged_calls.append(url)
        qs = url.split("?", 1)[1]
        params = dict(p.split("=", 1) for p in qs.split("&") if "=" in p)
        start, limit = int(params.get("start", 0)), int(params["limit"])
        def page(cols, rows):
            return {"columns": cols, "data": rows[start:start + limit]}
        return {
            "coupons": page(COUPON_COLUMNS, many_coupons),
            "amortizations": page(AMORT_COLUMNS, [["2033-06-01", 100.0, 1000, 1000, "RUB"]]),
            "offers": page(OFFER_COLUMNS, [["2027-03-03", 100.0, "put"]]),
        }

    saved_get_json = bsvc._get_json
    bsvc._get_json = paged_get_json
    try:
        bsvc.clear_cache()
        full = asyncio.run(bsvc.fetch_bond_detail("RU000A10B4X6"))
    finally:
        bsvc._get_json = saved_get_json
    check(len(full["coupons"]) == 250, "пагинация: все 250 купонов (а не первые 20)")
    check([c["date"] for c in full["coupons"]] == [c[0] for c in many_coupons],
          "пагинация: купоны по возрастанию даты, без пропусков между страницами")
    check(len(full["amortizations"]) == 1 and len(full["offers"]) == 1,
          "пагинация: короткие блоки (амортизация, оферта) не задваиваются")
    check(len(paged_calls) == 3
          and all("limit=100" in u for u in paged_calls)
          and [u.split("start=")[1] for u in paged_calls if "start=" in u] == ["100", "200"],
          "пагинация: 3 запроса (start=0,100,200), limit=100 в каждом; "
          "неполная страница — стоп")

    # --- 7. Валидация SECID: мусор отсекается до сети ------------------------------
    calls, fake_get = fake_iss([])
    saved_get_json = bsvc._get_json
    bsvc._get_json = fake_get
    try:
        rejected = False
        try:
            asyncio.run(bsvc.fetch_bond_detail("../etc/passwd"))
        except ValueError:
            rejected = True
        check(rejected, "валидация: путь с разделителями -> ValueError (400 на эндпоинте)")
        check(len(calls) == 0, "валидация: сетевой запрос не выполнялся")
    finally:
        bsvc._get_json = saved_get_json
finally:
    bsvc.get_moex_token = _saved_token_fn
    bsvc.clear_cache()

print()
if failures:
    print(f"ИТОГ: {failures} провал(ов)")
    raise SystemExit(1)
print("ИТОГ: все проверки пройдены")
