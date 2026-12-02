"""Проверка подтипов финансового сектора (report_metrics_service).

Разбор страниц smart-lab выделил внутри финансового сектора четыре
подтипа со своим составом строк: банки, биржи, страховщик, холдинг.
Таблица каждого подтипа = индивидуальные строки + общий блок сектора
(EPS, ROE, P/E, чистая прибыль, опер. расходы, капитализация), у
страховщика и холдинга — плюс рыночные и кадровая строки (EV,
дивиденды, цена/число акций, персонал).

Запуск: python -m backend.tests_fin_subsectors
"""
from backend.services import report_metrics_service as svc

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# =============================================================================
# 1. Сектор по тикеру: подтипы финансового сектора
# =============================================================================
check(svc.sector_for_symbol("MOEX:SBER") == svc.SECTOR_BANK, "Сбербанк — банки")
check(svc.sector_for_symbol("MOEX:DOMRF") == svc.SECTOR_BANK, "ДОМ.РФ — банки")
check(svc.sector_for_symbol("MOEX:VTBR") == svc.SECTOR_BANK, "ВТБ — банки")
check(svc.sector_for_symbol("MOEX:MOEX") == svc.SECTOR_EXCHANGE,
      "Мосбиржа — биржи")
check(svc.sector_for_symbol("MOEX:SPBE") == svc.SECTOR_EXCHANGE,
      "СПБ Биржа — биржи (было: общий шаблон)")
check(svc.sector_for_symbol("MOEX:RENI") == svc.SECTOR_INSURANCE,
      "Ренессанс страхование — страховщик (было: общий шаблон)")
check(svc.sector_for_symbol("MOEX:AFKS") == svc.SECTOR_HOLDING,
      "АФК «Система» — холдинг (было: общий шаблон)")
check(svc.sector_for_symbol("MOEX:IRAO") == svc.SECTOR_ENERGY_GENERATION,
      "Интер РАО — электрогенерация (энергетика)")
check(svc.sector_for_symbol("MOEX:GAZP") == svc.SECTOR_ENERGY_OILGAS,
      "Газпром — нефтегаз (энергетика)")
# Биржевой тикер главнее содержимого отчета: у СПБ Биржи в отчете есть ЧПД,
# но шаблон строк биржевой.
check(
    svc.sector_for_columns("MOEX:SPBE", [
        {"values": {svc.BANK_SENTINEL_METRIC: {"v": 1, "u": "bn"}}},
    ]) == svc.SECTOR_EXCHANGE,
    "ЧПД в отчете СПБ Биржи не переключает её на банковский шаблон",
)

# =============================================================================
# 2. Общий блок финансового сектора — в каждом подтипе
# =============================================================================
FIN_COMMON_LABELS = {
    "EPS", "ROE", "P/E", "Чистая прибыль", "Операционные расходы",
    "Капитализация",
}
# Рыночные и кадровая строки: у страховщика и холдинга есть, у бирж убраны
# (в таблице банков их тоже нет).
FIN_MARKET_LABELS = {
    "EV", "Див. доход (ао)", "Дивиденды/прибыль",
    "Цена акции (ао)", "Число акций (ао)", "Персонал", "Произв. труда",
    "Расходы / чел / год",
}


def catalog_labels(sector):
    return [row["label"] for row in svc.metrics_catalog(sector)]


def catalog_keys(sector):
    return [row["key"] for row in svc.metrics_catalog(sector)]


for sector in (svc.SECTOR_BANK, svc.SECTOR_EXCHANGE, svc.SECTOR_INSURANCE,
               svc.SECTOR_HOLDING):
    labels = set(catalog_labels(sector))
    missing = FIN_COMMON_LABELS - labels
    check(not missing, f"{sector}: общий блок сектора на месте ({missing})")

for sector in (svc.SECTOR_INSURANCE, svc.SECTOR_HOLDING):
    labels = set(catalog_labels(sector))
    missing = FIN_MARKET_LABELS - labels
    check(not missing,
          f"{sector}: рыночные и кадровая строки на месте ({missing})")

exchange_labels = set(catalog_labels(svc.SECTOR_EXCHANGE))
extra = FIN_MARKET_LABELS & exchange_labels
check(not extra, f"биржи: рыночные и кадровая строки убраны ({extra})")

# У подтипов все строки обязательные — показываются даже без данных.
for sector in (svc.SECTOR_BANK, svc.SECTOR_EXCHANGE, svc.SECTOR_INSURANCE,
               svc.SECTOR_HOLDING):
    non_core = [row["key"] for row in svc.metrics_catalog(sector)
                if not row["core"]]
    check(not non_core, f"{sector}: все строки обязательные ({non_core})")

# =============================================================================
# 3. Индивидуальные строки подтипов
# =============================================================================
bank_labels = catalog_labels(svc.SECTOR_BANK)
for label in (
    "Чистый операц. доход", "Чистый процентный доход", "Чистые комиссионные",
    "Активы", "Капитал", "Кредитный портфель", "Депозиты",
    "Создание резервов", "CoR", "CIR", "NIM", "ROA", "P/B",
):
    check(label in bank_labels, f"банки: строка «{label}»")
# Строки, убранные из таблицы банков (см. комментарий после
# FIN_BANK_TEMPLATE): статьи распознаются, но строками не выводятся.
for label in (
    "Доходы по ЦБ", "Кредиты юрлицам", "Кредиты физлицам",
    "Депозиты юрлиц", "Депозиты физлиц", "Резервы под обесценивание",
    "Loan-to-Deposit", "Рентабельность банка", "Дост. осн. капитала",
    "Дост. общ. капитала", "Число клиентов", "Неработающие кредиты",
):
    check(label not in bank_labels, f"банки: строка «{label}» убрана")
check("NPL" not in bank_labels, "банки: строка «NPL» убрана")

exchange_labels = catalog_labels(svc.SECTOR_EXCHANGE)
for label in ("Чистый процентный доход", "Чистые комиссионные", "Выручка",
              "EBITDA", "Активы", "Обязательства",
              "Капитал", "ROA", "P/B", "P/S", "CAPEX"):
    check(label in exchange_labels, f"биржи: строка «{label}»")
check("Чистая прибыль н/с" not in exchange_labels,
      "биржи: строка «Чистая прибыль н/с» убрана")
check("Чистые активы" not in exchange_labels,
      "биржи: «Чистые активы» не дублируют строку «Капитал»")

insurance_labels = catalog_labels(svc.SECTOR_INSURANCE)
for label in ("Инвестиционный портфель", "Премии Non-Life", "Премии Life"):
    check(label in insurance_labels, f"страховщик: строка «{label}»")

holding_keys = catalog_keys(svc.SECTOR_HOLDING)
check(holding_keys[:3] == ["revenue", "ebitda", "fcf"],
      "холдинг: обычный корпоративный набор выручка → EBITDA → FCF")

# «Чистая прибыль» подтипов: у банков строка за период, у остальных общая.
bank_rows = {row["label"]: row["key"] for row in svc.metrics_catalog(svc.SECTOR_BANK)}
check(bank_rows.get("Чистая прибыль") == "net_profit_total",
      "банки: «Чистая прибыль» — строка ОПиУ за период")
for sector in (svc.SECTOR_EXCHANGE, svc.SECTOR_INSURANCE, svc.SECTOR_HOLDING):
    rows = {row["label"]: row["key"] for row in svc.metrics_catalog(sector)}
    check(rows.get("Чистая прибыль") == "net_profit",
          f"{sector}: «Чистая прибыль» — общий показатель")

# =============================================================================
# 4. Каталог разбора: новые статьи распознаются, паттерны согласованы
# =============================================================================
for key in ("ev", "div_income", "dividend_payout", "share_price",
            "shares_count", "headcount", "labor_productivity", "labor_cost",
            "securities_income", "loan_portfolio", "loans_corporate",
            "loans_retail", "deposits_corporate", "deposits_retail",
            "loan_loss_reserves", "ldr", "bank_profitability",
            "capital_adequacy_n1", "capital_adequacy_total", "clients_count",
            "nonperforming_loans", "net_assets", "net_profit_minority",
            "total_liabilities", "investment_portfolio", "premiums_nonlife",
            "premiums_life"):
    check(key in svc.PARSING_BY_KEY, f"каталог разбора содержит {key}")

check(svc._match_priority(
        svc.PARSING_BY_KEY["total_liabilities"], "Итого обязательства",
    ) is not None
    and svc._match_priority(
        svc.PARSING_BY_KEY["total_liabilities"], "Итого капитал и обязательств",
    ) is None,
    "«Обязательства» матчится итогом секции, но не итогом баланса")

# «Чистая прибыль н/с» не затягивается общей чистой прибылью.
net_profit = svc.METRICS_BY_KEY["net_profit"]
check(svc._match_priority(
        net_profit, "Чистая прибыль, относящаяся на неконтролирующие доли",
    ) is None,
    "общая чистая прибыль игнорирует статью на неконтролирующие доли")
check(svc._match_priority(
        svc.PARSING_BY_KEY["net_profit_minority"],
        "Чистая прибыль, относящаяся на неконтролирующие доли",
    ) is not None,
    "статья на неконтролирующие доли матчится своим шаблоном")
check(svc._match_priority(net_profit, "Чистая прибыль") == 1,
      "обычная строка «Чистая прибыль» осталась в общем шаблоне")

# Паттерны разметки: банковские статьи подтипов распознаются по подписям
# из реальных отчетов.
check(svc._match_priority(
        svc.PARSING_BY_KEY["securities_income"], "Доходы по ценным бумагам",
    ) is not None, "доходы по ЦБ распознаются")
check(svc._match_priority(
        svc.PARSING_BY_KEY["loan_portfolio"], "Кредиты и авансы клиентам",
    ) is not None, "кредитный портфель распознается по строке баланса")
check(svc._match_priority(
        svc.PARSING_BY_KEY["capital_adequacy_n1"],
        "Достаточность основного капитала",
    ) is not None, "достаточность основного капитала распознается")
check(svc._match_priority(
        svc.PARSING_BY_KEY["premiums_nonlife"], "Премии Non-Life",
    ) is not None
    and svc._match_priority(
        svc.PARSING_BY_KEY["premiums_life"], "Премии Non-Life",
    ) is None,
    "«Премии Non-Life» не затягивается строкой Life")

# =============================================================================
# 5. Общий шаблон не пострадал
# =============================================================================
check(len(svc.metrics_catalog(svc.SECTOR_DEFAULT)) == len(svc.METRICS),
      "общий каталог без изменений")
check(svc.metrics_catalog(svc.SECTOR_DEFAULT)[0]["key"] == "revenue",
      "общий шаблон начинается с выручки")

print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки подтипов финансового сектора пройдены")
