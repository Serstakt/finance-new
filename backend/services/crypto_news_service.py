"""По-тикерные новости криптопар BINANCE:BTCUSDT из трёх источников.

1. Yahoo Finance (v1/finance/search) — тот же search-эндпоинт, что у US-ленты
   (us_news_service), но запрос идёт ПО ИМЕНИ монеты, а не по символу: по
   'BTC-USD' в блоке news пусто, по 'Bitcoin' — плотная лента (CCN,
   BeInCrypto, 24/7 Wall St., …), у которой тикер 'BTC-USD' перечислен в
   relatedTickers. Имя резолвится через crypto_service.fetch_coin_name
   ('BTCUSDT' -> 'Bitcoin', общий кэш с шапкой графика); базовый символ
   пары — crypto_service._base_symbol ('BTCUSDT' -> 'BTC'), Yahoo-тикер
   для фильтра — '{BASE}-USD'. Заголовки английские — переводятся при
   сохранении (общий переводчик us_news_service).
2. Google News RSS (news.google.com/rss/search, hl=ru) — русскоязычные
   заголовки российских СМИ по имени монеты; перевод не нужен, записи
   помечаются orig=title и мимо переводчика проходят. Ссылка — редирект
   Google (news.google.com/rss/articles/...), браузер сам переходит на
   статью; она же — стабильный идентификатор для дедупа и избранного.
3. RSS зеркала cointelegraph-ru.com — русская локализация Cointelegraph,
   общий поток без привязки к монете: записи фильтруются по упоминанию
   монеты в заголовке/описании (базовый тикер, имя из CoinGecko и русские
   алиасы из _RU_ALIASES — «биткоин», «эфир»…). Зеркало неофициальное:
   ошибка фетча/парсинга просто убирает его записи из слияния.

Источники фетчатся параллельно, ошибка одного не ломает остальные;
слияние — в общем save_news_to_cache (дедуп по нормализованной ссылке,
свежие сверху по ts) под ключом 'BINANCE:PAIR' — префикс совпадает с тем,
что фронт шлёт в избранное и в /api/news/refresh/wait. У монет без
листинга Yahoo (экзотика типа 1000SATS) остаётся лента Google News/зеркала
по упоминаниям — фильтр relatedTickers Yahoo их записи просто не отберёт.
"""
import asyncio
import json
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

import aiohttp
from bs4 import BeautifulSoup

from ..database.database import get_session
from ..database.models import NewsCache
from . import crypto_service, us_service
from .telegram_news_service import _normalize_link
from .us_news_service import (
    NEWS_COUNT,
    _apply_translations,
    _epoch_to_time,
    _translate_texts,
)

CACHE_DURATION_SECONDS = 300  # 5 минут — тот же TTL, что у Telegram- и Yahoo-лент

# Сколько новостей по паре накапливается в БД: новый фетч сливается с
# накопленной историей (свежие сверху), старые вытесняются за лимитом.
NEWS_HISTORY_LIMIT = 100

# === Русскоязычные источники (Google News + зеркало Cointelegraph) ===========
GOOGLE_NEWS_RSS_URL = ("https://news.google.com/rss/search"
                       "?q={query}&hl=ru&gl=RU&ceid=RU:ru")
CT_MIRROR_RSS_URL = "https://cointelegraph-ru.com/rss"

# Русские алиасы монет для матчинга упоминаний в русскоязычных лентах
# (заголовки зеркала — «Биткойн упал…», тикера в тексте почти не встречаются).
# Мажоры; для остальных монет матчатся базовый тикер и имя из CoinGecko.
_RU_ALIASES = {
    "BTC": ("биткоин", "биткойн"),
    "ETH": ("эфир", "эфириум"),
    "SOL": ("солана",),
    "XRP": ("рипл",),
    "DOGE": ("догекоин",),
    "BNB": ("бнб",),
    "TON": ("тонкоин",),
    "TRX": ("трон",),
    "ADA": ("кардано",),
    "DOT": ("полкадот",),
    "LTC": ("лайткоин",),
    "SHIB": ("шиба-инув", "шиба"),
    "AVAX": ("аваланч",),
    "LINK": ("чейнлинк",),
    "BCH": ("биткоин кэш",),
    "XMR": ("монеро",),
}

# Полный текст описания зеркала режется: в ленту идёт анонс, не статья
_CT_FULL_TEXT_LIMIT = 1000


def _coin_terms(base: str, name: str | None) -> list[str]:
    """Условия упоминания монеты: базовый тикер, имя из CoinGecko и русские
    алиасы — всё в нижнем регистре для поиск по title/description."""
    terms = {base.lower().strip()}
    if name:
        terms.add(name.lower().strip())
    terms.update(_RU_ALIASES.get(base.upper(), ()))
    return sorted(t for t in terms if t)


def _mention_pattern(terms: list[str]) -> re.Pattern:
    """Компилирует алиасы в один regex: слово целиком ('BTC' матчится в
    'BTC-ETF' и 'BTCUSDT'->нет, но не внутри 'RBTCX'), без регистра."""
    escaped = sorted((re.escape(t) for t in terms if t), key=len, reverse=True)
    return re.compile(r"(?<!\w)(" + "|".join(escaped) + r")(?!\w)", re.IGNORECASE)


def _strip_utm(link: str) -> str:
    """Срезает utm_*-параметры (зеркало шлёт ?utm_source=rss_feed...):
    ссылка становится стабильным идентификатором для дедупа/избранного."""
    parts = urlsplit(link)
    cleaned = [(k, v) for k, v in parse_qsl(parts.query)
               if not k.lower().startswith("utm_")]
    return urlunsplit(parts._replace(query=urlencode(cleaned)))


def _rss_pubdate_to_time(raw: str) -> str:
    """pubDate RSS (RFC 822) -> 'dd.mm.YYYY HH:MM' UTC — формат parseNewsTime."""
    try:
        dt = parsedate_to_datetime(raw.strip())
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%d.%m.%Y %H:%M")
    except (TypeError, ValueError):
        return ""


def _rss_pubdate_to_ts(raw: str) -> int:
    """pubDate RSS -> эпоха (сортировка слияния); сбой -> 0 (в конец ленты)."""
    try:
        dt = parsedate_to_datetime(raw.strip())
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except (TypeError, ValueError):
        return 0


def _html_to_text(html: str, limit: int = _CT_FULL_TEXT_LIMIT) -> str:
    """HTML-описание RSS -> плоский текст (bs4 уже в зависимостях проекта)."""
    text = BeautifulSoup(html or "", "html.parser").get_text(" ", strip=True)
    return text[:limit]


async def _fetch_rss_text(url: str) -> str:
    """Тело RSS-фида (сетевой шов для тестов, как us_service._get_json)."""
    timeout = aiohttp.ClientTimeout(total=15)
    async with aiohttp.ClientSession(timeout=timeout,
                                     headers=us_service._YA_HEADERS) as session:
        async with session.get(url) as resp:
            resp.raise_for_status()
            return await resp.text()


def _rss_items(xml_text: str) -> list[ET.Element]:
    """XML-тело -> элементы <item>; битый XML/HTML-заглушка -> ValueError."""
    root = ET.fromstring(xml_text)
    return [el for el in root.iter() if el.tag.split("}")[-1] == "item"]


def _parse_google_news_rss(xml_text: str, mention: re.Pattern) -> list[dict]:
    """Google News RSS -> нормализованные записи по имени монеты.

    Заголовок вида 'Заголовок - Издание' — издание берётся из <source>,
    суффикс из title срезается. Записи сразу помечены orig (источник
    русскоязычный по hl=ru&ceid=RU) — переводчик их не трогает, Google
    Translate не долбится сотней русских заголовков при каждом сохранении.
    """
    out: list[dict] = []
    for item in _rss_items(xml_text):
        title = (item.findtext("title") or "").strip()
        link = _strip_utm(_normalize_link(item.findtext("link") or ""))
        if not title or not link:
            continue
        # Google матчит семантически: подмешивает новости про экосистему,
        # где монета не упомянута, — оставляем только явные упоминания
        if not mention.search(title):
            continue
        publisher = (item.findtext("source") or "").strip() or "Google Новости"
        if publisher and title.endswith(f" - {publisher}"):
            title = title[: -len(publisher) - 3].rstrip()
        out.append({
            "title": title[:200],
            "full_text": title[:200],
            "publisher": publisher,
            "link": link,
            "time": _rss_pubdate_to_time(item.findtext("pubDate") or ""),
            "ts": _rss_pubdate_to_ts(item.findtext("pubDate") or ""),
            "orig": title[:200],  # русский заголовок — перевод не нужен
        })
    out.sort(key=lambda n: n["ts"], reverse=True)
    return out


def _parse_ct_mirror_rss(xml_text: str, mention: re.Pattern) -> list[dict]:
    """RSS зеркала cointelegraph-ru.com -> записи по упоминанию монеты.

    Общий поток (без привязки к монете): в ленту пары идут только записи,
    у которых алиас монеты найден в заголовке или тексте описания.
    """
    out: list[dict] = []
    for item in _rss_items(xml_text):
        title = (item.findtext("title") or "").strip()
        link = _strip_utm(_normalize_link(item.findtext("link") or ""))
        if not title or not link:
            continue
        description = _html_to_text(item.findtext("description") or "")
        if not mention.search(f"{title} {description}"):
            continue
        out.append({
            "title": title[:200],
            "full_text": description or title[:200],
            "publisher": "Cointelegraph RU",
            "link": link,
            "time": _rss_pubdate_to_time(item.findtext("pubDate") or ""),
            "ts": _rss_pubdate_to_ts(item.findtext("pubDate") or ""),
            "orig": title[:200],  # зеркало русскоязычное — перевод не нужен
        })
    out.sort(key=lambda n: n["ts"], reverse=True)
    return out


async def _fetch_google_news_rss(query: str, mention: re.Pattern) -> list[dict]:
    """Свежая русскоязычная лента Google News по имени монеты."""
    try:
        xml_text = await _fetch_rss_text(
            GOOGLE_NEWS_RSS_URL.format(query=quote(query)))
        return _parse_google_news_rss(xml_text, mention)
    except Exception as e:  # noqa: BLE001 — Google мог отвалиться/лимитить
        print(f"⚠ Google News RSS '{query}': {e}")
        return []


async def _fetch_ct_mirror_rss(mention: re.Pattern) -> list[dict]:
    """Свежая лента зеркала Cointelegraph RU, отфильтрованная по монете."""
    try:
        xml_text = await _fetch_rss_text(CT_MIRROR_RSS_URL)
        return _parse_ct_mirror_rss(xml_text, mention)
    except Exception as e:  # noqa: BLE001 — зеркало неофициальное, могло умереть
        print(f"⚠ RSS cointelegraph-ru.com: {e}")
        return []


def cache_key(pair: str) -> str:
    """Строка кэша пары: 'BINANCE:BTCUSDT' (префикс отделяет ключ от MOEX- и
    US-строк news_cache и совпадает с тем, что фронт шлёт в избранное —
    см. toggleNewsFavorite/loadNewsFavorites)."""
    return f"BINANCE:{pair.upper().strip()}"


def _yahoo_symbol(pair: str) -> str:
    """Пара -> Yahoo-тикер для фильтра relatedTickers: 'BTCUSDT' -> 'BTC-USD',
    '1000SATSUSDT' -> 'SATS-USD' (маппинг общий с резолвингом CoinGecko)."""
    return f"{crypto_service._base_symbol(pair)}-USD"


def _parse_news_block(data: dict, yahoo_symbol: str) -> list[dict]:
    """Сырой search-ответ -> нормализованный список новостей (свежие сверху).

    Формат записей — общий с Telegram/Yahoo-лентами {title, full_text,
    publisher, link, time 'dd.mm.YYYY HH:MM', ts}: фронт рендерит все три
    ленты одним newsFeedHtml. Ошибки Yahoo приходят {'error': ...} от
    _get_json — блок news в них отсутствует, вернётся пустой список.
    """
    target = yahoo_symbol.upper().strip()
    out: list[dict] = []
    for n in (data or {}).get("news") or []:
        if not isinstance(n, dict):
            continue
        link = _normalize_link(n.get("link") or "")
        if not link:
            continue  # без ссылки новость не идентифицируется (дедуп/флажки)
        # Монета должна быть среди relatedTickers ('{BASE}-USD') — иначе это
        # чужая новость, где тикер лишь упомянут в заголовке
        related = {str(x).upper() for x in (n.get("relatedTickers") or [])}
        if target not in related:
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


async def _fetch_yahoo_news(yahoo_symbol: str, query: str) -> list[dict]:
    """Свежая лента Yahoo по имени монеты: search -> фильтр relatedTickers ->
    нормализация. Сеть/ответ не удались -> пустой список."""
    url = (f"{us_service.YAHOO_BASE}/v1/finance/search"
           f"?q={quote(query)}&quotesCount=1&newsCount={NEWS_COUNT}&listsCount=0")
    data = await us_service._get_json(url)
    if "error" in data:
        print(f"⚠ Yahoo news {yahoo_symbol}: {data['error']}")
        return []
    return _parse_news_block(data, yahoo_symbol)


async def fetch_crypto_news(pair: str) -> list[dict]:
    """Свежая лента пары из трёх источников, слитая в один список (свежие
    сверху): Yahoo EN (фильтр relatedTickers) + Google News RU и зеркало
    Cointelegraph RU (фильтр по упоминанию монеты, перевод не нужен).
    Сеть/ответ одного источника не удались -> его записи просто нет в
    слиянии; кэш сохраняется как есть, история не затирается."""
    pair = pair.upper().strip()
    if not pair:
        return []

    base = crypto_service._base_symbol(pair)
    yahoo_symbol = _yahoo_symbol(pair)

    # Имя монеты — запрос Yahoo и Google News (по 'BTC-USD' лент нет, по
    # 'Bitcoin' — есть, в т.ч. русскоязычные: Google сам матчит издания по
    # hl=ru). Не критично при сбое: ищем по базовому тикеру.
    try:
        name = await crypto_service.fetch_coin_name(pair)
    except Exception as e:  # noqa: BLE001 — CoinGecko мог отвалиться
        print(f"⚠ Имя монеты {pair} не резолвится, поиск по '{base}': {e}")
        name = None
    query = (name or base).strip()
    if not query:
        return []

    # Алиасы для русскоязычных лент: тикер + имя + русские алиасы монеты
    mention = _mention_pattern(_coin_terms(base, name))

    yahoo_r, google_r, ct_r = await asyncio.gather(
        _fetch_yahoo_news(yahoo_symbol, query),
        _fetch_google_news_rss(query, mention),
        _fetch_ct_mirror_rss(mention),
        return_exceptions=True,
    )
    combined: list[dict] = []
    for label, res in (("Yahoo", yahoo_r),
                       ("Google News", google_r),
                       ("зеркало CT", ct_r)):
        if isinstance(res, BaseException):
            print(f"⚠ Крипто-новости {label} для {pair}: {res}")
        else:
            combined.extend(res)
    # Свежие сверху независимо от источника
    combined.sort(key=lambda n: n["ts"], reverse=True)
    return combined


async def save_news_to_cache(pair: str, fresh: list[dict]) -> list[dict]:
    """Сливает свежий фетч с накопленной историей пары и сохраняет в БД.

    Механика us_news_service.save_news_to_cache: дедуп по нормализованной
    ссылке (свежий фетч побеждает), сортировка по ts, лимит истории,
    UPSERT через delete + insert. Перевод заголовков (en -> ru) — часть
    сохранения: переводятся только записи без 'orig' — уже переведённая
    история не пере-переводится, сбой перевода откладывается до следующего
    сохранения. Чтение истории и запись разведены по сессиям, чтобы сетевой
    перевод не держал соединение с БД.
    """
    key = cache_key(pair)
    try:
        # 1. Накопленная история пары
        old_posts: list[dict] = []
        try:
            with get_session() as db:
                cache = db.query(NewsCache).filter(NewsCache.ticker == key).first()
                if cache:
                    loaded = json.loads(cache.news_data or "[]")
                    if isinstance(loaded, list):
                        old_posts = [p for p in loaded if isinstance(p, dict)]
        except Exception as e:  # noqa: BLE001 — история битая/БД недоступна
            print(f"⚠ Не удалось прочитать историю новостей {key}: {e}")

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

        # 3. Перевод непереведённых заголовков (шов для тестов — как в us)
        untranslated = [p for p in merged if not p.get("orig")]
        if untranslated:
            ru = await _translate_texts([p.get("title") or "" for p in untranslated])
            _apply_translations(untranslated, ru)

        # 4. Свежие сверху: по ts (эпохе публикации); без ts/времени — в конец
        merged.sort(key=lambda p: (p.get("ts") or 0), reverse=True)
        merged = merged[:NEWS_HISTORY_LIMIT]

        # 5. UPSERT через delete + insert (как в us/telegram-сервисах, SQLite)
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
        print(f"❌ Ошибка сохранения новостей {key} в кэш: {e}")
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
        print(f"❌ Ошибка чтения кэша новостей {key}: {e}")
        return None


async def get_cached_news(pair: str) -> list | None:
    """Свежий (в пределах TTL) кэш ленты пары, иначе None."""
    key = cache_key(pair)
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
        print(f"❌ Ошибка чтения кэша новостей {key}: {e}")
        return None


# === Stale-while-revalidate (копия механики us_news_service) =================
# Устаревшая лента отдаётся мгновенно, фетч Yahoo идёт в фоне; фронт узнаёт
# о завершении через GET /api/news/refresh/wait (long-poll на asyncio.Event).
# Ключи событий свои ('BINANCE:PAIR'), чтобы не пересекаться с US- и
# Telegram-ветками.
_refresh_inflight: set[str] = set()            # ключи кэша, чей фетч идёт сейчас
_refresh_done: dict[str, asyncio.Event] = {}   # ключ → событие «фетч завершён»


async def _refresh_cache_in_background(pair: str, done: asyncio.Event) -> None:
    """Фоновое переобновление кэша; ошибку гасим — задачу никто не джойнит."""
    try:
        fresh = await fetch_crypto_news(pair)
        await save_news_to_cache(pair, fresh)
    except Exception as e:
        print(f"❌ Фоновое обновление кэша новостей {cache_key(pair)} не удалось: {e}")
    finally:
        _refresh_inflight.discard(cache_key(pair))
        done.set()


async def fetch_crypto_ticker_news(pair: str, force_refresh: bool = False) -> tuple[list, bool]:
    """Точка входа для API: кэш + stale-while-revalidate поверх фетча Yahoo.

    Возвращает (news, revalidating): revalidating=True — отдала устаревшую
    ленту, фоновый фетч уже идёт; фронт дожидается через /api/news/refresh/wait
    и перезапрашивает ленту. Ветки — те же, что у US- и Telegram-лент:
      1) force_refresh («Обновить») — всегда тяжёлый путь;
      2) свежий кэш (TTL) — мгновенный ответ без сети;
      3) stale-кэш — отдаём и переобновляем в фоне (задача одна на ключ);
      4) полный промах — синхронный фетч (показывать пока нечего).
    """
    pair = pair.upper().strip()
    key = cache_key(pair)

    if force_refresh:
        fresh = await fetch_crypto_news(pair)
        merged = await save_news_to_cache(pair, fresh)
        return merged if merged is not None else fresh, False

    cached = await get_cached_news(pair)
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
            asyncio.create_task(_refresh_cache_in_background(pair, done))
        return stale, True

    fresh = await fetch_crypto_news(pair)
    merged = await save_news_to_cache(pair, fresh)
    return merged if merged is not None else fresh, False


async def wait_for_background_refresh(key: str, timeout: float = 90.0) -> bool:
    """Ждёт завершения фонового переобновления кэша (long-poll для фронта).

    key — 'BINANCE:PAIR' (то, что фронт передаёт в /api/news/refresh/wait).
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
        print(f"⌛ Фронт не дождался переобновления кэша новостей '{key}' "
              f"за {int(timeout)} с")
        return False
