import asyncio
from datetime import datetime

from sqlalchemy import Column, String, Float, Integer, DateTime
from backend.database.database import Base, engine, get_session, safe_create_all
from backend.services import moex_service, crypto_service, us_service
from backend.services.report_metrics_service import sector_for_symbol


class Position(Base):
    __tablename__ = 'positions'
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
    traded_at = Column(DateTime, nullable=False, default=datetime.utcnow, index=True)
    created_at = Column(DateTime, default=datetime.utcnow)


safe_create_all()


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

    Портфель хранит символы как их ввёл пользователь (часто без 'MOEX:'),
    а watchlist/алерты — с префиксом. Связки «в позиции есть алерт» /
    «тикер есть в портфеле» и метки сделок на графике сравнивают базовые
    тикеры, поэтому работают без миграции данных.
    """
    s = (symbol or "").replace(" ", "").upper()
    return s.rsplit(":", 1)[-1]


def _txn_to_dict(t: PortfolioTransaction) -> dict:
    return {
        "id": t.id,
        "symbol": t.symbol,
        "side": t.side,
        "quantity": t.quantity,
        "price": t.price,
        "traded_at": t.traded_at.isoformat() if t.traded_at else None,
        "created_at": t.created_at.isoformat() if t.created_at else None,
    }


async def _fetch_position_prices(clean_symbols: list[str]) -> dict[str, float]:
    """Цены для символов позиций — батчами, а не по запросу на тикер.

    Символы группируются по источникам (та же логика, что у /api/prices/batch):
    MOEX-тикеры — с префиксом 'MOEX:' и без (позиция хранит символ как ввели,
    обычно без префикса) — одним снапшотом доски через fetch_moex_prices_batch,
    крипта ('BINANCE:...') — одним батчем CoinGecko, акции США ('US:...') —
    батчем Yahoo spark, индексы/форекс/фьючерсы ('USIDX:...') — тем же батчем
    spark с другим префиксом; группы идут параллельно.
    Возвращает {clean_symbol: price}; символы без ответа (источник упал,
    тикер не найден) в словаре отсутствуют — вызывающий оставит avg_price.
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
                out[clean_symbol] = data["price"]
    return out


async def get_portfolio_with_pnl() -> dict:
    with get_session() as db:
        positions = db.query(Position).all()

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
        current_price = prices.get(clean_symbol, pos.avg_price)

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
            "sector": pos.sector
        })

    total_pnl = total_value - total_invested
    total_pnl_pct = (total_pnl / total_invested * 100) if total_invested > 0 else 0

    # Доля позиции в портфеле («% от портфеля») — от общей текущей стоимости
    for item in result:
        weight = (item["quantity"] * item["current_price"] / total_value * 100) if total_value > 0 else 0
        item["weight_pct"] = round(weight, 2)

    return {
        "positions": result,
        "total_value": round(total_value, 2),
        "total_invested": round(total_invested, 2),
        "total_pnl": round(total_pnl, 2),
        "total_pnl_pct": round(total_pnl_pct, 2)
    }


async def add_position(symbol: str, quantity: float, avg_price: float, sector: str | None = None) -> dict:
    clean_symbol = symbol.replace(" ", "").upper()
    # Сектор не указан (форма шлёт пустое/«Не указан» по умолчанию) —
    # пробуем справочник отчётности: режим «По секторам» должен работать
    # без ручного ввода. Явно выбранный сектор всегда главнее.
    if not sector or sector == SECTOR_UNSPECIFIED:
        sector = portfolio_sector_for_symbol(clean_symbol) or SECTOR_UNSPECIFIED
    try:
        with get_session() as db:
            positions = sorted(db.query(Position).all(), key=lambda p: p.symbol)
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
                db.add(Position(symbol=clean_symbol, quantity=quantity, avg_price=avg_price, sector=sector))

            # Добавление позиции через форму — это покупка: фиксируем в журнале
            # сделок (история должна быть полной, кем бы ни была записана
            # сделка — формой «Добавить позицию» или модалкой сделок).
            # При мердже пишем под оставшимся написанием — история тикера
            # остаётся в одном месте (модалка сделок фильтрует exact-match)
            txn_symbol = existing.symbol if existing else clean_symbol
            db.add(PortfolioTransaction(symbol=txn_symbol, side="buy",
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


async def remove_position(symbol: str) -> dict:
    # Очищаем символ от пробелов и приводим к верхнему регистру
    clean_symbol = symbol.replace(" ", "").upper()
    print(f"🗑️ Попытка удалить позицию: '{clean_symbol}' (исходный: '{symbol}')")

    with get_session() as db:
        # Ищем позицию
        position = db.query(Position).filter_by(symbol=clean_symbol).first()

        if position:
            print(f"   ✅ Найдена позиция: {position.symbol}")
            # Удаление позиции — полный выход: пишем в журнал продажу по
            # средней цене (точную цену выхода знает только пользователь —
            # для неё есть модалка сделок; здесь фиксируем сам факт выхода,
            # чтобы история не теряла закрытые позиции)
            db.add(PortfolioTransaction(symbol=clean_symbol, side="sell",
                                        quantity=position.quantity,
                                        price=position.avg_price))
            db.delete(position)
            db.commit()
            print(f"   ✅ Позиция удалена")
            return {"status": "ok", "symbol": clean_symbol}
        else:
            print(f"   ❌ Позиция '{clean_symbol}' не найдена в базе данных")
            # Попробуем найти все позиции для отладки
            all_positions = db.query(Position).all()
            print(f"   📋 Все позиции в базе: {[p.symbol for p in all_positions]}")
            return {"status": "error", "message": f"Position {clean_symbol} not found"}


def update_position(symbol: str, quantity: float | None = None,
                    avg_price: float | None = None,
                    sector: str | None = None) -> dict:
    """Правит позицию напрямую (ручная сверка с брокером).

    Количество/средняя цена перезаписываются как введено — без средневзвешенного
    долива и без записи в журнал сделок: это корректировка, а не рыночная
    сделка (журнал — история сделок, метки на графике от неё не растут).
    None = поле не менять; так редактируется и сектор, который доливка
    через модалку сделок ставит в «Не указан».

    Raises:
        LookupError: позиции с таким символом нет.
        ValueError: не передано ни одного поля, количество/цена <= 0
            или сектор — пустая строка.
    """
    clean_symbol = symbol.replace(" ", "").upper()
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
        position = db.query(Position).filter_by(symbol=clean_symbol).first()
        if position is None:
            raise LookupError(f"Позиция {clean_symbol} не найдена")
        if quantity is not None:
            position.quantity = quantity
        if avg_price is not None:
            position.avg_price = avg_price
        if sector is not None:
            position.sector = str(sector).strip()
        db.commit()
        return {
            "symbol": clean_symbol,
            "quantity": position.quantity,
            "avg_price": position.avg_price,
            "sector": position.sector,
        }


def add_transaction(symbol: str, side: str, quantity: float, price: float,
                    traded_at: datetime | None = None) -> dict:
    """Записывает сделку в журнал и синхронно обновляет позицию (одна транзакция).

    Покупка: доливает в позицию по средневзвешенной цене — как add_position;
    позиции может не быть, тогда она создаётся. Продажа: уменьшает количество,
    средняя цена не меняется; количество уходит в ноль — позиция удаляется.
    Продажа без позиции отклоняется (endpoint вернёт 400): журнал должен
    отражать реальные сделки, а не корректировки несуществующих позиций.

    Raises:
        ValueError: некорректный side, количество/цена <= 0 или продажа
            по тикеру, которого нет в портфеле.
    """
    clean_symbol = symbol.replace(" ", "").upper()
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

    with get_session() as db:
        position = db.query(Position).filter_by(symbol=clean_symbol).first()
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
                db.add(Position(symbol=clean_symbol, quantity=quantity,
                                avg_price=price, sector="Не указан"))
        else:
            position.quantity -= quantity
            if position.quantity <= 1e-9:
                db.delete(position)

        txn = PortfolioTransaction(symbol=clean_symbol, side=side,
                                   quantity=quantity, price=price,
                                   traded_at=traded_at)
        db.add(txn)
        db.commit()
        db.refresh(txn)
        return _txn_to_dict(txn)


def list_transactions(symbol: str | None = None,
                      limit: int = 500) -> list[dict]:
    """Журнал сделок, новые сверху; опционально по одному тикеру.

    Возвращает записи в исходном виде — фильтрацию по базовому тикеру
    (позиция может храниться без префикса 'MOEX:') делает фронтенд,
    который знает, в каком виде пользователь вводил символ.
    """
    with get_session() as db:
        q = db.query(PortfolioTransaction)
        if symbol:
            q = q.filter(PortfolioTransaction.symbol == symbol.replace(" ", "").upper())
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


def recalculate_positions_from_journal() -> dict:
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

    Returns:
        Сводка для лога: updated (символ/новые количество и средняя +
        прежние значения), created, deleted — списки изменённых тикеров;
        merged — [{symbol: каноническое, merged: [склеенные варианты]}].
    """
    with get_session() as db:
        txns = (db.query(PortfolioTransaction)
                .order_by(PortfolioTransaction.traded_at,
                          PortfolioTransaction.id)
                .all())
        positions = {p.symbol: p for p in db.query(Position).all()}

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
                        symbol=canonical, side="buy",
                        quantity=variant.quantity, price=variant.avg_price))

        # Переигрывание сделок по базовому тикеру: {base: (quantity, avg_price)}.
        # Перечитываем журнал: в него могли добавиться синтетические покупки
        # склейки — они тоже должны попасть в стакан
        db.flush()
        txns = (db.query(PortfolioTransaction)
                .order_by(PortfolioTransaction.traded_at,
                          PortfolioTransaction.id)
                .all())
        replay: dict[str, tuple[float, float]] = {}
        for t in txns:
            base = base_ticker(t.symbol)
            qty, avg = replay.get(base, (0.0, 0.0))
            if t.side == "buy":
                total = qty + t.quantity
                if t.price > 0:  # защитно: валидация сделки требует price > 0
                    avg = (qty * avg + t.quantity * t.price) / total
                replay[base] = (total, avg)
            elif t.side == "sell":
                qty -= t.quantity
                if qty <= 1e-9:
                    # Полный выход в моменте: средняя обнуляется, следующие
                    # покупки начинают позицию с чистого листа
                    qty, avg = 0.0, 0.0
                replay[base] = (qty, avg)

        for base in sorted(replay):
            canonical = canonical_by_base[base]
            quantity = round(replay[base][0], 10)
            avg_price = round(replay[base][1], 10)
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
                db.add(Position(symbol=canonical, quantity=quantity,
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
    достаточно списка символов.
    """
    with get_session() as db:
        rows = db.query(Position.symbol).all()
        return sorted(r[0] for r in rows)
