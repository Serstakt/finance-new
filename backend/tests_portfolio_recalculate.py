"""Пересчёт позиций из журнала сделок (recalculate_positions_from_journal).

Сценарии (по реальным кейсам пользователя):
  • расхождение «позиция vs журнал» — позиция, задвоенная вводом истории
    до появления журнала (кейс RTKM 80 vs 70), пересчёт приводит её
    к нетто и средневзвешенной покупок;
  • ноль по тикеру при живой позиции — позиция удаляется (кейс IRAO);
  • тикер есть в журнале, но позиции нет — создаётся;
  • позиция без записей в журнале — не трогается;
  • полное закрытие и переоткрытие (кейс RAGR): покупки после полного
    выхода начинаются со своей средней, покупки закрытой позиции в неё
    не попадают;
  • дубли написания (SBER + MOEX:SBER): позиции-варианты одного базового
    тикера склеиваются в каноническую (сумма количеств, средневзвешенная
    средняя, сектор наследуется), варианты удаляются, журнал переписывается
    на канонический символ;
  • повторный пересчёт идемпотентен (изменений больше нет).

Запуск: python -m backend.tests_portfolio_recalculate
"""
from datetime import datetime

from backend.database.database import get_session
from backend.services import portfolio_service as svc
from backend.services.portfolio_service import PortfolioTransaction, Position

TEST_SYMBOLS = ["RECALCA", "RECALCB", "RECALCC", "RECALCD", "RECALCE",
                "MERGAA", "MOEX:MERGAA", "MERGAB", "MOEX:MERGAB"]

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


# 1. Кейс RTKM: позиция заведена до журнала (10 @ 36.56), затем история
#    внесена в журнал повторно (10 + 90 - 30) — позиция раздулаcь до 80.
with get_session() as db:
    db.add(Position(symbol="RECALCA", quantity=10, avg_price=36.56,
                    sector="Не указан"))
    db.commit()
svc.add_transaction("RECALCA", "buy", 10, 36.56)   # повторный ввод первой покупки
svc.add_transaction("RECALCA", "buy", 90, 36.56)
svc.add_transaction("RECALCA", "sell", 30, 42.65)  # позиция стала 80 @ 36.56

# 2. Кейс IRAO: в журнале полный выход, но позиция осталась (воркер со
#    старым кодом записал сделку без синхронизации позиции).
svc.add_transaction("RECALCB", "buy", 5, 100)      # создал позицию 5 @ 100
with get_session() as db:
    db.add(PortfolioTransaction(symbol="RECALCB", side="sell", quantity=5,
                                price=110, traded_at=datetime.utcnow()))
    db.commit()  # продажа в журнал без обновления позиции

# 3. Тикер есть в журнале, позиции нет: net 7 - 2 = 5, средняя 10.
with get_session() as db:
    db.add(PortfolioTransaction(symbol="RECALCC", side="buy", quantity=7,
                                price=10, traded_at=datetime.utcnow()))
    db.add(PortfolioTransaction(symbol="RECALCC", side="sell", quantity=2,
                                price=12, traded_at=datetime.utcnow()))
    db.commit()

# 4. Позиция без записей в журнале (заведена до его появления).
with get_session() as db:
    db.add(Position(symbol="RECALCD", quantity=3, avg_price=55, sector="Другое"))
    db.commit()

# 5. Кейс RAGR: полное закрытие в моменте и переоткрытие. Покупки после
#    выхода (25 @ 76.82, 10 @ 72.36, 20 @ 66.64) начинаются со своей
#    средней — покупки закрытой позиции (20 @ 108, 10 @ 75.02) в неё
#    не попадают. Позиции заранее выставлена средняя, как её считал
#    прежний пересчёт по ВСЕМ покупкам (81.0247) — пересчёт обязан её
#    исправить.
svc.add_transaction("RECALCE", "buy", 20, 108, traded_at=datetime(2026, 5, 19))
svc.add_transaction("RECALCE", "buy", 10, 75.02, traded_at=datetime(2026, 7, 7))
svc.add_transaction("RECALCE", "sell", 30, 98.6, traded_at=datetime(2026, 7, 27))
svc.add_transaction("RECALCE", "buy", 25, 76.82, traded_at=datetime(2026, 8, 25))
svc.add_transaction("RECALCE", "buy", 10, 72.36, traded_at=datetime(2026, 11, 2))
svc.add_transaction("RECALCE", "buy", 20, 66.64, traded_at=datetime(2026, 11, 23))
with get_session() as db:
    row = db.query(Position).filter_by(symbol="RECALCE").first()
    row.avg_price = 81.0247058824  # прежний (неверный) пересчёт по всем покупкам
    db.commit()

# 6. Дубли написания, кейс «MERGAA»: позиция MERGAA заведена формой
#    (журнал: покупка 10 @ 100), затем вручную добавлен вариант
#    MOEX:MERGAA (3 @ 150, сектор «Другое») БЕЗ записей в журнале.
#    Пересчёт обязан влить его в MERGAA: 13 @ (10*100+3*150)/13,
#    сектор «Другое» наследуется, вариант удаляется.
svc.add_transaction("MERGAA", "buy", 10, 100, traded_at=datetime(2026, 1, 10))
with get_session() as db:
    db.add(Position(symbol="MOEX:MERGAA", quantity=3, avg_price=150,
                    sector="Другое"))
    db.commit()

# 7. Дубли написания, кейс «MERGAB»: сделки обоих написаний вперемешку
#    (покупки 4@50, 6@70 в MERGAB; покупка 10@90 и продажа 5@95 в
#    MOEX:MERGAB). Стакан журнала общий по базовому тикеру: покупки
#    20 @ 76, продажа 5 → 15 @ 76. Канон — MERGAB (сделок в журнале
#    поровну, алфавит ставит его первым); позиция MOEX:MERGAB удаляется,
#    её записи журнала переписываются на MERGAB.
#    Вариант MOEX:MERGAB — «легаси»-строки: пишутся напрямую в БД, мимо
#    нормализующего add_transaction/add_transaction (сейчас акции РФ
#    сохраняются без 'MOEX:', префиксные строки остались в старых базах —
#    ровно их и должен склеивать пересчёт).
svc.add_transaction("MERGAB", "buy", 4, 50, traded_at=datetime(2026, 2, 1))
svc.add_transaction("MERGAB", "buy", 6, 70, traded_at=datetime(2026, 2, 2))
with get_session() as db:
    db.add(PortfolioTransaction(symbol="MOEX:MERGAB", side="buy", quantity=10,
                                price=90, traded_at=datetime(2026, 2, 3)))
    db.add(PortfolioTransaction(symbol="MOEX:MERGAB", side="sell", quantity=5,
                                price=95, traded_at=datetime(2026, 2, 4)))
    db.add(Position(symbol="MOEX:MERGAB", quantity=15, avg_price=76,
                    sector="Не указан"))
    db.commit()


# --- Пересчёт ---------------------------------------------------------------
result = svc.recalculate_positions_from_journal()

by_symbol = {u["symbol"]: u for u in result["updated"]}
check("RECALCA" in by_symbol, "RECALCA: расхождение найдено и пересчитано")
recalca = by_symbol.get("RECALCA", {})
check(recalca.get("old_quantity") == 80 and recalca.get("old_avg_price") == 36.56,
      "RECALCA: прежние значения в сводке (80 @ 36.56)")
check(recalca.get("quantity") == 70, "RECALCA: количество = нетто сделок (70)")
check(abs(recalca.get("avg_price", 0) - 36.56) < 1e-9,
      "RECALCA: средняя = средневзвешенная покупок (36.56)")

check("RECALCB" in result["deleted"], "RECALCB: ноль по журналу удалил позицию")
check("RECALCC" in [c["symbol"] for c in result["created"]],
      "RECALCC: тикер из журнала без позиции создан")
reccalcc = next((c for c in result["created"] if c["symbol"] == "RECALCC"), {})
check(reccalcc.get("quantity") == 5 and reccalcc.get("avg_price") == 10,
      "RECALCC: создан с нетто 5 и средней 10")
check("RECALCD" not in by_symbol and "RECALCD" not in result["deleted"]
      and "RECALCD" not in [c["symbol"] for c in result["created"]],
      "RECALCD: позиция без записей в журнале не тронута")

recalce = by_symbol.get("RECALCE", {})
check(recalce.get("quantity") == 55 and abs(recalce.get("avg_price", 0) - 72.3072727273) < 1e-6,
      "RECALCE: после полного закрытия 55 @ 72.3073 (средняя переоткрытия)")

# --- Склейка дублей написания ------------------------------------------------
merged_by_symbol = {m["symbol"]: m for m in result["merged"]}
check("MERGAA" in merged_by_symbol
      and merged_by_symbol["MERGAA"]["merged"] == ["MOEX:MERGAA"],
      "MERGAA: вариант MOEX:MERGAA склеен (merged в сводке)")
mergaa = by_symbol.get("MERGAA", {})
check(mergaa.get("quantity") == 13 and abs(mergaa.get("avg_price", 0) - 1450 / 13) < 1e-6,
      "MERGAA: 10@100 (журнал) + 3@150 (без журнала) = 13 @ 111.5385")
check("MERGAB" in merged_by_symbol
      and merged_by_symbol["MERGAB"]["merged"] == ["MOEX:MERGAB"],
      "MERGAB: вариант MOEX:MERGAB склеен (merged в сводке)")
mergab = by_symbol.get("MERGAB", {})
check(mergab.get("quantity") == 15 and abs(mergab.get("avg_price", 0) - 76) < 1e-9,
      "MERGAB: общий стакан сделок (покупки 20 @ 76, продажа 5) = 15 @ 76")
# Синтетическая покупка: ручной остаток MOEX:MERGAA без записей в журнале
# задокументирован покупкой 3 @ 150 под каноническим написанием — стакан
# полон, повторный пересчёт количество не теряет
mergaa_journal = svc.list_transactions(symbol="MERGAA")
check(len(mergaa_journal) == 2
      and any(t["quantity"] == 3 and t["price"] == 150 and t["side"] == "buy"
              for t in mergaa_journal),
      "MERGAA: ручной остаток варианта документирован покупкой в журнале")

# --- Состояние БД после пересчёта -------------------------------------------
with get_session() as db:
    from backend.services.portfolio_service import Position as P
    row = db.query(P).filter_by(symbol="RECALCA").first()
    check(row is not None and abs(row.quantity - 70) < 1e-9
          and abs(row.avg_price - 36.56) < 1e-9,
          "RECALCA в БД: 70 @ 36.56")
    check(db.query(P).filter_by(symbol="RECALCB").first() is None,
          "RECALCB в БД: позиции нет")
    row = db.query(P).filter_by(symbol="RECALCC").first()
    check(row is not None and abs(row.quantity - 5) < 1e-9
          and row.sector == "Не указан",
          "RECALCC в БД: позиция 5 @ 10, сектор «Не указан»")
    row = db.query(P).filter_by(symbol="RECALCE").first()
    check(row is not None and abs(row.quantity - 55) < 1e-9
          and abs(row.avg_price - 72.3072727273) < 1e-6,
          "RECALCE в БД: 55 @ 72.3073, историческая средняя (81.02) исправлена")
    row = db.query(P).filter_by(symbol="RECALCD").first()
    check(row is not None and row.quantity == 3 and row.avg_price == 55
          and row.sector == "Другое",
          "RECALCD в БД: значения и сектор сохранены")

# --- Склейка дублей: состояние БД --------------------------------------------
with get_session() as db:
    row = db.query(P).filter_by(symbol="MERGAA").first()
    check(row is not None and abs(row.quantity - 13) < 1e-9
          and abs(row.avg_price - 1450 / 13) < 1e-6,
          "MERGAA в БД: 13 @ 111.5385")
    check(row is not None and row.sector == "Другое",
          "MERGAA в БД: сектор «Другое» унаследован от склеенного варианта")
    check(db.query(P).filter_by(symbol="MOEX:MERGAA").first() is None,
          "MERGAA в БД: вариант MOEX:MERGAA удалён")
    row = db.query(P).filter_by(symbol="MERGAB").first()
    check(row is not None and abs(row.quantity - 15) < 1e-9
          and abs(row.avg_price - 76) < 1e-9,
          "MERGAB в БД: 15 @ 76")
    check(db.query(P).filter_by(symbol="MOEX:MERGAB").first() is None,
          "MERGAB в БД: вариант MOEX:MERGAB удалён")
    # Журнал переписан на каноническое написание: MOEX:MERGAB записей нет,
    # у MERGAB — все четыре сделки
    check(db.query(PortfolioTransaction)
          .filter(PortfolioTransaction.symbol == "MOEX:MERGAB").count() == 0,
          "журнал MERGAB: записей MOEX:MERGAB не осталось")
    check(db.query(PortfolioTransaction)
          .filter(PortfolioTransaction.symbol == "MERGAB").count() == 4,
          "журнал MERGAB: все 4 сделки под каноническим написанием")

# 5. Повторный пересчёт идемпотентен: менять больше нечего.
again = svc.recalculate_positions_from_journal()
check(not again["updated"] and not again["created"] and not again["deleted"]
      and not again["merged"],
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
