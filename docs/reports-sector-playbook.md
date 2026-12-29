# Плейбук: сектор/подгруппы в разделе «Отчетность»

Чек-лист добавления нового сектора (крупных групп компаний) в раздел
«Отчетность». Использовать так: сказать агенту «добавь сектор X по
docs/reports-sector-playbook.md», приложив: название сектора, состав
подгрупп с тикерами, индивидуальные показатели подгрупп, общий набор
показателей сектора.

## Контекст реализации

Весь состав строк таблицы определяется сектором компании — всё в одном
файле `backend/services/report_metrics_service.py`:

- сектор по тикеру: `SECTOR_*` константы + `*_TICKERS = frozenset({...})`
  + ветки в `sector_for_symbol()`;
- строки: каталоги `METRICS` (default) и `*_ONLY_METRICS` (индивидуальные),
  склеенные в `PARSING_METRICS`;
- шаблоны: `*_TEMPLATE = (индивидуальные ключи, *_<SECTOR>_COMMON_KEYS)`,
  зарегистрированные в `SECTOR_TEMPLATES`;
- статичные значения, которых нет в МСФО-таблицах (натуральные/рыночные):
  справочник `*_REFERENCE_VALUES` (см. `ENERGY_REFERENCE_VALUES`);
- фронтенд — только косметика: подзаголовки в `renderMain()`
  (`frontend/js/reports.js`), домены для логотипов (`frontend/js/api.js`),
  мультипликаторы от капитализации в `marketCell()` (только если нужны
  новые P/…-строки от живой капитализации).

Эталоны для копирования: подгруппы ИТ (`IT_*`, 4 подгруппы), Энергетика
(`ENERGY_*`, натуральные показатели + справочник), подтипы Финансового
сектора (`FIN_*`, статьи отчетов). Тесты-зеркала: `tests_it_subsectors.py`,
`tests_energy_subsectors.py`, `tests_fin_subsectors.py`.

## Шаги

### 1. Константы сектора и тикеры

В `report_metrics_service.py` рядом с блоком соседнего сектора:

```python
SECTOR_<NAME>_<SUBGROUP> = "<name>_<subgroup>"   # ключ сектора (snake_case)

<NAME>_<SUBGROUP>_TICKERS = frozenset({
    "TICKR",           # Название компании (ао/ап при паре акций)
})
```

Уточнить реальные имена компаний по тикерам (Мосбиржа) — они идут в
комментарии. Пары акций (ап) добавлять отдельными тикерами (RTKM/RTKMP).

### 2. Ветки в sector_for_symbol()

По ветке на подгруппу до fallback на `SECTOR_DEFAULT` (сектор по тикеру
главнее содержимого отчета — см. `sector_for_columns`).

### 3. Каталог строк `*_ONLY_METRICS`

Кортеж `MetricDef(key, label, unit, group, source, patterns=…)`:

- сначала общие для сектора строки (free float в ИТ, FCF/акцию в
  Энергетике), потом по подгруппам с комментариями-шапками;
- все строки шаблонов `core=True` — показываются без данных (прочерк);
- `unit`: money / share / pct / x / count (единицы count — в подписи
  строки, как «Отгрузки ПО, млрд ₽»);
- `group`: income / per_share / cashflow / balance / ratios / physical;
- расходы — `absolute=True` (в отчетах в скобках);
- `patterns` — регулярки по нормализованному label (нижний регистр,
  пунктуация → пробел; «R&D» → «r d», «ПО» → «по»). Проверять коллизии:
  «Отгрузки по договорам» не должен ловиться (`^отгрузк\w* по$`);
- рыночные заготовки (цена/див. доход, free float) — без patterns;
- дописать каталог в `PARSING_METRICS`.

### 4. Общий блок и шаблоны подгрупп

```python
_<NAME>_COMMON_KEYS = (...)   # порядок по «общим показателям» сектора;
                              # вплетать строки default-каталога
                              # (интерес/долг/наличность), которых нет в списке

<NAME>_<SUBGROUP>_TEMPLATE = (
    "individual_key", ...,
    *_<NAME>_COMMON_KEYS,     # или spread с исключениями через frozenset
)                             # (см. _ENERGY_WITHOUT_EBITDA / _ENERGY_GENERATION_WITHOUT)
```

Зарегистрировать все шаблоны в `SECTOR_TEMPLATES`. Строки других секторов
(например дивидендные `div_income`/`dividend_payout`) не тащить без
необходимости.

### 5. (Опционально) Справочник значений

Если индивидуальные показатели не попадают в МСФО-таблицы (натуральные,
управленческие, рыночные) и данные нужны сразу — добавить
`*_REFERENCE_VALUES = {"TICKER": {key: {"YYYY-MM-DD:year|quarter": v}}}`
(источник smart-lab `/q/ТИКЕР/f/y/` и `/f/q/MSFO/`); слияние в колонки
делает `_apply_reference_values` в `company_financials` автоматически.
Решение по умолчанию — строки-заготовки (прочерки), справочник отдельным
шагом по запросу.

### 6. Фронтенд

- `frontend/js/reports.js`, `renderMain()`: подзаголовки
  `<sector key> → «СЕКТОР — подгруппа»`;
- `frontend/js/api.js`: домены сайтов новых тикеров (логотипы);
- `marketCell()` — только если появились мультипликаторы, считаемые от
  живой капитализации (как `p_fcf`/`fcf_yield` у Энергетики).

### 7. Тесты

Создать `backend/tests_<name>_subsectors.py` (зеркало
`tests_it_subsectors.py`): сектор по каждому тикеру (+ пара акций,
+ чужие тикеры не задеты); состав/порядок строк каждой подгруппы
(индивидуальные в начале, общий блок, позиции новых общих строк); все
строки core; новые ключи в `PARSING_BY_KEY` с unit/group; распознавание
patterns на формулировках из отчетов (и отрицательные кейсы); сбор
значений из синтетической таблицы (`build_columns`, расходы из скобок);
default-каталог не изменен; прежние секторы не задеты.

## Быстрый цикл корректировки (CLI)

Весь цикл «найти отчет → загрузить → посмотреть → докрутить» — без
сервера и браузера, командами из корня репозитория
(`venv/Scripts/python.exe` или `python`):

```bash
# добыча: список отчетов компании и скачивание файлов (smart-lab →
# прямые ссылки e-disclosure/сайтов эмитентов) в data/reports/ТИКЕР/
python -m scripts.fetch_report reports SBER
python -m scripts.fetch_report download SBER --latest 3   # или --quarter 2026Q3 --year 2026
python -m scripts.fetch_report smartlab SBER --annual     # таблица значений (для *_REFERENCE_VALUES)
python -m scripts.fetch_report name SBER                  # имена эмитента (MOEX ISS)

# разбор и диагностика
python -m scripts.report_cli ingest data/reports/SBER --ticker SBER
python -m scripts.report_cli coverage --ticker SBER   # прочерки + непойманные строки
python -m scripts.report_cli tables data/reports/SBER/отчет.pdf  # дамп таблиц
python -m scripts.report_cli match "формулировка из отчета" --patterns
python -m scripts.report_cli rebuild --ticker SBER    # пересборка колонок в БД
```

- `coverage` — главный диагностический инструмент: по колонкам компании
  показывает прочерки шаблона сектора и список «непойманных» строк
  (числа есть — метрики нет, `diagnose_tables`); источник — файл, `#id`
  загрузки или весь тикер из БД.
- После правок patterns пересборка не обязательна для новых загрузок
  (они разбираются сразу актуальной логикой), но нужна для старых:
  `rebuild --ticker` (без `--reparse` — быстро, из tables_json).
- Файлы удобно складывать в `data/reports/<ТИКЕР>/` (в git не входят) —
  `ingest` принимает и папку.

### Регрессия по реальным отчетам

`data/fixtures/*.json` — корпус фикстур (tables_json загрузок + снапшот
колонок), коммитится в репозиторий. После любых правок общих patterns и
парсера проверять, что прежние компании не изменились:

```bash
python -m backend.tests_report_fixtures
# отличия ожидаемы (сознательно изменили логику) — обновить снапшоты:
python -m backend.tests_report_fixtures --update
python -m scripts.report_cli export-fixtures --force   # добавить новые загрузки в корпус
```

## Проверка

```bash
python -m backend.tests_<name>_subsectors
python -m backend.tests_fin_subsectors   # без регрессий
python -m backend.tests_energy_subsectors
python -m backend.tests_report_metrics
python -m backend.tests_report_fixtures  # прежние загрузки не изменились
```

Вручную: `python -m backend.main` → «Отчетность» → выбрать по компании
каждой подгруппы (подзаголовок, состав строк, прочерки в заготовках),
плюс компанию прежнего сектора (состав не изменился).
