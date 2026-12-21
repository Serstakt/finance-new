"""Проверка журнала сделок портфеля (portfolio_transactions).

Сценарии пользователя:
  • запись сделки «Покупка» создаёт позицию и доливает по средневзвешенной;
  • «Продажа» уменьшает количество, ноль — удаляет позицию;
  • продажа без позиции отклоняется, некорректные поля отклоняются;
  • ввод с префиксом 'MOEX:' нормализуется: акции РФ хранятся и ищутся
    под голым тикером (TESTTXN, а не MOEX:TESTTXN);
  • форма «Добавить позицию» (add_position) и удаление позиции
    (remove_position) сами пишут сделку в журнал — история полная;
  • add_position с тикером в другом написании (BINANCE:TESTTXN при живой
    TESTTXN) объединяется в существующую позицию по средневзвешенной
    (merged_from в ответе, сделка в журнале под её символом); то же
    написание доливает как обычно, без мерджа;
  • журнал отдаётся списком (новые сверху) с фильтром по тикеру;
  • list_position_symbols отдаёт символы позиций (бейдж «в портфеле»).

Запуск: python -m backend.tests_portfolio_transactions
"""
from datetime import datetime, timedelta

from backend.database.database import get_session
from backend.services import portfolio_service as svc
from backend.services.portfolio_service import PortfolioTransaction, Position

TEST_SYMBOLS = ["TESTTXN", "MOEX:TESTTXN", "BINANCE:TESTTXN"]

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# --- Чистим таблицы, которые трогаем ---------------------------------------
with get_session() as db:
    db.query(PortfolioTransaction).filter(
        PortfolioTransaction.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.query(Position).filter(
        Position.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.commit()


# 1. base_ticker: связка портфеля/алертов/графика по базовому тикеру.
check(svc.base_ticker("MOEX:SBER") == "SBER", "base_ticker снимает префикс MOEX:")
check(svc.base_ticker("BINANCE:BTCUSDT") == "BTCUSDT", "base_ticker снимает префикс BINANCE:")
check(svc.base_ticker("sber") == "SBER", "base_ticker приводит к верхнему регистру")
check(svc.base_ticker("SBER") == "SBER", "base_ticker: символ без префикса не меняется")

# 2. Покупка создаёт позицию.
txn1 = svc.add_transaction("TESTTXN", "buy", 10, 250)
check(txn1["side"] == "buy" and txn1["quantity"] == 10 and txn1["price"] == 250,
      "покупка записана в журнал с введёнными полями")
check(txn1["traded_at"] is not None, "traded_at проставлен по умолчанию")
pos = [p for p in svc.list_position_symbols() if p == "TESTTXN"]
check(pos == ["TESTTXN"], "покупка создала позицию TESTTXN")

# 3. Вторая покупка доливает по средневзвешенной (10@250 + 5@310 = 15@270).
svc.add_transaction("TESTTXN", "buy", 5, 310)
portfolio = _portfolio = None  # noqa: F841 — ниже идёт прямой запрос к БД
with get_session() as db:
    from backend.services.portfolio_service import Position as P
    row = db.query(P).filter_by(symbol="TESTTXN").first()
    check(abs(row.quantity - 15) < 1e-9, "количество после доливки: 15")
    check(abs(row.avg_price - 270) < 1e-9, "средняя после доливки: (10*250+5*310)/15 = 270")

# 4. Продажа уменьшает количество, средняя не меняется; ноль удаляет позицию.
svc.add_transaction("TESTTXN", "sell", 5, 300)
with get_session() as db:
    from backend.services.portfolio_service import Position as P
    row = db.query(P).filter_by(symbol="TESTTXN").first()
    check(abs(row.quantity - 10) < 1e-9, "продажа уменьшила количество: 10")
    check(abs(row.avg_price - 270) < 1e-9, "средняя цена при продаже не изменилась")
svc.add_transaction("TESTTXN", "sell", 10, 300)
with get_session() as db:
    from backend.services.portfolio_service import Position as P
    check(db.query(P).filter_by(symbol="TESTTXN").first() is None,
          "продажа в ноль удалила позицию")

# 5. Отклонения: продажа без позиции, плохой side, количество/цена <= 0.
for args, msg in [
    (("TESTTXN", "sell", 1, 100), "продажа без позиции отклоняется"),
    (("TESTTXN", "hold", 1, 100), "неизвестный side отклоняется"),
    (("TESTTXN", "buy", 0, 100), "количество 0 отклоняется"),
    (("TESTTXN", "buy", 1, 0), "цена 0 отклоняется"),
]:
    try:
        svc.add_transaction(*args)
        check(False, msg)
    except ValueError:
        check(True, msg)

# 6. traded_at от пользователя сохраняется как передан (дата из формы).
#    Ввод с префиксом 'MOEX:' нормализуется: акции РФ хранятся без него
#    (_strip_moex_prefix), позиция и запись журнала — под голым тикером.
traded = datetime(2026, 5, 15, 10, 30)
svc.add_transaction("MOEX:TESTTXN", "buy", 3, 100, traded_at=traded)
with get_session() as db:
    row = (db.query(PortfolioTransaction)
           .filter(PortfolioTransaction.symbol == "MOEX:TESTTXN").first())
    check(row is None, "журнал не хранит написание с префиксом 'MOEX:'")
    row = (db.query(PortfolioTransaction)
           .filter(PortfolioTransaction.symbol == "TESTTXN",
                   PortfolioTransaction.side == "buy",
                   PortfolioTransaction.quantity == 3).first())
    check(row is not None and row.traded_at == traded,
          "сделка 'MOEX:TESTTXN' записана под голым тикером, traded_at сохранён")
    check(db.query(P).filter_by(symbol="TESTTXN").first() is not None,
          "покупка 'MOEX:TESTTXN' создала позицию TESTTXN")

# 7. add_position (форма «Добавить позицию») сама пишет покупку в журнал,
#    а тикер в другом написании (BINANCE:TESTTXN при живой TESTTXN,
#    тот же base_ticker) объединяется в существующую позицию: количество
#    суммируется, средняя средневзвешенная (3@100 + 2@50000 = 5@20060),
#    сделка пишется под оставшимся написанием, merged_from в ответе.
import asyncio
result = asyncio.run(svc.add_position("BINANCE:TESTTXN", 2, 50000, "Другое"))
check(result.get("status") == "ok" and result.get("symbol") == "TESTTXN",
      "add_position отработала, позиция осталась под существующим написанием")
check(result.get("merged_from") == "BINANCE:TESTTXN",
      "add_position сообщила о мердже (merged_from)")
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTTXN").first()
    check(row is not None and abs(row.quantity - 5) < 1e-9
          and abs(row.avg_price - 20060) < 1e-9,
          "мердж: 3@100 + 2@50000 = 5 @ 20060")
    rows = (db.query(PortfolioTransaction)
            .filter(PortfolioTransaction.symbol == "TESTTXN").all())
    merged_buy = [r for r in rows if r.quantity == 2 and r.price == 50000]
    check(len(merged_buy) == 1 and merged_buy[0].side == "buy",
          "форма добавления записала покупку в журнал под существующим символом")
    check(db.query(P).filter_by(symbol="BINANCE:TESTTXN").first() is None,
          "второй строки (BINANCE:TESTTXN) не появилось")

# 8. remove_position пишет продажу в журнал (позиция закрывается полностью).
#    Имя с префиксом 'MOEX:' тоже находится: поиск нормализует ввод.
result = asyncio.run(svc.remove_position("MOEX:TESTTXN"))
check(result.get("status") == "ok", "remove_position отработала (ввод с 'MOEX:')")
with get_session() as db:
    rows = (db.query(PortfolioTransaction)
            .filter(PortfolioTransaction.symbol == "TESTTXN").all())
    sells = [r for r in rows if r.side == "sell"]
    # продажи: 5@300 и 10@300 из п.4 плюс полная продажа 5 при удалении
    check(len(sells) == 3 and abs(sum(r.quantity for r in sells) - 20) < 1e-9,
          "удаление позиции записало полную продажу в журнал")

# 9. list_transactions: новые сверху, фильтр по тикеру, поля словаря.
all_txns = svc.list_transactions()
check(all(t["traded_at"] >= all_txns[i + 1]["traded_at"] for i, t in enumerate(all_txns[:-1])),
      "журнал отсортирован по времени: новые сверху")
mine = svc.list_transactions(symbol="MOEX:TESTTXN")
check(len(mine) == 7 and all(t["symbol"] == "TESTTXN" for t in mine)
      and set(mine[0]) == {"id", "symbol", "side", "quantity", "price",
                           "traded_at", "created_at", "portfolio_id"},
      "фильтр по тикеру (все сделки TESTTXN, ввод с 'MOEX:' нормализован) "
      "и формат записи (поля словаря)")
check(len(svc.list_transactions(symbol="BINANCE:TESTTXN")) == 0,
      "написания одного тикера живут под одной записью в журнале (мердж)")

# 10. Удаление записи журнала: строка уходит, позиция не пересчитывается.
svc.add_transaction("MOEX:TESTTXN", "buy", 7, 200)
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTTXN").first()
    check(abs(row.quantity - 7) < 1e-9, "покупка создала позицию 7 шт")
# 10.1. То же написание через форму доливает как обычно, БЕЗ мерджа
#       (7@200 + 2@300 = 9 @ 222.2222), merged_from не приходит.
result = asyncio.run(svc.add_position("MOEX:TESTTXN", 2, 300))
check(result.get("status") == "ok" and result.get("symbol") == "TESTTXN"
      and "merged_from" not in result,
      "add_position того же написания: без merged_from")
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTTXN").first()
    check(abs(row.quantity - 9) < 1e-9 and abs(row.avg_price - 2000 / 9) < 1e-6,
          "доливка того же написания: 9 @ 222.2222")
before_cnt = len(svc.list_transactions())
txn_id = svc.list_transactions(symbol="MOEX:TESTTXN")[0]["id"]
result = svc.delete_transaction(txn_id)
check(result.get("status") == "ok", "delete_transaction вернула ok")
check(len(svc.list_transactions()) == before_cnt - 1, "запись журнала удалена")
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTTXN").first()
    check(abs(row.quantity - 9) < 1e-9, "позиция после удаления записи не изменилась")
try:
    svc.delete_transaction(txn_id)
    check(False, "повторное удаление той же записи отклоняется")
except LookupError:
    check(True, "повторное удаление той же записи отклоняется")

# 11. list_position_symbols отражает итог позиций.
check("TESTTXN" in svc.list_position_symbols(),
      "позиция TESTTXN жива после удаления записи журнала")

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
