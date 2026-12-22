"""Проверка крипто-новостей (crypto_news_service): фильтр/нормализация,
резолвинг запроса Yahoo, кэш, SWR, избранное.

Сценарии:
1. _parse_news_block: в ленту попадают только новости с '{BASE}-USD' в
   relatedTickers; отсев записей без ссылки/заголовка; нормализация ссылок;
   формат времени 'dd.mm.YYYY HH:MM' (UTC); publisher-фолбэк. Маппинг
   пары -> Yahoo-тикер (_yahoo_symbol: 'BTCUSDT' -> 'BTC-USD',
   '1000SATSUSDT' -> 'SATS-USD').
2. Резолвинг запроса: Yahoo ищется по ИМЕНИ монеты (fetch_coin_name ->
   q=Bitcoin), при неудаче резолвинга — по базовому тикеру (q=BTC).
3. Слияние с историей в news_cache (ключ 'BINANCE:<PAIR>'): свежие сверху
   по ts, дедуп по ссылке, лимит NEWS_HISTORY_LIMIT, битая строка кэша не
   роняет, неудачный фетч не затирает накопленную историю.
4. SWR-ветки fetch_crypto_ticker_news: свежий кэш — без сети; stale-кэш —
   отдача + revalidating=True + фоновое переобновление (long-poll True);
   полный промах — синхронный фетч с сохранением; wait без запуска — False.
5. Перевод en -> ru при сохранении (импорт из us_news_service): перевод,
   поле orig, ретрай после сбоя.
6. Обогащение избранных по ссылке: флажок с ticker 'BINANCE:BTCUSDT'
   достаёт full_text/время из news_cache (_collect_posts_by_link).

Сеть не используется: us_service._get_json и crypto_service.fetch_coin_name
подменяются фикстурами (паттерн tests_us_news.py), база — реальная SQLite.
"""
import asyncio
import json
from datetime import datetime, timedelta

from backend.database.database import get_session, safe_create_all
from backend.database.models import NewsCache
from backend.services import crypto_service, us_service
from backend.services import crypto_news_service as svc

safe_create_all()

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def yahoo_item(title, link, ts, related, publisher=None):
    n = {"title": title, "link": link, "providerPublishTime": ts,
         "relatedTickers": related}
    if publisher is not None:
        n["publisher"] = publisher
    return n


def make_crypto_news(yahoo_symbol, n, start_ts, title_prefix="новость"):
    """n сырых новостей (уровень HTTP-ответа) с убывающим ts и уникальными
    ссылками (все related=yahoo_symbol, например 'BTC-USD')."""
    slug = yahoo_symbol.split("-")[0].lower()
    return [yahoo_item(f"{title_prefix} {i}",
                       f"https://finance.yahoo.com/news/{slug}-{i}",
                       start_ts - i, [yahoo_symbol]) for i in range(n)]


def parsed_crypto_news(yahoo_symbol, n, start_ts, title_prefix="новость"):
    """make_crypto_news, прогнанная через _parse_news_block — уровень данных,
    которые сервис кладёт в кэш (с полями ts/time и фильтром related)."""
    return svc._parse_news_block(
        {"news": make_crypto_news(yahoo_symbol, n, start_ts, title_prefix)},
        yahoo_symbol)


def read_cache(key: str) -> list:
    with get_session() as db:
        row = db.query(NewsCache).filter(NewsCache.ticker == key).first()
        return json.loads(row.news_data) if row else []


def clear_cache(*keys: str):
    with get_session() as db:
        db.query(NewsCache).filter(NewsCache.ticker.in_(list(keys))).delete()
        db.commit()


def seed_cache(key: str, posts: list, age_seconds: float | None = None):
    """Создаёт/заменяет строку кэша; age_seconds — возраст записи (stale)."""
    clear_cache(key)
    ts = datetime.utcnow()
    if age_seconds is not None:
        ts -= timedelta(seconds=age_seconds)
    with get_session() as db:
        db.add(NewsCache(ticker=key,
                         news_data=json.dumps(posts, ensure_ascii=False),
                         timestamp=ts))
        db.commit()


def mock_yahoo(payload=None):
    """Подменяет us_service._get_json (проверяемый сервис зовёт его по имени
    модуля) с подсчётом сетевых обращений."""
    calls = []

    async def fake_get_json(url):
        calls.append(url)
        if payload is None:
            return {"error": "Timeout"}
        return payload
    us_service._get_json = fake_get_json
    return calls


REAL_RSS_TEXT = svc._fetch_rss_text

GOOGLE_XML = """<?xml version="1.0"?><rss version="2.0"><channel>
<item>
  <title>Биткойн бьёт рекорд на фоне оттока ETF - РБК Крипто</title>
  <link>https://news.google.com/rss/articles/CBMiabc</link>
  <pubDate>Tue, 22 Dec 2026 05:56:00 GMT</pubDate>
  <source>РБК Крипто</source>
  <description>&lt;a href="https://news.google.com/rss/articles/CBMiabc"&gt;ссылка&lt;/a&gt;</description>
</item>
<item>
  <title>Биткойн готовится к краху? Короткий интерес к ETF - CCN</title>
  <link>https://news.google.com/rss/articles/CBMidef</link>
  <pubDate>Mon, 21 Dec 2026 10:00:00 GMT</pubDate>
  <source>CCN</source>
</item>
<item>
  <title>Регулятор одобрил правила для биржевых фондов - Финам</title>
  <link>https://news.google.com/rss/articles/CBMighi</link>
  <pubDate>Mon, 21 Dec 2026 09:00:00 GMT</pubDate>
  <source>Финам</source>
</item>
<item>
  <title>Без ссылки новость не идентифицируется - РБК</title>
  <link></link>
  <pubDate>Mon, 21 Dec 2026 08:00:00 GMT</pubDate>
  <source>РБК</source>
</item>
</channel></rss>"""

CT_XML = """<?xml version="1.0"?><rss version="2.0"><channel>
<item>
  <title>Инвесторы открыли рекордный объём шортов в биткоин-ETF от BlackRock</title>
  <link>https://cointelegraph-ru.com/news/shorts-record?utm_source=rss_feed&amp;utm_medium=rss</link>
  <pubDate>Tue, 22 Dec 2026 07:55:40 +0000</pubDate>
  <description>&lt;p&gt;Ходатайства против &lt;b&gt;Bitcoin&lt;/b&gt; ETF выросли на фоне падения.&lt;/p&gt;</description>
</item>
<item>
  <title>Мать основатель Ondo планирует нанять нового генерального директора</title>
  <link>https://cointelegraph-ru.com/news/ondo-ceo?utm_source=rss_feed</link>
  <pubDate>Tue, 22 Dec 2026 06:55:40 +0000</pubDate>
  <description>&lt;p&gt;Суд закрыл дело, эфир и солана отреагировали слабо.&lt;/p&gt;</description>
</item>
<item>
  <title>Где искать аирдропы: сервисы и критерии отбора</title>
  <link>https://cointelegraph-ru.com/learn/airdrops</link>
  <pubDate>Tue, 22 Dec 2026 06:30:00 +0000</pubDate>
  <description>&lt;p&gt;Обзор сервисов без упоминаний конкретных монет.&lt;/p&gt;</description>
</item>
</channel></rss>"""


def mock_rss(google_payload=GOOGLE_XML, ct_payload=CT_XML):
    """Подменяет _fetch_rss_text (RSS-шов сервиса) с подсчётом обращений.
    payload=None имитирует недоступность источника (raise)."""
    calls = []

    async def fake_rss_text(url):
        calls.append(url)
        if "news.google.com" in url:
            if google_payload is None:
                raise OSError("google rss down")
            return google_payload
        if "cointelegraph-ru.com" in url:
            if ct_payload is None:
                raise OSError("ct mirror down")
            return ct_payload
        raise OSError(f"unexpected rss url: {url}")
    svc._fetch_rss_text = fake_rss_text
    return calls


REAL_COIN_NAME = crypto_service.fetch_coin_name
REAL_TRANSLATE = svc._translate_texts


def mock_coin_name(name: str | None):
    """Подменяет резолвинг имени монеты (CoinGecko не ходит)."""
    async def fake_name(symbol):
        return name
    crypto_service.fetch_coin_name = fake_name


def mock_no_translate():
    """Глушит перевод (секции кэша/SWR не должны ходить и в Google):
    заголовки остаются на языке оригинала."""
    async def fake(texts):
        return [None] * len(texts)
    svc._translate_texts = fake


mock_no_translate()
# --- Чистим строки кэша, которые трогаем ------------------------------------
clear_cache("BINANCE:BTCUSDT", "BINANCE:ETHUSDT", "BINANCE:RU")

# === 1. Фильтр relatedTickers + маппинг Yahoo-тикера =========================
check(svc.cache_key("btcusdt") == "BINANCE:BTCUSDT",
      "cache_key: пара -> 'BINANCE:PAIR' в верхнем регистре")
check(svc._yahoo_symbol("BTCUSDT") == "BTC-USD",
      "маппинг пары: 'BTCUSDT' -> 'BTC-USD'")
check(svc._yahoo_symbol("1000SATSUSDT") == "SATS-USD",
      "маппинг пары: '1000SATSUSDT' -> 'SATS-USD' (префикс объёма срезан)")

SEARCH_FIXTURE = {"news": [
    # держится: 'BTC-USD' в relatedTickers
    yahoo_item("Bitcoin slides on ETF outflows", "https://finance.yahoo.com/news/btc-1",
               1797449672, ["ETH-USD", "BTC-USD", "IBIT"]),
    # отсев: монета лишь упомянута соседним тикером (чужая новость)
    yahoo_item("Roundhill ETF Lineup Update", "https://finance.yahoo.com/news/etf",
               1797449600, ["IBIT", "ETHA"]),
    # держится, но со «грязной» ссылкой (http + хвостовой слэш)
    yahoo_item("Bitcoin miner report", "http://finance.yahoo.com/news/btc-2/",
               1797449500, ["BTC-USD"]),
    # отсев: без ссылки (не идентифицируется)
    yahoo_item("No link item", "", 1797449400, ["BTC-USD"]),
    # отсев: без заголовка
    yahoo_item("", "https://finance.yahoo.com/news/btc-3", 1797449300, ["BTC-USD"]),
    # держится: publisher отсутствует — фолбэк 'Yahoo Finance'
    yahoo_item("Bitcoin halving preview", "https://finance.yahoo.com/news/btc-4",
               1797449200, ["BTC-USD"]),
]}
parsed = svc._parse_news_block(SEARCH_FIXTURE, "BTC-USD")

check(len(parsed) == 3, f"relatedTickers-фильтр: 3 из 6 (получено {len(parsed)})")
check([p["ts"] for p in parsed] == sorted([p["ts"] for p in parsed], reverse=True),
      "свежие сверху (сортировка по ts)")
check(parsed[0]["link"] == "https://finance.yahoo.com/news/btc-1",
      "первая — самая свежая")
dirty = next(p for p in parsed if "miner" in p["title"])
check(dirty["link"] == "https://finance.yahoo.com/news/btc-2",
      "ссылка нормализована (https, без хвостового слэша)")
check(parsed[2]["publisher"] == "Yahoo Finance", "publisher-фолбэк 'Yahoo Finance'")
check(parsed[0]["full_text"] == parsed[0]["title"] == "Bitcoin slides on ETF outflows",
      "full_text = заголовок (полного текста search не отдаёт)")
check(not svc._parse_news_block({"error": "Timeout"}, "BTC-USD"),
      "ошибка Yahoo -> пустой список, без исключения")

# === 2. Резолвинг запроса Yahoo: имя монеты, фолбэк на базовый тикер =========
# Матчинг упоминаний: алиасы монеты словом целиком (в 'BTC-ETF' — да,
# внутри 'RBTCX' — нет), русские алиасы без регистра
btc_terms = svc._coin_terms("BTC", "Bitcoin")
check("биткоин" in btc_terms and "btc" in btc_terms and "bitcoin" in btc_terms,
      f"условия упоминания BTC: тикер + имя + русский алиас ({btc_terms})")
btc_mention = svc._mention_pattern(btc_terms)
check(bool(btc_mention.search("Биткойн упал ниже 45к")), "матчинг: русский алиас «Биткойн»")
check(bool(btc_mention.search("отток из BTC-ETF")), "матчинг: тикер в 'BTC-ETF'")
check(not btc_mention.search("тикер RBTCX растёт"), "матчинг: 'BTC' внутри 'RBTCX' отсечён")
check(not btc_mention.search("слово баткоин"), "матчинг: 'баткоин' не матчится")

# Имя резолвится -> поиск по имени: Yahoo q=Bitcoin + оба RSS-фида
calls = mock_yahoo({"news": []})
rss_calls = mock_rss()
mock_coin_name("Bitcoin")
asyncio.run(svc.fetch_crypto_news("BTCUSDT"))
check(len(calls) == 1 and "/v1/finance/search" in calls[0]
      and "newsCount=50" in calls[0] and "q=Bitcoin" in calls[0],
      f"Yahoo ищется по ИМЕНИ монеты: q=Bitcoin, newsCount=50 ({calls[:1]})")
check(len(rss_calls) == 2
      and any("news.google.com" in u and "hl=ru" in u and "q=Bitcoin" in u for u in rss_calls)
      and any("cointelegraph-ru.com/rss" in u for u in rss_calls),
      f"оба русскоязычных фида запрошены параллельно ({[u.split('/')[2] for u in rss_calls]})")

# Недоступный Google News и упавшее зеркало не роняют ленту: остаются записи Yahoo
calls = mock_yahoo({"news": make_crypto_news("BTC-USD", 2, 900, "BTC en")})
rss_calls = mock_rss(google_payload=None, ct_payload=None)
mixed = asyncio.run(svc.fetch_crypto_news("BTCUSDT"))
check([p["ts"] for p in mixed] == [900, 899] and all("BTC en" in p["title"] for p in mixed),
      f"падение обоих RU-источников: остаётся Yahoo-лента (получено {len(mixed)})")
check(len(rss_calls) == 2, "при падении фидов запросы к ним всё же были")

# Имя не резолвится -> фолбэк на базовый тикер
mock_coin_name(None)
asyncio.run(svc.fetch_crypto_news("BTCUSDT"))
check(len(calls) == 2 and "q=BTC" in calls[1],
      f"без имени поиск по базовому тикеру: q=BTC ({calls[1:]})")

# Пустая пара -> пустой список без сети
empty = asyncio.run(svc.fetch_crypto_news("  "))
check(empty == [], "пустая пара -> пустой список")

# === 2б. Парсеры русскоязычных RSS ==========================================
mock_coin_name("Bitcoin")
btc_mention = svc._mention_pattern(svc._coin_terms("BTC", "Bitcoin"))

# Google News: суффикс издания срезан, <source> -> publisher, упоминания
# обязательны, записи сразу с orig (русский текст — мимо переводчика)
gn = svc._parse_google_news_rss(GOOGLE_XML, btc_mention)
check(len(gn) == 2, f"Google News: 2 из 4 (отсечены без упоминания и без ссылки; получено {len(gn)})")
check(gn[0]["title"] == "Биткойн бьёт рекорд на фоне оттока ETF",
      f"суффикс издания срезан по <source> (получено «{gn[0]['title']}»)")
check(gn[0]["publisher"] == "РБК Крипто", "publisher из тега <source>")
check(gn[0]["orig"] == gn[0]["title"], "русский заголовок помечен orig (перевод не нужен)")
check(gn[0]["time"] == "22.12.2026 05:56" and gn[0]["ts"] > 0,
      f"pubDate RFC 822 -> 'dd.mm.YYYY HH:MM' + ts ({gn[0]['time']}, {gn[0]['ts']})")
check([p["ts"] for p in gn] == sorted([p["ts"] for p in gn], reverse=True),
      "свежие сверху (сортировка по ts)")

# Зеркало CT: матч по заголовку ИЛИ описанию, utm_* срезаны, описание -> текст
ct = svc._parse_ct_mirror_rss(CT_XML, btc_mention)
check(len(ct) == 1, f"зеркало CT: 1 из 3 (биткоин в заголовке; эфир/солана — чужие алиасы; получено {len(ct)})")
check(ct[0]["link"] == "https://cointelegraph-ru.com/news/shorts-record",
      "utm_*-параметры срезаны (стабильный идентификатор для дедупа/избранного)")
check(ct[0]["publisher"] == "Cointelegraph RU", "publisher зеркала фиксированный")
check(ct[0]["full_text"].startswith("Ходатайства против Bitcoin ETF"),
      f"описание HTML -> плоский текст ({ct[0]['full_text'][:40]}…)")
check(ct[0]["orig"] == ct[0]["title"], "русский заголовок помечен orig")
check(svc._parse_ct_mirror_rss("<rss><channel></channel></rss>", btc_mention) == [],
      "пустой фид -> пустой список, без исключения")
rss_calls = mock_rss(google_payload="это не xml")
check(asyncio.run(svc._fetch_google_news_rss("Bitcoin", btc_mention)) == [],
      "битый XML гасится в fetch-обёртке -> пустой список без исключения")

# === 2в. Агрегация трёх источников в одну ленту ==============================
calls = mock_yahoo({"news": make_crypto_news("BTC-USD", 2, 1797800000, "BTC en fresh")})
rss_calls = mock_rss()
mock_coin_name("Bitcoin")
agg = asyncio.run(svc.fetch_crypto_news("BTCUSDT"))
sources = {p["publisher"] for p in agg}
check(len(agg) == 2 + 2 + 1, f"агрегация: Yahoo 2 + Google News 2 + зеркало 1 (получено {len(agg)}: {sorted(sources)})")
check([p["ts"] for p in agg] == sorted([p["ts"] for p in agg], reverse=True),
      "слияние трёх источников отсортировано по ts независимо от источника")
check(all("orig" in p for p in agg if p["publisher"] != "Yahoo Finance"),
      "русские записи идут с orig (переводчик их не тронет)")
check(all("orig" not in p for p in agg if p["publisher"] == "Yahoo Finance"),
      "Yahoo-записи без orig — переводятся при сохранении")

# === 3. Слияние с историей (ключ BINANCE:ETHUSDT) ============================
mock_coin_name("Ethereum")
mock_yahoo({})  # в секциях слияния сеть не ходит — только save_news_to_cache
old_posts = [
    # «грязная» ссылка дубликата + обычные старые записи с ts
    {"title": "старый 100", "full_text": "старый текст 100", "publisher": "Yahoo Finance",
     "link": "http://finance.yahoo.com/news/eth-100/", "time": "30.09.2026 09:00", "ts": 100},
    {"title": "старый 105", "full_text": "старый текст 105", "publisher": "Yahoo Finance",
     "link": "https://finance.yahoo.com/news/eth-105", "time": "30.09.2026 10:00", "ts": 105},
]
seed_cache("BINANCE:ETHUSDT", old_posts)

fresh = svc._parse_news_block({"news": [
    yahoo_item("ETH fresh 200", "https://finance.yahoo.com/news/eth-200", 200, ["ETH-USD"]),
    yahoo_item("ETH fresh 150", "https://finance.yahoo.com/news/eth-150", 150, ["ETH-USD"]),
    yahoo_item("ETH СВЕЖИЙ 100", "https://finance.yahoo.com/news/eth-100", 100, ["ETH-USD"]),
]}, "ETH-USD")
merged = asyncio.run(svc.save_news_to_cache("ETHUSDT", fresh))

ts_list = [p["ts"] for p in merged]
check(ts_list == [200, 150, 105, 100],
      f"порядок: по убыванию ts (получено {ts_list})")
check(len(merged) == 4, f"дубликат eth-100 не задваивается (получено {len(merged)})")
dup = next(p for p in merged if p["link"] == "https://finance.yahoo.com/news/eth-100")
check(dup["full_text"] == "ETH СВЕЖИЙ 100", "при дубликате побеждает свежий фетч")

# Лимит накопления: 120 старых (ts 1..120) + 5 свежих (ts 121..125) -> 26..125
limit_old = [{"title": f"ETH {i}", "full_text": f"ETH {i}", "publisher": "Yahoo Finance",
              "link": f"https://finance.yahoo.com/news/eth-lim-{i}",
              "time": "01.10.2026 10:00", "ts": i} for i in range(1, 121)]
seed_cache("BINANCE:ETHUSDT", limit_old)
merged_limit = asyncio.run(svc.save_news_to_cache(
    "ETHUSDT", parsed_crypto_news("ETH-USD", 5, 125, "ETH fresh")))
ts_kept = sorted(p["ts"] for p in merged_limit)
check(len(merged_limit) == svc.NEWS_HISTORY_LIMIT,
      f"лимит накопления: {len(merged_limit)} == {svc.NEWS_HISTORY_LIMIT}")
check(ts_kept == list(range(26, 126)),
      f"вытеснились самые старые (остались ts {ts_kept[0]}..{ts_kept[-1]})")

# Битая строка кэша не роняет слияние
with get_session() as db:
    db.query(NewsCache).filter(NewsCache.ticker == "BINANCE:ETHUSDT").delete()
    db.add(NewsCache(ticker="BINANCE:ETHUSDT", news_data="{не-json]"))
    db.commit()
merged_bad = asyncio.run(svc.save_news_to_cache(
    "ETHUSDT", parsed_crypto_news("ETH-USD", 2, 500, "ETH fresh")))
check(len(merged_bad) == 2, "битая строка кэша: слияние работает, история = свежий фетч")

# Неудачный фетч НЕ затирает накопленную историю (все три источника недоступны)
seed_cache("BINANCE:ETHUSDT", old_posts)
mock_coin_name("Ethereum")
mock_yahoo(None)  # фетч вернёт {'error': ...} -> fetch_crypto_news -> []
mock_rss(google_payload=None, ct_payload=None)  # RU-источники тоже недоступны
kept_news, kept_reval = asyncio.run(svc.fetch_crypto_ticker_news("ETHUSDT", force_refresh=True))
check([p["ts"] for p in kept_news] == [105, 100],
      "неудачный force_refresh сохраняет накопленную историю")
check(kept_reval is False, "force_refresh: revalidating=False")

# === 4. SWR-ветки fetch_crypto_ticker_news (ключ BINANCE:BTCUSDT) ============
mock_coin_name("Bitcoin")
fixture_news = make_crypto_news("BTC-USD", 3, 1_800_000_000, "BTC fresh")

# 4а. Полный промах кэша -> синхронный фетч + сохранение в кэш
clear_cache("BINANCE:BTCUSDT")
calls = mock_yahoo({"news": fixture_news})
rss_calls = mock_rss()
sync_news, sync_reval = asyncio.run(svc.fetch_crypto_ticker_news("BTCUSDT"))
check(len(sync_news) == 6 and not sync_reval,
      f"промах кэша: синхронный фетч трёх источников, revalidating=False (получено {len(sync_news)})")
check(len(calls) == 1 and "q=Bitcoin" in calls[0],
      f"синхронный фетч: один запрос Yahoo по имени монеты ({calls[:1]})")
check(len(rss_calls) == 2, "синхронный фетч: оба RSS-фида запрошены")
check(len(read_cache("BINANCE:BTCUSDT")) == 6,
      "результат фетча сохранён в кэш 'BINANCE:BTCUSDT'")

# 4б. Свежий кэш -> мгновенный ответ БЕЗ сети
calls = mock_yahoo({"news": make_crypto_news("BTC-USD", 9, 1_800_000_500)})
rss_calls = mock_rss()
cached_news, cached_reval = asyncio.run(svc.fetch_crypto_ticker_news("BTCUSDT"))
check(len(cached_news) == 6 and not cached_reval and len(calls) == 0 and len(rss_calls) == 0,
      "свежий кэш (TTL 300с): ответ из БД, сетевых обращений 0")


async def stale_scenario():
    """stale-кэш: отдача мгновенно + фоновый фетч, дожданный через wait."""
    news, reval = await svc.fetch_crypto_ticker_news("BTCUSDT")
    refreshed = await svc.wait_for_background_refresh("BINANCE:BTCUSDT", timeout=10)
    return news, reval, refreshed


# 4в. stale-кэш -> revalidating=True, фоновый фетч завершается
seed_cache("BINANCE:BTCUSDT", old_posts, age_seconds=600)  # возраст 10 мин > TTL
calls = mock_yahoo({"news": fixture_news})
rss_calls = mock_rss()
stale_news, stale_reval, refreshed = asyncio.run(stale_scenario())
check(sorted([p["ts"] for p in stale_news], reverse=True) == [105, 100],
      "stale-кэш: мгновенно отдана накопленная история")
check(stale_reval is True, "stale-кэш: revalidating=True")
check(refreshed is True, "wait_for_background_refresh: фоновый фетч завершён")
after_bg = read_cache("BINANCE:BTCUSDT")
check([p["ts"] for p in after_bg][:3] == [1_800_000_000, 1_799_999_999, 1_799_999_998]
      and 105 in [p["ts"] for p in after_bg],
      f"фоновый фетч: кэш = свежие (3 источника) + история (ts {sorted([p['ts'] for p in after_bg], reverse=True)[:6]})")
check(len(calls) == 1 and len(rss_calls) == 2,
      "фоновый фетч: Yahoo один запрос + оба RSS-фида по разу")

# 4г. Повторный stale-цикл при уже завершённом фоне: событие пересоздаётся,
#     wait снова дожидается переобновления
seed_cache("BINANCE:BTCUSDT", old_posts, age_seconds=600)
_, reval2, refreshed2 = asyncio.run(stale_scenario())
check(reval2 is True and refreshed2 is True,
      "повторный stale-цикл работает (событие пересоздано)")

# 4д. wait без запущенного обновления -> False (фронт не зависает)
check(asyncio.run(svc.wait_for_background_refresh("BINANCE:NOBODY")) is False,
      "wait для ключа без обновления: False")

mock_yahoo({})  # санитарно: оставляем подмену безобидной

# === 5. Перевод en -> ru при сохранении (импорт из us_news_service) ==========
translate_calls = []


async def mock_ru(texts):
    """Детерминированная замена переводчика: помечает тексты как переведённые."""
    translate_calls.append(list(texts))
    return [f"русский: {t}" for t in texts]


svc._translate_texts = mock_ru

en_news = svc._parse_news_block({"news": [
    yahoo_item("Bitcoin hits record high", "https://finance.yahoo.com/news/ru-1",
               900, ["BTC-USD"]),
    yahoo_item("Ethereum staking rises", "https://finance.yahoo.com/news/ru-2",
               800, ["BTC-USD"]),
]}, "BTC-USD")
merged_ru = asyncio.run(svc.save_news_to_cache("RU", en_news))
check(len(merged_ru) == 2, f"перевод: обе записи сохранены (получено {len(merged_ru)})")
check(merged_ru[0]["title"] == "русский: Bitcoin hits record high",
      "заголовок переведён (через импортированный _translate_texts)")
check(merged_ru[0]["orig"] == "Bitcoin hits record high",
      "оригинал сохранён в поле orig")
check(merged_ru[0]["full_text"] == "русский: Bitcoin hits record high",
      "full_text — русский текст")
check(merged_ru[0]["ts"] == 900 and merged_ru[0]["time"],
      "ts/time не тронуты переводом")

# Повторное сохранение уже переведённых записей: запроса к переводчику нет
calls_before = len(translate_calls)
merged_ru2 = asyncio.run(svc.save_news_to_cache("RU", merged_ru))
check(len(translate_calls) == calls_before,
      "переведённая история не пере-переводится (без метки 'нет orig' запросов нет)")

# Русские записи (с pre-set orig из парсеров RSS) вообще не доходят до
# переводчика: сотня русских заголовков при каждом сохранении долбила бы
# Google Translate (риск 429 — см. комментарий в us_news_service)
calls_before = len(translate_calls)
gn_ru = svc._parse_google_news_rss(
    GOOGLE_XML, svc._mention_pattern(svc._coin_terms("BTC", "Bitcoin")))
merged_gn = asyncio.run(svc.save_news_to_cache("RU", gn_ru))
check(len(merged_gn) == 4,
      f"русские записи сохранены как есть, поверх 2 переведённых EN-записей истории (получено {len(merged_gn)})")
check(len(translate_calls) == calls_before,
      "русские записи не уходят в переводчик (orig проставлен при парсинге)")
check(merged_gn[0]["title"] == "Биткойн бьёт рекорд на фоне оттока ETF"
      and merged_gn[0]["publisher"] == "РБК Крипто",
      "русская запись в кэше не изменилась переводом")

# Сбой переводчика: оригинал остаётся, метки orig нет -> ретрай при следующем
# сохранении (фикстуру перепарсиваем: словари из первого сохранения уже
# переведены in-place, а реальный фетч всегда приносит свежие дикты)
async def mock_fail(texts):
    return [None] * len(texts)


svc._translate_texts = mock_fail
failed = asyncio.run(svc.save_news_to_cache(
    "RU", svc._parse_news_block({"news": [
        yahoo_item("Bitcoin hits record high", "https://finance.yahoo.com/news/ru-1",
                   900, ["BTC-USD"]),
    ]}, "BTC-USD")))
failed_en = next(p for p in failed if p["link"].endswith("ru-1"))
check(failed_en["title"] == "Bitcoin hits record high" and "orig" not in failed_en,
      "сбой перевода: заголовок остаётся оригинальным, без метки orig")
svc._translate_texts = mock_ru
retried = asyncio.run(svc.save_news_to_cache("RU", failed))
retried_en = next(p for p in retried if p["link"].endswith("ru-1"))
check(retried_en["title"] == "русский: Bitcoin hits record high" and retried_en["orig"],
      "ретрай: сбойный перевод повторён при следующем сохранении")
svc._translate_texts = REAL_TRANSLATE  # настоящий перевод (сети нет — Google не зовётся без записей)

# === 6. Обогащение избранных крипто-новостей по ссылке =======================
# Флажок ставится в ленте BINANCE:BTCUSDT (фронт шлёт ticker 'BINANCE:BTCUSDT'
# — префикс не-MOEX сохраняется); вкладка «Избранные» должна достать
# full_text/время из news_cache по точной ссылке (_collect_posts_by_link).
from backend.services import news_favorites_service as nfs

crypto_post = parsed_crypto_news("BTC-USD", 1, 1_800_100_000, "Bitcoin megacap")[0]
svc._translate_texts = mock_no_translate()
seed_cache("BINANCE:BTCUSDT", [crypto_post])
nfs.set_favorite(crypto_post["link"], "BINANCE:BTCUSDT", crypto_post["title"])
fav_items = nfs.list_favorites("BINANCE:BTCUSDT")
fav = next((i for i in fav_items if i["link"] == crypto_post["link"]), None)
check(fav is not None, "избранная крипто-новость найдена в list_favorites")
check((fav or {}).get("full_text") == crypto_post["title"],
      "обогащение по ссылке: full_text из news_cache")
check((fav or {}).get("time") == crypto_post["time"],
      f"обогащение по ссылке: время из news_cache ({(fav or {}).get('time')})")
check((fav or {}).get("ticker") == "BINANCE:BTCUSDT", "принадлежность тикеру BINANCE:BTCUSDT")
nfs.remove_favorite(crypto_post["link"])  # санитарно: снимаем флажок

# --- Уборка: тестовые строки кэша не должны остаться в dev-базе --------------
# (фикстурный ts мог бы навсегда всплывать первым в ленте реальной пары)
clear_cache("BINANCE:BTCUSDT", "BINANCE:ETHUSDT", "BINANCE:RU")
crypto_service.fetch_coin_name = REAL_COIN_NAME  # санитарно
svc._fetch_rss_text = REAL_RSS_TEXT              # санитарно

# --- Итог --------------------------------------------------------------------
print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки пройдены")
