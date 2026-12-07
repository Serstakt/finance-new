"""Проверка подгрупп энергетики (report_metrics_service).

Энергетика разобрана на подгруппы по типу бизнеса (как финансовый сектор
на подтипы): электрогенерация (IRAO, HYDR, LSNG/LSNGP), нефтегаз (GAZP,
GAZPP, LKOH, NVTK, ROSN, SIBN, TRNFP) и Сургутнефтегаз (SNGS/SNGSP — тот
же нефтегаз, но без EBITDA-строк). Таблица каждой подгруппы = натуральные
показатели подгруппы + общий блок энергетики (порядок — по колонке
«Общие показатели»: выручка → опер. прибыль → … → опер. расходы), в
который вплетены строки default-каталога (чистая прибыль, процентные
расходы, расшифровка долга, денежные средства, Долг/EBITDA).

Запуск: python -m backend.tests_energy_subsectors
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
# 1. Сектор по тикеру: все 10 компаний таблицы + пары акций
# =============================================================================
GENERATION = ("IRAO", "HYDR", "LSNG", "LSNGP")
OILGAS = ("GAZP", "GAZPP", "LKOH", "NVTK", "ROSN", "SIBN", "TRNFP")
SURGUT = ("SNGS", "SNGSP")

for ticker in GENERATION:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_ENERGY_GENERATION,
          f"{ticker} — электрогенерация")
for ticker in OILGAS:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_ENERGY_OILGAS,
          f"{ticker} — нефтегаз")
for ticker in SURGUT:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_ENERGY_SURGUT,
          f"{ticker} — Сургутнефтегаз (нефтегаз без EBITDA)")
check(svc.sector_for_symbol("MOEX:SBER") == svc.SECTOR_BANK,
      "банки не задеты энергетикой")
check(svc.sector_for_symbol("MOEX:IRAO") == svc.SECTOR_ENERGY_GENERATION,
      "префикс биржи не мешает сектору")

# =============================================================================
# 2. Общий блок энергетики — в каждой подгруппе
# =============================================================================
# Порядок колонки «Общие показатели» таблицы энергетики + вплетенные
# строки default-каталога (помечены комментарием).
ENERGY_COMMON_KEYS = (
    "revenue",                  # Выручка
    "operating_profit",         # Опер. прибыль
    "ebitda",                   # EBITDA (у Сургутнефтегаза нет)
    "net_profit",               # default: Чистая прибыль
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
    "net_debt",                 # Чистый долг
    "cash",                     # default: Денежные средства
    "market_cap",               # Капитализация
    "ev",                       # EV
    "ev_ebitda",                # EV/EBITDA (у Сургутнефтегаза нет)
    "book_value",               # Баланс-стоимость
    "bv_per_share",             # BV/акцию
    "ebitda_margin",            # Рентаб. EBITDA
    "net_margin",               # Чистая рентаб.
    "debt_ebitda",              # default: Долг / EBITDA
    "roe",                      # ROE
    "roa",                      # ROA
    "pe",                       # P/E
    "p_fcf",                    # P/FCF
    "ps",                       # P/S
    "pb",                       # P/BV
    "rd_capex",                 # R&D/CAPEX
    "capex_revenue",            # CAPEX/Выручка
    "fcf_yield",                # Доходность FCF
    "div_income",               # Див. доход (ао)
    "dividend_payout",          # Дивиденды/прибыль
    "amortization",             # Амортизация
    "operating_expenses",       # Опер. расходы
)
ENERGY_SECTORS = (
    svc.SECTOR_ENERGY_GENERATION,
    svc.SECTOR_ENERGY_OILGAS,
    svc.SECTOR_ENERGY_SURGUT,
)

# Исключения из общего блока: у электрогенерации нет строк без источников
# (FCF/акцию, P/FCF, Доходность FCF, CAPEX/Выручка, R&D/CAPEX, Долг/EBITDA,
# див. доход (ао), Дивиденды/прибыль, EV, EV/EBITDA, Баланс-стоимость,
# BV/акцию, Рентаб. EBITDA, Чистая рентаб.); у нефтегаза — FCF/акцию,
# Дивиденды/прибыль, див. доход (ао), Доходность FCF, CAPEX/Выручка,
# R&D/CAPEX, BV/акцию и EV/EBITDA; у Сургутнефтегаза — EBITDA-строки.
GENERATION_WITHOUT = (
    "fcf_per_share",
    "p_fcf",
    "fcf_yield",
    "capex_revenue",
    "rd_capex",
    "debt_ebitda",
    "div_income",
    "dividend_payout",
    "ev",
    "ev_ebitda",
    "book_value",
    "bv_per_share",
    "ebitda_margin",
    "net_margin",
)
OILGAS_WITHOUT = (
    "fcf_per_share",
    "dividend_payout",
    "div_income",
    "fcf_yield",
    "capex_revenue",
    "rd_capex",
    "bv_per_share",
    "ev_ebitda",
)
SURGUT_WITHOUT = ("ebitda", "ev_ebitda")

for sector in ENERGY_SECTORS:
    keys = catalog_keys(sector)
    if sector == svc.SECTOR_ENERGY_GENERATION:
        without = GENERATION_WITHOUT
    elif sector == svc.SECTOR_ENERGY_OILGAS:
        without = OILGAS_WITHOUT
    else:
        without = SURGUT_WITHOUT
    expected = [key for key in ENERGY_COMMON_KEYS if key not in without]
    missing = [key for key in expected if key not in keys]
    check(not missing, f"{sector}: общий блок энергетики на месте ({missing})")
    extra = [key for key in without if key in keys]
    check(not extra, f"{sector}: строки-исключения убраны ({extra})")

# EBITDA и EV/EBITDA: у генерации и нефтегаза осталась только EBITDA
# (EV/EBITDA убрана), у Сургутнефтегаза — ни одной.
check("ebitda" in catalog_keys(svc.SECTOR_ENERGY_GENERATION)
      and "ev_ebitda" not in catalog_keys(svc.SECTOR_ENERGY_GENERATION),
      "генерация: EBITDA осталась, EV/EBITDA убрана")
check("ebitda" in catalog_keys(svc.SECTOR_ENERGY_OILGAS)
      and "ev_ebitda" not in catalog_keys(svc.SECTOR_ENERGY_OILGAS),
      "нефтегаз: EBITDA осталась, EV/EBITDA убрана")
surgut_keys = catalog_keys(svc.SECTOR_ENERGY_SURGUT)
check("ebitda" not in surgut_keys and "ev_ebitda" not in surgut_keys,
      "Сургутнефтегаз: строки EBITDA и EV/EBITDA убраны")

# У генерации остаются строки, не попавшие в исключения.
generation_keys = catalog_keys(svc.SECTOR_ENERGY_GENERATION)
for key in ("fcf", "eps", "market_cap",
            "roe", "roa", "pe", "ps", "pb"):
    check(key in generation_keys,
          f"генерация: строка «{key}» осталась в общем блоке")

# Подписи оставшихся общих строк — по таблице нефтегаза.
labels = catalog_labels(svc.SECTOR_ENERGY_OILGAS)
for label in ("Баланс-стоимость", "P/FCF", "Чистые активы"):
    check(label in labels, f"нефтегаз: строка «{label}»")

# У подгрупп все строки обязательные — показываются даже без данных.
for sector in ENERGY_SECTORS:
    non_core = [row["key"] for row in svc.metrics_catalog(sector)
                if not row["core"]]
    check(not non_core, f"{sector}: все строки обязательные ({non_core})")

# =============================================================================
# 3. Индивидуальные натуральные показатели подгрупп
# =============================================================================
# Строки натуральных показателей в шаблоне электрогенерации (КИУМ и ЛЭП
# из шаблона убраны, но статьи продолжают распознаваться).
GENERATION_KEYS = (
    "installed_capacity", "heat_capacity", "electricity_output",
    "electricity_supply", "heat_supply", "capacity_price",
)
# Единицы измерения — в подписи строки, как на smart-lab.
GENERATION_LABELS = (
    "Установл. мощность, ГВт", "Установл. тепл. мощность, Гкал/ч",
    "Выработка э/э, млрд кВт·ч", "Отпуск э/э из сети, млрд кВт·ч",
    "Отпуск тепл. энергии, млн Гкал", "Цена/мощность, ₽/кВт",
)
# Статьи разбираются независимо от шаблона строк.
GENERATION_PARSE_KEYS = GENERATION_KEYS + (
    "capacity_factor", "power_lines_length",
)
OILGAS_KEYS = ("oil_production", "oil_refining", "gas_production")
OILGAS_LABELS = ("Добыча нефти, млн т", "Переработка нефти, млн т",
                 "Добыча газа, млрд м³")

generation_keys = catalog_keys(svc.SECTOR_ENERGY_GENERATION)
generation_labels = catalog_labels(svc.SECTOR_ENERGY_GENERATION)
check(generation_keys[:len(GENERATION_KEYS)] == list(GENERATION_KEYS),
      "электрогенерация: натуральные показатели в начале таблицы")
for label in GENERATION_LABELS:
    check(label in generation_labels, f"электрогенерация: строка «{label}»")
for absent in ("capacity_factor", "power_lines_length"):
    check(absent not in generation_keys,
          f"электрогенерация: строка «{absent}» убрана из шаблона")

# Натуральные показатели нефтегаза: у подгруппы из шаблона убраны
# (статьи продолжают распознаваться), у Сургутнефтегаза — на месте.
for absent in OILGAS_KEYS:
    check(absent not in catalog_keys(svc.SECTOR_ENERGY_OILGAS),
          f"нефтегаз: строка «{absent}» убрана из шаблона")
surgut_keys = catalog_keys(svc.SECTOR_ENERGY_SURGUT)
surgut_labels = catalog_labels(svc.SECTOR_ENERGY_SURGUT)
check(surgut_keys[:len(OILGAS_KEYS)] == list(OILGAS_KEYS),
      "Сургутнефтегаз: натуральные показатели нефтегаза в начале таблицы")
for label in OILGAS_LABELS:
    check(label in surgut_labels, f"Сургутнефтегаз: строка «{label}»")

# Натуральные строки в группе «Натуральные показатели».
for row in svc.metrics_catalog(svc.SECTOR_ENERGY_GENERATION)[:len(GENERATION_KEYS)]:
    check(row["group"] == svc.GROUP_PHYSICAL,
          f"«{row['label']}» — натуральный показатель")

# Порядок шаблонов совпадает с каталогом.
check(svc.ENERGY_GENERATION_TEMPLATE == tuple(
    generation_keys), "электрогенерация: каталог == шаблон")
check(svc.ENERGY_OILGAS_TEMPLATE == tuple(
    catalog_keys(svc.SECTOR_ENERGY_OILGAS)), "нефтегаз: каталог == шаблон")
check(svc.ENERGY_SURGUT_TEMPLATE == tuple(
    surgut_keys), "Сургутнефтегаз: каталог == шаблон")

# =============================================================================
# 4. Каталог разбора: новые статьи распознаются
# =============================================================================
for key in GENERATION_PARSE_KEYS + OILGAS_KEYS + (
        "fcf_per_share", "book_value", "bv_per_share", "p_fcf",
        "capex_revenue", "fcf_yield", "rd_capex"):
    check(key in svc.PARSING_BY_KEY, f"каталог разбора содержит {key}")

# «Баланс-стоимость» — производная капитала, своих шаблонов у строки нет.
check("book_value" not in svc.PARSING_BY_KEY
      or not svc.PARSING_BY_KEY["book_value"].patterns,
      "«Баланс-стоимость» — без собственных шаблонов разбора")


def matches(key, label):
    return svc._match_priority(svc.PARSING_BY_KEY[key], label) is not None


# Натуральные показатели распознаются из производственных таблиц
# (презентации, годовые отчеты).
check(matches("installed_capacity", "Установленная мощность, МВт"),
      "«Установл. мощность» распознается")
check(matches("installed_capacity", "Установленная электрическая мощность, МВт"),
      "«Установл. мощность» — с уточнением «электрическая»")
check(not matches("installed_capacity", "Установленная тепловая мощность, Гкал/ч"),
      "тепловая мощность не попадает в электрическую")
check(matches("heat_capacity", "Установленная тепловая мощность, Гкал/ч"),
      "«Установл. тепл. мощность» распознается")
check(matches("electricity_output", "Выработка э/э"),
      "«Выработка э/э» распознается")
check(matches("electricity_output", "Выработка электроэнергии"),
      "«Выработка электроэнергии» распознается")
check(matches("electricity_supply", "Отпуск э/э из сети"),
      "«Отпуск э/э из сети» распознается")
check(matches("electricity_supply", "Полезный отпуск электроэнергии"),
      "«Полезный отпуск электроэнергии» распознается")
check(not matches("electricity_supply", "Отпуск тепловой энергии"),
      "тепловая энергия не попадает в электроотпуск")
check(matches("heat_supply", "Отпуск тепловой энергии"),
      "«Отпуск тепл. энергии» распознается")
check(matches("capacity_factor", "КИУМ"),
      "«КИУМ» распознается")
check(matches("capacity_factor", "Коэффициент использования установленной мощности"),
      "«КИУМ» — полная подпись коэффициента")
check(matches("power_lines_length", "Протяженность ЛЭП"),
      "«Протяженность ЛЭП» распознается")
check(matches("power_lines_length", "Протяженность линий электропередачи"),
      "«Протяженность ЛЭП» — полная подпись")
check(matches("capacity_price", "Цена/мощность"),
      "«Цена/мощность» распознается")
check(matches("oil_production", "Добыча нефти"),
      "«Добыча нефти» распознается")
check(matches("oil_refining", "Переработка нефти"),
      "«Переработка нефти» распознается")
check(matches("gas_production", "Добыча газа"),
      "«Добыча газа» распознается")

# =============================================================================
# 5. Выводимые показатели: CAPEX/Выручка считается из статей колонки
# =============================================================================
values = {
    "revenue": {"v": 1000.0, "u": "bn"},
    "capex": {"v": 250.0, "u": "bn"},
}
svc._derive_column(values)
check(values.get("capex_revenue") == {"v": 25.0, "u": "pct"},
      "CAPEX/Выручка выведена: 250/1000 × 100 = 25%")

values = {"capex": {"v": 250.0, "u": "bn"}}
svc._derive_column(values)
check("capex_revenue" not in values,
      "без выручки CAPEX/Выручка не выдумывается")

# Баланс-стоимость — из Капитала (строка «Итого капитал» достается equity
# с приоритетом 0, book_value ее не видит).
values = {"equity": {"v": 782.045, "u": "bn"}}
svc._derive_column(values)
check(values.get("book_value") == {"v": 782.045, "u": "bn"},
      "Баланс-стоимость выведена из Капитала")

values = {"equity": {"v": 782.045, "u": "bn"},
          "book_value": {"v": 700.0, "u": "bn"}}
svc._derive_column(values)
check(values.get("book_value") == {"v": 700.0, "u": "bn"},
      "Баланс-стоимость из отчета не перетирается выводом")

# =============================================================================
# 6. Справочник значений и сбор натуральных показателей
# =============================================================================
# UNIT_COUNT сохраняется «как в источнике» (до фикса _wrap_value значения
# натуральных строк терялись).
check(svc._wrap_value(48.3, svc.PARSING_BY_KEY["capacity_factor"], None)
      == {"v": 48.3, "u": "pct"}, "КИУМ сохраняется в процентах")
check(svc._wrap_value(31.2, svc.PARSING_BY_KEY["installed_capacity"], None)
      == {"v": 31.2, "u": "raw"}, "натуральное значение — как в источнике")

# Производственная таблица внутри распознанного отчета собирается.
prod_cols = svc.build_columns([{
    "key": "income", "title": "Производственные показатели", "raw_title": "",
    "units": "",
    "columns": ["Показатель", "За три месяца, 31 марта 2026 г."],
    "rows": [
        {"label": "Установленная мощность, МВт", "indent": 0,
         "cells": ["34 464"]},
        {"label": "Выработка электроэнергии, млрд кВт.ч", "indent": 0,
         "cells": ["20,1"]},
        {"label": "КИУМ, %", "indent": 0, "cells": ["48,3"]},
    ],
}])
prod_values = prod_cols[0]["values"] if prod_cols else {}
check(prod_values.get("installed_capacity") == {"v": 34464.0, "u": "raw"},
      "«Установл. мощность» собирается из производственной таблицы")
check(prod_values.get("electricity_output") == {"v": 20.1, "u": "raw"},
      "«Выработка э/э» собирается из производственной таблицы")
check(prod_values.get("capacity_factor") == {"v": 48.3, "u": "pct"},
      "«КИУМ» собирается из производственной таблицы")

# Справочник (smart-lab, годы + кварталы): недостающие периоды —
# отдельными колонками с прочерками в финансовых строках.
columns = []
svc._apply_reference_values(columns, "MOEX:IRAO")
check(len(columns) == 15, "справочник IRAO: 5 годовых + 10 квартальных колонок")
by_key = {column["key"]: column for column in columns}
check(set(by_key) == {f"{year}-12-31:year" for year in range(2020, 2025)}
      | {f"{end}:quarter" for end in (
          "2024-03-31", "2024-06-30", "2024-09-30", "2024-12-31",
          "2025-03-31", "2025-09-30", "2025-12-31",
          "2026-03-31", "2026-06-30", "2026-09-30")},
      "периоды справочника — годы 2020–2024 и кварталы 2024Q1–2026Q3")
check("2025-06-30:quarter" not in by_key,
      "квартал без данных справочника (2025Q2) не создается")
check(by_key["2024-12-31:year"]["values"].get("installed_capacity")
      == {"v": 31.2, "u": "raw"},
      "2024: установленная мощность 31,2 ГВт")
check(by_key["2024-12-31:year"]["values"].get("electricity_output")
      == {"v": 131.6, "u": "raw"},
      "2024: выработка 131,6 млрд кВт·ч")
check(by_key["2024-12-31:year"]["values"].get("capacity_factor")
      == {"v": 48.2, "u": "pct"},
      "2024: КИУМ 48,2%")
check(by_key["2024-12-31:year"]["values"].get("capacity_price")
      == {"v": -3971.0, "u": "raw"},
      "2024: цена/мощность −3971 ₽/кВт (как на smart-lab)")
check(by_key["2026-03-31:quarter"]["values"].get("installed_capacity")
      == {"v": 31.3, "u": "raw"},
      "2026Q1: установленная мощность 31,3 ГВт")
check(by_key["2026-03-31:quarter"]["values"].get("electricity_output")
      == {"v": 35.5, "u": "raw"},
      "2026Q1: выработка 35,5 млрд кВт·ч")
check(by_key["2026-03-31:quarter"]["values"].get("capacity_factor")
      == {"v": 52.5, "u": "pct"},
      "2026Q1: КИУМ 52,5%")
check(by_key["2026-09-30:quarter"]["values"].get("installed_capacity")
      == {"v": 28.5, "u": "raw"},
      "2026Q3: установленная мощность 28,5 ГВт")
check(by_key["2026-09-30:quarter"]["values"].get("capacity_price")
      == {"v": -1093.0, "u": "raw"},
      "2026Q3: цена/мощность −1093 ₽/кВт")
check(by_key["2026-03-31:quarter"]["label"] == "2026Q1"
      and by_key["2026-03-31:quarter"]["quarter"] == 1,
      "квартальная колонка справочника — подпись и номер квартала")
check("revenue" not in by_key["2024-12-31:year"]["values"],
      "в колонках справочника нет выдуманных финансовых значений")

# Существующая колонка дополняется; распознанное не перетирается.
columns = [{
    "key": "2026-03-31:quarter", "label": "2026Q1", "full_label": "2026Q1",
    "kind": "quarter", "year": 2026, "quarter": 1, "end": "2026-03-31",
    "sort": 20260331, "values": {"installed_capacity": {"v": 34.0, "u": "raw"}},
}]
svc._apply_reference_values(columns, "IRAO")
check(len(columns) == 15, "недостающие периоды добавлены к существующей колонке")
check(columns[0]["values"]["installed_capacity"] == {"v": 34.0, "u": "raw"},
      "распознанное из отчета приоритетнее справочника")
check(columns[0]["values"].get("capacity_factor") == {"v": 52.5, "u": "pct"},
      "остальные показатели справочника добавлены")

# Тикер без справочника ничего не меняет.
columns = []
svc._apply_reference_values(columns, "MOEX:GAZP")
check(columns == [], "у тикеров без справочника колонки не создаются")

# РусГидро: годы 2021–2025 и кварталы 2025Q3–2026Q3 (что публикует
# smart-lab); КИУМ и ЛЭП у HYDR остаются прочерками.
columns = []
svc._apply_reference_values(columns, "MOEX:HYDR")
by_key = {column["key"]: column for column in columns}
check(set(by_key) == {f"{year}-12-31:year" for year in range(2021, 2026)}
      | {f"{end}:quarter" for end in (
          "2025-09-30", "2025-12-31", "2026-03-31",
          "2026-06-30", "2026-09-30")},
      "справочник HYDR — годы 2021–2025 и кварталы 2025Q3–2026Q3")
check(by_key["2025-12-31:year"]["values"].get("installed_capacity")
      == {"v": 38.7, "u": "raw"},
      "HYDR 2025: установленная мощность 38,7 ГВт")
check(by_key["2025-12-31:year"]["values"].get("heat_capacity")
      == {"v": 19.0, "u": "raw"},
      "HYDR 2025: тепл. мощность 19,0 Гкал/ч")
check(by_key["2026-06-30:quarter"]["values"].get("electricity_output")
      == {"v": 36.0, "u": "raw"},
      "HYDR 2026Q2: выработка 36,0 млрд кВт·ч")
check(by_key["2026-09-30:quarter"]["values"].get("electricity_supply")
      == {"v": 34.7, "u": "raw"},
      "HYDR 2026Q3: отпуск э/э 34,7 млрд кВт·ч")
check("capacity_factor" not in by_key["2026-06-30:quarter"]["values"],
      "HYDR: КИУМ не выдумывается (smart-lab не публикует)")
check(by_key["2026-09-30:quarter"]["values"].get("capacity_price")
      == {"v": 25868.0, "u": "raw"},
      "HYDR 2026Q3: цена/мощность 25 868 ₽/кВт")

# =============================================================================
# 7. Общий шаблон не пострадал
# =============================================================================
check(len(svc.metrics_catalog(svc.SECTOR_DEFAULT)) == len(svc.METRICS),
      "общий каталог без изменений")
check(svc.metrics_catalog(svc.SECTOR_DEFAULT)[0]["key"] == "revenue",
      "общий шаблон начинается с выручки")

print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки подгрупп энергетики пройдены")
