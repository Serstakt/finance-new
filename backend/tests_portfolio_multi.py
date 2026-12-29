"""Проверка нескольких именованных портфелей (portfolios + portfolio_id).

Сценарии пользователя:
  • CRUD портфелей: create/rename/reorder/delete + список с счётчиками позиций;
  • изоляция портфелей: один тикер живёт в двух портфелях как отдельные
    позиции (составной PK portfolio_id+symbol), сделки и пересчёт
    одного портфеля не трогают другой;
  • сделки из модалки пишутся в журнал своего портфеля; журнал без
    фильтра (метки на графике) видит все портфели сразу;
  • пересчёт по журналу идёт внутри одного портфеля: тикер, созданный
    журналом портфеля «Крипта», не появляется в «Портфель РФ» и наоборот;
  • удаление портфеля каскадом убирает его позиции и журнал, чужие
    портфели не затрагиваются;
  • последний портфель удалить нельзя;
  • дефолтный портфель 'default' существует и его название не
    пересоздается заново при повторном старте (ensure_default_portfolio).

Запуск: python -m backend.tests_portfolio_multi
"""
from backend.database.database import get_session
from backend.services import portfolio_service as svc
from backend.services.portfolio_service import (
    DEFAULT_PORTFOLIO_ID, Portfolio, PortfolioTransaction, Position,
)

PF_A = "testpf_a"
PF_B = "testpf_b"
TEST_SYMBOLS = ["MULTITXN", "MOEX:MULTITXN", "BINANCE:MULTITXN"]

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# --- Чистим за прошлыми запусками -------------------------------------------
for pf_id in (PF_A, PF_B):
    try:
        svc.delete_portfolio(pf_id)
    except (LookupError, ValueError):
        pass  # не было после прошлой уборки
with get_session() as db:
    db.query(PortfolioTransaction).filter(
        PortfolioTransaction.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.query(Position).filter(
        Position.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.commit()

# 1. Дефолтный портфель существует (ensure_default_portfolio при импорте).
all_pfs = svc.get_all_portfolios()
pf_ids = [p["id"] for p in all_pfs]
check(DEFAULT_PORTFOLIO_ID in pf_ids, "портфель 'default' существует после миграции")
check(any(p["id"] == DEFAULT_PORTFOLIO_ID and p["name"] for p in all_pfs),
      "у 'default' есть непустое название (Портфель РФ)")

# 2. Создание портфелей, счётчики позиций нулевые.
svc.create_portfolio(PF_A, "Крипта тест")
svc.create_portfolio(PF_B, "Второй тест")
names = {p["id"]: p for p in svc.get_all_portfolios()}
check(names[PF_A]["name"] == "Крипта тест", "портфель А создан с названием")
check(names[PF_A]["position_count"] == 0, "счётчик нового портфеля — 0")
check(PF_B in names, "портфель Б создан")

# 3. Пустое название отклоняется.
try:
    svc.create_portfolio("testpf_bad", "  ")
    check(False, "пустое название отклонено")
except ValueError:
    check(True, "пустое название отклонено")

# 4. Изоляция: один тикер в двух портфелях — две независимые позиции.
svc.add_transaction("MULTITXN", "buy", 10, 100, portfolio_id=PF_A)
svc.add_transaction("MULTITXN", "buy", 1, 200, portfolio_id=PF_B)
# get_portfolio_with_pnl — async (тянет живые цены), позиции читаем из БД напрямую
with get_session() as db:
    rows = (db.query(Position)
            .filter(Position.symbol.in_(TEST_SYMBOLS))
            .all())
by_pf = {r.portfolio_id: r for r in rows if r.symbol == "MULTITXN"}
check(set(by_pf) == {PF_A, PF_B}, "тикер MULTITXN живёт в обоих портфелях (составной PK)")
check(by_pf[PF_A].quantity == 10 and by_pf[PF_A].avg_price == 100,
      "позиция портфеля А не задета сделкой портфеля Б")
check(by_pf[PF_B].quantity == 1 and by_pf[PF_B].avg_price == 200,
      "позиция портфеля Б не задета сделкой портфеля А")

# 4b. Средние цены для линии на графике (/api/portfolio/avg-prices):
#     одна строка на базовый тикер независимо от портфелей и написаний,
#     средняя — средневзвешенная по количеству всех позиций тикера.
avg = {p["symbol"]: p for p in svc.list_position_avg_prices()}
row = avg.get("MULTITXN")
check(row is not None,
      "средние цены: тикер из двух портфелей — одна строка по базовому тикеру")
if row:
    check(abs(row["quantity"] - 11) < 1e-9
          and abs(row["avg_price"] - (10 * 100 + 1 * 200) / 11) < 1e-9,
          "средние цены: средневзвешенная по обоим портфелям (11 шт, 1200/11)")
#    Написание с префиксом другого источника (BINANCE:..., MOEX: срезается
#    при вводе) клеится к тому же базовому тикеру — как метки сделок на
#    графике сопоставляют позиции.
with get_session() as db:
    db.add(Position(portfolio_id=PF_B, symbol="BINANCE:MULTITXN",
                    quantity=1, avg_price=340, sector="Не указан"))
    db.commit()
avg = {p["symbol"]: p for p in svc.list_position_avg_prices()}
row = avg.get("MULTITXN")
check(row is not None and abs(row["quantity"] - 12) < 1e-9
      and abs(row["avg_price"] - (10 * 100 + 1 * 200 + 1 * 340) / 12) < 1e-9,
      "средние цены: 'BINANCE:MULTITXN' склеен по базовому тикеру (12 шт)")
with get_session() as db:
    extra = db.get(Position, (PF_B, "BINANCE:MULTITXN"))
    if extra is not None:
        db.delete(extra)
        db.commit()

# 5. Продажа «не там» отклоняется: в портфеле А продаём больше, чем есть,
#    но главное — портфель Б продаёт тикер, которого у него раньше не было.
svc.add_transaction("MULTITXN", "sell", 4, 90, portfolio_id=PF_A)
with get_session() as db:
    qty_a = db.get(Position, (PF_A, "MULTITXN")).quantity
check(qty_a == 6, "продажа в А уменьшила только позицию А (10-4=6)")
try:
    svc.add_transaction("MULTITXN", "sell", 1, 200, portfolio_id="testpf_missing")
    check(False, "продажа без позиции в чужом портфеле отклонена")
except ValueError:
    check(True, "продажа без позиции в чужом портфеле отклонена")

# 6. Журнал: с фильтром — только свой портфель; без фильтра — все (метки графика).
txns_a = svc.list_transactions(portfolio_id=PF_A, symbol="MULTITXN")
txns_b = svc.list_transactions(portfolio_id=PF_B, symbol="MULTITXN")
txns_all = svc.list_transactions(symbol="MULTITXN")
check({t["portfolio_id"] for t in txns_a} == {PF_A}, "фильтр журнала по портфелю А")
check({t["portfolio_id"] for t in txns_b} == {PF_B}, "фильтр журнала по портфелю Б")
check({t["portfolio_id"] for t in txns_all} == {PF_A, PF_B},
      "журнал без фильтра видит оба портфеля (метки на графике)")

# 7. Пересчёт по журналу — внутри одного портфеля.
#    Полное закрытие в А: позиция А удаляется, Б остаётся.
svc.add_transaction("MULTITXN", "sell", 6, 90, portfolio_id=PF_A)
svc.recalculate_positions_from_journal(PF_A)
with get_session() as db:
    gone_a = db.get(Position, (PF_A, "MULTITXN")) is None
    alive_b = db.get(Position, (PF_B, "MULTITXN")) is not None
check(gone_a, "пересчёт А удалил закрытую позицию А")
check(alive_b, "пересчёт А не тронул позицию Б")
#    Тикер есть только в журнале Б — пересчёт Б создаёт позицию, А не создаёт.
svc.recalculate_positions_from_journal(PF_B)
with get_session() as db:
    check(db.get(Position, (PF_B, "MULTITXN")) is not None,
          "пересчёт Б восстановил позицию из своего журнала")
    check(db.get(Position, (PF_A, "MULTITXN")) is None,
          "пересчёт Б не создал позицию в А")

# 8. Склейка написаний — только внутри своего портфеля: написание с префиксом
#    другого источника (BINANCE:MULTITXN при живой MULTITXN) мержится, а тот
#    же тикер в другом портфеле не трогается. Ввод с 'MOEX:' нормализуется
#    в голый тикер (_strip_moex_prefix) — это обычная доливка без мерджа.
import asyncio
asyncio.run(svc.add_position("MULTITXN", 5, 50, portfolio_id=PF_A))
res = asyncio.run(svc.add_position("BINANCE:MULTITXN", 5, 60, portfolio_id=PF_A))
check(res.get("merged_from") == "BINANCE:MULTITXN",
      "add_position склеил написания в портфеле А")
with get_session() as db:
    check(db.get(Position, (PF_A, "MULTITXN")) is not None
          and db.get(Position, (PF_A, "BINANCE:MULTITXN")) is None,
          "после склейки в А остался канонический MULTITXN")
res = asyncio.run(svc.add_position("MOEX:MULTITXN", 1, 55, portfolio_id=PF_A))
check(res.get("status") == "ok" and res.get("symbol") == "MULTITXN"
      and "merged_from" not in res,
      "ввод 'MOEX:MULTITXN' нормализован в голый тикер (доливка без мерджа)")
with get_session() as db:
    row = db.get(Position, (PF_A, "MULTITXN"))
    check(row is not None and abs(row.quantity - 11) < 1e-9
          and abs(row.avg_price - (5 * 50 + 5 * 60 + 1 * 55) / 11) < 1e-9,
          "доливка 'MOEX:...' учтена в позиции MULTITXN (11 шт)")

# 9. Порядок портфелей сохраняется.
svc.set_portfolios_order([PF_B, PF_A, DEFAULT_PORTFOLIO_ID])
ordered = [p["id"] for p in svc.get_all_portfolios()]
check(ordered.index(PF_B) < ordered.index(PF_A),
      "reorder выставил Б раньше А (default дослан в конец)")

# 10. Переименование.
svc.rename_portfolio(PF_A, "Крипта тест 2")
check({p["id"]: p for p in svc.get_all_portfolios()}[PF_A]["name"] == "Крипта тест 2",
      "rename_portfolio обновил название")
try:
    svc.rename_portfolio("testpf_missing", "Х")
    check(False, "rename несуществующего отклонён")
except LookupError:
    check(True, "rename несуществующего отклонён")

# 11. Удаление каскадом: позиции и журнал А уходят, Б и default живы.
svc.delete_portfolio(PF_A)
left_ids = {p["id"] for p in svc.get_all_portfolios()}
check(PF_A not in left_ids and PF_B in left_ids and DEFAULT_PORTFOLIO_ID in left_ids,
      "удалён только портфель А")
with get_session() as db:
    n_a_pos = db.query(Position).filter(Position.portfolio_id == PF_A).count()
    n_a_txn = (db.query(PortfolioTransaction)
               .filter(PortfolioTransaction.portfolio_id == PF_A).count())
    n_b_pos = db.query(Position).filter(Position.portfolio_id == PF_B).count()
check(n_a_pos == 0 and n_a_txn == 0, "каскад убрал позиции и журнал портфеля А")
check(n_b_pos >= 1, "позиция портфеля Б пережила удаление А")

# 12. Последний портфель удалить нельзя.
left_ids = {p["id"] for p in svc.get_all_portfolios()}
for pf_id in list(left_ids - {DEFAULT_PORTFOLIO_ID}):
    svc.delete_portfolio(pf_id)
try:
    svc.delete_portfolio(DEFAULT_PORTFOLIO_ID)
    check(False, "удаление последнего портфеля отклонено")
except ValueError:
    check(True, "удаление последнего портфеля отклонено")

# 13. ensure_default_portfolio не перезатирает переименование.
with get_session() as db:
    row = db.get(Portfolio, DEFAULT_PORTFOLIO_ID)
    row.name = "Мой основной"
    db.commit()
svc.ensure_default_portfolio()
check({p["id"]: p for p in svc.get_all_portfolios()}[DEFAULT_PORTFOLIO_ID]["name"] == "Мой основной",
      "ensure_default_portfolio сохранил пользовательское название")
# возвращаем каноничное имя дефолтного портфеля
with get_session() as db:
    db.get(Portfolio, DEFAULT_PORTFOLIO_ID).name = svc.DEFAULT_PORTFOLIO_NAME
    db.commit()

# --- Уборка за собой --------------------------------------------------------
for pf_id in (PF_A, PF_B):
    try:
        svc.delete_portfolio(pf_id)
    except (LookupError, ValueError):
        pass
with get_session() as db:
    db.query(PortfolioTransaction).filter(
        PortfolioTransaction.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.commit()  # позиции Б уже ушли каскадом; подстраховка ниже
    db.query(Position).filter(
        Position.symbol.in_(TEST_SYMBOLS)).delete(synchronize_session=False)
    db.commit()

print()
if failures:
    print(f"ИТОГО: {failures} проверок провалено")
    raise SystemExit(1)
print("ИТОГО: все проверки пройдены")
