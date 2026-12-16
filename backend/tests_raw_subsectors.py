"""Проверка подгрупп сырьевой промышленности (report_metrics_service).

Сырьевая промышленность разобрана на подгруппы по типу бизнеса (как
финансовый сектор на подтипы, энергетика и ИТ на подгруппы): сталь
(NLMK, CHMF/CHMFP, MAGN), металлы (GMKN/GMKNP, SELG, PLZL, ALRS/ALRSP),
удобрения (PHOR) и энергогенерация (ENPG). Таблица каждой подгруппы =
индивидуальные строки подгруппы (производство стали/продукции, продажи
стали, добыча никеля/меди/платины/палладия/золота/алмазов, продажи
золота, себестоимость золота, инсайдерское владение, удобрения,
выработка э/э и отпуск тепла) + общий блок сырья («Полный общий набор»
как у ИТ + себестоимость и персонал-метрики: Персонал, Произв. труда,
Расходы / чел / год).

Запуск: python -m backend.tests_raw_subsectors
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
# 1. Сектор по тикеру: все 11 бумаг таблицы + пары акций + чужие тикеры
# =============================================================================
STEEL = ("NLMK", "CHMF", "CHMFP", "MAGN")
METALS = ("GMKN", "GMKNP", "SELG", "PLZL", "ALRS", "ALRSP")
FERTILIZER = ("PHOR",)
ENERGY = ("ENPG",)

for ticker in STEEL:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_RAW_STEEL,
          f"{ticker} — сталь")
for ticker in METALS:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_RAW_METALS,
          f"{ticker} — металлы")
for ticker in FERTILIZER:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_RAW_FERTILIZER,
          f"{ticker} — удобрения")
for ticker in ENERGY:
    check(svc.sector_for_symbol(f"MOEX:{ticker}") == svc.SECTOR_RAW_ENERGY,
          f"{ticker} — энергогенерация сырья")
check(svc.sector_for_symbol("MOEX:SBER") == svc.SECTOR_BANK,
      "банки не задеты сырьем")
check(svc.sector_for_symbol("MOEX:GAZP") == svc.SECTOR_ENERGY_OILGAS,
      "энергетика не задета сырьем")
check(svc.sector_for_symbol("MOEX:RTKM") == svc.SECTOR_IT_TELECOM,
      "ИТ не задеты сырьем")
check(svc.sector_for_symbol("MOEX:OZON") == svc.SECTOR_DEFAULT,
      "компания вне списков сырья остается в общем каталоге")
check(svc.sector_for_symbol("nlmk") == svc.SECTOR_RAW_STEEL,
      "регистр тикера не важен")

# =============================================================================
# 2. Общий блок сырья — в каждой подгруппе
# =============================================================================
# «Полный общий набор» как у ИТ (порядок колонки) + строки сектора:
# себестоимость (последняя строка) и персонал-метрики (Персонал,
# Произв. труда — перед Расходы / чел / год из ИТ).
RAW_COMMON_KEYS = (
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
    "free_float",               # Free float
    "headcount",                # Персонал — персонал-метрика финсектора
    "labor_productivity",       # Произв. труда — персонал-метрика финсектора
    "labor_cost",               # Расходы / чел / год
    "amortization",             # Амортизация
    "operating_expenses",       # Опер. расходы
    "cost_of_revenue",          # Себестоимость — строка сектора
)
RAW_SECTORS = (
    svc.SECTOR_RAW_STEEL,
    svc.SECTOR_RAW_METALS,
    svc.SECTOR_RAW_FERTILIZER,
    svc.SECTOR_RAW_ENERGY,
)

for sector in RAW_SECTORS:
    keys = catalog_keys(sector)
    missing = [key for key in RAW_COMMON_KEYS if key not in keys]
    check(not missing, f"{sector}: общий блок сырья на месте ({missing})")
    # Дивидендные строки финансового сектора в общий блок сырья не входят.
    extra = [key for key in ("div_income", "dividend_payout") if key in keys]
    check(not extra, f"{sector}: дивидендные строки финсектора не входят ({extra})")

# Персонал-метрики: после free float, в порядке финсектора (Персонал →
# Произв. труда → Расходы / чел / год); себестоимость — последняя строка.
for sector in RAW_SECTORS:
    keys = catalog_keys(sector)
    check(keys.index("headcount") == keys.index("free_float") + 1
          and keys.index("labor_productivity") == keys.index("headcount") + 1
          and keys.index("labor_cost") == keys.index("labor_productivity") + 1,
          f"{sector}: персонал-метрики после free float, в порядке финсектора")
    check(keys[-1] == "cost_of_revenue",
          f"{sector}: себестоимость — последняя строка общего блока")

# У подгрупп все строки обязательные — показываются даже без данных.
for sector in RAW_SECTORS:
    non_core = [row["key"] for row in svc.metrics_catalog(sector)
                if not row["core"]]
    check(not non_core, f"{sector}: все строки обязательные ({non_core})")

# Подписи новых строк общего блока.
labels = catalog_labels(svc.SECTOR_RAW_STEEL)
for label in ("Персонал", "Произв. труда", "Расходы / чел / год",
              "Себестоимость", "Процентные расходы", "Чистые активы"):
    check(label in labels, f"сталь: строка «{label}»")

# =============================================================================
# 3. Индивидуальные строки подгрупп
# =============================================================================
STEEL_KEYS = ("steel_production", "product_output", "steel_sales")
STEEL_LABELS = ("Производство стали, млн т", "Производство продукции, млн т",
                "Продажи стали, млн т")
METALS_KEYS = (
    "nickel_production", "copper_production", "platinum_production",
    "palladium_production", "gold_production", "gold_sales", "gold_cost",
    "diamonds_production", "insider_ownership",
)
METALS_LABELS = (
    "Добыча никеля, тыс. т", "Добыча меди, тыс. т",
    "Добыча платины, тыс. унц", "Добыча палладия, тыс. унц",
    "Добыча золота, тыс. унц", "Продажи золота, тыс. унц",
    "Себестоимость золота, $/унц", "Добыча алмазов, млн карат",
    "Инсайдерское владение",
)
FERTILIZER_KEYS = ("fertilizer_output", "fertilizer_sales")
FERTILIZER_LABELS = ("Производство удобрений, млн т", "Продажи удобрений, млн т")
ENERGY_KEYS = ("electricity_output", "heat_supply")
ENERGY_LABELS = ("Выработка э/э, млрд кВт·ч", "Отпуск тепл. энергии, млн Гкал")

steel_keys = catalog_keys(svc.SECTOR_RAW_STEEL)
check(steel_keys == list(STEEL_KEYS) + list(RAW_COMMON_KEYS),
      "сталь: индивидуальные строки + общий блок")
for label in STEEL_LABELS:
    check(label in catalog_labels(svc.SECTOR_RAW_STEEL), f"сталь: строка «{label}»")

metals_keys = catalog_keys(svc.SECTOR_RAW_METALS)
check(metals_keys == list(METALS_KEYS) + list(RAW_COMMON_KEYS),
      "металлы: индивидуальные строки + общий блок")
for label in METALS_LABELS:
    check(label in catalog_labels(svc.SECTOR_RAW_METALS), f"металлы: строка «{label}»")

fertilizer_keys = catalog_keys(svc.SECTOR_RAW_FERTILIZER)
check(fertilizer_keys == list(FERTILIZER_KEYS) + list(RAW_COMMON_KEYS),
      "удобрения: индивидуальные строки + общий блок")
for label in FERTILIZER_LABELS:
    check(label in catalog_labels(svc.SECTOR_RAW_FERTILIZER),
          f"удобрения: строка «{label}»")

energy_keys = catalog_keys(svc.SECTOR_RAW_ENERGY)
check(energy_keys == list(ENERGY_KEYS) + list(RAW_COMMON_KEYS),
      "энергогенерация: строки энергетики + общий блок")
for label in ENERGY_LABELS:
    check(label in catalog_labels(svc.SECTOR_RAW_ENERGY),
          f"энергогенерация: строка «{label}»")

# Порядок шаблонов совпадает с каталогом.
check(svc.RAW_STEEL_TEMPLATE == tuple(steel_keys), "сталь: каталог == шаблон")
check(svc.RAW_METALS_TEMPLATE == tuple(metals_keys), "металлы: каталог == шаблон")
check(svc.RAW_FERTILIZER_TEMPLATE == tuple(fertilizer_keys),
      "удобрения: каталог == шаблон")
check(svc.RAW_ENERGY_TEMPLATE == tuple(energy_keys),
      "энергогенерация: каталог == шаблон")

# Натуральные показатели — группа PHYSICAL, инсайдерское владение и
# себестоимость золота в своих блоках.
by_key = {row["key"]: row for row in svc.metrics_catalog(svc.SECTOR_RAW_STEEL)}
check(by_key["steel_production"]["group"] == svc.GROUP_PHYSICAL,
      "производство стали — натуральный показатель")
check(by_key["steel_sales"]["group"] == svc.GROUP_PHYSICAL,
      "продажи стали — натуральный показатель")
metals_by_key = {
    row["key"]: row for row in svc.metrics_catalog(svc.SECTOR_RAW_METALS)
}
check(metals_by_key["gold_cost"]["group"] == svc.GROUP_PHYSICAL,
      "себестоимость золота — натуральный показатель")
check(metals_by_key["gold_cost"]["unit"] == svc.UNIT_COUNT,
      "себестоимость золота — единица в подписи")
check(metals_by_key["insider_ownership"]["unit"] == svc.UNIT_PERCENT
      and metals_by_key["insider_ownership"]["group"] == svc.GROUP_RATIOS,
      "инсайдерское владение — проценты в блоке мультипликаторов")
raw_energy_by_key = {
    row["key"]: row for row in svc.metrics_catalog(svc.SECTOR_RAW_ENERGY)
}
check(raw_energy_by_key["electricity_output"]["group"] == svc.GROUP_PHYSICAL,
      "выработка э/э — натуральный показатель")

# Энергогенерация сырья переиспользует строки энергетики.
check(svc.RAW_ENERGY_TEMPLATE[:2]
      == ("electricity_output", "heat_supply"),
      "ЭН+: строки из ENERGY_ONLY_METRICS, новых не заведено")

# =============================================================================
# 4. Каталог разбора: новые статьи распознаются
# =============================================================================
NEW_KEYS = STEEL_KEYS + METALS_KEYS + FERTILIZER_KEYS
for key in NEW_KEYS:
    check(key in svc.PARSING_BY_KEY, f"каталог разбора содержит {key}")


def matches(key, label):
    return svc._match_priority(svc.PARSING_BY_KEY[key], label) is not None


# Сталь.
check(matches("steel_production", "Производство стали"),
      "«Производство стали» распознается")
check(matches("steel_production", "Выплавка стали"), "«Выплавка стали»")
check(matches("product_output", "Производство продукции"),
      "«Производство продукции» распознается")
check(not matches("product_output", "Производство стали"),
      "«Производство стали» не попадает в «Производство продукции»")
check(not matches("steel_production", "Производство продукции"),
      "«Производство продукции» не попадает в «Производство стали»")
check(matches("steel_sales", "Продажи стали"), "«Продажи стали»")
check(matches("steel_sales", "Продажи стальной продукции"),
      "«Продажи стальной продукции»")
check(matches("steel_sales", "Реализация стали"), "«Реализация стали»")

# Металлы.
check(matches("nickel_production", "Добыча никеля"), "«Добыча никеля»")
check(matches("nickel_production", "Производство никеля"),
      "«Производство никеля»")
check(matches("copper_production", "Добыча меди"), "«Добыча меди»")
check(matches("platinum_production", "Добыча платины"), "«Добыча платины»")
check(matches("palladium_production", "Добыча палладия"),
      "«Добыча палладия»")
check(matches("gold_production", "Добыча золота"), "«Добыча золота»")
check(matches("gold_production", "Объем добычи золота"),
      "«Объем добычи золота» (Селигдар)")
check(matches("gold_sales", "Продажи золота"), "«Продажи золота»")
check(matches("gold_sales", "Реализация золота"), "«Реализация золота»")
check(matches("gold_cost", "Себестоимость золота"),
      "«Себестоимость золота» распознается")
check(matches("gold_cost", "Cash cost"), "«Cash cost»")
check(matches("diamonds_production", "Добыча алмазов"), "«Добыча алмазов»")

# Себестоимость золота не перехватывается общей себестоимостью (и наоборот).
check(not matches("cost_of_revenue", "Себестоимость золота"),
      "«Себестоимость золота» не попадает в общую «Себестоимость»")
check(matches("cost_of_revenue", "Себестоимость"),
      "общая «Себестоимость» не сломана")
check(matches("cost_of_revenue", "Себестоимость продаж"),
      "«Себестоимость продаж» не сломана")
check(not matches("gold_production", "Себестоимость золота"),
      "себестоимость золота не попадает в добычу")

# Удобрения.
check(matches("fertilizer_output", "Производство удобрений"),
      "«Производство удобрений»")
check(matches("fertilizer_output", "Выпуск удобрений"), "«Выпуск удобрений»")
check(matches("fertilizer_sales", "Продажи удобрений"),
      "«Продажи удобрений»")

# Инсайдерское владение — заготовка без шаблонов распознавания,
# как рыночные строки финсектора и free float.
check(not svc.PARSING_BY_KEY["insider_ownership"].patterns,
      "insider_ownership — без шаблонов")

# Энергогенерация сырья: строки уже распознавались энергетикой.
check(matches("electricity_output", "Выработка э/э"),
      "«Выработка э/э» распознается")
check(matches("heat_supply", "Отпуск тепловой энергии"),
      "«Отпуск тепловой энергии» распознается")

# =============================================================================
# 5. Сбор строк из таблицы: натуральные — как в источнике
# =============================================================================
check(svc._wrap_value(17.4, svc.PARSING_BY_KEY["steel_production"], None)
      == {"v": 17.4, "u": "raw"},
      "производство стали сохраняется «как в источнике»")
check(svc._wrap_value(1000, svc.PARSING_BY_KEY["gold_cost"], None)
      == {"v": 1000, "u": "raw"},
      "себестоимость золота сохраняется «как в источнике»")
check(svc._wrap_value(31, svc.PARSING_BY_KEY["insider_ownership"], None)
      == {"v": 31, "u": "pct"},
      "инсайдерское владение сохраняется в процентах")

# Таблица презентации стали: натуральные строки собираются вместе с
# выручкой ОПиУ (производственные таблицы раздел пока не извлекает —
# как в ИТ, строки проверяются на ОПиУ-титул).
cols = svc.build_columns([{
    "key": "income", "title": "Консолидированный отчет о прибылях и убытках",
    "raw_title": "", "units": "",
    "columns": ["Показатель", "9 месяцев 2026"],
    "rows": [
        {"label": "Выручка", "indent": 0, "cells": ["266 319"]},
        {"label": "Производство стали", "indent": 0, "cells": ["14,3"]},
        {"label": "Производство продукции", "indent": 0, "cells": ["16,1"]},
        {"label": "Продажи стали", "indent": 0, "cells": ["14,1"]},
    ],
}])
values = cols[0]["values"] if cols else {}
check(values.get("revenue", {}).get("v") == 266319.0,
      "выручка распознается в таблице стали")
check(values.get("steel_production") == {"v": 14.3, "u": "raw"},
      "производство стали собирается из таблицы")
check(values.get("product_output") == {"v": 16.1, "u": "raw"},
      "производство продукции собирается из таблицы")
check(values.get("steel_sales") == {"v": 14.1, "u": "raw"},
      "продажи стали собираются из таблицы")

# Таблица презентации золота: «Себестоимость золота» уходит в gold_cost,
# а не в общую себестоимость.
cols = svc.build_columns([{
    "key": "income", "title": "Консолидированный отчет о прибылях и убытках",
    "raw_title": "", "units": "",
    "columns": ["Показатель", "За 6 месяцев, 30 июня 2026 г."],
    "rows": [
        {"label": "Добыча золота", "indent": 0, "cells": ["520"]},
        {"label": "Продажи золота", "indent": 0, "cells": ["540"]},
        {"label": "Себестоимость золота", "indent": 0, "cells": ["1 220"]},
        {"label": "Себестоимость продаж", "indent": 0, "cells": ["(39 640)"]},
    ],
}])
values = cols[0]["values"] if cols else {}
check(values.get("gold_production") == {"v": 520.0, "u": "raw"},
      "добыча золота собирается из таблицы")
check(values.get("gold_sales") == {"v": 540.0, "u": "raw"},
      "продажи золота собираются из таблицы")
check(values.get("gold_cost") == {"v": 1220.0, "u": "raw"},
      "себестоимость золота собирается из таблицы")
check(values.get("cost_of_revenue") == {"v": 39640.0, "u": "raw"},
      "общая себестоимость собирается из своей строки")
check(values.get("cost_of_revenue") != values.get("gold_cost"),
      "общая себестоимость строку золота не забирает")

# =============================================================================
# 6. Общий шаблон и прежние секторы не пострадали
# =============================================================================
check(len(svc.metrics_catalog(svc.SECTOR_DEFAULT)) == len(svc.METRICS),
      "общий каталог без изменений")
check(svc.metrics_catalog(svc.SECTOR_DEFAULT)[0]["key"] == "revenue",
      "общий шаблон начинается с выручки")
bank_keys = catalog_keys(svc.SECTOR_BANK)
check("net_interest_income" in bank_keys
      and "steel_production" not in bank_keys,
      "банки: состав прежний, строки сырья не проникают")
energy_keys = catalog_keys(svc.SECTOR_ENERGY_OILGAS)
check("revenue" in energy_keys
      and "gold_cost" not in energy_keys
      and "steel_production" not in energy_keys,
      "энергетика: состав прежний, строки сырья не проникают")
soft_keys = catalog_keys(svc.SECTOR_IT_SOFT)
check("ebitdac" in soft_keys and "steel_production" not in soft_keys,
      "ИТ: состав прежний, строки сырья не проникают")
# Общая себестоимость ИТ-софта работает как раньше.
check(matches("cost_of_revenue", "Cost of sales"), "«Cost of sales» не сломан")
fin_keys = catalog_keys(svc.SECTOR_INSURANCE)
check("premiums_nonlife" in fin_keys and "gold_production" not in fin_keys,
      "страховщик: состав прежний, строки сырья не проникают")

print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки подгрупп сырьевой промышленности пройдены")
