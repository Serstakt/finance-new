"""Проверка журнала выплат (дивиденды/купоны) и «реального итога» портфеля.

Сценарии пользователя:
  • запись выплаты (dividend/coupon) попадает в журнал, новые сверху,
    фильтры по тикеру и портфелю работают;
  • некорректный kind, сумма <= 0, тикер с префиксом 'MOEX:' — отклонение
    и нормализация как у сделок;
  • удаление записи убирает её из журнала, повторное удаление отклоняется;
  • get_portfolio_with_pnl считает «реальный итог» (в ВЫДЕЛЕННОМ портфеле —
    в default живые данные пользователя):
    buy 10@100 → дивиденд 500 → sell 5@120 (realized +100) →
    sell 5@130 в ноль (realized +150, позиция удалена): total_pnl_real =
    realized (250) + income (500); после переоткрытия 4@200 позиция несёт
    свои выплаты, средняя начата заново;
  • продажа сверх покрытых покупками прибылью НЕ считается (запись в
    журнал вставляется напрямую: add_transaction отвергает продажу без
    позиции, такая строка появляется только у легаси-данных);
  • выплаты в пересчёт позиций по журналу не попадают;
  • delete_portfolio удаляет выплаты портфеля каскадом.

Запуск: python -m backend.tests_portfolio_income
"""
import asyncio
from datetime import datetime

from backend.database.database import get_session
from backend.services import portfolio_service as svc
from backend.services.portfolio_service import (
    PortfolioIncome, PortfolioTransaction, Position,
)

TEST_SYMBOLS = ["TESTINC", "MOEX:TESTINC"]
TEST_PORTFOLIO = "pf_income_test"

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def cleanup():
    """Удаляет тестовые данные (в т.ч. после падения середины теста)."""
    for t in svc.list_transactions(portfolio_id=None):
        if t["symbol"] in TEST_SYMBOLS:
            svc.delete_transaction(t["id"])
    for r in svc.list_income(portfolio_id=None):
        if r["symbol"] in TEST_SYMBOLS:
            svc.delete_income(r["id"])
    with get_session() as db:
        db.query(Position).filter(Position.symbol.in_(TEST_SYMBOLS)).delete(
            synchronize_session=False)
        db.commit()


cleanup()
svc.create_portfolio(TEST_PORTFOLIO, "Тест выплат")

try:
    # 1. Запись выплаты: поля сохраняются как введены, paid_at по умолчанию.
    row = svc.add_income("TESTINC", "dividend", 500, note="Див. за 2025")
    check(row["kind"] == "dividend" and row["amount"] == 500
          and row["note"] == "Див. за 2025",
          "выплата записана с введёнными полями")
    check(row["paid_at"] is not None, "paid_at проставлен по умолчанию")

    # 2. Нормализация префикса: сумма по тикеру собирается точным совпадением.
    svc.add_income("MOEX:TESTINC", "coupon", 120)
    with get_session() as db:
        check(db.query(PortfolioIncome).filter(
                  PortfolioIncome.symbol == "MOEX:TESTINC").first() is None,
              "журнал выплат не хранит написание с префиксом 'MOEX:'")
        check(db.query(PortfolioIncome).filter(
                  PortfolioIncome.symbol == "TESTINC",
                  PortfolioIncome.kind == "coupon").first() is not None,
              "выплата 'MOEX:TESTINC' записана под голым тикером")

    # 3. Отклонения: плохой kind, amount <= 0 и не число.
    for args, msg in [
        (("TESTINC", "bonus", 100), "неизвестный kind отклоняется"),
        (("TESTINC", "dividend", 0), "сумма 0 отклоняется"),
        (("TESTINC", "dividend", -5), "отрицательная сумма отклоняется"),
        (("TESTINC", "dividend", "abc"), "нечисловая сумма отклоняется"),
    ]:
        try:
            svc.add_income(*args)
            check(False, msg)
        except ValueError:
            check(True, msg)

    # 4. Список: новые сверху (paid_at desc, id desc), фильтры по тикеру
    #    и портфелю. Выплата в отдельный портфель — для каскада (п.10),
    #    в п.5 она удаляется, чтобы сценарий реального итога был чистым.
    paid = datetime(2025, 6, 15, 0, 0)
    svc.add_income("TESTINC", "dividend", 300, paid_at=paid,
                   portfolio_id=TEST_PORTFOLIO)
    rows = svc.list_income(symbol="MOEX:TESTINC")
    check([r["amount"] for r in rows] == [120, 500, 300],
          "журнал выплат отсортирован по дате: новые сверху (paid_at, id)")
    check(all(r["symbol"] == "TESTINC" for r in rows)
          and set(rows[0]) == {"id", "symbol", "kind", "amount", "paid_at",
                               "note", "created_at", "portfolio_id"},
          "фильтр по тикеру нормализует ввод и возвращает все поля словаря")
    pf_rows = svc.list_income(portfolio_id=TEST_PORTFOLIO)
    check(len(pf_rows) == 1 and pf_rows[0]["amount"] == 300,
          "фильтр по портфелю отделяет выплаты других портфелей")
    check(len(svc.list_income(symbol="MOEX:TESTINC",
                              portfolio_id="default")) == 2,
          "комбинация фильтров тикер+портфель работает")

    # 5. Удаление записей: строки уходят, повторное удаление отклоняется.
    check(svc.delete_income(rows[0]["id"])["status"] == "ok",
          "delete_income вернула ok")
    check(all(r["id"] != rows[0]["id"]
              for r in svc.list_income(symbol="TESTINC")),
          "запись выплаты удалена из журнала")
    svc.delete_income(pf_rows[0]["id"])
    try:
        svc.delete_income(rows[0]["id"])
        check(False, "повторное удаление той же выплаты отклоняется")
    except LookupError:
        check(True, "повторное удаление той же выплаты отклоняется")

    # 6. «Реальный итог» (в выделенном портфеле): buy → дивиденд →
    #    sell частично → sell в ноль.
    #    10@100 = 1000 вложено; дивиденд 500; продажа 5@120
    #    (realized (120-100)*5 = 100); продажа 5@130 в ноль
    #    (realized (130-100)*5 = 150, позиция удалена). Итого realized 250,
    #    income 500, позиций нет: total_pnl_real = 750 = total_value_real.
    svc.add_transaction("TESTINC", "buy", 10, 100, portfolio_id=TEST_PORTFOLIO)
    svc.add_income("TESTINC", "dividend", 500, portfolio_id=TEST_PORTFOLIO)
    svc.add_transaction("TESTINC", "sell", 5, 120, portfolio_id=TEST_PORTFOLIO)
    svc.add_transaction("TESTINC", "sell", 5, 130, portfolio_id=TEST_PORTFOLIO)

    portfolio = asyncio.run(svc.get_portfolio_with_pnl(TEST_PORTFOLIO))
    check(portfolio["positions"] == [], "полный выход удалил позицию из списка")
    check(portfolio["realized_pnl"] == 250,
          "realized_pnl: (120-100)*5 + (130-100)*5 = 250")
    check(portfolio["total_income"] == 500
          and portfolio["income_dividends"] == 500
          and portfolio["income_coupons"] == 0,
          "total_income: 500, разбивка по kind")
    check(portfolio["total_pnl"] == 0 and portfolio["total_value"] == 0,
          "открытых позиций нет: нереализованный P&L и стоимость нулевые")
    check(portfolio["total_pnl_real"] == 750
          and portfolio["total_value_real"] == 750,
          "реальный итог без позиций: 250 realized + 500 income = 750")

    # 7. Разбивка дивиденды/купоны и переоткрытие позиции: доливка после
    #    полного выхода начинает среднюю заново (кейс RAGR), позиция несёт
    #    выплаты по своему тикеру.
    svc.add_income("TESTINC", "coupon", 45, portfolio_id=TEST_PORTFOLIO)
    svc.add_transaction("TESTINC", "buy", 4, 200, portfolio_id=TEST_PORTFOLIO)
    portfolio = asyncio.run(svc.get_portfolio_with_pnl(TEST_PORTFOLIO))
    check(portfolio["income_dividends"] == 500
          and portfolio["income_coupons"] == 45,
          "разбивка: дивиденды 500, купоны 45")
    pos = next(p for p in portfolio["positions"] if p["symbol"] == "TESTINC")
    check(pos["quantity"] == 4 and pos["avg_price"] == 200,
          "покупка после полного выхода начинает среднюю заново (4@200)")
    check(pos["income"] == 545, "позиция несёт выплаты по своему тикеру (545)")
    check(portfolio["realized_pnl"] == 250,
          "реализованный P&L не задвоился после переоткрытия позиции")
    check(portfolio["total_pnl_real"] == 250 + 545,
          "реальный итог с учётом открытой позиции")

    # 8. Продажа сверх покрытых покупками прибылью НЕ считается.
    #    sell 4@210 — полный выход, полностью покрыт: realized +40.
    #    Продажа 10@300 без позиции через add_transaction невозможна
    #    (она отклоняется) — такая строка в журнале появляется у легаси-
    #    данных, вставляем напрямую, как хранил бы её старый клиент.
    svc.add_transaction("TESTINC", "sell", 4, 210, portfolio_id=TEST_PORTFOLIO)
    with get_session() as db:
        db.add(PortfolioTransaction(portfolio_id=TEST_PORTFOLIO,
                                    symbol="TESTINC", side="sell",
                                    quantity=10, price=300))
        db.commit()
    portfolio = asyncio.run(svc.get_portfolio_with_pnl(TEST_PORTFOLIO))
    check(portfolio["realized_pnl"] == 250 + 40,
          "непокрытая продажа прибылью не считается (250+40, без 10@300)")

    # 9. Выплаты не участвуют в пересчёте позиций по журналу.
    svc.add_transaction("TESTINC", "buy", 2, 50, portfolio_id=TEST_PORTFOLIO)
    svc.add_income("TESTINC", "dividend", 77, portfolio_id=TEST_PORTFOLIO)
    svc.recalculate_positions_from_journal(TEST_PORTFOLIO)
    portfolio = asyncio.run(svc.get_portfolio_with_pnl(TEST_PORTFOLIO))
    pos = next(p for p in portfolio["positions"] if p["symbol"] == "TESTINC")
    check(pos["quantity"] == 2 and pos["avg_price"] == 50,
          "пересчёт по журналу: выплаты игнорируются, позиция 2@50")
    check(portfolio["total_income"] == 500 + 45 + 77,
          "пересчёт не тронул журнал выплат (622)")

    # 10. Каскад delete_portfolio: выплаты портфеля уходят вместе с ним.
    svc.delete_portfolio(TEST_PORTFOLIO)
    check(all(r["portfolio_id"] != TEST_PORTFOLIO
              for r in svc.list_income(portfolio_id=None)),
          "delete_portfolio удалил выплаты портфеля каскадом")
finally:
    cleanup()

print()
if failures:
    print(f"ИТОГО: {failures} проверок провалено")
    raise SystemExit(1)
print("ИТОГО: все проверки пройдены")
