import asyncio
import sqlite3
from datetime import datetime

from sqlalchemy import Column, String, Float, Integer, DateTime, func
from backend.database.database import Base, DB_PATH, get_session, safe_create_all
from backend.services import moex_service, crypto_service, us_service
from backend.services.report_metrics_service import sector_for_symbol


# Портфель, в который попадают позиции/сделки без явного portfolio_id
# (все старые клиенты и данные после миграции). Название меняется
# фронтендом как у любого другого портфеля.
DEFAULT_PORTFOLIO_ID = "default"
DEFAULT_PORTFOLIO_NAME = "Портфель РФ"


class Portfolio(Base):
    """Именованный портфель (например «Портфель РФ», «Крипта»).

    Аналог Watchlist: строковый id генерирует фронтенд (pf_<timestamp>),
    название и порядок в селекторе хранятся в БД. Позиции и журнал сделок
    ссылаются на портфель строкой portfolio_id — FK в SQLite всё равно
    не enforced, каскад удаления делает delete_portfolio вручную.
    """
    __tablename__ = 'portfolios'
    id = Column(String, primary_key=True)
    name = Column(String, nullable=False)
    position = Column(Integer, nullable=True)   # порядок в селекторе (как watchlists.position)
    created_at = Column(DateTime, default=datetime.utcnow)


class Position(Base):
    __tablename__ = 'positions'
    # Составной PK (portfolio_id, symbol): один тикер может жить в нескольких
    # портфелях. Все запросы позиций идут через фильтр по portfolio_id.
    portfolio_id = Column(String, primary_key=True, default=DEFAULT_PORTFOLIO_ID)
    symbol = Column(String, primary_key=True)
    quantity = Column(Float, nullable=False)
    avg_price = Column(Float, nullable=False)
    sector = Column(String, nullable=True, default="Не указан")


class PortfolioTransaction(Base):
    """Сделка по позиции (покупка/продажа) — журнал для истории и меток на графике.

    Журнал только пополняется: каждая запись — свершившийся факт. Источник
    истины по количеству/средней цене — позиции (positions); сделка
    синхронно обновляет её в той же транзакции: покупка доливает по
    средневзвешенной (позиция создаётся при отсутствии), продажа уменьшает
    количество (обнуление удаляет позицию). По этому журналу фронтенд
    строит историю сделок в разделе «Портфель» и метки покупок/продаж на
    графике watchlist (frontend/js/watchlist_chart.js), поэтому связь с
    графиком — по строке символа, как у price_alerts.

    traded_at — момент сделки от пользователя (дата из формы, время —
    начало дня): наивный datetime без часового пояса, как begin у свечей;
    фронтенд парсит его так же, как begin, поэтому метка попадает на
    свечу того же календарного дня.
    """
    __tablename__ = 'portfolio_transactions'

    id = Column(Integer, primary_key=True, autoincrement=True)
    symbol = Column(String, nullable=False, index=True)
    side = Column(String, nullable=False)  # buy | sell
    quantity = Column(Float, nullable=False)
    price = Column(Float, nullable=False)
    # Комментарий пользователя к сделке («доливка», «стоп») — необязательный,
    # на расчёты не влияет; показывается в колонке «Комментарий» таблицы
    # операций. Аналог note у PortfolioIncome.
    note = Column(String, nullable=True)
    traded_at = Column(DateTime, nullable=False, default=datetime.utcnow, index=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    # Портфель сделки (см. Portfolio). None-фильтр в list_transactions
    # оставлен для меток на графике watchlist — они собираются по ВСЕМ
    # портфелям, чтобы сделка была видна на графике тикера независимо
    # от того, в каком портфеле она записана.
    portfolio_id = Column(String, nullable=False, default=DEFAULT_PORTFOLIO_ID)


class PortfolioIncome(Base):
    """Полученная выплата по бумаге — дивиденд или купон.

    Исторический факт, как и журнал сделок: только пополняется и удаляется
    вручную (крестик в списках), при продаже/удалении позиции не трогается —
    бумага может платить после полного выхода или выплачивать в портфеле,
    где позиции уже нет. amount — ВСЯ сумма выплаты за то количество, которым
    владел пользователь на дату записи (не «на одну бумагу»): сумма вводится
    из брокерского отчёта, пересчёт на штуки ненадёжен (частичные покупки,
    реинвесты). Символ нормализуется как у сделок (_strip_moex_prefix) —
    суммы по тикеру собираются точным совпадением, консистентно с журналом
    сделок, который переписывает написания под канонический символ.

    kind не участвует в пересчёте позиций и метках на графике: это денежное
    событие, а не позиционное. Итоги идут в «реальный итог» портфеля
    (get_portfolio_with_pnl) и в ленту «История операций» раздела.
    """
    __tablename__ = 'portfolio_income'

    id = Column(Integer, primary_key=True, autoincrement=True)
    portfolio_id = Column(String, nullable=False, default=DEFAULT_PORTFOLIO_ID,
                          index=True)
    symbol = Column(String, nullable=False, index=True)
    kind = Column(String, nullable=False)  # dividend | coupon
    amount = Column(Float, nullable=False)
    paid_at = Column(DateTime, nullable=False, default=datetime.utcnow, index=True)
    note = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)


VALID_INCOME_KINDS = {"dividend", "coupon"}


safe_create_all()


def _migrate_multi_portfolio() -> None:
    """Миграция одной глобальной БД на несколько именованных портфелей.

    create_all не изменяет существующие таблицы, а составной PK
    (portfolio_id, symbol) в SQLite нельзя добавить через ALTER TABLE —
    только пересборкой (rename → create → copy → drop). Идемпотентно,
    вызывается при импорте модуля; паттерн — migrate_columns()
    из watchlist_service.py.

    - positions: пересборка с колонкой portfolio_id; все старые строки
      получают 'default' («Портфель РФ»);
    - portfolio_transactions: ADD COLUMN с DEFAULT 'default' для portfolio_id
      (SQLite разрешает ADD COLUMN NOT NULL только с константным default —
      это наш случай) и ADD COLUMN note (комментарий к сделке, NULL у
      старых записей — «без комментария»);
    - индекс по journal-колонке создаётся отдельно: ALTER TABLE не
      переносит индексы из метаданных SQLAlchemy.
    """
    try:
        con = sqlite3.connect(str(DB_PATH))
        try:
            cols = {row[1] for row in con.execute("PRAGMA table_info(positions)")}
            if cols and "portfolio_id" not in cols:
                con.execute("ALTER TABLE positions RENAME TO positions_legacy_pf")
                con.execute("""
                    CREATE TABLE positions (
                        portfolio_id VARCHAR NOT NULL DEFAULT 'default',
                        symbol VARCHAR NOT NULL,
                        quantity FLOAT NOT NULL,
                        avg_price FLOAT NOT NULL,
                        sector VARCHAR,
                        PRIMARY KEY (portfolio_id, symbol)
                    )
                """)
                con.execute(
                    "INSERT INTO positions (portfolio_id, symbol, quantity, avg_price, sector) "
                    "SELECT 'default', symbol, quantity, avg_price, sector FROM positions_legacy_pf"
                )
                con.execute("DROP TABLE positions_legacy_pf")
            tx_cols = {row[1] for row in con.execute("PRAGMA table_info(portfolio_transactions)")}
            if tx_cols and "portfolio_id" not in tx_cols:
                con.execute(
                    "ALTER TABLE portfolio_transactions "
                    "ADD COLUMN portfolio_id VARCHAR NOT NULL DEFAULT 'default'"
                )
            if tx_cols and "note" not in tx_cols:
                con.execute("ALTER TABLE portfolio_transactions ADD COLUMN note VARCHAR")
            con.execute(
                "CREATE INDEX IF NOT EXISTS ix_portfolio_transactions_portfolio_id "
                "ON portfolio_transactions (portfolio_id)"
            )
            con.commit()
        finally:
            con.close()
    except sqlite3.Error:
        # Таблиц ещё нет (создастся create_all со всеми колонками) или база
        # недоступна (в т.ч. пересоздана после corruption-recovery — там
        # create_all уже поднял свежую схему) — не роняем приложение.
        pass


_migrate_multi_portfolio()


def ensure_default_portfolio() -> None:
    """Гарантирует строку портфеля 'default' (миграция старых данных).

    Название «Портфель РФ» ставится только при СОЗДАНИИ строки: если
    пользователь его переименовал — переименование не перезатирается
    при следующих стартах.
    """
    with get_session() as db:
        if db.get(Portfolio, DEFAULT_PORTFOLIO_ID) is None:
            db.add(Portfolio(id=DEFAULT_PORTFOLIO_ID, name=DEFAULT_PORTFOLIO_NAME))
            db.commit()


ensure_default_portfolio()


VALID_SIDES = {"buy", "sell"}


# === СЕКТОРЫ ПОЗИЦИЙ: АВТОЗАПОЛНЕНИЕ ИЗ СПРАВОЧНИКА ОТЧЁТНОСТИ ===
# Режим «По секторам» на круговой диаграмме бесполезен, пока у позиций
# стоит «Не указан» (сектор вводится вручную, и почти никто его не вводит).
# Раздел «Отчетность» уже классифицирует тикеры по подтипам бизнеса
# (report_metrics_service.sector_for_symbol: банки, биржи, нефтегаз, ИТ,
# сырьё и т.д.) — переиспользуем этот справочник, отображая отчётные подтипы
# на названия секторов из выпадающего списка портфеля (index.html
# #position-sector). Тикеры вне справочника (X5, NMTP, RAGR…) остаются
# «Не указан» — их пользователь при желании проставит вручную.
_REPORT_SECTOR_TO_PORTFOLIO = {
    # Финансовый сектор: банки, биржи, страховщики, холдинги
    "bank": "Финансовый сектор",
    "exchange": "Финансовый сектор",
    "insurance": "Финансовый сектор",
    "holding": "Финансовый сектор",
    # Энергетика: генерация, нефтегаз, Сургутнефтегаз
    "energy_generation": "Энергетика",
    "energy_oilgas": "Энергетика",
    "energy_surgut": "Энергетика",
    # ИТ: софт и платформы; телеком — отдельная категория (как у Мосбиржи)
    "it_soft": "Информационные технологии",
    "it_platform": "Информационные технологии",
    "it_mining": "Информационные технологии",
    "it_telecom": "Телекоммуникации",
    # Сырьевая промышленность: сталь, металлы, удобрения, энергогенерация
    "raw_steel": "Сырьевая промышленность",
    "raw_metals": "Сырьевая промышленность",
    "raw_fertilizer": "Сырьевая промышленность",
    "raw_energy": "Сырьевая промышленность",
}

SECTOR_UNSPECIFIED = "Не указан"


def portfolio_sector_for_symbol(symbol: str) -> str | None:
    """Сектор портфеля по тикеру из справочника отчётности или None,
    если тикер в справочник не входит (сектор остаётся «Не указан»)."""
    report_sector = sector_for_symbol(symbol)
    return _REPORT_SECTOR_TO_PORTFOLIO.get(report_sector)


def base_ticker(symbol: str) -> str:
    """Базовый тикер без префикса источника ('MOEX:SBER' -> 'SBER').

    Акции РФ хранятся в позициях/журнале БЕЗ префикса 'MOEX:' (_strip_moex_prefix),
    watchlist/алерты — с префиксом. Связки «в позиции есть алерт» /
    «тикер есть в портфеле» и метки сделок на графике сравнивают базовые
    тикеры, поэтому работают независимо от написания.
    """
    s = (symbol or "").replace(" ", "").upper()
    return s.rsplit(":", 1)[-1]


def _strip_moex_prefix(symbol: str) -> str:
    """Нормализация символа позиции/сделки: акции РФ — без префикса 'MOEX:'.

    Голый тикер и так маршрутизируется на Мосбиржу (_fetch_position_prices:
    всё, что не BINANCE:/US:/USIDX:, идёт в MOEX-батч), поэтому префикс
    'MOEX:' в позиции избыточен — храним чистый тикер ('MOEX:SBER' -> 'SBER').
    Префиксы других источников сохраняются: там он выбирает источник
    котировок (BINANCE:BTCUSDT, US:AAPL).
    """
    s = (symbol or "").replace(" ", "").upper()
    return s[5:] if s.startswith("MOEX:") else s


def _normalize_moex_prefixes() -> None:
    """Миграция легаси-данных: убирает префикс 'MOEX:' из позиций и журнала.

    До появления _strip_moex_prefix позиции могли храниться как 'MOEX:SBER'
    (ввод с префиксом, кросс-линк из watchlist). Приводим к голому тикеру:
    если голое написание уже есть в том же портфеле — позиции склеиваются
    (количество суммой, средняя средневзвешенно, сектор наследуется из
    варианта с указанным), записи журнала переписываются на голый тикер.
    Идемпотентно, вызывается при импорте модуля.
    """
    try:
        with get_session() as db:
            changed = False
            for pos in (db.query(Position)
                        .filter(Position.symbol.like("MOEX:%")).all()):
                bare = pos.symbol[5:]
                twin = (db.query(Position)
                        .filter_by(portfolio_id=pos.portfolio_id, symbol=bare)
                        .first())
                if twin:
                    total_qty = twin.quantity + pos.quantity
                    twin.avg_price = ((twin.quantity * twin.avg_price
                                       + pos.quantity * pos.avg_price) / total_qty)
                    twin.quantity = total_qty
                    if (pos.sector and pos.sector.strip()
                            and pos.sector != SECTOR_UNSPECIFIED
                            and (not twin.sector
                                 or twin.sector == SECTOR_UNSPECIFIED)):
                        twin.sector = pos.sector
                    db.delete(pos)
                else:
                    pos.symbol = bare
                changed = True
            for t in (db.query(PortfolioTransaction)
                      .filter(PortfolioTransaction.symbol.like("MOEX:%")).all()):
                t.symbol = t.symbol[5:]
                changed = True
            if changed:
                db.commit()
    except Exception:
        # Таблиц ещё нет (свежая БД поднимется create_all с голой схемой) —
        # не роняем приложение, миграция повторится при следующем старте.
        pass


_normalize_moex_prefixes()


def _txn_to_dict(t: PortfolioTransaction) -> dict:
    return {
        "id": t.id,
        "symbol": t.symbol,
        "side": t.side,
        "quantity": t.quantity,
        "price": t.price,
        "note": t.note,
        "traded_at": t.traded_at.isoformat() if t.traded_at else None,
        "created_at": t.created_at.isoformat() if t.created_at else None,
        "portfolio_id": t.portfolio_id,
    }


async def _fetch_position_prices(clean_symbols: list[str]) -> dict[str, dict]:
    """Цены для символов позиций — батчами, а не по запросу на тикер.

    Символы группируются по источникам (та же логика, что у /api/prices/batch):
    MOEX-тикеры — с префиксом 'MOEX:' и без (позиция хранит символ как ввели,
    обычно без префикса) — одним снапшотом доски через fetch_moex_prices_batch,
    крипта ('BINANCE:...') — одним батчем CoinGecko, акции США ('US:...') —
    батчем Yahoo spark, индексы/форекс/фьючерсы ('USIDX:...') — тем же батчем
    spark с другим префиксом; группы идут параллельно.
    Возвращает {clean_symbol: {"price": float, "name": str | None}}; имя
    приходит только у облигаций (их SECID нечитаем — в таблице портфеля
    показывается «Сибур Х1Р06», а не «RU000A10B4X6»). Символы без ответа
    (источник упал, тикер не найден) в словаре отсутствуют — вызывающий
    оставит avg_price.
    """
    moex_tickers: dict[str, str] = {}   # тикер без префикса -> clean_symbol
    crypto_pairs: dict[str, str] = {}   # пара без префикса -> clean_symbol
    us_tickers: dict[str, str] = {}     # тикер без префикса -> clean_symbol
    usidx_tickers: dict[str, str] = {}  # тикер без префикса -> clean_symbol
    for sym in clean_symbols:
        if sym.startswith("BINANCE:"):
            crypto_pairs.setdefault(sym.replace("BINANCE:", ""), sym)
        elif sym.startswith("US:"):
            us_tickers.setdefault(sym.replace("US:", ""), sym)
        elif sym.startswith("USIDX:"):
            usidx_tickers.setdefault(sym.replace("USIDX:", ""), sym)
        else:
            moex_tickers.setdefault(sym.replace("MOEX:", ""), sym)

    coros = []
    if moex_tickers:
        coros.append(moex_service.fetch_moex_prices_batch(list(moex_tickers)))
    if crypto_pairs:
        coros.append(crypto_service.fetch_crypto_prices_batch(list(crypto_pairs)))
    if us_tickers:
        coros.append(us_service.fetch_us_prices_batch(list(us_tickers)))
    if usidx_tickers:
        coros.append(us_service.fetch_us_prices_batch(list(usidx_tickers), prefix="USIDX"))

    results = await asyncio.gather(*coros, return_exceptions=True)
    out: dict[str, float] = {}
    for batch_map, res in zip((moex_tickers, crypto_pairs, us_tickers, usidx_tickers), results):
        if isinstance(res, BaseException):
            continue  # упал весь источник — его позиции останутся на avg_price
        if not isinstance(res, dict):
            continue
        for ticker, clean_symbol in batch_map.items():
            data = res.get(ticker)
            if isinstance(data, dict) and data.get("price"):
                out[clean_symbol] = {"price": data["price"], "name": data.get("name")}
    return out


async def get_portfolio_with_pnl(portfolio_id: str = DEFAULT_PORTFOLIO_ID) -> dict:
    with get_session() as db:
        positions = (db.query(Position)
                     .filter(Position.portfolio_id == portfolio_id)
                     .all())
        # Реализованный P&L — реплеем журнала сделок портфеля (та же
        # сортировка, что у пересчёта по журналу). Позиции и журнал обязаны
        # соглашаться (правки документируются корректирующими сделками,
        # пересчёт приводит их к нетто), поэтому реплей отражает и прибыль
        # полностью закрытых бумаг, которой в таблице позиций уже нет
        txns = (db.query(PortfolioTransaction)
                .filter(PortfolioTransaction.portfolio_id == portfolio_id)
                .order_by(PortfolioTransaction.traded_at,
                          PortfolioTransaction.id)
                .all())
        # Выплаты по символам портфеля: сумма на символ + разбивка по kind
        income_rows = (db.query(PortfolioIncome.symbol,
                                PortfolioIncome.kind,
                                func.sum(PortfolioIncome.amount))
                       .filter(PortfolioIncome.portfolio_id == portfolio_id)
                       .group_by(PortfolioIncome.symbol, PortfolioIncome.kind)
                       .all())

    income_by_symbol: dict[str, float] = {}
    income_dividends = 0.0
    income_coupons = 0.0
    for symbol, kind, total in income_rows:
        amount = float(total or 0.0)
        income_by_symbol[symbol] = income_by_symbol.get(symbol, 0.0) + amount
        if kind == "dividend":
            income_dividends += amount
        elif kind == "coupon":
            income_coupons += amount
    total_income = income_dividends + income_coupons
    realized_pnl = sum(s["realized"]
                       for s in _replay_transactions(txns).values())

    # Цены — максимум два батч-запроса (MOEX-снапшот + батч CoinGecko)
    # вместо последовательного запроса на каждую позицию
    clean_symbols = [pos.symbol.replace(" ", "").upper() for pos in positions]
    prices = await _fetch_position_prices(clean_symbols)

    result = []
    total_value = 0
    total_invested = 0

    for pos, clean_symbol in zip(positions, clean_symbols):
        # Нет живой цены (внешний API недоступен, тикер не найден) —
        # оставляем среднюю: позиция покажет P&L = 0, а не сломает страницу
        price_data = prices.get(clean_symbol) or {}
        current_price = price_data.get("price", pos.avg_price)

        invested = pos.quantity * pos.avg_price
        current_val = pos.quantity * current_price
        pnl = current_val - invested
        pnl_pct = (pnl / invested * 100) if invested > 0 else 0

        total_value += current_val
        total_invested += invested

        result.append({
            "symbol": clean_symbol,
            "quantity": pos.quantity,
            "avg_price": pos.avg_price,
            "current_price": current_price,
            "pnl": round(pnl, 2),
            "pnl_pct": round(pnl_pct, 2),
            # Выплаты, полученные по этой бумаге в этом портфеле (дивиденды
            # + купоны): полный доход позиции = pnl + income
            "income": round(income_by_symbol.get(clean_symbol, 0.0), 2),
            "sector": pos.sector,
            # Короткое имя («Сибур Х1Р06») — только у облигаций; у акций None,
            # фронтенд показывает читаемый тикер как прежде
            "name": price_data.get("name"),
        })

    total_pnl = total_value - total_invested
    total_pnl_pct = (total_pnl / total_invested * 100) if total_invested > 0 else 0

    # «Реальный итог»: нереализованный P&L открытых позиций + реализованный
    # P&L закрытых сделок + полученные дивиденды/купоны. total_value_real —
    # сколько стоит портфель с уже заработанным кэшем (стоимость бумаг +
    # весь результат), знаменатель процента — вложено в открытые позиции
    total_pnl_real = total_pnl + realized_pnl + total_income
    total_pnl_real_pct = (total_pnl_real / total_invested * 100) if total_invested > 0 else 0
    total_value_real = total_value + realized_pnl + total_income

    # Доля позиции в портфеле («% от портфеля») — от общей текущей стоимости
    for item in result:
        weight = (item["quantity"] * item["current_price"] / total_value * 100) if total_value > 0 else 0
        item["weight_pct"] = round(weight, 2)

    return {
        "positions": result,
        "total_value": round(total_value, 2),
        "total_invested": round(total_invested, 2),
        "total_pnl": round(total_pnl, 2),
        "total_pnl_pct": round(total_pnl_pct, 2),
        "realized_pnl": round(realized_pnl, 2),
        "total_income": round(total_income, 2),
        "income_dividends": round(income_dividends, 2),
        "income_coupons": round(income_coupons, 2),
        "total_pnl_real": round(total_pnl_real, 2),
        "total_pnl_real_pct": round(total_pnl_real_pct, 2),
        "total_value_real": round(total_value_real, 2),
    }


async def add_position(symbol: str, quantity: float, avg_price: float,
                       sector: str | None = None,
                       portfolio_id: str = DEFAULT_PORTFOLIO_ID) -> dict:
    clean_symbol = _strip_moex_prefix(symbol)
    # Сектор не указан (форма шлёт пустое/«Не указан» по умолчанию) —
    # пробуем справочник отчётности: режим «По секторам» должен работать
    # без ручного ввода. Явно выбранный сектор всегда главнее.
    if not sector or sector == SECTOR_UNSPECIFIED:
        sector = portfolio_sector_for_symbol(clean_symbol) or SECTOR_UNSPECIFIED
    try:
        with get_session() as db:
            # Склейка написаний — внутри своего портфеля: тот же тикер в
            # другом портфеле остаётся отдельной позицией
            positions = sorted(
                (p for p in db.query(Position)
                 .filter(Position.portfolio_id == portfolio_id).all()),
                key=lambda p: p.symbol)
            # Дубли написания: 'SBER' и 'MOEX:SBER' — один тикер (base_ticker),
            # но разные строки в БД (PK — строка символа). Целимся в точный
            # символ; если его нет, а базовый тикер уже в портфеле в другом
            # написании — объединяем в существующую позицию: количество
            # суммируется, средняя пересчитывается средневзвешенно, второй
            # строки не появляется. Фронтенд перед этим спрашивает confirm'ом
            # (js/portfolio.js savePosition) — здесь склейка выполняется всегда,
            # как защита от клиентов без диалога. Несколько вариантов уже в БД
            # лечит пересчёт по журналу (recalculate_positions_from_journal).
            existing = next((p for p in positions if p.symbol == clean_symbol), None)
            merged_from = None
            if existing is None:
                base = base_ticker(clean_symbol)
                existing = next(
                    (p for p in positions if base_ticker(p.symbol) == base), None)
                if existing is not None:
                    merged_from = clean_symbol

            if existing:
                total_qty = existing.quantity + quantity
                existing.avg_price = ((existing.quantity * existing.avg_price + quantity * avg_price) / total_qty)
                existing.quantity = total_qty
                # Сектор при доливке не трогаем: форма присылает «Не указан»
                # по умолчанию, который стирал бы категорию существующей
                # позиции. Меняем только если в форме явно выбран сектор —
                # или правкой через модалку «Изменить позицию» (update_position)
                if sector and sector != SECTOR_UNSPECIFIED:
                    existing.sector = sector
            else:
                db.add(Position(portfolio_id=portfolio_id, symbol=clean_symbol,
                                quantity=quantity, avg_price=avg_price, sector=sector))

            # Добавление позиции через форму — это покупка: фиксируем в журнале
            # сделок (история должна быть полной, кем бы ни была записана
            # сделка — формой «Добавить позицию» или модалкой сделок).
            # При мердже пишем под оставшимся написанием — история тикера
            # остаётся в одном месте (модалка сделок фильтрует exact-match)
            txn_symbol = existing.symbol if existing else clean_symbol
            db.add(PortfolioTransaction(portfolio_id=portfolio_id,
                                        symbol=txn_symbol, side="buy",
                                        quantity=quantity, price=avg_price))

            db.commit()
            result = {"status": "ok", "symbol": txn_symbol}
            if merged_from:
                result["merged_from"] = merged_from
            return result
    except Exception as e:
        return {"status": "error", "message": str(e)}


def fill_sectors_from_reference() -> dict:
    """Проставляет секторы «Не указан» у существующих позиций из справочника
    отчётности (кнопка «Заполнить секторы» в шапке круговой диаграммы).

    Правит только позиции без сектора: явно выбранный пользователем сектор
    не трогается. Тикеры вне справочника (иностранные акции, крипта)
    остаются как есть.
    """
    updated: list[dict] = []
    missed: list[str] = []
    with get_session() as db:
        positions = db.query(Position).all()
        for pos in positions:
            current = (pos.sector or "").strip()
            if current and current != SECTOR_UNSPECIFIED:
                continue  # сектор уже задан — не трогаем
            guessed = portfolio_sector_for_symbol(pos.symbol)
            if guessed:
                pos.sector = guessed
                updated.append({"symbol": pos.symbol, "sector": guessed})
            else:
                missed.append(pos.symbol)
        db.commit()
    return {"updated": updated, "missed": missed}


async def remove_position(symbol: str,
                          portfolio_id: str = DEFAULT_PORTFOLIO_ID) -> dict:
    # Нормализация (в т.ч. снятие 'MOEX:'): ищем позицию в её каноническом
    # написании, каким оно лежит в БД
    clean_symbol = _strip_moex_prefix(symbol)
    print(f"🗑️ Попытка удалить позицию: '{clean_symbol}' (исходный: '{symbol}')")

    with get_session() as db:
        # Ищем позицию
        position = (db.query(Position)
                    .filter_by(portfolio_id=portfolio_id, symbol=clean_symbol)
                    .first())

        if position:
            print(f"   ✅ Найдена позиция: {position.symbol}")
            # Удаление позиции — полный выход: пишем в журнал продажу по
            # средней цене (точную цену выхода знает только пользователь —
            # для неё есть модалка сделок; здесь фиксируем сам факт выхода,
            # чтобы история не теряла закрытые позиции)
            db.add(PortfolioTransaction(portfolio_id=portfolio_id,
                                        symbol=clean_symbol, side="sell",
                                        quantity=position.quantity,
                                        price=position.avg_price))
            db.delete(position)
            db.commit()
            print(f"   ✅ Позиция удалена")
            return {"status": "ok", "symbol": clean_symbol}
        else:
            print(f"   ❌ Позиция '{clean_symbol}' не найдена в базе данных")
            # Попробуем найти все позиции для отладки
            all_positions = (db.query(Position)
                             .filter(Position.portfolio_id == portfolio_id).all())
            print(f"   📋 Все позиции в базе: {[p.symbol for p in all_positions]}")
            return {"status": "error", "message": f"Position {clean_symbol} not found"}


def update_position(symbol: str, quantity: float | None = None,
                    avg_price: float | None = None,
                    sector: str | None = None,
                    portfolio_id: str = DEFAULT_PORTFOLIO_ID) -> dict:
    """Правит позицию напрямую (ручная сверка с брокером).

    Количество/средняя цена перезаписываются как введено — без
    средневзвешенного долива. Правка ДОКУМЕНТИРУЕТСЯ в журнале сделок
    корректирующими сделками: их нетто совпадает с отредактированной
    позицией, поэтому «Пересчитать по журналу» больше не откатывает
    ручную правку к нетто прежних сделок (кейс GMKN: правка 20→40 без
    записи в журнал откатывалась пересчётом обратно к 20 — журнал и
    позиция обязаны соглашаться). Средняя не менялась — одна
    дельта-сделка по той же цене; менялась — полное закрытие по старой
    средней и переоткрытие по новой (реплей даёт ровно введённые
    значения). Корректировки видны в модалке сделок и метками на
    графике — по той же причине, по которой удаление позиции пишет в
    журнал продажу. None = поле не менять; так редактируется и сектор,
    который доливка через модалку сделок ставит в «Не указан». Правка
    только сектора журнал не трогает.

    Returns:
        Символ/новые количество, средняя, сектор + documented — список
        корректирующих сделок (side/quantity/price), дописанных в журнал.

    Raises:
        LookupError: позиции с таким символом нет.
        ValueError: не передано ни одного поля, количество/цена <= 0
            или сектор — пустая строка.
    """
    clean_symbol = _strip_moex_prefix(symbol)
    if quantity is None and avg_price is None and sector is None:
        raise ValueError("Не указаны поля для изменения")
    try:
        if quantity is not None:
            quantity = float(quantity)
        if avg_price is not None:
            avg_price = float(avg_price)
    except (TypeError, ValueError):
        raise ValueError("Количество и цена должны быть числами")
    if quantity is not None and quantity <= 0:
        raise ValueError("Количество должно быть больше нуля")
    if avg_price is not None and avg_price <= 0:
        raise ValueError("Цена должна быть больше нуля")
    if sector is not None and not str(sector).strip():
        raise ValueError("Сектор не может быть пустым — выберите «Не указан»")

    with get_session() as db:
        position = (db.query(Position)
                    .filter_by(portfolio_id=portfolio_id, symbol=clean_symbol)
                    .first())
        if position is None:
            raise LookupError(f"Позиция {clean_symbol} не найдена")
        old_qty, old_avg = position.quantity, position.avg_price
        new_qty = quantity if quantity is not None else old_qty
        new_avg = avg_price if avg_price is not None else old_avg
        if quantity is not None:
            position.quantity = quantity
        if avg_price is not None:
            position.avg_price = avg_price
        if sector is not None:
            position.sector = str(sector).strip()

        # Журнал догоняет правку — иначе нетто сделок разойдётся с позицией,
        # и ближайший пересчёт «по журналу» молча вернёт прежние значения
        documented: list[dict] = []

        def _document(side: str, txn_quantity: float, txn_price: float) -> None:
            db.add(PortfolioTransaction(portfolio_id=portfolio_id,
                                        symbol=clean_symbol, side=side,
                                        quantity=txn_quantity, price=txn_price))
            documented.append({"side": side, "quantity": txn_quantity,
                               "price": txn_price})

        if new_avg != old_avg or new_qty != old_qty:
            if new_avg == old_avg:
                # Средняя та же — достаточно одной дельта-сделки: реплей
                # доливки/частичной продажи среднюю не меняет
                delta = new_qty - old_qty
                _document("buy" if delta > 0 else "sell", abs(delta), old_avg)
            else:
                # Средняя изменилась — одной сделкой не выразить: полное
                # закрытие по старой средней сбрасывает её в реплее в ноль,
                # переоткрытие по новой даёт ровно введённые значения
                _document("sell", old_qty, old_avg)
                _document("buy", new_qty, new_avg)

        db.commit()
        return {
            "symbol": clean_symbol,
            "quantity": position.quantity,
            "avg_price": position.avg_price,
            "sector": position.sector,
            "documented": documented,
        }


def add_transaction(symbol: str, side: str, quantity: float, price: float,
                    traded_at: datetime | None = None,
                    portfolio_id: str = DEFAULT_PORTFOLIO_ID,
                    note: str | None = None) -> dict:
    """Записывает сделку в журнал и синхронно обновляет позицию (одна транзакция).

    Покупка: доливает в позицию по средневзвешенной цене — как add_position;
    позиции может не быть, тогда она создаётся. Продажа: уменьшает количество,
    средняя цена не меняется; количество уходит в ноль — позиция удаляется.
    Продажа без позиции отклоняется (endpoint вернёт 400): журнал должен
    отражать реальные сделки, а не корректировки несуществующих позиций.
    Позиция и запись журнала живут в одном портфеле (portfolio_id) —
    сделка из модалки одного портфеля не доливает позицию другого.
    note — необязательный комментарий к сделке (пустая строка = без
    комментария), на расчёты не влияет.

    Raises:
        ValueError: некорректный side, количество/цена <= 0 или продажа
            по тикеру, которого нет в портфеле.
    """
    clean_symbol = _strip_moex_prefix(symbol)
    side = (side or "").strip().lower()
    if side not in VALID_SIDES:
        raise ValueError("side должен быть 'buy' или 'sell'")
    try:
        quantity = float(quantity)
        price = float(price)
    except (TypeError, ValueError):
        raise ValueError("Количество и цена должны быть числами")
    if quantity <= 0:
        raise ValueError("Количество должно быть больше нуля")
    if price <= 0:
        raise ValueError("Цена должна быть больше нуля")
    if traded_at is None:
        traded_at = datetime.utcnow()
    note = (str(note).strip() or None) if note else None

    with get_session() as db:
        position = (db.query(Position)
                    .filter_by(portfolio_id=portfolio_id, symbol=clean_symbol)
                    .first())
        if side == "sell" and position is None:
            raise ValueError(
                f"Позиция {clean_symbol} не найдена — продавать нечего. "
                f"Сначала запишите покупку."
            )

        if side == "buy":
            if position:
                total_qty = position.quantity + quantity
                position.avg_price = (
                    position.quantity * position.avg_price + quantity * price
                ) / total_qty
                position.quantity = total_qty
            else:
                db.add(Position(portfolio_id=portfolio_id, symbol=clean_symbol,
                                quantity=quantity,
                                avg_price=price, sector="Не указан"))
        else:
            position.quantity -= quantity
            if position.quantity <= 1e-9:
                db.delete(position)

        txn = PortfolioTransaction(portfolio_id=portfolio_id,
                                   symbol=clean_symbol, side=side,
                                   quantity=quantity, price=price,
                                   note=note, traded_at=traded_at)
        db.add(txn)
        db.commit()
        db.refresh(txn)
        return _txn_to_dict(txn)


def list_transactions(symbol: str | None = None,
                      limit: int = 500,
                      portfolio_id: str | None = None) -> list[dict]:
    """Журнал сделок, новые сверху; опционально по одному тикеру и портфелю.

    portfolio_id=None (как GET /api/portfolio/transactions по умолчанию) —
    все портфели сразу: метки сделок на графике watchlist собираются по
    всему журналу, чтобы сделка была видна независимо от портфеля.
    Возвращает записи в исходном виде — фильтрацию по базовому тикеру
    (позиция может храниться без префикса 'MOEX:') делает фронтенд,
    который знает, в каком виде пользователь вводил символ.
    """
    with get_session() as db:
        q = db.query(PortfolioTransaction)
        if symbol:
            # Нормализуем и запрос: журнал хранит голые тикеры (акции РФ),
            # а прислать могут любое написание
            q = q.filter(PortfolioTransaction.symbol == _strip_moex_prefix(symbol))
        if portfolio_id:
            q = q.filter(PortfolioTransaction.portfolio_id == portfolio_id)
        rows = (
            q.order_by(PortfolioTransaction.traded_at.desc(),
                       PortfolioTransaction.id.desc())
            .limit(limit)
            .all()
        )
        return [_txn_to_dict(r) for r in rows]


def delete_transaction(txn_id: int) -> dict:
    """Удаляет запись из журнала сделок. Позиция НЕ пересчитывается.

    Журнал — история для раздела «Портфель» и меток на графике: удаление
    записи убирает и метку с графика, но количества/среднюю цену позиции
    не трогает (позиция могла быть заведена до появления журнала или
    правиться независимо — пересчёт по журналу был бы ненадёжным).

    Raises:
        LookupError: записи с таким id нет.
    """
    with get_session() as db:
        txn = db.get(PortfolioTransaction, txn_id)
        if not txn:
            raise LookupError("Сделка не найдена")
        symbol = txn.symbol
        db.delete(txn)
        db.commit()
        return {"status": "ok", "id": txn_id, "symbol": symbol}


def _sync_position_with_journal(db, portfolio_id: str, symbol: str) -> str | None:
    """Догоняет позицию базового тикера его журналом сделок (реплей).

    Правка записи журнала меняет нетто тикера — позиция пересчитывается
    той же математикой, что у «Пересчитать по журналу»
    (_replay_transactions), но только для затронутого тикера: нетто > 0 —
    позиция обновляется (при отсутствии создаётся, сектор «Не указан»),
    нетто <= 0 — удаляется (полный выход). Каноническое написание —
    существующая позиция с наибольшим числом сделок в журнале; позиций
    нет — самое частое написание в журнале (ничья — алфавит), как у
    пересчёта. Возвращает канонический символ позиции (None — тикер
    исчез из журнала и позиций).

    «Позиции без журнала не трогаем» здесь не применяется: правится
    сделка, значит тикер журналу известен, — реплей даст ровно то же,
    что дал бы «Пересчитать по журналу» для этого тикера.
    """
    base = base_ticker(symbol)
    txns = [
        t for t in (db.query(PortfolioTransaction)
                    .filter(PortfolioTransaction.portfolio_id == portfolio_id)
                    .order_by(PortfolioTransaction.traded_at,
                              PortfolioTransaction.id)
                    .all())
        if base_ticker(t.symbol) == base
    ]
    positions = [p for p in db.query(Position)
                 .filter(Position.portfolio_id == portfolio_id).all()
                 if base_ticker(p.symbol) == base]

    counts: dict[str, int] = {}
    for t in txns:
        counts[t.symbol] = counts.get(t.symbol, 0) + 1
    if positions:
        canonical = sorted(positions,
                           key=lambda p: (-counts.get(p.symbol, 0),
                                          p.symbol))[0].symbol
    elif txns:
        canonical = sorted(counts.keys(),
                           key=lambda s: (-counts[s], s))[0]
    else:
        return None

    state = _replay_transactions(txns).get(base)
    quantity = round(state["quantity"], 10) if state else 0.0
    avg_price = round(state["avg_price"], 10) if state else 0.0

    if quantity <= 1e-9:
        # Полный выход по журналу: позиции тикера удаляются
        for p in positions:
            db.delete(p)
        return None  # позиции больше нет

    pos = next((p for p in positions if p.symbol == canonical), None)
    if pos is None:
        db.add(Position(portfolio_id=portfolio_id, symbol=canonical,
                        quantity=quantity, avg_price=avg_price,
                        sector=SECTOR_UNSPECIFIED))
        return canonical
    pos.quantity = quantity
    # Покупок с валидной ценой нет (защитно: валидация сделки требует
    # price > 0, но журнал мог быть наполнен напрямую) — среднюю позиции
    # не трогаем, как в пересчёте по журналу
    if avg_price > 0:
        pos.avg_price = avg_price
    return canonical


def update_transaction(txn_id: int, side: str | None = None,
                       quantity: float | None = None,
                       price: float | None = None,
                       traded_at: datetime | None = None,
                       note: str | None = None) -> dict:
    """Правит запись журнала сделок и догоняет позицию тикера журналом.

    Поля опциональны (None = не менять): side (buy|sell), quantity, price,
    traded_at, note (пустая строка очищает комментарий). Символ НЕ правится:
    перенос истории между тикерами — удалить запись и записать новую (правка
    символа вслепую разъехалась бы с позициями обоих тикеров).

    Позиция базового тикера после правки = реплей всех его сделок
    (_sync_position_with_journal): та же семантика, что у синхронного
    обновления в add_transaction и у «Пересчитать по журналу», поэтому
    журнал и позиция продолжают соглашаться. Правка меняет нетто и порядок
    реплея: перенос сделки задним числом до полной продажи меняет среднюю
    всей позиции, продажа в ноль удаляет её.

    Returns:
        Обновлённая запись журнала (как _txn_to_dict) + position_symbol —
        каноническое написание пересчитанной позиции (None — позиция
        закрыта).

    Raises:
        LookupError: записи с таким id нет.
        ValueError: не передано ни одного поля, некорректный side или
            количество/цена <= 0.
    """
    if (side is None and quantity is None and price is None
            and traded_at is None and note is None):
        raise ValueError("Не указаны поля для изменения")
    if side is not None:
        side = (side or "").strip().lower()
        if side not in VALID_SIDES:
            raise ValueError("side должен быть 'buy' или 'sell'")
    try:
        quantity = float(quantity) if quantity is not None else None
        price = float(price) if price is not None else None
    except (TypeError, ValueError):
        raise ValueError("Количество и цена должны быть числами")
    if quantity is not None and quantity <= 0:
        raise ValueError("Количество должно быть больше нуля")
    if price is not None and price <= 0:
        raise ValueError("Цена должна быть больше нуля")

    with get_session() as db:
        txn = db.get(PortfolioTransaction, txn_id)
        if not txn:
            raise LookupError("Сделка не найдена")
        if side is not None:
            txn.side = side
        if quantity is not None:
            txn.quantity = quantity
        if price is not None:
            txn.price = price
        if traded_at is not None:
            txn.traded_at = traded_at
        if note is not None:
            txn.note = str(note).strip() or None
        db.flush()
        canonical = _sync_position_with_journal(db, txn.portfolio_id, txn.symbol)
        db.commit()
        db.refresh(txn)
        result = _txn_to_dict(txn)
        result["position_symbol"] = canonical
        return result


# === ВЫПЛАТЫ: ДИВИДЕНДЫ И КУПОНЫ (журнал PortfolioIncome) ===

def _income_to_dict(r: PortfolioIncome) -> dict:
    return {
        "id": r.id,
        "symbol": r.symbol,
        "kind": r.kind,
        "amount": r.amount,
        "paid_at": r.paid_at.isoformat() if r.paid_at else None,
        "note": r.note,
        "created_at": r.created_at.isoformat() if r.created_at else None,
        "portfolio_id": r.portfolio_id,
    }


def add_income(symbol: str, kind: str, amount: float,
               paid_at: datetime | None = None,
               note: str | None = None,
               portfolio_id: str = DEFAULT_PORTFOLIO_ID) -> dict:
    """Записывает выплату (дивиденд/купон) в журнал PortfolioIncome.

    amount — сумма за ВСЁ количество бумаг на дату выплаты (вводится из
    брокерского отчёта). Запись ни на что не влияет кроме истории, итогов
    «реального итога» (get_portfolio_with_pnl) и ленты операций. Позиция
    может отсутствовать — выплата по закрытой бумаге остаётся фактом истории.

    Raises:
        ValueError: некорректный kind или amount <= 0.
    """
    clean_symbol = _strip_moex_prefix(symbol)
    kind = (kind or "").strip().lower()
    if kind not in VALID_INCOME_KINDS:
        raise ValueError("kind должен быть 'dividend' или 'coupon'")
    try:
        amount = float(amount)
    except (TypeError, ValueError):
        raise ValueError("Сумма выплаты должна быть числом")
    if amount <= 0:
        raise ValueError("Сумма выплаты должна быть больше нуля")
    if paid_at is None:
        paid_at = datetime.utcnow()
    note = (str(note).strip() or None) if note else None

    with get_session() as db:
        row = PortfolioIncome(portfolio_id=portfolio_id, symbol=clean_symbol,
                              kind=kind, amount=amount, paid_at=paid_at,
                              note=note)
        db.add(row)
        db.commit()
        db.refresh(row)
        return _income_to_dict(row)


def list_income(symbol: str | None = None,
                limit: int = 500,
                portfolio_id: str | None = None) -> list[dict]:
    """Журнал выплат, новые сверху; опционально по тикеру и портфелю.

    portfolio_id=None — все портфели (как list_transactions): лента
    «История операций» фильтрует по активному портфелю на бэкенде,
    глобальные сборки (если появятся) — без фильтра.
    """
    with get_session() as db:
        q = db.query(PortfolioIncome)
        if symbol:
            q = q.filter(PortfolioIncome.symbol == _strip_moex_prefix(symbol))
        if portfolio_id:
            q = q.filter(PortfolioIncome.portfolio_id == portfolio_id)
        rows = (
            q.order_by(PortfolioIncome.paid_at.desc(),
                       PortfolioIncome.id.desc())
            .limit(limit)
            .all()
        )
        return [_income_to_dict(r) for r in rows]


def delete_income(income_id: int) -> dict:
    """Удаляет запись журнала выплат. Позиции не пересчитываются: выплаты
    на позиции не влияют (см. PortfolioIncome).

    Raises:
        LookupError: записи с таким id нет.
    """
    with get_session() as db:
        row = db.get(PortfolioIncome, income_id)
        if not row:
            raise LookupError("Выплата не найдена")
        symbol, kind = row.symbol, row.kind
        db.delete(row)
        db.commit()
        return {"status": "ok", "id": income_id, "symbol": symbol, "kind": kind}


def _replay_transactions(txns) -> dict[str, dict]:
    """Переигрывает сделки по базовому тикеру (base_ticker), считая заодно
    реализованный P&L.

    Возвращает {base: {"quantity", "avg_price", "realized"}}. Семантика та
    же, что у синхронного обновления позиции в add_transaction: покупка
    доливает по средневзвешенной, продажа уменьшает количество со средней
    без изменений; ноль в моменте закрывает позицию — следующие покупки
    начинают её заново со своей ценой (средняя до закрытия не наследуется).

    Реализованный P&L накапливается по ПОКРЫТОЙ части продажи:
    realized += (price − avg) × min(held, sold). Продажа сверх покрытых
    покупками прибылью не считается: цену входа этих бумаг журнал не знает
    (легаси-позиция без сделок, синтетическая продажа remove_position) —
    зачёт всей выручки в прибыль завысил бы результат. Для полностью
    покрытой продажи это ровно (price − avg) × qty, как у брокеров.

    Используется дважды: пересчётом позиций по журналу
    (recalculate_positions_from_journal —quantity/avg_price) и расчётом
    «реального итога» (get_portfolio_with_pnl — realized).
    """
    replay: dict[str, dict] = {}
    for t in txns:
        base = base_ticker(t.symbol)
        state = replay.setdefault(base, {"quantity": 0.0, "avg_price": 0.0,
                                         "realized": 0.0})
        qty, avg = state["quantity"], state["avg_price"]
        if t.side == "buy":
            total = qty + t.quantity
            if t.price > 0:  # защитно: валидация сделки требует price > 0
                avg = (qty * avg + t.quantity * t.price) / total
            state["quantity"], state["avg_price"] = total, avg
        elif t.side == "sell":
            covered = min(qty, t.quantity)
            if covered > 0:
                state["realized"] += (t.price - avg) * covered
            qty -= t.quantity
            if qty <= 1e-9:
                # Полный выход в моменте: средняя обнуляется, следующие
                # покупки начинают позицию с чистого листа
                qty, avg = 0.0, 0.0
            state["quantity"], state["avg_price"] = qty, avg
    return replay


def recalculate_positions_from_journal(
        portfolio_id: str = DEFAULT_PORTFOLIO_ID) -> dict:
    """Пересобирает позиции из журнала сделок (кнопка «Пересчитать по журналу»).

    Сделки каждого ТИКЕРА переигрываются подряд (по traded_at, затем id —
    та же семантика, что у синхронного обновления в add_transaction):
    покупка доливает по средневзвешенной цене, продажа уменьшает количество
    со средней без изменений; ноль в моменте закрывает позицию — покупки
    после полного выхода начинают её заново со своей ценой, средняя до
    закрытия не наследуется (иначе средняя раздувалась бы историческими
    покупками давно закрытой позиции). Нетто в нуле или меньше — позиция
    удаляется (полный выход). Тикер с положительным нетто, которого нет
    в позициях, создаётся (сектор «Не указан»).

    Тикер группируется по базовому написанию (base_ticker): 'SBER' и
    'MOEX:SBER' — один тикер, сделки обоих написаний идут в общий стакан.
    Каноническое написание группы — существующая позиция (при нескольких —
    с наибольшим числом сделок в журнале, иначе лексикографически первое
    из журнала). Позиции-варианты другого написания удаляются: их история
    и так в стакане, а записи журнала переписываются на канонический
    символ (модалка сделок фильтрует exact-match). Вариант БЕЗ записей
    в журнале (заведён напрямую в БД, мимо формы) документируется
    синтетической покупкой в журнале от текущего момента — иначе стакан
    о нём не знал бы, и следующее пересчитывание «съело» бы его количество,
    приведя позицию к нетто журнала. Это явное исключение из принципа
    «без журнала не трогаем»: оно срабатывает только при дубле базового
    тикера (два написания одной бумаги в таблице — всегда ошибка ввода).
    Ординарная позиция без записей в журнале по-прежнему не трогается.

    Пересчёт идёт внутри ОДНОГО портфеля: журнал и позиции фильтруются
    по portfolio_id — сделки и позиции других портфелей не затрагиваются.

    Returns:
        Сводка для лога: updated (символ/новые количество и средняя +
        прежние значения), created, deleted — списки изменённых тикеров;
        merged — [{symbol: каноническое, merged: [склеенные варианты]}].
    """
    with get_session() as db:
        txns = (db.query(PortfolioTransaction)
                .filter(PortfolioTransaction.portfolio_id == portfolio_id)
                .order_by(PortfolioTransaction.traded_at,
                          PortfolioTransaction.id)
                .all())
        positions = {p.symbol: p for p in db.query(Position)
                     .filter(Position.portfolio_id == portfolio_id).all()}

        # Написания и число сделок в журнале по каждому — по ним выбирается
        # канонический символ группы; все написания позиций — кандидаты
        # на склейку
        journal_counts: dict[str, int] = {}
        journal_variants: dict[str, set[str]] = {}
        for t in txns:
            journal_counts[t.symbol] = journal_counts.get(t.symbol, 0) + 1
            journal_variants.setdefault(base_ticker(t.symbol), set()).add(t.symbol)
        position_variants: dict[str, list[str]] = {}
        for sym in positions:
            position_variants.setdefault(base_ticker(sym), []).append(sym)

        updated: list[dict] = []
        created: list[dict] = []
        deleted: list[str] = []
        merged: list[dict] = []
        canonical_by_base: dict[str, str] = {}
        # Секторы для канонических позиций, которых ещё нет: пересчёт создаст
        # их из журнала, а реальный сектор возьмёт из склеенного варианта
        synthetic_sectors: dict[str, str] = {}

        # Склейка дублей написания — только у тикеров, которые и так
        # пересчитываются по журналу (базы journal_variants). Вариант без
        # своих записей документируется синтетической покупкой: стакан
        # становится полным, повторный пересчёт ничего не теряет
        for base in sorted(journal_variants):
            journal_syms = sorted(journal_variants[base])
            existing_syms = [s for s in journal_syms if s in positions]
            # Каноническое написание: существующая позиция; при нескольких —
            # с наибольшим числом сделок в журнале (ничья — алфавит);
            # позиций нет — лексикографически первое из журнала
            pool = existing_syms or journal_syms
            canonical = sorted(
                pool, key=lambda s: (-journal_counts.get(s, 0), s))[0]
            canonical_by_base[base] = canonical

            fold_syms = [s for s in position_variants.get(base, [])
                         if s != canonical and s in positions]
            if not fold_syms:
                continue
            merged.append({"symbol": canonical, "merged": sorted(fold_syms)})
            sector_candidates = [positions[s] for s in fold_syms
                                 if (positions[s].sector or "").strip()
                                 and positions[s].sector != SECTOR_UNSPECIFIED]
            canonical_pos = positions.get(canonical)
            # Сектор канонической позиции сохраняется; если там «Не указан»,
            # а у склеенного варианта он указан — берём реальный
            if (canonical_pos is not None and sector_candidates
                    and ((canonical_pos.sector or "").strip() == SECTOR_UNSPECIFIED)):
                canonical_pos.sector = sector_candidates[0].sector
            elif canonical_pos is None and sector_candidates:
                # Каноническую позицию создаст пересчёт — сектор берём
                # из варианта, запоминая его для шага пересчёта ниже
                synthetic_sectors[canonical] = sector_candidates[0].sector
            for s in fold_syms:
                variant = positions[s]
                if s in journal_variants[base]:
                    continue  # история варианта уже в стакане
                if variant.quantity > 0 and variant.avg_price > 0:
                    # Документируем ручной остаток покупкой от текущего
                    # момента (журнал только пополняется; в модалке сделок
                    # и метках на графике это будет честная покупка)
                    db.add(PortfolioTransaction(
                        portfolio_id=portfolio_id,
                        symbol=canonical, side="buy",
                        quantity=variant.quantity, price=variant.avg_price))

        # Переигрывание сделок по базовому тикеру — {base: {quantity,
        # avg_price, realized}} (см. _replay_transactions). Перечитываем
        # журнал: в него могли добавиться синтетические покупки
        # склейки — они тоже должны попасть в стакан (фильтр по портфелю
        # обязателен и здесь: без него в реплей попали бы сделки чужих
        # портфелей, для которых нет канонического написания)
        db.flush()
        txns = (db.query(PortfolioTransaction)
                .filter(PortfolioTransaction.portfolio_id == portfolio_id)
                .order_by(PortfolioTransaction.traded_at,
                          PortfolioTransaction.id)
                .all())
        replay = _replay_transactions(txns)

        for base in sorted(replay):
            canonical = canonical_by_base[base]
            quantity = round(replay[base]["quantity"], 10)
            avg_price = round(replay[base]["avg_price"], 10)
            position = positions.get(canonical)
            fold_syms = [s for s in position_variants.get(base, [])
                         if s != canonical and s in positions]

            if quantity <= 1e-9:
                # Полный выход в моменте: удаляется каноническая позиция,
                # вместе с ней — варианты-дубли (влиты в стакан)
                for s in position_variants.get(base, []):
                    if s in positions:
                        db.delete(positions[s])
                        if s == canonical:
                            deleted.append(s)
                continue

            if avg_price <= 0:
                # Покупок с валидной ценой нет (защитно: валидация сделки
                # требует price > 0, но журнал мог быть наполнен напрямую):
                # создавать позицию не с чем, а у существующей оставляем
                # её текущую среднюю
                if position is None:
                    for s in fold_syms:
                        db.delete(positions[s])
                    continue
                avg_price = position.avg_price

            if position is None:
                db.add(Position(portfolio_id=portfolio_id,
                                symbol=canonical, quantity=quantity,
                                avg_price=avg_price,
                                sector=synthetic_sectors.get(
                                    canonical, SECTOR_UNSPECIFIED)))
                created.append({"symbol": canonical, "quantity": quantity,
                                "avg_price": avg_price})
            elif (abs(position.quantity - quantity) > 1e-9
                    or abs(position.avg_price - avg_price) > 1e-9):
                updated.append({
                    "symbol": canonical,
                    "old_quantity": position.quantity,
                    "old_avg_price": position.avg_price,
                    "quantity": quantity,
                    "avg_price": avg_price,
                })
                position.quantity = quantity
                position.avg_price = avg_price

            # Варианты-дубли удаляются: их история влита в общий стакан,
            # а остаток (если не был в журнале) — задокументирован покупкой
            for s in fold_syms:
                db.delete(positions[s])

        # Журнал приводится к каноническим написаниям: история тикера
        # остаётся в одном месте — модалка сделок и метки на графике
        # фильтруют по exact-match символа позиции
        for t in txns:
            canonical = canonical_by_base.get(base_ticker(t.symbol))
            if canonical and t.symbol != canonical:
                t.symbol = canonical

        db.commit()
        return {"status": "ok", "updated": updated,
                "created": created, "deleted": deleted,
                "merged": merged}


def list_position_symbols() -> list[str]:
    """Символы всех позиций — лёгкий запрос без котировок.

    Для бейджа «в портфеле» в модалке алерта: полный /api/portfolio тянет
    живые цены через внешние API и может отвечать секундами, бейджу
    достаточно списка символов. Сознательно БЕЗ фильтра по портфелю:
    «тикер есть в портфеле» — факт глобальный, в каком из портфелей —
    неважно (метки сделок на графике собираются по тому же принципу).
    """
    with get_session() as db:
        rows = db.query(Position.symbol).all()
        return sorted(r[0] for r in rows)


def list_position_avg_prices() -> list[dict]:
    """Средние цены позиций без котировок: [{symbol, avg_price, quantity}].

    Для линии средней цены на графике watchlist: полный /api/portfolio
    тянет живые цены через внешние API и может отвечать секундами, линии
    достаточно сохранённой avg_price позиции. Агрегация по БАЗОВОМУ
    тикеру (base_ticker): тикер может жить в нескольких портфелях
    (составной PK positions) и в разных написаниях ('SBER' и 'MOEX:SBER');
    средняя — средневзвешенная по количеству, как доливаются покупки
    внутри одного портфеля. Символ в ответе — базовый тикер: график
    сопоставляет позиции по нему тем же способом, что и метки сделок.
    """
    with get_session() as db:
        rows = db.query(Position.symbol, Position.quantity, Position.avg_price).all()
    by_base: dict[str, dict] = {}
    for symbol, quantity, avg_price in rows:
        acc = by_base.setdefault(base_ticker(symbol), {"quantity": 0.0, "cost": 0.0})
        acc["quantity"] += quantity or 0.0
        acc["cost"] += (quantity or 0.0) * (avg_price or 0.0)
    result = []
    for base, acc in by_base.items():
        if acc["quantity"] > 0:
            result.append({
                "symbol": base,
                "quantity": acc["quantity"],
                "avg_price": acc["cost"] / acc["quantity"],
            })
    return sorted(result, key=lambda p: p["symbol"])


# === ИМЕНОВАННЫЕ ПОРТФЕЛИ (CRUD селектора, зеркала watchlist_service) ===

def _ordered_portfolios(db):
    """Строки portfolios в порядке отображения: position, затем created_at/id."""
    return (
        db.query(Portfolio)
        .order_by(Portfolio.position.asc().nullslast(),
                  Portfolio.created_at.asc(), Portfolio.id.asc())
        .all()
    )


def get_all_portfolios() -> list[dict]:
    """Все портфели с числом позиций, в порядке селектора.

    position_count — счётчик в дропдауне (как ticker_counts у watchlists):
    состав позиций фронтенд подтягивает только для активного портфеля
    (полный /api/portfolio тянет живые цены), поэтому счётчик приходит
    отдельным полем.
    """
    with get_session() as db:
        rows = _ordered_portfolios(db)
        counts = dict(
            db.query(Position.portfolio_id, func.count(Position.symbol))
            .group_by(Position.portfolio_id)
            .all()
        )
        return [
            {
                "id": r.id,
                "name": r.name,
                "position": r.position,
                "position_count": counts.get(r.id, 0),
            }
            for r in rows
        ]


def create_portfolio(portfolio_id: str, name: str) -> dict:
    """Создаёт портфель (или обновляет название существующего — upsert).

    Вызывается фронтендом сразу при создании, чтобы запись появилась в БД
    немедленно (паттерн POST /api/watchlist/create). Новый портфель
    добавляется в конец селектора (position = max+1).
    """
    portfolio_id = (portfolio_id or "").strip()
    name = (name or "").strip()
    if not name:
        raise ValueError("Пустое название портфеля")
    if not portfolio_id:
        portfolio_id = f"pf_{int(datetime.utcnow().timestamp() * 1000)}"
    with get_session() as db:
        row = db.get(Portfolio, portfolio_id)
        if row:
            row.name = name
        else:
            max_pos = db.query(func.max(Portfolio.position)).scalar()
            db.add(Portfolio(id=portfolio_id, name=name,
                             position=(max_pos + 1) if max_pos is not None else 0))
        db.commit()
        return {"status": "ok", "portfolio_id": portfolio_id, "name": name}


def rename_portfolio(portfolio_id: str, name: str) -> dict:
    """Переименовывает существующий портфель.

    Raises:
        LookupError: портфеля с таким id нет.
        ValueError: пустое название.
    """
    name = (name or "").strip()
    if not name:
        raise ValueError("Пустое название портфеля")
    with get_session() as db:
        row = db.get(Portfolio, portfolio_id)
        if not row:
            raise LookupError("Портфель не найден")
        row.name = name
        db.commit()
        return {"status": "ok", "portfolio_id": portfolio_id, "name": name}


def delete_portfolio(portfolio_id: str) -> dict:
    """Удаляет портфель вместе с его позициями и журналом сделок.

    Последний портфель удалить нельзя — UI должен всегда показывать
    хотя бы один (иначе селектор и формы остаются без контекста).

    Raises:
        LookupError: портфеля с таким id нет.
        ValueError: это последний портфель.
    """
    with get_session() as db:
        row = db.get(Portfolio, portfolio_id)
        if not row:
            raise LookupError("Портфель не найден")
        total = db.query(func.count(Portfolio.id)).scalar()
        if total <= 1:
            raise ValueError("Нельзя удалить последний портфель")
        # Каскад вручную: SQLite FK не enforced (см. Portfolio), как у
        # delete_list в watchlist_service. Выплаты — тоже исторические
        # записи портфеля, уйдут вместе с ним (позиции и сделки удалятся,
        # но их суммы нигде больше не нужны)
        n_positions = (db.query(Position)
                       .filter(Position.portfolio_id == portfolio_id)
                       .delete(synchronize_session=False))
        n_txns = (db.query(PortfolioTransaction)
                  .filter(PortfolioTransaction.portfolio_id == portfolio_id)
                  .delete(synchronize_session=False))
        n_income = (db.query(PortfolioIncome)
                    .filter(PortfolioIncome.portfolio_id == portfolio_id)
                    .delete(synchronize_session=False))
        db.delete(row)
        db.commit()
        return {"status": "ok", "portfolio_id": portfolio_id,
                "deleted_positions": n_positions, "deleted_transactions": n_txns,
                "deleted_income": n_income}


def set_portfolios_order(order_ids: list[str]) -> dict:
    """Сохраняет порядок портфелей в селекторе (аналог set_lists_order).

    Упомянутые в order_ids получают плотные позиции 0..N-1; не упомянутые
    досылаются в конец с сохранением прежнего относительного порядка.
    """
    order_ids = [str(i) for i in (order_ids or [])]
    with get_session() as db:
        known = {r.id for r in db.query(Portfolio.id).all()}
        ordered = [i for i in order_ids if i in known]
        rest = [
            r.id for r in _ordered_portfolios(db)
            if r.id not in set(ordered)
        ]
        for pos, pf_id in enumerate(ordered + rest):
            db.query(Portfolio).filter(Portfolio.id == pf_id) \
                .update({"position": pos})
        db.commit()
        return {"status": "ok", "order": ordered + rest}
