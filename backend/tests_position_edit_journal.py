"""Ручная правка позиции (update_position) и пересчёт по журналу.

Кейс пользователя: правка GMKN 20→40 через модалку «Изменить позицию»
не касалась журнала сделок, и «Пересчитать по журналу» откатывал её к
нетто прежних сделок (20). Теперь правка документируется в журнале
корректирующими сделками — их нетто совпадает с отредактированной
позицией, и пересчёт правку сохраняет.

Сценарии:
  • правка количества при той же средней — одна дельта-сделка в журнале,
    пересчёт сохраняет правку (кейс GMKN);
  • правка только средней — закрытие по старой + переоткрытие по новой,
    пересчёт сохраняет обе величины;
  • правка количества и средней вместе — та же пара сделок;
  • уменьшение количества — дельта-продажа;
  • правка только сектора — журнал не трогается;
  • пересчёт идемпотентен: после правки менять нечего.

Запуск: python -m backend.tests_position_edit_journal
"""
from backend.database.database import get_session
from backend.services import portfolio_service as svc
from backend.services.portfolio_service import PortfolioTransaction, Position

TEST_SYMBOLS = ["EDITJA", "EDITJB", "EDITJC", "EDITJD", "EDITJE"]

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def journal(symbol):
    with get_session() as db:
        rows = (db.query(PortfolioTransaction)
                .filter(PortfolioTransaction.symbol == symbol)
                .order_by(PortfolioTransaction.id).all())
        return [(t.side, round(t.quantity, 9), round(t.price, 9)) for t in rows]


def position(symbol):
    with get_session() as db:
        row = (db.query(Position)
               .filter(Position.symbol == symbol).first())
        if row is None:
            return None
        db.refresh(row)
        return (row.symbol, round(row.quantity, 9), round(row.avg_price, 9))


# --- Чистим таблицы, которые трогаем ---------------------------------------
with get_session() as db:
    db.query(PortfolioTransaction).filter(
        PortfolioTransaction.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.query(Position).filter(
        Position.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.commit()

# 1. Кейс GMKN: позиция 20 @ 101.82 с историей в журнале, правка 20→40.
#    Раньше журнальное нетто оставалось 20 — пересчёт откатывал правку.
#    Позиция создаётся сделкой (add_transaction синхронно её заводит) —
#    как у реального GMKN: одна покупка в журнале = позиция.
svc.add_transaction("EDITJA", "buy", 20, 101.82)

res = svc.update_position("EDITJA", quantity=40)
check(res["quantity"] == 40 and res["avg_price"] == 101.82,
      "правка количества: позиция 40 @ 101.82")
check(res["documented"] == [{"side": "buy", "quantity": 20, "price": 101.82}],
      "правка количества: одна дельта-сделка buy 20 @ 101.82")
check(journal("EDITJA") == [("buy", 20, 101.82), ("buy", 20, 101.82)],
      "журнал: старая сделка + корректирующая дельта")

recalc = svc.recalculate_positions_from_journal()
check(position("EDITJA") == ("EDITJA", 40, 101.82),
      "пересчёт по журналу НЕ откатывает правку (главный регресс кейса GMKN)")
check(not any(u["symbol"] == "EDITJA" for u in recalc["updated"]),
      "пересчёт: EDITJA в списке изменений не значится — позиции согласованы")

# 2. Правка только средней: закрытие по старой + переоткрытие по новой.
svc.add_transaction("EDITJB", "buy", 20, 100)
res = svc.update_position("EDITJB", avg_price=95)
check(res["quantity"] == 20 and res["avg_price"] == 95,
      "правка средней: позиция 20 @ 95")
check(res["documented"] == [{"side": "sell", "quantity": 20, "price": 100},
                            {"side": "buy", "quantity": 20, "price": 95}],
      "правка средней: пара сделок закрытие+переоткрытие")
svc.recalculate_positions_from_journal()
check(position("EDITJB") == ("EDITJB", 20, 95),
      "пересчёт: правка средней переживает пересчёт")

# 3. Правка количества и средней вместе: та же пара, реплей даёт ровно ввод.
svc.add_transaction("EDITJC", "buy", 10, 100)
res = svc.update_position("EDITJC", quantity=30, avg_price=120)
check(res["quantity"] == 30 and res["avg_price"] == 120,
      "правка количества+средней: позиция 30 @ 120")
check(res["documented"] == [{"side": "sell", "quantity": 10, "price": 100},
                            {"side": "buy", "quantity": 30, "price": 120}],
      "правка количества+средней: пара сделок")
svc.recalculate_positions_from_journal()
check(position("EDITJC") == ("EDITJC", 30, 120),
      "пересчёт: совместная правка переживает пересчёт")

# 4. Уменьшение количества при той же средней — дельта-продажа.
svc.add_transaction("EDITJD", "buy", 40, 50)
res = svc.update_position("EDITJD", quantity=25)
check(res["quantity"] == 25 and res["avg_price"] == 50,
      "уменьшение количества: позиция 25 @ 50")
check(res["documented"] == [{"side": "sell", "quantity": 15, "price": 50}],
      "уменьшение количества: дельта-продажа 15 @ 50")
svc.recalculate_positions_from_journal()
check(position("EDITJD") == ("EDITJD", 25, 50),
      "пересчёт: уменьшение переживает пересчёт")

# 5. Правка только сектора: журнал не трогается, позиция без сделок
#    пересчётом не задевается.
with get_session() as db:
    db.add(Position(symbol="EDITJE", quantity=5, avg_price=10, sector="Не указан"))
    db.commit()
before = journal("EDITJE")
res = svc.update_position("EDITJE", sector="Другое")
check(res["sector"] == "Другое" and res["documented"] == [],
      "правка сектора: журнал не документируется")
check(journal("EDITJE") == before, "правка сектора: журнал не изменился")
svc.recalculate_positions_from_journal()
check(position("EDITJE") == ("EDITJE", 5, 10),
      "пересчёт: позиция без сделок в журнале не тронута")

# 6. Идемпотентность: повторный пересчёт после всех правок ничего не меняет.
again = svc.recalculate_positions_from_journal()
check(not again["updated"] and not again["created"]
      and not again["deleted"] and not again["merged"],
      "повторный пересчёт: изменений нет")

# --- Уборка за собой --------------------------------------------------------
with get_session() as db:
    db.query(PortfolioTransaction).filter(
        PortfolioTransaction.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.query(Position).filter(
        Position.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.commit()

print()
if failures:
    print(f"ИТОГО: {failures} проверок провалено")
    raise SystemExit(1)
print("ИТОГО: все проверки пройдены")
