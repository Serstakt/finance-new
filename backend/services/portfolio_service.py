from datetime import datetime

from sqlalchemy import Column, String, Float, Integer, DateTime
from backend.database.database import Base, engine, get_session, safe_create_all
from backend.services import moex_service, crypto_service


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


async def get_portfolio_with_pnl() -> dict:
    with get_session() as db:
        positions = db.query(Position).all()

    result = []
    total_value = 0
    total_invested = 0

    print("\n=== НАЧАЛО РАСЧЕТА ПОРТФЕЛЯ ===")
    for pos in positions:
        # 1. Очищаем символ от пробелов и приводим к верхнему регистру
        clean_symbol = pos.symbol.replace(" ", "").upper()
        print(f"➡️ Обработка: {clean_symbol} | Кол-во: {pos.quantity} | Ср. цена: {pos.avg_price}")

        current_price = pos.avg_price  # Заглушка по умолчанию

        try:
            if clean_symbol.startswith("MOEX:"):
                ticker = clean_symbol.replace("MOEX:", "")
                price_data = await moex_service.fetch_moex_price(ticker)
            elif clean_symbol.startswith("BINANCE:"):
                ticker = clean_symbol.replace("BINANCE:", "")
                price_data = await crypto_service.fetch_crypto_price(ticker)
            else:
                # Yahoo Finance не используется — считаем тикером Мосбиржи
                price_data = await moex_service.fetch_moex_price(clean_symbol)

            print(f"   📡 Ответ от API: {price_data}")

            if price_data and price_data.get("price"):
                current_price = price_data["price"]
                print(f"   ✅ Успех! Текущая цена установлена: {current_price}")
            else:
                print(f"   ⚠️ В ответе API нет ключа 'price'. Используем среднюю цену.")

        except Exception as e:
            print(f"   ❌ ОШИБКА получения цены для {clean_symbol}: {e}")

        # 2. Считаем метрики
        invested = pos.quantity * pos.avg_price
        current_val = pos.quantity * current_price
        pnl = current_val - invested
        pnl_pct = (pnl / invested * 100) if invested > 0 else 0

        print(f"   🧮 Инвестировано: {invested} | Текущая ст-сть: {current_val} | P&L: {pnl} ({pnl_pct}%)")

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

    print(f"=== ИТОГО: P&L = {total_pnl} ({total_pnl_pct}%) ===\n")

    return {
        "positions": result,
        "total_value": round(total_value, 2),
        "total_invested": round(total_invested, 2),
        "total_pnl": round(total_pnl, 2),
        "total_pnl_pct": round(total_pnl_pct, 2)
    }


async def add_position(symbol: str, quantity: float, avg_price: float, sector: str = "Не указан") -> dict:
    clean_symbol = symbol.replace(" ", "").upper()
    try:
        with get_session() as db:
            existing = db.query(Position).filter_by(symbol=clean_symbol).first()

            if existing:
                total_qty = existing.quantity + quantity
                existing.avg_price = ((existing.quantity * existing.avg_price + quantity * avg_price) / total_qty)
                existing.quantity = total_qty
                existing.sector = sector
            else:
                db.add(Position(symbol=clean_symbol, quantity=quantity, avg_price=avg_price, sector=sector))

            # Добавление позиции через форму — это покупка: фиксируем в журнале
            # сделок (история должна быть полной, кем бы ни была записана
            # сделка — формой «Добавить позицию» или модалкой сделок)
            db.add(PortfolioTransaction(symbol=clean_symbol, side="buy",
                                        quantity=quantity, price=avg_price))

            db.commit()
            return {"status": "ok", "symbol": clean_symbol}
    except Exception as e:
        return {"status": "error", "message": str(e)}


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


def list_position_symbols() -> list[str]:
    """Символы всех позиций — лёгкий запрос без котировок.

    Для бейджа «в портфеле» в модалке алерта: полный /api/portfolio тянет
    живые цены через внешние API и может отвечать секундами, бейджу
    достаточно списка символов.
    """
    with get_session() as db:
        rows = db.query(Position.symbol).all()
        return sorted(r[0] for r in rows)
