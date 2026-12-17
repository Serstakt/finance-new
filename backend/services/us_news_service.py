"""По-тикерные новости NYSE/NASDAQ из Yahoo Finance (v1/finance/search).

Источник — тот же search-эндпоинт, что у подсказок тикеров
(symbol_search_service._search_us), но с newsCount=50: в ответе приходит
блок news [{title, publisher, link, providerPublishTime (эпоха UTC),
relatedTickers, ...}].

Yahoo отдаёт только ПОСЛЕДНИЕ 50 новостей без пагинации (newsCount выше
срезается, offset-параметры игнорируются), поэтому глубина ленты зависит от
тикера — у мегакапов ~полдня, у слабоосвещаемых — недели; у части тикеров
новостей нет вовсе. Накопление истории делает сам проект: каждый ответ
сливается с кэшем в news_cache (ключ 'US:<TICKER>') с лимитом 100 записей —
так же, как у Telegram-ленты (telegram_news_service).

Записи нормализуются в формат Telegram-парсера {title, full_text, publisher,
link, time 'dd.mm.YYYY HH:MM'} — фронт рендерит обе ленты одним newsFeedHtml.
time — UTC: Telegram-парсер форматирует ISO-время t.me ('Z') как есть, тоже
UTC. Доп. поле ts (эпоха) — для сортировки при слиянии: у Yahoo-ссылок нет
числового id поста, поэтому сортировка по _post_id из telegram-сервиса не подходит.

Заголовки англоязычные — переводятся на русский (Google translate_a/t gtx,
без ключей) при сохранении в кэш: в ленту идут русские title/full_text,
оригинал остаётся в поле orig. Переводятся только записи без 'orig' — уже
переведённая история не пере-переводится, сбой перевода откладывается до
следующего сохранения. Ссылка на статью (правый клик на фронтенде) ведёт
на оригинальную страницу.

Точность ленты: Yahoo ищет новости по строке запроса и подмешивает рыночные
обзоры/чужие тикеры — в ленту попадают только новости, у которых тикер
перечислен в relatedTickers (единственная «новость» по BRKB, где тикер лишь
упомянут среди прочих ETF, отфильтровывается).
"""
import asyncio
import json
import time
import urllib.request
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import quote, quote_plus

from ..database.database import get_session
from ..database.models import NewsCache
from . import us_service
from .telegram_news_service import _normalize_link

NEWS_COUNT = 50  # максимум Yahoo (newsCount=100 -> всё равно 50)

CACHE_DURATION_SECONDS = 300  # 5 минут — тот же TTL, что у Telegram-ленты

# Сколько новостей по тикеру накапливается в БД: новый фетч сливается с
# накопленной историей (свежие сверху), старые вытесняются за лимитом.
NEWS_HISTORY_LIMIT = 100

# === Перевод заголовков (en -> ru) ==========================================
# Google Translate без ключей: translate_a/t gtx отдаёт по одному элементу
# на каждый q= в том же порядке (с sl=auto элемент — ['перевод', 'lang']).
#
# Транспорт — stdlib urllib, НЕ aiohttp (us_service._get_json): у них разные
# TLS-отпечатки, и после шквала фоновых переводов (список USA на 50+ тикеров)
# Google начинал отвечать aiohttp-клиенту 429 при том, что curl и urllib с
# теми же заголовками получали 200. urllib + кулдаун после 429 решают это:
# пауза не даёт долбить заблокированный отпечаток, перевод догоняет при
# следующем сохранении (записи без orig ретраятся).
_TRANSLATE_URL = "https://translate.googleapis.com/translate_a/t"
_TRANSLATE_CHUNK_TEXTS = 20     # текстов в одном GET-запросе
_TRANSLATE_CHUNK_CHARS = 3000   # и суммарный объём (URL не резиновый)
_TRANSLATE_COOLDOWN_SECONDS = 60.0   # пауза после 429 (перевод временно на паузе)
_translate_cooldown_until = 0.0      # monotonic-момент, до которого перевод молчит


def _parse_translate_response(data, n: int) -> list[str | None]:
    """Тело ответа translate_a/t -> [русский | None] длины n. Формы: с
    sl=auto каждый элемент — ['перевод', 'детект'], без — просто строка.
    Не-список, рассинхрон длины или пустой элемент -> None (лента остаётся
    на языке оригинала, перевод ретраится при следующем сохранении)."""
    if not isinstance(data, list) or len(data) != n:
        return [None] * n
    out: list[str | None] = []
    for el in data:
        if isinstance(el, (list, tuple)) and el and isinstance(el[0], str):
            el = el[0]
        if isinstance(el, str) and el.strip():
            out.append(el.strip())
        else:
            out.append(None)
    return out


def _translate_chunk_sync(chunk: list[str]) -> list[str | None]:
    """Синхронный HTTP-батч перевода (urllib; вызывается через to_thread)."""
    global _translate_cooldown_until
    q = "&".join(f"q={quote_plus(t)}" for t in chunk)
    url = f"{_TRANSLATE_URL}?client=gtx&sl=auto&tl=ru&{q}"
    req = urllib.request.Request(
        url, headers={"User-Agent": us_service._YA_HEADERS["User-Agent"]})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.loads(r.read().decode("utf-8"))
    except HTTPError as e:
        if e.code == 429:
            # Троттлинг Google: перевод на паузу, чтобы не долбить каждый save
            _translate_cooldown_until = (time.monotonic()
                                         + _TRANSLATE_COOLDOWN_SECONDS)
            print(f"⚠ Перевод: Google 429, пауза {_TRANSLATE_COOLDOWN_SECONDS:.0f} с")
        else:
            print(f"⚠ Перевод ({len(chunk)} заголовков): HTTP {e.code}")
        return [None] * len(chunk)
    except (URLError, TimeoutError, json.JSONDecodeError, OSError) as e:
        print(f"⚠ Перевод ({len(chunk)} заголовков) не удался: {e}")
        return [None] * len(chunk)
    return _parse_translate_response(data, len(chunk))


async def _translate_chunk(chunk: list[str]) -> list[str | None]:
    """Один батч перевода: [заголовок] -> [русский | None] (urllib в потоке,
    чтобы не блокать event loop)."""
    return await asyncio.to_thread(_translate_chunk_sync, chunk)


async def _translate_texts(texts: list[str]) -> list[str | None]:
    """Батч-перевод списка заголовков с чанкированием (URL-лимиты) и паузой
    между чанками. На время кулдауна после 429 возвращает None без запросов."""
    if not texts:
        return []
    if time.monotonic() < _translate_cooldown_until:
        return [None] * len(texts)
    out: list[str | None] = []
    chunk: list[str] = []
    chars = 0
    for t in texts:
        chunk.append(t)
        chars += len(t)
        if len(chunk) >= _TRANSLATE_CHUNK_TEXTS or chars >= _TRANSLATE_CHUNK_CHARS:
            out.extend(await _translate_chunk(chunk))
            chunk, chars = [], 0
            await asyncio.sleep(0.2)  # пауза между чанками — не душим Google
    if chunk:
        out.extend(await _translate_chunk(chunk))
    return out


def _apply_translations(posts: list[dict], translations: list[str | None]) -> None:
    """Кладёт перевод в записи: title/full_text — русские, оригинал — в orig.
    Совпавший с оригиналом перевод (текст уже русский) тоже помечается orig —
    переводить нечего, ретрай не нужен. Неудача (None) — запись БЕЗ метки:
    перевод будет повторён при следующем сохранении."""
    for p, ru in zip(posts, translations):
        title = p.get("title") or ""
        if not ru:
            continue
        p["orig"] = title
        if ru == title:
            continue
        p["title"] = ru[:200]
        p["full_text"] = ru


def cache_key(ticker: str) -> str:
    """Строка кэша тикера: 'US:AAPL' (префикс отделяет от MOEX-строк news_cache
    и совпадает с тем, что фронт шлёт в избранное — см. loadNewsFavorites)."""
    return f"US:{ticker.upper().strip()}"


def _epoch_to_time(epoch) -> str:
    """Эпоха UTC -> 'dd.mm.YYYY HH:MM' — формат parseNewsTime фронта."""
    try:
        return datetime.fromtimestamp(int(epoch), tz=timezone.utc).strftime(
            "%d.%m.%Y %H:%M")
    except (TypeError, ValueError, OSError, OverflowError):
        return ""


def _parse_news_block(data: dict, ticker: str) -> list[dict]:
    """Сырой search-ответ -> нормализованный список новостей (свежие сверху).

    Ошибки Yahoo приходят {'error': ...} от _get_json — блок news в них
    отсутствует, вернётся пустой список (лента не роняет кэш/ответ).
    """
    t = ticker.upper().strip()
    out: list[dict] = []
    for n in (data or {}).get("news") or []:
        if not isinstance(n, dict):
            continue
        link = _normalize_link(n.get("link") or "")
        if not link:
            continue  # без ссылки новость не идентифицируется (дедуп/флажки)
        # Тикер должен быть среди relatedTickers — иначе это чужая новость
        related = {str(x).upper() for x in (n.get("relatedTickers") or [])}
        if t not in related:
            continue
        title = str(n.get("title") or "").strip()
        if not title:
            continue
        ts = n.get("providerPublishTime")
        out.append({
            "title": title[:200],
            "full_text": title,   # полного текста статей search не отдаёт
            "publisher": str(n.get("publisher") or "").strip() or "Yahoo Finance",
            "link": link,
            "time": _epoch_to_time(ts),
            "ts": int(ts) if isinstance(ts, (int, float)) else 0,
        })
    # Свежие сверху (Yahoo и так отдаёт по убыванию, но порядок не контракт)
    out.sort(key=lambda n: n["ts"], reverse=True)
    return out


async def fetch_yahoo_news(ticker: str) -> list[dict]:
    """Свежая лента Yahoo по тикеру: search -> фильтр relatedTickers ->
    нормализация. Сеть/ответ не удались -> пустой список (кэш сохраняется
    как есть, история не затирается)."""
    ticker = ticker.upper().strip()
    if not ticker:
        return []
    url = (f"{us_service.YAHOO_BASE}/v1/finance/search"
           f"?q={quote(ticker)}&quotesCount=1&newsCount={NEWS_COUNT}&listsCount=0")
    data = await us_service._get_json(url)
    if "error" in data:
        print(f"⚠ Yahoo news {ticker}: {data['error']}")
        return []
    return _parse_news_block(data, ticker)


async def save_news_to_cache(ticker: str, fresh: list[dict]) -> list[dict]:
    """Сливает свежий фетч с накопленной историей тикера и сохраняет в БД.

    Отличия от telegram_news_service.save_news_to_cache: сортировка по ts
    (эпохе публикации), а не по числовому id поста t.me — у Yahoo-ссылок
    его нет. Дедуп тот же — по нормализованной ссылке; свежий фетч
    побеждает при дубликатах (его данные актуальнее).

    Перевод заголовков (en -> ru) — часть сохранения: переводятся только
    записи без 'orig' (свежие или недопереведённые при прошлом сбое), уже
    переведённая история в запрос не попадает. Чтение истории и запись
    разведены по сессиям, чтобы сетевой перевод не держал соединение с БД.
    """
    key = cache_key(ticker)
    try:
        # 1. Накопленная история тикера
        old_posts: list[dict] = []
        try:
            with get_session() as db:
                cache = db.query(NewsCache).filter(NewsCache.ticker == key).first()
                if cache:
                    loaded = json.loads(cache.news_data or "[]")
                    if isinstance(loaded, list):
                        old_posts = [p for p in loaded if isinstance(p, dict)]
        except Exception as e:  # noqa: BLE001 — история битая/БД недоступна
            print(f"⚠ Не удалось прочитать историю новостей Yahoo {key}: {e}")

        # 2. Слияние: свежий фетч первым (побеждает при дубликатах)
        merged: list[dict] = []
        seen: set[str] = set()
        for post in list(fresh or []) + old_posts:
            if not isinstance(post, dict):
                continue
            k = _normalize_link(post.get("link", ""))
            if not k or k in seen:
                continue
            seen.add(k)
            merged.append(post)

        # 3. Перевод непереведённых заголовков
        untranslated = [p for p in merged if not p.get("orig")]
        if untranslated:
            ru = await _translate_texts([p.get("title") or "" for p in untranslated])
            _apply_translations(untranslated, ru)

        # 4. Свежие сверху: по ts (эпохе публикации); без ts/времени — в конец
        merged.sort(key=lambda p: (p.get("ts") or 0), reverse=True)
        merged = merged[:NEWS_HISTORY_LIMIT]

        # 5. UPSERT через delete + insert (как в telegram-сервисе, SQLite)
        with get_session() as db:
            db.query(NewsCache).filter(NewsCache.ticker == key).delete()
            db.add(NewsCache(
                ticker=key,
                news_data=json.dumps(merged, ensure_ascii=False),
                timestamp=datetime.utcnow(),
            ))
            db.commit()
        print(f"💾 Новости Yahoo для {key} сохранены в SQLite кэш "
              f"(всего {len(merged)}, лимит {NEWS_HISTORY_LIMIT})")
        return merged
    except Exception as e:
        print(f"❌ Ошибка сохранения новостей Yahoo в кэш: {e}")
        return []


def _read_cache_any_age(key: str) -> list | None:
    """Данные кэша независимо от возраста (None — строки нет)."""
    try:
        with get_session() as db:
            cache = db.query(NewsCache).filter(NewsCache.ticker == key).first()
            if cache:
                loaded = json.loads(cache.news_data or "[]")
                return loaded if isinstance(loaded, list) else None
            return None
    except Exception as e:
        print(f"❌ Ошибка чтения кэша новостей Yahoo: {e}")
        return None


async def get_cached_news(ticker: str) -> list | None:
    """Свежий (в пределах TTL) кэш ленты тикера, иначе None."""
    key = cache_key(ticker)
    try:
        with get_session() as db:
            cache = db.query(NewsCache).filter(NewsCache.ticker == key).first()
            if cache:
                age = (datetime.utcnow() - cache.timestamp).total_seconds()
                if age < CACHE_DURATION_SECONDS:
                    loaded = json.loads(cache.news_data or "[]")
                    if isinstance(loaded, list):
                        return loaded
            return None
    except Exception as e:
        print(f"❌ Ошибка чтения кэша новостей Yahoo: {e}")
        return None


# === Stale-while-revalidate (копия механики telegram_news_service) ==========
# Устаревшая лента отдаётся мгновенно, фетч Yahoo идёт в фоне; фронт узнаёт
# о завершении через GET /api/news/refresh/wait (long-poll на asyncio.Event).
# Ключи событий свои ('US:TICKER'), чтобы не пересекаться с Telegram-веткой.
_refresh_inflight: set[str] = set()            # ключи кэша, чей фетч идёт сейчас
_refresh_done: dict[str, asyncio.Event] = {}   # ключ → событие «фетч завершён»


async def _refresh_cache_in_background(ticker: str, done: asyncio.Event) -> None:
    """Фоновое переобновление кэша; ошибку гасим — задачу никто не джойнит."""
    try:
        fresh = await fetch_yahoo_news(ticker)
        await save_news_to_cache(ticker, fresh)
    except Exception as e:
        print(f"❌ Фоновое обновление кэша новостей Yahoo 'US:{ticker}' не удалось: {e}")
    finally:
        _refresh_inflight.discard(cache_key(ticker))
        done.set()


async def fetch_us_ticker_news(ticker: str, force_refresh: bool = False) -> tuple[list, bool]:
    """Точка входа для API: кэш + stale-while-revalidate поверх фетча Yahoo.

    Возвращает (news, revalidating): revalidating=True — отдала устаревшую
    ленту, фоновый фетч уже идёт; фронт дожидается через /api/news/refresh/wait
    и перезапрашивает ленту. Ветки — те же, что у Telegram-ленты:
      1) force_refresh («Обновить») — всегда тяжёлый путь;
      2) свежий кэш (TTL) — мгновенный ответ без сети;
      3) stale-кэш — отдаём и переобновляем в фоне (задача одна на ключ);
      4) полный промах — синхронный фетч (показывать пока нечего).
    """
    ticker = ticker.upper().strip()
    key = cache_key(ticker)

    if force_refresh:
        fresh = await fetch_yahoo_news(ticker)
        merged = await save_news_to_cache(ticker, fresh)
        return merged if merged is not None else fresh, False

    cached = await get_cached_news(ticker)
    if cached is not None:
        return cached, False

    stale = _read_cache_any_age(key)
    if stale is not None:
        done = _refresh_done.get(key)
        if done is None or done.is_set():
            done = asyncio.Event()
            _refresh_done[key] = done
        if key not in _refresh_inflight:
            _refresh_inflight.add(key)
            asyncio.create_task(_refresh_cache_in_background(ticker, done))
        return stale, True

    fresh = await fetch_yahoo_news(ticker)
    merged = await save_news_to_cache(ticker, fresh)
    return merged if merged is not None else fresh, False


async def wait_for_background_refresh(key: str, timeout: float = 90.0) -> bool:
    """Ждёт завершения фонового переобновления кэша (long-poll для фронта).

    key — 'US:TICKER' (то, что фронт передаёт в /api/news/refresh/wait).
    True — фетч завершился (фронт перезапрашивает ленту), False — обновление
    не запускалось или не уложилось в таймаут.
    """
    done = _refresh_done.get(key)
    if done is None:
        return False
    try:
        await asyncio.wait_for(done.wait(), timeout=timeout)
        return True
    except asyncio.TimeoutError:
        print(f"⌛ Фронт не дождался переобновления кэша новостей Yahoo '{key}' "
              f"за {int(timeout)} с")
        return False
