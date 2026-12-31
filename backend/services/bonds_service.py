"""Облигации MOEX: сводная таблица рынка и купонные графики (бесплатный ISS).

Раздел «Облигации» собран с анонимного ISS (iss.moex.com), ключ не нужен:
- снимки досок T+ (/iss/engines/stock/markets/bonds/boards/<BOARD>/
  securities.json) — по каждой бумаге сразу цена, доходность, купон, НКД
  и погашение; отдельных запросов по бумагам для таблицы не нужно;
- купонный график (/iss/securities/<SECID>/bondization.json) — купоны со
  ставками, амортизация номинала и оферты для карточки облигации.

Токен Algopack (MOEX_API_TOKEN), если задан, переводит запросы на
apim.moex.com — котировки без 15-минутного лага анонимного ISS; при
ошибке — откат на анонимный iss.moex.com (как в futoi_service).

Доски T+ облигаций: ОФЗ — TQOB (включая юаневые), корпоративные — TQCB,
субфедеральные и муниципальные — TQOD (сейчас там во многом дубли
корпоративных с TQCB — их убирает дедуп по SECID, TQCB идёт первым),
валютные выпуски EUR/CNY — TQOE/TQOY, доска «Облигации Д» — TQRD.
Аукционы (AUCT/PACT/…) и прочие служебные режимы в раздел не попадают.
"""

import asyncio
import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import aiohttp

from backend.services.moex_service import get_moex_token

logger = logging.getLogger(__name__)

APIM_HOST = "https://apim.moex.com"
ISS_HOST = "https://iss.moex.com"

# Доски, попадающие в раздел. Одна бумага может торговаться на нескольких
# досках — при дедупе остаётся строка доски с бо́льшим оборотом за день.
BOARDS = ("TQOB", "TQCB", "TQOD", "TQOE", "TQOY", "TQRD")

# Тип облигации для фильтра фронтенда: (ключ фильтра, подпись). Ключи —
# значения фильтра «Тип» в js/bonds.js. Классификация только по доске:
# валюта номинала — отдельный фильтр «Валюта» (faceUnit), поэтому юаневые
# ОФЗ остаются в «Гос (ОФЗ)».
BOARD_TYPES = {
    "TQOB": ("gov", "Гос (ОФЗ)"),
    "TQCB": ("corp", "Корпоративные"),
    "TQOD": ("sub", "Субфедеральные"),
    "TQOE": ("corp", "Корпоративные"),
    "TQOY": ("corp", "Корпоративные"),
    "TQRD": ("corp", "Корпоративные"),
}

# Тип купона для фильтра «Купон»: свёртка BONDTYPE ISS в короткие ключи
# (строки сверки — подстроки русских значений BONDTYPE, как они приходят
# со снапшотов досок). Не распознанное — «other» (в т.ч. «Валютная
# облигация» = евробонды: их валютность покрывает фильтр «Валюта»).
COUPON_BUCKETS = (
    ("плавающим", "float"),
    ("фиксированным", "fix"),
    ("Структурная", "struct"),
    ("Дисконтная", "discount"),
    ("Конвертируемая", "convert"),
    ("Линкер", "linker"),
)


def _coupon_bucket(bond_type) -> str:
    """BONDTYPE ISS -> короткий ключ фильтра «Купон»."""
    s = str(bond_type or "")
    for needle, key in COUPON_BUCKETS:
        if needle in s:
            return key
    return "other"


# === Кредитные рейтинги (локальный справочник) ===============================
# Бесплатный ISS рейтингов не отдаёт (проверено: /ratings-пути и bulk-
# эндпоинты пусты), а реестр ФинРесурса закрыт WAF-ом для не-браузерных
# запросов. Поэтому рейтинг берётся из ручного справочника
# data/bonds_ratings.json (ключ — SECID или ISIN, значение {rating,
# agency, updated}); файл перечитывается при изменении — правки видны
# без перезапуска бэкенда.

RATINGS_PATH = Path(__file__).resolve().parents[2] / "data" / "bonds_ratings.json"

# Нормализованная шкала для фильтра/сортировки «не ниже BBB»: чем больше,
# тем надёжнее. Подпись рейтинга остаётся как в справочнике.
RATING_SCORES = {
    "AAA": 21, "AA+": 20, "AA": 19, "AA-": 18,
    "A+": 17, "A": 16, "A-": 15,
    "BBB+": 14, "BBB": 13, "BBB-": 12,
    "BB+": 11, "BB": 10, "BB-": 9,
    "B+": 8, "B": 7, "B-": 6,
    "CCC+": 5, "CCC": 4, "CCC-": 3,
    "CC": 2, "C": 1, "D": 0,
    # Русские подписи встречаются у локальных агентств — маппим на близкий
    # уровень национальной шкалы.
    "RU AAA": 21, "AAA(RU)": 21, "RU AA+": 20, "RU AA": 19, "RU AA-": 18,
}

# Кэш справочника: {"mtime": float|None, "data": {...}} — перечитываем
# только при изменении mtime файла.
_ratings_cache: dict = {"mtime": None, "data": {}}

# === Автоподкачка рейтингов из CCI Мосбиржи ==================================
# У ISS рейтингов нет, но на страницах выпусков moex.com «Кредитный рейтинг
# эмитента» грузится с платформы раскрытия рейтингов (CCI) через публичный
# ISS-прокси www.moex.com — анонимно, без ключей (недокументированный
# внутренний API: без гарантий, может измениться). Цепочка на бумагу:
#   1) ISS description -> EMITTER_ID (код эмитента в CCI, «ecbd_<id>»);
#   2) /cci/rating/companies/ecbd_<id>.json -> рейтинги ВСЕХ агентств
#      эмитента (рейтинг общий на все его выпуски).
# Найденное кэшируется в data/bonds_ratings_auto.json (перезаписывается
# автоматически); ручной справочник bonds_ratings.json всегда приоритетнее.
# ОФЗ не покрыты (суверен в CCI не рейтингован) — закрывает ручная запись
# «ОФЗ».
CCI_BASE = "https://www.moex.com/services/iss/iss"
AUTO_RATINGS_PATH = Path(__file__).resolve().parents[2] / "data" / "bonds_ratings_auto.json"

# Первое наполнение стартует через 20 с после запуска сервера, затем
# повторяется раз в 6 часов (рейтинги меняются редко).
RATINGS_BACKFILL_START_DELAY = 20.0
RATINGS_BACKFILL_INTERVAL = 6 * 3600.0
# Пауза между сетевыми запросами: анонимный ISS при частом стуке
# (~3 rps) начинает редиректить на /iss/reference/ (HTML вместо JSON)
# — держим ~1 rps. После троттла отступаем на 5 с.
RATINGS_REQUEST_PAUSE = 1.0
RATINGS_THROTTLE_PAUSE = 5.0
# Как часто автосохранять прогресс в файл (по числу обработанных бумаг).
RATINGS_SAVE_EVERY = 40


def _load_ratings() -> dict:
    """Справочник рейтингов из data/bonds_ratings.json (кэш по mtime)."""
    try:
        mtime = RATINGS_PATH.stat().st_mtime
    except OSError:
        return {}
    if _ratings_cache["mtime"] == mtime:
        return _ratings_cache["data"]
    try:
        raw = json.loads(RATINGS_PATH.read_text(encoding="utf-8"))
        data = {str(k).upper(): v for k, v in raw.items() if not str(k).startswith("_")}
        logger.info("Рейтинги облигаций: загружено %d записей из %s", len(data), RATINGS_PATH.name)
    except (json.JSONDecodeError, OSError) as e:
        logger.warning("Не удалось прочитать справочник рейтингов %s: %s", RATINGS_PATH, e)
        data = {}
    _ratings_cache["mtime"] = mtime
    _ratings_cache["data"] = data
    return data


def _attach_ratings(bonds: list[dict]) -> None:
    """Дописывает к облигациям rating/ratingAgency/ratingScore (или None).

    Приоритет источников: ручной справочник (SECID/ISIN/имя эмитента)
    -> автоподкачка CCI (по ISIN). Имя эмитента матчится как префикс
    полного имени бумаги без учёта регистра — одна запись «Сбербанк»
    покрывает все выпуски «Сбербанк ПАО …». Более длинные префиксы
    проверяются первыми («Сбербанк-п» раньше «Сбербанк»).
    """
    registry = _load_ratings()
    auto = _load_auto_ratings()
    name_entries: list[tuple[str, dict]] = []
    for key, info in registry.items():
        if isinstance(info, dict) and re.search(r"[а-яё]", key.lower()):
            name_entries.append((key.lower().strip(), info))
    name_entries.sort(key=lambda pair: len(pair[0]), reverse=True)

    for bond in bonds:
        isin = str(bond.get("isin") or "").upper()
        info = (registry.get(bond["secid"].upper())
                or registry.get(isin)
                or {})
        if not info:
            # автокэш ключуется ISIN, а для бумаг без ISIN — SECID
            info = auto.get(isin) or auto.get(bond["secid"].upper()) or {}
        if not info and name_entries:
            full_name = str(bond.get("name") or bond.get("shortname") or "").lower()
            for prefix, name_info in name_entries:
                if full_name.startswith(prefix):
                    info = name_info
                    break
        rating = str((info or {}).get("rating") or "").strip()
        bond["rating"] = rating or None
        bond["ratingAgency"] = str((info or {}).get("agency") or "").strip() or None
        bond["ratingScore"] = RATING_SCORES.get(rating.upper())


def _load_auto_ratings() -> dict:
    """Автокэш рейтингов CCI: {ISIN: {rating, agency, updated}}.

    Ключ «_emitters» хранит карту ISIN -> EMITTER_ID (и отрицательный
    кэш 0 — «эмитент не найден, не спрашиваем повторно»).
    """
    try:
        raw = json.loads(AUTO_RATINGS_PATH.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


def _save_auto_ratings(data: dict) -> None:
    """Атомарная запись автокэша (чтение мержа идёт из фонового потока)."""
    AUTO_RATINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = AUTO_RATINGS_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(AUTO_RATINGS_PATH)


def _normalize_cci_rating(label) -> tuple[Optional[str], Optional[int]]:
    """Метка CCI -> (нормализованный текст, score); нераспознанное — (None, None).

    'AAA(RU)'/'aaa.ru' -> ('AAA', 21) — агентские суффиксы нац. шкалы
    срезаются, чтобы показать и отфильтровать единообразно.
    """
    text = str(label or "").strip().upper().replace("(RU)", "").replace(".RU", "").strip()
    return text, RATING_SCORES.get(text)


def _pick_best_cci(items: list) -> Optional[dict]:
    """Лучший (максимальный score) рейтинг эмитента из ответа CCI.

    items — cci_rating_companies: записи разных агентств и шкал;
    выбираем по нормализованному score, при равенстве — по свежей дате.
    """
    best: Optional[dict] = None
    best_key: Optional[tuple] = None
    for item in items or []:
        label = str(item.get("rating_level_name_short_ru") or "").strip()
        text, score = _normalize_cci_rating(label)
        if score is None:
            continue
        date = str(item.get("rating_date") or "")
        key = (score, date)
        if best_key is None or key > best_key:
            best_key = key
            best = {
                "rating": text,
                "agency": item.get("agency_name_short_ru") or None,
                "updated": date.split(" ")[0] or None,
            }
    return best


def _is_throttled(data: dict) -> bool:
    """ISS затормозил: 200 с HTML-страницей /iss/reference/ вместо JSON."""
    error = str(data.get("error") or "")
    return "decode JSON" in error or "text/html" in error


async def _fetch_emitter_id(secid: str) -> Optional[int]:
    """EMITTER_ID бумаги из ISS description (код эмитента в CCI).

    Ходим через прокси www.moex.com/services/iss/iss — у него свой лимит
    запросов, не общий с анонимным iss.moex.com (на котором живут живые
    котировки терминала; при совместном стуке ISS редиректит на
    /iss/reference/ — HTML вместо JSON).
    """
    data = await _get_json(
        f"{CCI_BASE}/securities/{secid}.json?iss.meta=off&iss.only=description",
        {}, timeout=15.0)
    if "error" in data:
        if _is_throttled(data):
            logger.warning("ISS-прокси троттлит описание %s — пауза %s с",
                           secid, RATINGS_THROTTLE_PAUSE)
            await asyncio.sleep(RATINGS_THROTTLE_PAUSE)
        return None
    block = data.get("description") or {}
    cols = block.get("columns") or []
    try:
        i_name = cols.index("name")
        i_value = cols.index("value")
    except ValueError:
        return None
    for row in block.get("data") or []:
        if len(row) > max(i_name, i_value) and row[i_name] == "EMITTER_ID":
            try:
                return int(row[i_value])
            except (TypeError, ValueError):
                return None
    return None


async def _fetch_cci_rating(emitter_id: int) -> Optional[dict]:
    """Рейтинги эмитента из CCI -> лучший по нормализованной шкале.

    Ответ — [meta, data] с BOM. {} — эмитент в CCI не рейтингован
    (фиксируется в кэше и не переспрашивается); None — сеть/HTTP сбой
    (тоже не кэшируется, повтор в следующем прогоне).
    """
    url = (f"{CCI_BASE}/cci/rating/companies/ecbd_{emitter_id}.json"
           f"?iss.json=extended&iss.meta=off")
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as session:
        try:
            async with session.get(url, headers={"User-Agent": "Mozilla/5.0"}) as response:
                if response.status != 200:
                    return None
                raw = await response.read()
        except (asyncio.TimeoutError, Exception):  # noqa: BLE001 — фон, ошибки глотаем
            return None
    try:
        payload = json.loads(raw.decode("utf-8-sig"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    data = payload[1] if isinstance(payload, list) and len(payload) > 1 else payload
    if not isinstance(data, dict) or "cci_rating_companies" not in data:
        return None
    return _pick_best_cci(data.get("cci_rating_companies")) or {}


async def _fill_missing_ratings(stop_event: asyncio.Event) -> int:
    """Докачивает рейтинги для бумаг без них.

    Возвращает число заполненных; -1 — снапшоты рынка недоступны
    (ISS не ответил на холодные доски), цикл должен повторить раньше.
    """
    market = await fetch_bonds()
    if "error" in market:
        return -1

    auto = _load_auto_ratings()
    emitters: dict = auto.setdefault("_emitters", {})
    # Что уже спрашивали у CCI по эмитенту: {emitter_id: {...}|{}} —
    # {} = «рейтингов нет». Облигации одного эмитента наследуют ответ
    # без повторного запроса.
    checked: dict = auto.setdefault("_cci_checked", {})
    pending = [b for b in market["bonds"]
               if not b.get("rating") and (b.get("isin") or b["secid"])
               and (b.get("isin") or b["secid"]).upper() not in auto]
    if not pending:
        return 0

    filled = 0
    mutations = 0
    for bond in pending:
        if stop_event.is_set():
            break
        isin = str(bond.get("isin") or bond["secid"]).upper()

        emitter = emitters.get(isin)
        if emitter is None:
            emitter = await _fetch_emitter_id(bond["secid"])
            await asyncio.sleep(RATINGS_REQUEST_PAUSE)
            if emitter is None:
                continue  # ISS не ответил/затормозил — не кэшируем, спросим в следующий раз
            emitters[isin] = emitter

        # Уже спрашивали CCI этого эмитента? Ответ (в т.ч. «пусто»)
        # наследуется всеми его облигациями без сети.
        if str(emitter) in checked:
            auto[isin] = checked[str(emitter)] or {}
            mutations += 1
        else:
            info = await _fetch_cci_rating(emitter)
            await asyncio.sleep(RATINGS_REQUEST_PAUSE)
            if info is None:
                continue  # CCI не ответил — повторим в следующий прогон
            checked[str(emitter)] = info  # {} фиксируем: не переспрашиваем
            auto[isin] = info
            mutations += 1
            if info:
                filled += 1
        if mutations % RATINGS_SAVE_EVERY == 0:
            _save_auto_ratings(auto)

    if mutations:
        _save_auto_ratings(auto)
    return filled


async def _wait_or_stop(stop_event: asyncio.Event, timeout: float) -> None:
    """Спит timeout или выходит сразу по остановке сервера."""
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=timeout)
    except asyncio.TimeoutError:
        pass


async def run_ratings_backfill(stop_event: asyncio.Event) -> None:
    """Фоновый цикл автоподкачки (запускается в lifespan приложения).

    Сводки печатаются print'ом (как у фоновых задач main.py) — logger.info
    не доходит до файла автозапуска: uvicorn не настраивает root-логгер,
    и INFO-сообщения модулей уходят в никуда.
    """
    await asyncio.sleep(RATINGS_BACKFILL_START_DELAY)
    while not stop_event.is_set():
        try:
            filled = await _fill_missing_ratings(stop_event)
            if filled < 0:
                # Холодные снапшоты не собрались (ISS притормозил на старте) —
                # не спим 6 часов, пробуем снова через 10 минут.
                print("📝 Рейтинги CCI: снапшоты недоступны — повтор через 10 минут",
                      flush=True)
                await _wait_or_stop(stop_event, 600.0)
                continue
            auto = _load_auto_ratings()
            known = sum(1 for k, v in auto.items()
                        if not str(k).startswith("_") and isinstance(v, dict) and v.get("rating"))
            print(f"📈 Рейтинги CCI: цикл завершён, догружено {filled}, "
                  f"всего с рейтингом {known}", flush=True)
        except Exception as e:  # noqa: BLE001 — фон не должен ронять сервер
            logger.warning("Рейтинги CCI: сбой автоподкачки: %s", e)
        await _wait_or_stop(stop_event, RATINGS_BACKFILL_INTERVAL)

# Снимки досок обновляются в ходе сессии — опрашиваем ISS не чаще чем раз
# в 5 минут (тот же TTL, что у дневных рядов FUTOI). Купонные графики
# меняются только с корпдействиями эмитента — кэш на час.
BOARD_TTL_SECONDS = 300.0
DETAIL_TTL_SECONDS = 3600.0

# Постраничная выборка bondization (см. _fetch_bondization): страница в
# 100 строк, предел страниц — защита от бесконечного листания (4000 строк
# с запасом больше любого выпуска, даже с недельным купоном)
DETAIL_PAGE = 100
DETAIL_MAX_PAGES = 40

# SECID идёт в путь URL: буквы/цифры/дефис — прочее (пробелы, слэши)
# отсекаем до запроса, а не ловим ответ ISS.
_SECID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")

# Кэш снимков: board -> (monotonic_ts, [bond, ...]). Неудачные доски не
# кэшируем — следующий запрос раздела попробует снова, а частичный ответ
# помечается failedBoards.
_board_cache: dict[str, tuple[float, list[dict]]] = {}
# Кэш карточек: secid -> (monotonic_ts, dict).
_detail_cache: dict[str, tuple[float, dict]] = {}
# Блокировки на ключ: параллельные запросы одной доски/бумаги не дублируют
# сетевые вызовы (как _locks в futoi_service).
_locks: dict[str, asyncio.Lock] = {}


def clear_cache() -> None:
    """Сброс кэшей (тесты; в проде записи истекают сами по TTL)."""
    _board_cache.clear()
    _detail_cache.clear()
    _locks.clear()
    _ratings_cache["mtime"] = None
    _ratings_cache["data"] = {}


async def _get_json(url: str, headers: dict, timeout: float) -> dict:
    """GET url -> dict ISS; при сетевой ошибке/не-200 возвращает {'error': …}."""
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as session:
        try:
            async with session.get(url, headers=headers) as response:
                if response.status != 200:
                    return {"error": f"Not found (Status {response.status})"}
                return await response.json()
        except asyncio.TimeoutError:
            return {"error": "Timeout"}
        except Exception as e:  # noqa: BLE001 — единый формат ошибки для API
            return {"error": str(e)}


def _headers() -> tuple[dict, bool]:
    """Заголовки авторизации и признак «идём на apim.moex.com»."""
    token = get_moex_token()
    return ({"Authorization": f"Bearer {token}"} if token else {}), bool(token)


async def _fetch_iss(path: str, timeout: float = 30.0) -> dict:
    """GET iss-путь: с токеном — apim, при ошибке откат на анонимный iss."""
    headers, use_apim = _headers()

    async def request(host: str, host_headers: dict) -> dict:
        return await _get_json(f"{host}{path}", host_headers, timeout)

    data = await request(APIM_HOST if use_apim else ISS_HOST, headers)
    if use_apim and "error" in data:
        data = await request(ISS_HOST, {})
    return data


def _col(columns: list, row: list, name: str):
    """Значение колонки по имени (None, если колонки/строки нет)."""
    try:
        return row[columns.index(name)]
    except (ValueError, IndexError, TypeError):
        return None


def _as_float(value) -> Optional[float]:
    """ISS отдаёт числа и строками, и None — приводим к float."""
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _as_int(value) -> Optional[int]:
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _parse_board(data: dict, board: str) -> list[dict]:
    """Снимок доски -> нормализованные облигации (camelCase для фронтенда).

    Блок securities несёт параметры выпуска (купон, погашение, номинал,
    НКД), marketdata — сегодняшнюю доходность/дюрацию/оборот; строки
    блоков сшиваем по SECID. Цена — PREVPRICE в % от номинала, как для
    портфельных цен облигаций в moex_service.
    """
    sec_block = data.get("securities") or {}
    md_block = data.get("marketdata") or {}
    s_cols = sec_block.get("columns") or []
    m_cols = md_block.get("columns") or []

    market: dict[str, list] = {}
    for row in md_block.get("data") or []:
        secid = _col(m_cols, row, "SECID")
        if secid:
            market[str(secid)] = row

    type_key, type_label = BOARD_TYPES.get(board, ("other", board))
    bonds: list[dict] = []
    for row in sec_block.get("data") or []:
        secid = _col(s_cols, row, "SECID")
        if not secid:
            continue
        md = market.get(str(secid)) or []
        bonds.append({
            "secid": str(secid),
            "board": board,
            "type": type_key,
            "typeLabel": type_label,
            "shortname": str(_col(s_cols, row, "SHORTNAME") or secid),
            "name": _col(s_cols, row, "SECNAME") or None,
            "isin": _col(s_cols, row, "ISIN") or None,
            "price": _as_float(_col(s_cols, row, "PREVPRICE")),          # % номинала
            "ytm": _as_float(_col(m_cols, md, "YIELD")),                 # % годовых
            "yieldToOffer": _as_float(_col(m_cols, md, "YIELDTOOFFER")),  # % годовых
            "changePct": _as_float(_col(m_cols, md, "LASTCHANGEPRCNT")),  # % за день
            "couponType": _coupon_bucket(_col(s_cols, row, "BONDTYPE")),
            "couponPercent": _as_float(_col(s_cols, row, "COUPONPERCENT")),  # % годовых
            "couponValue": _as_float(_col(s_cols, row, "COUPONVALUE")),  # в валюте номинала
            "couponPeriod": _as_int(_col(s_cols, row, "COUPONPERIOD")),  # дней
            "nextCoupon": _col(s_cols, row, "NEXTCOUPON") or None,
            "maturityDate": _col(s_cols, row, "MATDATE") or None,
            "offerDate": _col(s_cols, row, "OFFERDATE") or None,
            "accruedInt": _as_float(_col(s_cols, row, "ACCRUEDINT")),    # НКД
            "faceValue": _as_float(_col(s_cols, row, "FACEVALUE")),
            "faceUnit": _col(s_cols, row, "FACEUNIT") or None,
            "duration": _as_float(_col(m_cols, md, "DURATION")),         # дней
            "listLevel": _as_int(_col(s_cols, row, "LISTLEVEL")),        # 1/2/3
            "numTrades": _as_int(_col(m_cols, md, "NUMTRADES")),         # сделок за день
            "volumeToday": _as_float(_col(m_cols, md, "VALTODAY")),      # ₽ за день
        })
    return bonds


async def _fetch_board(board: str, force: bool) -> tuple[Optional[list[dict]], Optional[str]]:
    """Снимок одной доски: ([bond, ...], None) или (None, 'текст ошибки')."""
    cached = _board_cache.get(board)
    if not force and cached and time.monotonic() - cached[0] < BOARD_TTL_SECONDS:
        return cached[1], None
    lock = _locks.setdefault("board:" + board, asyncio.Lock())
    async with lock:
        # Вторая проверка: снимок мог уже уйти в сеть параллельному
        # запросу, ждавшему эту же блокировку.
        cached = _board_cache.get(board)
        if not force and cached and time.monotonic() - cached[0] < BOARD_TTL_SECONDS:
            return cached[1], None
        data = await _fetch_iss(
            f"/iss/engines/stock/markets/bonds/boards/{board}/securities.json"
            f"?iss.meta=off&iss.only=securities,marketdata",
            timeout=60.0)  # TQCB — ~3000 бумаг, ответ размером в мегабайты
        if "error" in data:
            return None, str(data["error"])
        bonds = _parse_board(data, board)
        _board_cache[board] = (time.monotonic(), bonds)
        return bonds, None


async def fetch_bonds(force: bool = False) -> dict:
    """Все облигации раздела: {'bonds': [...], 'updatedAt', 'failedBoards'}.

    Доски запрашиваются параллельно; сбой одной не топит раздел — доска
    попадает в failedBoards (фронтенд покажет пометку). Если не ответила
    ни одна — возвращается {'error': …}.
    """
    results = await asyncio.gather(*(_fetch_board(board, force) for board in BOARDS))

    failed: list[str] = []
    by_secid: dict[str, dict] = {}
    for board, (rows, error) in zip(BOARDS, results):
        if error is not None or rows is None:
            failed.append(board)
            continue
        for bond in rows:
            # Бумага может торговаться на нескольких досках (TQOD сейчас
            # во многом дублирует TQCB, юаневые выпуски — TQOY/TQCB).
            # Оставляем строку доски, где бумага сегодня реально
            # торгуется: у неё живые доходность/дюрация/оборот. При
            # равном обороте побеждает первая по списку доска.
            current = by_secid.get(bond["secid"])
            if current is None or (bond.get("volumeToday") or 0.0) > (current.get("volumeToday") or 0.0):
                by_secid[bond["secid"]] = bond
    bonds = list(by_secid.values())

    if not bonds and failed:
        return {"error": "; ".join(failed)}

    # По умолчанию — по обороту за день: наверху то, чем реально торгуют.
    _attach_ratings(bonds)
    bonds.sort(key=lambda b: b.get("volumeToday") or 0.0, reverse=True)
    msk_now = datetime.now(timezone.utc) + timedelta(hours=3)
    return {
        "bonds": bonds,
        "updatedAt": msk_now.isoformat(timespec="seconds"),
        "failedBoards": failed,
    }


def _parse_cashflow(block: Optional[dict], date_column: str) -> list[dict]:
    """Блок coupons/amortizations bondization -> строки по возрастанию даты.

    value — сумма в валюте номинала, valueprc — ставка, % годовых
    (у амортизации это доля номинала к выплате); facevalue — номинал
    после этой выплаты (у амортизационных бумаг он уменьшается).
    """
    cols = (block or {}).get("columns") or []
    rows = (block or {}).get("data") or []
    out: list[dict] = []
    for row in rows:
        d = _col(cols, row, date_column)
        if not d:
            continue
        out.append({
            "date": str(d),
            "value": _as_float(_col(cols, row, "value")),
            "valuePrc": _as_float(_col(cols, row, "valueprc")),
            "faceValue": _as_float(_col(cols, row, "facevalue")),
            "faceUnit": _col(cols, row, "faceunit"),
        })
    out.sort(key=lambda item: item["date"])
    return out


def _parse_offers(block: Optional[dict]) -> list[dict]:
    """Блок offers bondization -> оферты по возрастанию даты.

    У оферт свой набор колонок: цена выставления (price, % номинала) и
    тип (offertype) — ставки valueprc там нет.
    """
    cols = (block or {}).get("columns") or []
    rows = (block or {}).get("data") or []
    out: list[dict] = []
    for row in rows:
        d = _col(cols, row, "offerdate")
        if not d:
            continue
        out.append({
            "date": str(d),
            "price": _as_float(_col(cols, row, "price")),
            "type": _col(cols, row, "offertype"),
        })
    out.sort(key=lambda item: item["date"])
    return out


async def _fetch_bondization(secid: str) -> dict:
    """Полный bondization ISS по секиду — все строки блоков, постранично.

    ISS отдаёт блоки bondization страницами: без limit — по 20 строк, и
    график длинных бумаг обрезался по 20-й выплате (Сибур Х1Р06 — 85
    месячных купонов, у флоатеров с недельным купоном — сотни; купоны
    последних лет «пропадали» из карточки). Просим страницу в 100 строк и
    листаем, пока самый длинный блок заполняет страницу целиком: блок,
    вернувший меньше limit, исчерпан. Строки каждого блока дописываются к
    первой странице, колонки у страниц общие.
    """
    base = f"/iss/securities/{secid}/bondization.json?iss.meta=off&limit={DETAIL_PAGE}"
    data = await _fetch_iss(base)
    if "error" in data:
        return data
    blocks = ("coupons", "amortizations", "offers")
    # Число строк ПОСЛЕДНЕЙ страницы по каждому блоку (не накопленной
    # длины — та только растёт и цикл не остановился бы)
    page_rows = [len((data.get(b) or {}).get("data") or []) for b in blocks]
    for page_no in range(1, DETAIL_MAX_PAGES):
        if not any(n >= DETAIL_PAGE for n in page_rows):
            break
        page = await _fetch_iss(f"{base}&start={page_no * DETAIL_PAGE}")
        if "error" in page:
            break  # доска/сеть отказали посреди листания — отдаём что есть
        page_rows = []
        for block in blocks:
            chunk = (page.get(block) or {}).get("data") or []
            page_rows.append(len(chunk))
            if chunk:
                data.setdefault(block, {"columns": page[block].get("columns"),
                                        "data": []})
                data[block]["data"] = (data[block].get("data") or []) + chunk
    return data


async def fetch_bond_detail(secid: str, force: bool = False) -> dict:
    """Купонный график облигации: {'secid', 'coupons', 'amortizations', 'offers'}.

    Данные — bondization ISS. Шапку карточки (цена, доходность, НКД)
    фронтенд берёт из уже загруженной строки таблицы — сетевой запрос
    здесь один, на сам график.
    """
    secid = (secid or "").strip().upper()
    if not _SECID_RE.fullmatch(secid):
        raise ValueError(f"Некорректный SECID: {secid!r}")

    cached = _detail_cache.get(secid)
    if not force and cached and time.monotonic() - cached[0] < DETAIL_TTL_SECONDS:
        return cached[1]
    lock = _locks.setdefault("detail:" + secid, asyncio.Lock())
    async with lock:
        cached = _detail_cache.get(secid)
        if not force and cached and time.monotonic() - cached[0] < DETAIL_TTL_SECONDS:
            return cached[1]
        data = await _fetch_bondization(secid)
        if "error" in data:
            return {"secid": secid, "error": str(data["error"]),
                    "coupons": [], "amortizations": [], "offers": []}
        result = {
            "secid": secid,
            "coupons": _parse_cashflow(data.get("coupons"), "coupondate"),
            "amortizations": _parse_cashflow(data.get("amortizations"), "amortdate"),
            "offers": _parse_offers(data.get("offers")),
        }
        _detail_cache[secid] = (time.monotonic(), result)
        return result
