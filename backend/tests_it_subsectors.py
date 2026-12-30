"""Проверка подгрупп информационных технологий (report_metrics_service).

ИТ разобраны на подгруппы по типу бизнеса (как финансовый сектор на
подтипы и энергетика на подгруппы): софт (DIAS, POSI, BAZA, DATA, SOFL,
ASTR), интернет-платформы (YDEX, VKCO, HEAD, CNRU), телеком (RTKM/RTKMP)
и майнинг (BTBR). Таблица каждой подгруппы = индивидуальные строки
подгруппы (управленческие показатели софта, доля поиска, платящие
клиенты, цена/див. доход ап) + общий блок ИТ (порядок — по колонке
«Полный общий набор»: выручка → опер. прибыль → … → опер. расходы), в
который вплетены строки default-каталога (процентные расходы,
расшифровка долга).

Запуск: python -m backend.tests_it_subsectors
"""
from backend.services import report_metrics_service as svc

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def catalog_keys(sector):
    return [row["key"] for row in svc.metrics_catalog(sector)]


def catalog_labels(sector):
    return [row["label"] for row in svc.metrics_catalog(sector)]


# =============================================================================
# 1. Сектор по тикеру: все 13 бумаг таблицы + пары акций
# =============================================================================
SOFT = ("DIAS", "POSI", "BAZA", "DATA", "SOFL", "ASTR")
PLATFORM = ("YDEX", "VKCO", "HEAD", "CNRU")
TELECOM = ("RTKM", "RTKMP")
MINING = ("BTBR",)

for ticker in SOFT:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_IT_SOFT,
          f"{ticker} — софт")
for ticker in PLATFORM:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_IT_PLATFORM,
          f"{ticker} — интернет-платформы")
for ticker in TELECOM:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_IT_TELECOM,
          f"{ticker} — телеком (префы Ростелекома)")
for ticker in MINING:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_IT_MINING,
          f"{ticker} — майнинг")
check(svc.sector_for_symbol("MOEX:SBER") == svc.SECTOR_BANK,
      "банки не задеты ИТ")
check(svc.sector_for_symbol("MOEX:GAZP") == svc.SECTOR_ENERGY_OILGAS,
      "энергетика не задета ИТ")
check(svc.sector_for_symbol("MOEX:OZON") == svc.SECTOR_DEFAULT,
      "компания вне списков ИТ остается в общем каталоге")
check(svc.sector_for_symbol("MOEX:DIAS") == svc.SECTOR_IT_SOFT,
      "префикс биржи не мешает сектору")
check(svc.sector_for_symbol("dias") == svc.SECTOR_IT_SOFT,
      "регистр тикера не важен")

# =============================================================================
# 2. Общий блок ИТ — в каждой подгруппе
# =============================================================================
# Порядок колонки «Полный общий набор» + вплетенные строки default-каталога
# (помечены комментарием).
IT_COMMON_KEYS = (
    "revenue",                  # Выручка
    "operating_profit",         # Опер. прибыль
    "ebitda",                   # EBITDA
    "net_profit",               # Чистая прибыль
    "interest_expense",         # default: Процентные расходы
    "operating_cash_flow",      # Опер. ДП
    "capex",                    # CAPEX
    "fcf",                      # FCF
    "fcf_per_share",            # FCF/акцию
    "eps",                      # EPS
    "total_assets",             # Активы
    "net_assets",               # Чистые активы
    "debt",                     # Долг
    "long_term_liabilities",    # default: Долгосрочные обязательства
    "short_term_liabilities",   # default: Краткосрочные обязательства
    "cash",                     # Наличность
    "net_debt",                 # Чистый долг
    "market_cap",               # Капитализация
    "ev",                       # EV
    "book_value",               # Баланс-стоимость
    "bv_per_share",             # BV/акцию
    "ebitda_margin",            # Рентаб. EBITDA
    "net_margin",               # Чистая рентаб.
    "roe",                      # ROE
    "roa",                      # ROA
    "pe",                       # P/E
    "p_fcf",                    # P/FCF
    "ps",                       # P/S
    "pb",                       # P/BV
    "ev_ebitda",                # EV/EBITDA
    "debt_ebitda",              # Долг / EBITDA
    "fcf_yield",                # Доходность FCF
    "rd_capex",                 # R&D/CAPEX
    "capex_revenue",            # CAPEX/Выручка
    "free_float",               # Free float — общая строка ИТ
    "labor_cost",               # Расх. на персонал (Расходы / чел / год)
    "amortization",             # Амортизация
    "operating_expenses",       # Опер. расходы
)
IT_SECTORS = (
    svc.SECTOR_IT_SOFT,
    svc.SECTOR_IT_PLATFORM,
    svc.SECTOR_IT_TELECOM,
    svc.SECTOR_IT_MINING,
)

for sector in IT_SECTORS:
    keys = catalog_keys(sector)
    missing = [key for key in IT_COMMON_KEYS if key not in keys]
    check(not missing, f"{sector}: общий блок ИТ на месте ({missing})")
    # Дивидендные строки финансового сектора в общий блок ИТ не входят —
    # у телекома своя пара строк по ап.
    extra = [key for key in ("div_income", "dividend_payout") if key in keys]
    check(not extra, f"{sector}: дивидендные строки финсектора не входят ({extra})")

# Free float — между CAPEX/Выручка и расх. на персонал во всех подгруппах.
for sector in IT_SECTORS:
    keys = catalog_keys(sector)
    check(keys.index("free_float") == keys.index("capex_revenue") + 1
          and keys.index("labor_cost") == keys.index("free_float") + 1,
          f"{sector}: free float — после CAPEX/Выручка, перед персоналом")

# У подгрупп все строки обязательные — показываются даже без данных.
for sector in IT_SECTORS:
    non_core = [row["key"] for row in svc.metrics_catalog(sector)
                if not row["core"]]
    check(not non_core, f"{sector}: все строки обязательные ({non_core})")

# Подписи новых общих строк.
labels = catalog_labels(svc.SECTOR_IT_MINING)
for label in ("FCF/акцию", "Баланс-стоимость", "BV/акцию", "P/FCF",
              "EV/EBITDA", "Доходность FCF", "R&D/CAPEX", "CAPEX/Выручка",
              "Free float", "Расходы / чел / год", "Чистые активы"):
    check(label in labels, f"майнинг: строка «{label}»")

# =============================================================================
# 3. Индивидуальные строки подгрупп
# =============================================================================
SOFT_KEYS = (
    "ebitdac", "nic", "rd_expense", "cost_of_revenue",
    "software_shipments", "contracted_revenue",
)
SOFT_LABELS = (
    "EBITDAC", "NIC", "НИОКР", "Себестоимость",
    "Отгрузки ПО, млрд ₽", "Законтрактованная выручка",
)
PLATFORM_KEYS = ("search_share", "paying_clients")
PLATFORM_LABELS = ("Доля поиска", "Платящие клиенты, тыс.")
TELECOM_KEYS = ("pref_share_price", "pref_div_income")
TELECOM_LABELS = ("Цена акции (ап)", "Див. доход (ап)")

soft_keys = catalog_keys(svc.SECTOR_IT_SOFT)
soft_labels = catalog_labels(svc.SECTOR_IT_SOFT)
check(soft_keys == list(SOFT_KEYS) + list(IT_COMMON_KEYS),
      "софт: индивидуальные строки + общий блок")
for label in SOFT_LABELS:
    check(label in soft_labels, f"софт: строка «{label}»")

platform_keys = catalog_keys(svc.SECTOR_IT_PLATFORM)
check(platform_keys == list(PLATFORM_KEYS) + list(IT_COMMON_KEYS),
      "платформы: индивидуальные строки + общий блок")
for label in PLATFORM_LABELS:
    check(label in catalog_labels(svc.SECTOR_IT_PLATFORM),
          f"платформы: строка «{label}»")

telecom_keys = catalog_keys(svc.SECTOR_IT_TELECOM)
check(telecom_keys == list(TELECOM_KEYS) + list(IT_COMMON_KEYS),
      "телеком: строки префов + общий блок")
for label in TELECOM_LABELS:
    check(label in catalog_labels(svc.SECTOR_IT_TELECOM),
          f"телеком: строка «{label}»")

check(catalog_keys(svc.SECTOR_IT_MINING) == list(IT_COMMON_KEYS),
      "майнинг: только общий блок ИТ")

# Себестоимость и НИОКР — расходы (по модулю); отгрузки, платящие клиенты
# и доля поиска — натуральные показатели.
by_key = {row["key"]: row for row in svc.metrics_catalog(svc.SECTOR_IT_SOFT)}
check(by_key["cost_of_revenue"]["unit"] == svc.UNIT_MONEY,
      "себестоимость — денежная строка")
check(by_key["software_shipments"]["group"] == svc.GROUP_PHYSICAL,
      "отгрузки ПО — натуральный показатель")
platform_by_key = {
    row["key"]: row for row in svc.metrics_catalog(svc.SECTOR_IT_PLATFORM)
}
check(platform_by_key["paying_clients"]["group"] == svc.GROUP_PHYSICAL,
      "платящие клиенты — натуральный показатель")
check(platform_by_key["search_share"]["unit"] == svc.UNIT_PERCENT,
      "доля поиска — проценты")
check(platform_by_key["search_share"]["group"] == svc.GROUP_PHYSICAL,
      "доля поиска — натуральный показатель")
telecom_by_key = {
    row["key"]: row for row in svc.metrics_catalog(svc.SECTOR_IT_TELECOM)
}
check(telecom_by_key["pref_share_price"]["unit"] == svc.UNIT_PER_SHARE,
      "цена ап — на акцию")
check(telecom_by_key["pref_div_income"]["unit"] == svc.UNIT_PERCENT,
      "див. доход ап — проценты")

# Порядок шаблонов совпадает с каталогом.
check(svc.IT_SOFT_TEMPLATE == tuple(soft_keys), "софт: каталог == шаблон")
check(svc.IT_PLATFORM_TEMPLATE == tuple(platform_keys),
      "платформы: каталог == шаблон")
check(svc.IT_TELECOM_TEMPLATE == tuple(telecom_keys),
      "телеком: каталог == шаблон")
check(svc.IT_MINING_TEMPLATE == tuple(
    catalog_keys(svc.SECTOR_IT_MINING)), "майнинг: каталог == шаблон")

# =============================================================================
# 4. Каталог разбора: новые статьи распознаются
# =============================================================================
NEW_KEYS = SOFT_KEYS + PLATFORM_KEYS + TELECOM_KEYS + ("free_float",)
for key in NEW_KEYS:
    check(key in svc.PARSING_BY_KEY, f"каталог разбора содержит {key}")

check(svc.PARSING_BY_KEY["free_float"].unit == svc.UNIT_PERCENT
      and svc.PARSING_BY_KEY["free_float"].group == svc.GROUP_RATIOS,
      "free float — проценты в блоке мультипликаторов")


def matches(key, label):
    return svc._match_priority(svc.PARSING_BY_KEY[key], label) is not None


# EBITDAC не путается с EBITDA (границы слова) и наоборот.
check(matches("ebitdac", "EBITDAC"), "«EBITDAC» распознается")
check(not matches("ebitda", "EBITDAC"), "EBITDAC не попадает в EBITDA")
check(matches("ebitda", "EBITDA, млн руб."), "строка EBITDA не сломана")
check(matches("nic", "NIC"), "«NIC» распознается")
check(not matches("nic", "Чистая прибыль"), "чистая прибыль не попадает в NIC")

# НИОКР — все формулировки, включая «R&D» после нормализации пунктуации.
check(matches("rd_expense", "НИОКР"), "«НИОКР» распознается")
check(matches("rd_expense", "Расходы на НИОКР"), "«Расходы на НИОКР»")
check(matches("rd_expense", "Затраты на НИОКР"), "«Затраты на НИОКР»")
check(matches("rd_expense", "R&D expenses"), "«R&D expenses» (норм. «r d»)")

# Себестоимость.
check(matches("cost_of_revenue", "Себестоимость"), "«Себестоимость»")
check(matches("cost_of_revenue", "Себестоимость продаж"),
      "«Себестоимость продаж»")
check(matches("cost_of_revenue", "Cost of sales"), "«Cost of sales»")
check(not matches("operating_expenses", "Себестоимость"),
      "себестоимость не попадает в опер. расходы")

# Отгрузки ПО: «по» — только отдельное слово.
check(matches("software_shipments", "Отгрузки ПО"),
      "«Отгрузки ПО» распознается")
check(matches("software_shipments", "Отгрузка программных продуктов"),
      "«Отгрузка программных продуктов»")
check(not matches("software_shipments", "Отгрузки по договорам лизинга"),
      "«Отгрузки по договорам…» не распознается")

# Платформы.
check(matches("search_share", "Доля поиска"), "«Доля поиска»")
check(matches("search_share", "Доля рынка поиска"), "«Доля рынка поиска»")
check(matches("paying_clients", "Платящие клиенты"),
      "«Платящие клиенты» распознается")
check(matches("paying_clients", "Число платящих клиентов"),
      "«Число платящих клиентов»")

# Законтрактованная выручка.
check(matches("contracted_revenue", "Законтрактованная выручка"),
      "«Законтрактованная выручка» распознается")

# Рыночные заготовки (цена/див. доход ап, free float) — без шаблонов
# распознавания, как «Цена акции (ао)» финсектора.
for key in ("pref_share_price", "pref_div_income", "free_float"):
    check(not svc.PARSING_BY_KEY[key].patterns, f"{key} — без шаблонов")

# =============================================================================
# 5. Сбор строк из таблицы: расходы по модулю, натуральные — как в источнике
# =============================================================================
check(svc._wrap_value(48.3, svc.PARSING_BY_KEY["free_float"], None)
      == {"v": 48.3, "u": "pct"}, "free float сохраняется в процентах")
check(svc._wrap_value(12.4, svc.PARSING_BY_KEY["software_shipments"], None)
      == {"v": 12.4, "u": "raw"},
      "отгрузки ПО сохраняются «как в источнике»")

# Таблица из презентации: себестоимость и НИОКР идут в скобках —
# показываются положительными (absolute=True).
cols = svc.build_columns([{
    "key": "income", "title": "Консолидированный отчет о прибылях и убытках",
    "raw_title": "", "units": "",
    "columns": ["Показатель", "За три месяца, 31 марта 2026 г."],
    "rows": [
        {"label": "Выручка", "indent": 0, "cells": ["8 752"]},
        {"label": "Себестоимость продаж", "indent": 0, "cells": ["(3 210)"]},
        {"label": "НИОКР", "indent": 0, "cells": ["(1 105)"]},
        {"label": "Отгрузки ПО", "indent": 0, "cells": ["10,4"]},
    ],
}])
values = cols[0]["values"] if cols else {}
check(values.get("revenue", {}).get("v") == 8752.0,
      "выручка распознается в таблице софта")
cost = values.get("cost_of_revenue")
check(cost is not None and cost["v"] == 3210.0,
      "себестоимость из скобок — положительная")
rd = values.get("rd_expense")
check(rd is not None and rd["v"] == 1105.0,
      "НИОКР из скобок — положительный")
check(values.get("software_shipments") == {"v": 10.4, "u": "raw"},
      "отгрузки ПО собираются из таблицы")

# =============================================================================
# 6. Общий шаблон и прежние секторы не пострадали
# =============================================================================
check(len(svc.metrics_catalog(svc.SECTOR_DEFAULT)) == len(svc.METRICS),
      "общий каталог без изменений")
check(svc.metrics_catalog(svc.SECTOR_DEFAULT)[0]["key"] == "revenue",
      "общий шаблон начинается с выручки")
bank_keys = catalog_keys(svc.SECTOR_BANK)
check("net_interest_income" in bank_keys and "free_float" not in bank_keys,
      "банки: состав прежний, строки ИТ не проникают")
energy_keys = catalog_keys(svc.SECTOR_ENERGY_OILGAS)
check("revenue" in energy_keys and "ebitdac" not in energy_keys,
      "энергетика: состав прежний, строки ИТ не проникают")
fin_keys = catalog_keys(svc.SECTOR_INSURANCE)
check("premiums_nonlife" in fin_keys and "ebitdac" not in fin_keys,
      "страховщик: состав прежний, строки ИТ не проникают")

# =============================================================================
# 7. Справочник квартальных показателей ИТ (smart-lab, 2026 Q1–Q3)
# =============================================================================
# Недостающие периоды — отдельными колонками с прочерками в остальных
# строках; единицы — по типу строки: деньги — млрд ₽, проценты — %,
# мультипликаторы — x, удельные (₽/акцию, штуки) — как в источнике.
# С 2026-12 ручной справочник дополнен сгенерированным со smart-lab
# (SMARTLAB_REFERENCE_VALUES, deep-merge: ручные значения главнее) — у
# тикеров появились годовые колонки 2021–2025 и кварталы 2025Q3/Q4.
columns = []
svc._apply_reference_values(columns, "MOEX:DIAS")
check(len(columns) == 10, "справочник DIAS: 5 кварталов + 5 годовых колонок")
by_key = {column["key"]: column for column in columns}
check({"2026-03-31:quarter", "2026-06-30:quarter", "2026-09-30:quarter",
       "2025-09-30:quarter", "2025-12-31:quarter"} <= set(by_key)
      and {"2021-12-31:year", "2025-12-31:year"} <= set(by_key),
      "периоды справочника DIAS — кварталы 2025Q3–2026Q3 + годы 2021–2025")
check(by_key["2026-03-31:quarter"]["label"] == "2026Q1",
      "колонка справочника — подпись квартала")
q1 = by_key["2026-03-31:quarter"]["values"]
check(q1.get("revenue") == {"v": 2.89, "u": "bn"},
      "DIAS 2026Q1: выручка 2.89 млрд ₽")
check(q1.get("ebitdac") == {"v": 0.4, "u": "bn"},
      "DIAS 2026Q1: EBITDAC 0.4 млрд ₽")
check(q1.get("nic") == {"v": 0.37, "u": "bn"}, "DIAS 2026Q1: NIC 0.37 млрд ₽")
check(q1.get("contracted_revenue") == {"v": 20.9, "u": "bn"},
      "DIAS 2026Q1: законтрактованная выручка 20.9 млрд ₽")
check(q1.get("free_float") == {"v": 15, "u": "pct"},
      "DIAS 2026Q1: free float 15%")
check(q1.get("pe") == {"v": 12.5, "u": "x"}, "DIAS 2026Q1: P/E 12.5×")
check(q1.get("eps") == {"v": 44, "u": "raw"},
      "DIAS 2026Q1: EPS 44 ₽ (как в источнике)")
check(q1.get("rd_expense") == {"v": 0.351, "u": "bn"},
      "DIAS 2026Q1: НИОКР 0.351 млрд ₽")
check("book_value" not in by_key["2026-09-30:quarter"]["values"],
      "DIAS 2026Q3: заглушка «0.00» баланс-стоимости не попадает в справочник")

# Загруженный отчет главнее справочника.
columns = [{
    "key": "2026-03-31:quarter", "label": "2026Q1", "full_label": "2026Q1",
    "kind": "quarter", "year": 2026, "quarter": 1, "end": "2026-03-31",
    "sort": 20260331, "values": {"revenue": {"v": 9.9, "u": "bn"}},
}]
svc._apply_reference_values(columns, "MOEX:DIAS")
check(columns[0]["values"]["revenue"] == {"v": 9.9, "u": "bn"},
      "распознанное из отчета приоритетнее справочника")
check(columns[0]["values"].get("ebitdac") == {"v": 0.4, "u": "bn"},
      "остальные показатели справочника добавлены")

# У ВК последний опубликованный квартал — 2026Q2 (в Q3 smart-lab ставит
# заглушку «0.00» чистого долга — она в справочник не попадает).
columns = []
svc._apply_reference_values(columns, "MOEX:VKCO")
vk_by_key = {column["key"]: column for column in columns}
check({"2026-03-31:quarter", "2026-06-30:quarter", "2026-09-30:quarter",
       "2021-12-31:year"} <= set(vk_by_key),
      "справочник VKCO: кварталы 2025Q3–2026Q3 + годовые колонки")
check(vk_by_key["2026-06-30:quarter"]["values"].get("net_debt")
      == {"v": 61.3, "u": "bn"},
      "VKCO 2026Q2: чистый долг 61.3 млрд ₽")
check("net_debt" not in vk_by_key["2026-03-31:quarter"]["values"]
      and "net_debt" not in vk_by_key["2026-09-30:quarter"]["values"],
      "VKCO 2026Q1/Q3: заглушка «0.00» чистого долга не попадает в справочник")

# Телеком: префы Ростелекома.
columns = []
svc._apply_reference_values(columns, "MOEX:RTKM")
rtkm_q3 = {column["key"]: column for column in columns}[
    "2026-09-30:quarter"]["values"]
check(rtkm_q3.get("pref_share_price") == {"v": 40, "u": "raw"},
      "RTKM 2026Q3: цена ап 40 ₽ (как в источнике)")
check(rtkm_q3.get("pref_div_income") == {"v": 0, "u": "pct"},
      "RTKM 2026Q3: див. доход ап 0%")

# Платформы и майнинг.
columns = []
svc._apply_reference_values(columns, "MOEX:HEAD")
head_q3 = {column["key"]: column for column in columns}[
    "2026-09-30:quarter"]["values"]
check(head_q3.get("paying_clients") == {"v": 259.2, "u": "raw"},
      "HEAD 2026Q3: платящие клиенты 259.2 (как в источнике)")
columns = []
svc._apply_reference_values(columns, "MOEX:YDEX")
ydex_q1 = {column["key"]: column for column in columns}[
    "2026-03-31:quarter"]["values"]
check(ydex_q1.get("search_share") == {"v": 69.8, "u": "pct"},
      "YDEX 2026Q1: доля поиска 69.8%")
columns = []
svc._apply_reference_values(columns, "MOEX:BTBR")
check(len(columns) == 9, "справочник BTBR: кварталы 2025Q3–2026Q3 + годы")

# Тикеры без справочника ничего не добавляют.
columns = []
svc._apply_reference_values(columns, "MOEX:OZON")
check(columns == [], "у тикеров без справочника колонки не создаются")

print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки подгрупп ИТ пройдены")
