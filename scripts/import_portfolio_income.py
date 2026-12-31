"""Импорт полученных купонов и дивидендов в журнал выплат портфеля.

Дополняет журнал выплат (portfolio_income) выплатами, которые пользователь
РЕАЛЬНО мог получить по журналу сделок (portfolio_transactions):

  • купоны облигаций — по графику MOEX ISS (bonds_service.fetch_bond_detail,
    bondization.json);
  • дивиденды акций — по истории выплат investfunds.ru: ISS отдаёт дивиденды
    только подписчикам Центра корпоративной информации («Информация доступна
    только подписчикам»), поэтому парсится таблица «История выплат» на
    странице бумаги (экс-дата / закрытие реестра / сумма на акцию).

Правило получения: выплата считается полученной, если на дату отсечки (день
выплаты купона или закрытия реестра) бумага уже была в портфеле. Количество =
позиция по журналу на конец дня ПЕРЕД датой отсечки: покупка в последний
день перед отсечкой даёт право на выплату, покупка в сам день отсечки — нет
(T+1). Сумма = выплата на одну бумагу × количество, без вычета НДФЛ.
Выплаты за пределами журнала не видны: позиции, заведённые «оптом» формой
«Добавить позицию», знают только дату ввода — более ранние выплаты
перечисляются в отчёте как «вне журнала» (поправьте дату покупки и
запустите скрипт снова).

Идемпотентно: записи, созданные этим скриптом (маркер в комментарии —
AUTO_MARKERS), приводятся к расчёту — обновляются, добавляются недостающие,
лишние удаляются. Записи, внесённые вручную через интерфейс, не трогаются.

Использование (из корня репозитория):
  python scripts/import_portfolio_income.py                 # только расчёт
  python scripts/import_portfolio_income.py --apply         # записать
  python scripts/import_portfolio_income.py --portfolio pf_123 --apply
"""
import argparse
import asyncio
import re
import sys
from datetime import date, datetime
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

import aiohttp  # noqa: E402

from backend.database.database import get_session  # noqa: E402
from backend.services import bonds_service  # noqa: E402
from backend.services import portfolio_service as svc  # noqa: E402
from backend.services.portfolio_service import PortfolioIncome  # noqa: E402

# Маркеры комментариев авто-записей: только они подлежат сверке
COUPON_MARKER = "по графику MOEX"
DIVIDEND_MARKER = "investfunds.ru"
AUTO_MARKERS = (COUPON_MARKER, DIVIDEND_MARKER)

# Облигация Мосбиржи — SECID вида SU26249RMFS1 / RU000A10B4X6
_BOND_RE = re.compile(r"^(SU|RU)\d{4,}[A-Z0-9]*\d$")

_INVESTFUNDS = "https://investfunds.ru"
_UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                     "Chrome/124.0 Safari/537.36",
       "Accept-Language": "ru-Ru,ru;q=0.9"}
# Страницы бумаг, которых нет в каталоге первой страницы списка investfunds
_EXTRA_SLUGS = {"NMTP": "/stocks/Novorossiysk-commercial-sea-port/"}


# === ЖУРНАЛ СДЕЛОК ============================================================

def load_journal(portfolio_id: str) -> dict[str, list[tuple[str, float, date]]]:
    """{symbol: [(side, quantity, дата сделки)]} по журналу портфеля."""
    with get_session() as db:
        from backend.services.portfolio_service import PortfolioTransaction as T
        rows = (db.query(T.symbol, T.side, T.quantity, T.traded_at)
                .filter(T.portfolio_id == portfolio_id)
                .order_by(T.traded_at, T.id)
                .all())
    journal: dict[str, list[tuple[str, float, date]]] = {}
    for symbol, side, qty, traded_at in rows:
        journal.setdefault(symbol, []).append(
            (side, float(qty), traded_at.date() if traded_at else date.min))
    return journal


def qty_before(trades: list[tuple[str, float, date]], day: date) -> float:
    """Позиция на конец дня ПЕРЕД day (покупки в day не считаются)."""
    qty = 0.0
    for side, n, d in trades:
        if d < day:
            qty += n if side == "buy" else -n
    return qty


# === ИСТОЧНИКИ ВЫПЛАТ =========================================================

async def fetch_coupons(symbol: str) -> list[tuple[date, float, str]]:
    """[(дата выплаты, сумма на бумагу, '№N')] по графику ISS."""
    detail = await bonds_service.fetch_bond_detail(symbol)
    if detail.get("error"):
        raise RuntimeError(detail["error"])
    out = []
    for i, c in enumerate(detail.get("coupons") or [], 1):
        if c.get("value") is None or not c.get("date"):
            continue  # будущие купоны флоатеров без известной ставки
        out.append((date.fromisoformat(c["date"][:10]), float(c["value"]), f"№{i}"))
    return out


async def fetch_investfunds_slugs(session: aiohttp.ClientSession) -> dict[str, str]:
    """{тикер: слаг страницы} из каталога investfunds (первая страница списка
    содержит JSON с записями бумаг; остальные подгружаются AJAX и недоступны)."""
    html = await (await session.get(f"{_INVESTFUNDS}/stocks/")).text()
    slugs: dict[str, str] = {}
    for m in re.finditer(r'"ticker":"([A-Z0-9]+)"', html):
        start = html.rfind("{", 0, m.start())
        end = html.find("}", m.end())
        link = re.search(r'"stock_link":"([^"]+)"', html[start:end + 1])
        if link:
            # Каталог вложен в страницу как JSON-строка: слаги экранированы (\/)
            slugs[m.group(1)] = link.group(1).replace("\\/", "/")
    slugs.update(_EXTRA_SLUGS)
    return slugs


def parse_dividends_table(html: str) -> list[tuple[date, float]]:
    """[(закрытие реестра, сумма на акцию)] из таблицы «История выплат»."""
    anchor = html.find("История выплат")
    if anchor < 0:
        return []
    tables = re.findall(r"<table[^>]*>.*?</table>", html[anchor:anchor + 30000], re.S)
    for table in reversed(tables):  # таблица с данными — последняя в блоке
        if "Закрытие реестра" not in table:
            continue
        out = []
        for row in re.findall(r"<tr[^>]*>(.*?)</tr>", table, re.S):
            cells = re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)
            if len(cells) < 3:
                continue
            d = re.search(r"(\d{2})\.(\d{2})\.(\d{4})", cells[1])
            v = re.search(r"([\d\s]+(?:[.,]\d+)?)\s*RUB", cells[2])
            if not d or not v:
                continue
            dd, mm, yyyy = map(int, d.groups())
            amount = float(v.group(1).replace(" ", "").replace(",", "."))
            try:
                out.append((date(yyyy, mm, dd), amount))
            except ValueError:
                continue
        return out
    return []


async def fetch_dividends(session: aiohttp.ClientSession, slugs: dict[str, str],
                          symbol: str) -> list[tuple[date, float, str]]:
    """[(закрытие реестра, сумма на акцию, 'отсечка DD.MM.YYYY')]."""
    slug = slugs.get(symbol)
    if not slug:
        return []
    html = await (await session.get(f"{_INVESTFUNDS}{slug}")).text()
    return [(d, v, f"отсечка {d:%d.%m.%Y}") for d, v in parse_dividends_table(html)]


# === РАСЧЁТ И СВЕРКА ==========================================================

async def compute_expected(portfolio_id: str, today: date) -> tuple[list[dict], list[str]]:
    """Ожидаемые авто-записи + строки отчёта «вне журнала»."""
    journal = load_journal(portfolio_id)
    expected: list[dict] = []
    outside: list[str] = []
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=60),
                                     headers=_UA) as session:
        slugs = await fetch_investfunds_slugs(session)
        for symbol, trades in sorted(journal.items()):
            first_buy = min((d for s, _, d in trades if s == "buy"), default=None)
            if first_buy is None:
                continue
            if _BOND_RE.match(symbol):
                events = await fetch_coupons(symbol)
                kind, label = "coupon", "Купон"
            else:
                events = await fetch_dividends(session, slugs, symbol)
                kind, label = "dividend", "Дивиденд"
            for day, per_share, tag in events:
                if day > today:
                    continue
                qty = qty_before(trades, day)
                if day < first_buy or qty <= 1e-9:
                    if day.year == today.year and day < first_buy:
                        outside.append(f"  {symbol:6s} {label} {tag}: {per_share} ₽/шт "
                                       f"— отсечка раньше первой записи журнала ({first_buy})")
                    continue
                amount = round(per_share * qty, 2)
                if kind == "coupon":
                    note = (f"Купон {tag} {COUPON_MARKER}: {per_share:.2f} ₽ × {qty:g} шт "
                            f"(без вычета НДФЛ)")
                else:
                    note = (f"Дивиденд {per_share:.2f} ₽ × {qty:g} шт, {tag}, "
                            f"по данным {_INVESTFUNDS.split('//')[1]} (без вычета НДФЛ)")
                expected.append({"symbol": symbol, "kind": kind, "day": day,
                                 "amount": amount, "note": note})
    return expected, outside


def reconcile(portfolio_id: str, expected: list[dict], apply: bool) -> list[dict]:
    """Сводит авто-записи журнала с расчётом. Возвращает список действий."""
    actions = []
    with get_session() as db:
        rows = (db.query(PortfolioIncome)
                .filter(PortfolioIncome.portfolio_id == portfolio_id).all())
        auto = {(r.symbol, r.kind, r.paid_at.date()): r for r in rows
                if r.paid_at and any(m in (r.note or "") for m in AUTO_MARKERS)}
        wanted = {(e["symbol"], e["kind"], e["day"]): e for e in expected}
        for key, e in sorted(wanted.items()):
            row = auto.get(key)
            if row is None:
                actions.append({"act": "создать", **e})
                if apply:
                    db.add(PortfolioIncome(portfolio_id=portfolio_id, symbol=e["symbol"],
                                           kind=e["kind"], amount=e["amount"],
                                           paid_at=datetime.combine(e["day"], datetime.min.time()),
                                           note=e["note"]))
            elif abs(row.amount - e["amount"]) > 0.005 or row.note != e["note"]:
                actions.append({"act": "обновить", "old": row.amount, **e})
                if apply:
                    row.amount, row.note = e["amount"], e["note"]
            else:
                actions.append({"act": "ok", **e})
        for key, row in sorted(auto.items()):
            if key not in wanted:
                actions.append({"act": "удалить", "symbol": row.symbol, "kind": row.kind,
                                "day": key[2], "amount": row.amount,
                                "note": row.note or ""})
                if apply:
                    db.delete(row)
        if apply:
            db.commit()
    return actions


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--portfolio", default=svc.DEFAULT_PORTFOLIO_ID,
                        help="id портфеля (по умолчанию 'default')")
    parser.add_argument("--apply", action="store_true",
                        help="записать изменения (без флага — только расчёт)")
    args = parser.parse_args()

    today = date.today()
    expected, outside = asyncio.run(compute_expected(args.portfolio, today))
    actions = reconcile(args.portfolio, expected, args.apply)

    kind_label = {"coupon": "купон", "dividend": "дивиденд"}
    for a in actions:
        if a["act"] == "ok":
            print(f"  = {a['symbol']:12s} {a['day']} {a['amount']:>9.2f} ₽ ({kind_label[a['kind']]})")
        elif a["act"] == "создать":
            print(f"  + {a['symbol']:12s} {a['day']} {a['amount']:>9.2f} ₽ ({kind_label[a['kind']]}) — {a['note']}")
        elif a["act"] == "обновить":
            print(f"  ~ {a['symbol']:12s} {a['day']} {a['old']:>9.2f} -> {a['amount']:.2f} ₽ — {a['note']}")
        else:
            print(f"  - {a['symbol']:12s} {a['day']} {a['amount']:>9.2f} ₽ ({kind_label[a['kind']]}) — вне периода владения по журналу")
    if outside:
        print("\nВне журнала (нужна реальная дата покупки, сейчас — дата ввода позиции):")
        print("\n".join(outside))
    changed = sum(1 for a in actions if a["act"] != "ok")
    total = sum(a["amount"] for a in expected)
    print(f"\n{'ЗАПИСАНО' if args.apply else 'DRY-RUN'}: изменений {changed}, "
          f"выплат по расчёту {len(expected)} на {total:.2f} ₽"
          + ("" if args.apply else " — запустите с --apply для записи"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
