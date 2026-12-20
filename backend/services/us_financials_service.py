"""Финансовая отчётность NYSE/NASDAQ (ОПиУ, баланс, ДДС) через Yahoo Finance.

Раздел «Отчётность» (js/reports.js) по USA-тикетам: годовые и квартальные
таблицы строк-показателей как на сайте Yahoo. Источник — неофициальный
эндпоинт fundamentals-timeseries (тот же, что запрашивает сам сайт Yahoo):
/ws/fundamentals-timeseries/v1/finance/timeseries/{TICKER}
    ?type=annual{Field},…,quarterly{Field},…&period1=0&period2=<now>&merge=false
Yahoo отдаёт 4 годовых периода и 4-5 кварталов независимо от диапазона —
это потолок API, поэтому period1=0.

Формат ответа нормализуется: {"symbol": "US:AAPL", "currency": "USD",
"annual"/"quarterly": {"income"/"balance"/"cashflow": {periods, rows}}}.
periods — [{"end": "2025-09-30", "label": "Q3 2025"}] от новых к старым,
rows — [{"key", "label", "kind", "values"}] из каталога _STATEMENT_FIELDS:
kind подсказывает фронту формат (money/eps/shares), значения выровнены по
индексам periods, отсутствующие у Yahoo строки не рисуются вовсе, а пустые
периоды — «—».

Часть полей Yahoo перевёл на коды dataIdV2 (легаси-имена приходят пустыми):
TotalRevenue -> EQ2CG, BasicEPS -> EQBQ4, DilutedEPS -> EQ4P8,
BasicAverageShares -> EQEZO, DilutedAverageShares -> EQAFC,
DividendPerShare -> EQNN0 (коды одинаковы для всех тикеров). У v2-строк
суффикс периода ('EQ2CG_12M' — год, 'EQ2CG_3M' — квартал) и значение в
restatedValue вместо reportedValue — разбор покрывает оба варианта.

Чанк-запросы: типов в каталоге больше сотни, URL режется на куски по 40
типов (длинные URL Yahoo/TCP молча теряют — как в yfinance, лимит ~2KB).
Crumb-механика и кэш — см. _fetch_crumb и FINANCIALS_TTL.
"""
import asyncio
import time
from typing import Optional
from urllib.parse import quote

import aiohttp

from . import us_service

# query2 надёжнее query1 для fundamentals (query1 отвечает 429 чаще).
QUERY2 = "https://query2.finance.yahoo.com"

# Заголовки те же, что у цен/новостей Yahoo: без браузерного User-Agent
# отдаётся страница-заглушка (см. us_service._YA_HEADERS).
_HEADERS = us_service._YA_HEADERS

# Жизнь кэшей в секундах: crumb Yahoo живёт дольше, но перестраховка
# дешевле повторного 401; отчётность пересматривается раз в квартал —
# час в памяти почти ничего не стоит.
CRUMB_TTL = 3600
FINANCIALS_TTL = 3600
# Максимум тикеров в кэше: watchlist из десятков бумаг, потолок — от
# баловства с чужими тикерами; вытесняется самый старый.
_MAX_CACHE = 200
# Типов на один запрос: ~40 имён по ~25 символов — половина безопасных 2KB.
_CHUNK_TYPES = 40

_crumb: tuple[Optional[str], float] = (None, 0.0)
_financials_cache: dict[str, tuple[dict, float]] = {}

# Каталог строк: (поле timeseries, подпись, формат) в порядке сайта Yahoo
# (основные статьи сверху, детализация ниже). kind: money — суммы,
# eps — значения на акцию (доллары с копейками), shares — число акций.
# Имя поля с префиксом 'EQ' — код dataIdV2 (см. докстринг модуля).
# Отсутствующая у тикера строка не рисуется, поэтому избыток каталога
# безопасен (у банков нет CostOfRevenue/GrossProfit, у ритейла — R&D).
_STATEMENT_FIELDS: dict[str, tuple[tuple[str, str, str], ...]] = {
    "income": (
        ("EQ2CG", "Выручка", "money"),
        ("CostOfRevenue", "Себестоимость", "money"),
        ("GrossProfit", "Валовая прибыль", "money"),
        ("ResearchAndDevelopment", "Расходы на исследования (R&D)", "money"),
        ("SellingGeneralAndAdministration", "Коммерческие и адм. расходы", "money"),
        ("OperatingExpense", "Операционные расходы всего", "money"),
        ("OperatingIncome", "Операционная прибыль", "money"),
        ("NetInterestIncome", "Чистый процентный доход", "money"),
        ("InterestIncome", "Процентный доход", "money"),
        ("InterestExpense", "Процентные расходы", "money"),
        ("NetNonOperatingInterestIncomeExpense", "Проценты и прочие фин. статьи", "money"),
        ("OtherIncomeExpense", "Прочие доходы/расходы", "money"),
        ("PretaxIncome", "Прибыль до налогов", "money"),
        ("TaxProvision", "Налог на прибыль", "money"),
        ("NetIncome", "Чистая прибыль (вкл. долю меньшинства)", "money"),
        ("NetIncomeCommonStockholders", "Чистая прибыль", "money"),
        ("EBITDA", "EBITDA", "money"),
        ("EQBQ4", "EPS (базовая)", "eps"),
        ("EQ4P8", "EPS (разводнённая)", "eps"),
        ("EQNN0", "Дивиденд на акцию", "eps"),
        ("EQEZO", "Акции в обращении (базовые)", "shares"),
        ("EQAFC", "Акции в обращении (разводнённые)", "shares"),
    ),
    "balance": (
        ("CashAndCashEquivalents", "Денежные средства", "money"),
        ("OtherShortTermInvestments", "Краткосрочные инвестиции", "money"),
        ("CashCashEquivalentsAndShortTermInvestments",
         "Ден. средства и краткосрочные инвестиции", "money"),
        ("Receivables", "Дебиторская задолженность", "money"),
        ("Inventory", "Запасы", "money"),
        ("PrepaidAssets", "Расходы будущих периодов", "money"),
        ("OtherCurrentAssets", "Прочие оборотные активы", "money"),
        ("CurrentAssets", "Оборотные активы", "money"),
        ("NetPPE", "Основные средства (чистые)", "money"),
        ("Goodwill", "Гудвилл", "money"),
        ("OtherIntangibleAssets", "Нематериальные активы", "money"),
        ("OtherNonCurrentAssets", "Прочие внеоборотные активы", "money"),
        ("TotalNonCurrentAssets", "Внеоборотные активы", "money"),
        ("TotalAssets", "Активы всего", "money"),
        ("AccountsPayable", "Кредиторская задолженность", "money"),
        ("CurrentDebt", "Краткосрочный долг", "money"),
        ("CurrentCapitalLeaseObligation", "Текущие обязательства по лизингу", "money"),
        ("CurrentDebtAndCapitalLeaseObligation", "Краткосрочный долг и лизинг", "money"),
        ("OtherCurrentLiabilities", "Прочие краткосрочные обязательства", "money"),
        ("CurrentLiabilities", "Краткосрочные обязательства", "money"),
        ("LongTermDebt", "Долгосрочный долг", "money"),
        ("LongTermCapitalLeaseObligation", "Долгосрочные обязательства по лизингу", "money"),
        ("LongTermDebtAndCapitalLeaseObligation", "Долгосрочный долг и лизинг", "money"),
        ("OtherNonCurrentLiabilities", "Прочие долгосрочные обязательства", "money"),
        ("TotalNonCurrentLiabilitiesNetMinorityInterest",
         "Долгосрочные обязательства", "money"),
        ("TotalLiabilitiesNetMinorityInterest", "Обязательства всего", "money"),
        ("TotalDebt", "Долг всего", "money"),
        ("NetDebt", "Чистый долг", "money"),
        ("WorkingCapital", "Оборотный капитал", "money"),
        ("MinorityInterest", "Доля меньшинства", "money"),
        ("PreferredStockEquity", "Привилегированные акции", "money"),
        ("CommonStockEquity", "Акционерный капитал (обыкн.)", "money"),
        ("RetainedEarnings", "Нераспределённая прибыль", "money"),
        ("AdditionalPaidInCapital", "Добавочный капитал", "money"),
        ("TreasuryStock", "Казначейские акции", "money"),
        ("OtherEquityInterest", "Прочий капитал", "money"),
        ("TotalEquityGrossMinorityInterest", "Капитал всего", "money"),
        ("OrdinarySharesNumber", "Акции в обращении", "shares"),
    ),
    "cashflow": (
        ("NetIncomeFromContinuingOperations",
         "Чистая прибыль (текущая деятельность)", "money"),
        ("Depreciation", "Амортизация", "money"),
        ("DepreciationAndAmortization", "Амортизация (DD&A)", "money"),
        ("DeferredIncomeTax", "Отложенные налоги", "money"),
        ("StockBasedCompensation", "Выплаты акциями (SBC)", "money"),
        ("OtherNonCashItems", "Прочие неденежные статьи", "money"),
        ("ChangesInAccountReceivables", "Изменение дебиторской задолженности", "money"),
        ("ChangeInInventory", "Изменение запасов", "money"),
        ("ChangeInAccountPayable", "Изменение кредиторской задолженности", "money"),
        ("ChangeInWorkingCapital", "Изменение оборотного капитала", "money"),
        ("OperatingCashFlow", "Операционный денежный поток", "money"),
        ("CapitalExpenditure", "Капитальные расходы (CapEx)", "money"),
        ("InvestingCashFlow", "Инвестиционный денежный поток", "money"),
        ("NetIssuancePaymentsOfDebt", "Чистое привлечение/погашение долга", "money"),
        ("NetCommonStockIssuance", "Чистая эмиссия акций", "money"),
        ("CommonStockPayments", "Выкуп акций (байбэк)", "money"),
        ("CashDividendsPaid", "Выплаченные дивиденды", "money"),
        ("NetOtherFinancingCharges", "Прочие финансовые статьи", "money"),
        ("FinancingCashFlow", "Финансовый денежный поток", "money"),
        ("EffectOfExchangeRateChanges", "Валютные курсовые разницы", "money"),
        ("ChangesInCash", "Изменение денежных средств", "money"),
        ("BeginningCashPosition", "Денежные средства на начало", "money"),
        ("EndCashPosition", "Денежные средства на конец", "money"),
        ("FreeCashFlow", "Свободный денежный поток (FCF)", "money"),
    ),
}


def _request_type(field: str, scale: str) -> str:
    """Имя поля каталога -> тип запроса: 'annualTotalAssets' / 'EQ2CG_12M'."""
    if field.startswith("EQ"):
        return f"{field}_{'12M' if scale == 'annual' else '3M'}"
    return f"{'annual' if scale == 'annual' else 'quarterly'}{field}"


def _invalidate_crumb() -> None:
    global _crumb
    _crumb = (None, 0.0)


async def _fetch_crumb(session: aiohttp.ClientSession) -> Optional[str]:
    """Cookie (fc.yahoo.com / finance.yahoo.com) -> getcrumb -> строка."""
    global _crumb
    value, ts = _crumb
    if value and time.time() - ts < CRUMB_TTL:
        return value
    # getcrumb отдаёт text/plain: 'Accept: application/json' (из _HEADERS)
    # вызывает 406 Not Acceptable — здесь только User-Agent.
    headers = {"User-Agent": _HEADERS["User-Agent"]}
    for cookie_url in ("https://fc.yahoo.com/", "https://finance.yahoo.com/"):
        # Cookie собирает cookie_jar сессии; статус (404/302/200) неважен.
        try:
            await session.get(cookie_url, headers=headers, allow_redirects=False)
        except Exception:  # noqa: BLE001 — пробуем getcrumb с тем, что есть
            pass
        try:
            async with session.get(f"{QUERY2}/v1/test/getcrumb", headers=headers) as resp:
                if resp.status != 200:
                    continue
                crumb = (await resp.text()).strip()
        except Exception:  # noqa: BLE001 — следующий источник cookie
            continue
        # HTML-ответ = консент-страница/заглушка, не crumb.
        if crumb and len(crumb) <= 64 and "<" not in crumb:
            _crumb = (crumb, time.time())
            return crumb
    return None


def _period_label(end: Optional[str], scale: str) -> str:
    """Колонка таблицы: '2025' для года, 'Q3 2025' для квартала."""
    if not end or len(end) < 7:
        return "—"
    year = end[:4]
    if scale == "annual":
        return year
    return f"Q{(int(end[5:7]) - 1) // 3 + 1} {year}"


def _normalize(symbol: str, values_by_type: dict, currency: Optional[str]) -> dict:
    """Собранные по типам запросов значения -> payload раздела.

    Периоды вида отчётности — объединение дат всех её полей от новых к
    старым; значения строк выровнены по индексам периодов, строки без
    единого значения не рисуются вовсе.
    """
    payload: dict = {
        "symbol": f"US:{symbol}",
        "currency": currency or "USD",
        "annual": {},
        "quarterly": {},
    }
    for scale in ("annual", "quarterly"):
        for kind, fields in _STATEMENT_FIELDS.items():
            dates: set[str] = set()
            for field, _, _ in fields:
                dates.update(values_by_type.get(_request_type(field, scale), {}))
            ordered = sorted(dates, reverse=True)
            # Основные поля Yahoo держит 4 года / 5 кварталов; отдельные
            # легаси-строки возвращают на период больше и дают колонку
            # из одних «—» — обрезаем до среза, как на самом сайте Yahoo.
            ordered = ordered[:(4 if scale == "annual" else 5)]
            rows = []
            for field, label, value_kind in fields:
                date_map = values_by_type.get(_request_type(field, scale), {})
                values = [date_map.get(date) for date in ordered]
                if any(value is not None for value in values):
                    rows.append({
                        "key": field, "label": label, "kind": value_kind,
                        "values": values,
                    })
            payload[scale][kind] = {
                "periods": [
                    {"end": date, "label": _period_label(date, scale)}
                    for date in ordered
                ],
                "rows": rows,
            }
    return payload


async def fetch_us_financials(ticker: str) -> dict:
    """Отчётность US-тикера -> нормализованный payload (кэш FINANCIALS_TTL).

    При 401 крошка обновляется и вся выборка делается один раз повторно;
    сетевые ошибки и не-200 сводятся к {'error': …} (см. us_service).
    """
    key = str(ticker or "").upper().strip()
    if not key:
        return {"error": "Empty ticker"}
    cached = _financials_cache.get(key)
    if cached and time.time() - cached[1] < FINANCIALS_TTL:
        return cached[0]

    types = [
        _request_type(field, scale)
        for scale in ("annual", "quarterly")
        for fields in _STATEMENT_FIELDS.values()
        for field, _, _ in fields
    ]
    chunks = [
        types[start:start + _CHUNK_TYPES]
        for start in range(0, len(types), _CHUNK_TYPES)
    ]

    values_by_type: dict[str, dict[str, Optional[float]]] = {}
    currency: Optional[str] = None
    raw = None
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20)) as session:
        for attempt in range(2):
            crumb = await _fetch_crumb(session)
            if not crumb:
                return {"error": "Yahoo недоступен (не получен crumb)"}
            values_by_type = {}
            currency = None
            stale_crumb = False
            for chunk in chunks:
                url = (f"{QUERY2}/ws/fundamentals-timeseries/v1/finance/timeseries/"
                       f"{quote(key)}?symbol={quote(key)}"
                       f"&type={','.join(chunk)}&period1=0&period2={int(time.time())}"
                       f"&merge=false&crumb={crumb}")
                try:
                    async with session.get(url, headers=_HEADERS) as resp:
                        if resp.status == 401 and attempt == 0:
                            # Крошка не принята — обновляем и начинаем заново.
                            _invalidate_crumb()
                            stale_crumb = True
                            break
                        if resp.status != 200:
                            return {"error": f"Not found (Status {resp.status})"}
                        raw = await resp.json(content_type=None)
                except asyncio.TimeoutError:
                    return {"error": "Timeout"}
                except Exception as e:  # noqa: BLE001 — конвенция us_service
                    return {"error": str(e)}
                result = ((raw or {}).get("timeseries") or {}).get("result") or []
                for row in result:
                    if not isinstance(row, dict):
                        continue
                    for row_key, items in row.items():
                        # meta/timestamp — служебные, остальное — ряды полей.
                        if row_key in ("meta", "timestamp") or not isinstance(items, list):
                            continue
                        date_map = values_by_type.setdefault(row_key, {})
                        for item in items:
                            if not isinstance(item, dict):
                                continue
                            date = item.get("asOfDate")
                            if not isinstance(date, str) or len(date) < 10:
                                continue
                            value = item.get("reportedValue") or item.get("restatedValue")
                            if isinstance(value, dict):
                                value = value.get("raw")
                            if isinstance(value, bool) or not isinstance(value, (int, float)):
                                value = None
                            date_map[date[:10]] = value
                            # Валюту отчётности подсказывают v2-строки
                            # (currencyCode); легаси-ряды её не несут.
                            code = item.get("currencyCode")
                            if currency is None and isinstance(code, str) and code:
                                currency = code
            if not stale_crumb:
                break
    if not values_by_type:
        return {"error": "Empty timeseries result"}

    payload = _normalize(key, values_by_type, currency)
    if len(_financials_cache) >= _MAX_CACHE:
        oldest = min(_financials_cache.items(), key=lambda item: item[1][1])[0]
        _financials_cache.pop(oldest)
    _financials_cache[key] = (payload, time.time())
    return payload
