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
  • комментарий к сделке (note) пишется при добавлении, правится отдельно,
    пустая строка очищает;
  • list_position_symbols отдаёт символы позиций (бейдж «в портфеле»).

Запуск: python -m backend.tests_portfolio_transactions
"""
from datetime import datetime, timedelta

from backend.database.database import get_session
from backend.services import portfolio_service as svc
from backend.services.portfolio_service import PortfolioTransaction, Position

TEST_SYMBOLS = ["TESTTXN", "MOEX:TESTTXN", "BINANCE:TESTTXN",
                "TESTEDIT", "MOEX:TESTEDIT"]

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
      and set(mine[0]) == {"id", "symbol", "side", "quantity", "price", "note",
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

# 12. Правка записи журнала: поля меняются, позиция тикера догоняется
#     реплеем его сделок (журнал — источник истины по истории).
#     Чистый тикер TESTEDIT: его журнал состоит только из сделок п.12,
#     и ожидания по позиции не смешиваются с нетто предыдущих секций.
svc.add_transaction("TESTEDIT", "buy", 5, 100)
edit_id = svc.list_transactions(symbol="TESTEDIT")[0]["id"]
upd = svc.update_transaction(edit_id, side="buy", quantity=8, price=100,
                             traded_at=datetime(2026, 5, 15, 10, 30))
check(upd["quantity"] == 8 and upd["price"] == 100
      and upd["traded_at"] == "2026-05-15T10:30:00",
      "правка записи сохранена (количество/цена/дата, traded_at — isoformat)")
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTEDIT").first()
    check(abs(row.quantity - 8) < 1e-9 and abs(row.avg_price - 100) < 1e-9,
          "правка количества долила позицию: 8@100")

# 12.1. Правка цены покупки меняет среднюю позиции (реплей): 8@110.
svc.update_transaction(edit_id, price=110)
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTEDIT").first()
    check(abs(row.quantity - 8) < 1e-9 and abs(row.avg_price - 110) < 1e-9,
          "правка цены покупки: средняя позиции пересчитана (8@110)")

# 12.2. Правка side переворачивает сделку: продажа 3@120 -> покупка 3@120,
#       нетто 11, средняя (8*110 + 3*120)/11.
svc.add_transaction("TESTEDIT", "sell", 3, 120)
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTEDIT").first()
    check(abs(row.quantity - 5) < 1e-9 and abs(row.avg_price - 110) < 1e-9,
          "продажа 3@120 уменьшила позицию: 5@110")
sell_id = [t for t in svc.list_transactions(symbol="TESTEDIT")
           if t["side"] == "sell"][0]["id"]
upd = svc.update_transaction(sell_id, side="buy")
check(upd["side"] == "buy" and upd["position_symbol"] == "TESTEDIT",
      "правка side: продажа стала покупкой")
with get_session() as db:
    row = db.query(P).filter_by(symbol="TESTEDIT").first()
    expected_avg = (8 * 110 + 3 * 120) / 11
    check(abs(row.quantity - 11) < 1e-9
          and abs(row.avg_price - expected_avg) < 1e-9,
          f"после переворота позиции: 11@{round(expected_avg, 4)}")

# 12.3. Правка в полный выход: продажа 11 — позиция удалена.
upd = svc.update_transaction(sell_id, side="sell", quantity=11)
check(upd["position_symbol"] is None,
      "правка в полный выход: позиция закрыта (position_symbol None)")
with get_session() as db:
    check(db.query(P).filter_by(symbol="TESTEDIT").first() is None,
          "правка в полный выход удалила позицию")

# 12.4. Отклонения: несуществующая запись, ни одного поля, qty/price <= 0,
#       некорректный side.
for txn_id, kwargs, exc_type, msg in [
    (999999, dict(side="buy"), LookupError, "правка несуществующей записи отклоняется"),
    (edit_id, {}, ValueError, "правка без полей отклоняется"),
    (edit_id, dict(quantity=0), ValueError, "правка количества 0 отклоняется"),
    (edit_id, dict(price=-1), ValueError, "правка цены -1 отклоняется"),
    (edit_id, dict(side="hold"), ValueError, "правка side 'hold' отклоняется"),
]:
    try:
        svc.update_transaction(txn_id, **kwargs)
        check(False, msg)
    except exc_type:
        check(True, msg)
with get_session() as db:
    row = (db.query(PortfolioTransaction)
           .filter(PortfolioTransaction.id == edit_id).first())
    check(row.quantity == 8 and row.price == 110 and row.side == "buy",
          "отклонённые правки запись не изменили (8@110 buy)")

# 13. Комментарий к сделке (note): необязательное поле журнала — пишется при
#     добавлении (пробелы по краям срезаются), возвращается в записи, правится
#     отдельно от остальных полей, пустая строка очищает; на позицию не влияет.
noted = svc.add_transaction("TESTTXN", "buy", 1, 300, note="  доливка  ")
check(noted.get("note") == "доливка", "комментарий записан и обрезан по краям")
plain = svc.add_transaction("TESTTXN", "buy", 1, 300)
check("note" in plain and plain.get("note") is None, "без комментария — note = None в ответе")
upd = svc.update_transaction(noted["id"], note="стоп")
check(upd.get("note") == "стоп" and upd.get("quantity") == 1 and upd.get("price") == 300,
      "правка только комментария не трогает количество и цену")
upd = svc.update_transaction(noted["id"], note="")
check(upd.get("note") is None, "пустая строка очищает комментарий")
upd = svc.update_transaction(noted["id"], note="   ")
check(upd.get("note") is None, "одни пробелы — тоже «без комментария»")
with get_session() as db:
    row = db.get(PortfolioTransaction, noted["id"])
    check(row is not None and row.note is None, "очищенный комментарий сохранён в журнале")
svc.update_transaction(noted["id"], note="итог")
with get_session() as db:
    row = db.get(PortfolioTransaction, noted["id"])
    listed = [t for t in svc.list_transactions(symbol="TESTTXN") if t["id"] == noted["id"]]
    check(row is not None and row.note == "итог" and listed and listed[0]["note"] == "итог",
          "list_transactions отдаёт комментарий записи")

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
