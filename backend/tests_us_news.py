"""Проверка Yahoo-новостей (us_news_service): фильтр/нормализация, кэш, SWR.

Сценарии:
1. _parse_news_block: в ленту попадают только новости с тикером в
   relatedTickers; дедуп-готовность ссылок (http->https, слэш), отсев
   записей без ссылки/заголовка, формат времени 'dd.mm.YYYY HH:MM' (UTC),
   сортировка свежие сверху, publisher-фолбэк.
2. Слияние с историей в news_cache (ключ 'US:<TICKER>'): свежие сверху по
   ts, дедуп по нормализованной ссылке (свежий текст побеждает), лимит
   NEWS_HISTORY_LIMIT, битая строка кэша не роняет, НЕудачный фетч не
   затирает накопленную историю.
3. SWR-ветки fetch_us_ticker_news: свежий кэш — без сети; stale-кэш —
   отдача + revalidating=True + фоновое переобновление (long-poll
   wait_for_background_refresh возвращает True); полный промах — синхронный
   фетч с сохранением в кэш.

Сеть не используется: us_service._get_json подменяется фикстурой
(паттерн tests_us_service.py), база — реальная SQLite.
"""
import asyncio
import json
import re
import time
from datetime import datetime, timedelta, timezone

from backend.database.database import get_session, safe_create_all
from backend.database.models import NewsCache
from backend.services import us_service
from backend.services import us_news_service as svc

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


def make_yahoo_news(ticker, n, start_ts, title_prefix="новость"):
    """n сырых новостей (уровень HTTP-ответа) с убывающим ts и уникальными
    ссылками (все related=ticker)."""
    return [yahoo_item(f"{title_prefix} {i}",
                       f"https://finance.yahoo.com/news/{ticker.lower()}-{i}",
                       start_ts - i, [ticker]) for i in range(n)]


def parsed_yahoo_news(ticker, n, start_ts, title_prefix="новость"):
    """make_yahoo_news, прогнанная через _parse_news_block — уровень данных,
    которые сервис кладёт в кэш (с полями ts/time и фильтром related)."""
    return svc._parse_news_block(
        {"news": make_yahoo_news(ticker, n, start_ts, title_prefix)}, ticker)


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


REAL_TRANSLATE = svc._translate_texts


def mock_no_translate():
    """Глушит перевод (секции кэша/SWR не должны ходить и в Google):
    заголовки остаются на языке оригинала."""
    async def fake(texts):
        return [None] * len(texts)
    svc._translate_texts = fake


mock_no_translate()
# --- Чистим строки кэша, которые трогаем ------------------------------------
clear_cache("US:TSLA", "US:KO", "US:AAPL", "US:MSFT", "US:RU")

# === 1. Фильтр relatedTickers + нормализация ================================
SEARCH_FIXTURE = {"news": [
    # держится: тикер в relatedTickers
    yahoo_item("Apple hits record", "https://finance.yahoo.com/news/aapl-1",
               1797449672, ["NVDA", "AAPL"]),
    # отсев: чужая новость (BRKB-кейс — тикер лишь упомянут соседним ETF)
    yahoo_item("Roundhill ETF Lineup Update", "https://finance.yahoo.com/news/etf",
               1797449600, ["BABW", "BRKW"]),
    # держится, но со «грязной» ссылкой (http + хвостовой слэш)
    yahoo_item("Apple supplier report", "http://finance.yahoo.com/news/aapl-2/",
               1797449500, ["AAPL"]),
    # отсев: без ссылки (не идентифицируется)
    yahoo_item("No link item", "", 1797449400, ["AAPL"]),
    # отсев: без заголовка
    yahoo_item("", "https://finance.yahoo.com/news/aapl-3", 1797449300, ["AAPL"]),
    # держится: publisher отсутствует — фолбэк 'Yahoo Finance'
    yahoo_item("Apple earnings preview", "https://finance.yahoo.com/news/aapl-4",
               1797449200, ["AAPL"]),
]}
parsed = svc._parse_news_block(SEARCH_FIXTURE, "AAPL")

check(len(parsed) == 3, f"relatedTickers-фильтр: 3 из 6 (получено {len(parsed)})")
check([p["ts"] for p in parsed] == sorted([p["ts"] for p in parsed], reverse=True),
      "свежие сверху (сортировка по ts)")
check(parsed[0]["link"] == "https://finance.yahoo.com/news/aapl-1",
      "первая — самая свежая")
dirty = next(p for p in parsed if "supplier" in p["title"])
check(dirty["link"] == "https://finance.yahoo.com/news/aapl-2",
      "ссылка нормализована (https, без хвостового слэша)")
check(re.fullmatch(r"\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}", parsed[0]["time"]) is not None,
      f"time в формате parseNewsTime 'dd.mm.YYYY HH:MM' ({parsed[0]['time']})")
check(svc._epoch_to_time(0) == "01.01.1970 00:00",
      "эпоха -> UTC-строка (не локальная таймзона)")
check(parsed[2]["publisher"] == "Yahoo Finance",
      "publisher-фолбэк 'Yahoo Finance'")
check(parsed[0]["full_text"] == parsed[0]["title"] == "Apple hits record",
      "full_text = заголовок (полного текста search не отдаёт)")
check(not svc._parse_news_block({"error": "Timeout"}, "AAPL"),
      "ошибка Yahoo -> пустой список, без исключения")

# === 2. Слияние с историей (ключ US:KO) =====================================
old_posts = [
    # «грязная» ссылка дубликата + обычные старые записи с ts
    {"title": "старый 100", "full_text": "старый текст 100", "publisher": "Yahoo Finance",
     "link": "http://finance.yahoo.com/news/ko-100/", "time": "30.09.2026 09:00", "ts": 100},
    {"title": "старый 105", "full_text": "старый текст 105", "publisher": "Yahoo Finance",
     "link": "https://finance.yahoo.com/news/ko-105", "time": "30.09.2026 10:00", "ts": 105},
]
seed_cache("US:KO", old_posts)

fresh = svc._parse_news_block({"news": [
    yahoo_item("KO fresh 200", "https://finance.yahoo.com/news/ko-200", 200, ["KO"]),
    yahoo_item("KO fresh 150", "https://finance.yahoo.com/news/ko-150", 150, ["KO"]),
    yahoo_item("KO СВЕЖИЙ 100", "https://finance.yahoo.com/news/ko-100", 100, ["KO"]),
]}, "KO")
merged = asyncio.run(svc.save_news_to_cache("KO", fresh))

ts_list = [p["ts"] for p in merged]
check(ts_list == [200, 150, 105, 100],
      f"порядок: по убыванию ts (получено {ts_list})")
check(len(merged) == 4, f"дубликат ko-100 не задваивается (получено {len(merged)})")
dup = next(p for p in merged if p["link"] == "https://finance.yahoo.com/news/ko-100")
check(dup["full_text"] == "KO СВЕЖИЙ 100", "при дубликате побеждает свежий фетч")

# Лимит накопления: 120 старых (ts 1..120) + 5 свежих (ts 121..125) -> 26..125
limit_old = [{"title": f"KO {i}", "full_text": f"KO {i}", "publisher": "Yahoo Finance",
              "link": f"https://finance.yahoo.com/news/ko-lim-{i}",
              "time": "01.10.2026 10:00", "ts": i} for i in range(1, 121)]
seed_cache("US:KO", limit_old)
merged_limit = asyncio.run(svc.save_news_to_cache(
    "KO", parsed_yahoo_news("KO", 5, 125, "KO fresh")))
ts_kept = sorted(p["ts"] for p in merged_limit)
check(len(merged_limit) == svc.NEWS_HISTORY_LIMIT,
      f"лимит накопления: {len(merged_limit)} == {svc.NEWS_HISTORY_LIMIT}")
check(ts_kept == list(range(26, 126)),
      f"вытеснились самые старые (остались ts {ts_kept[0]}..{ts_kept[-1]})")

# Битая строка кэша не роняет слияние
with get_session() as db:
    db.query(NewsCache).filter(NewsCache.ticker == "US:MSFT").delete()
    db.add(NewsCache(ticker="US:MSFT", news_data="{не-json]"))
    db.commit()
merged_bad = asyncio.run(svc.save_news_to_cache(
    "MSFT", parsed_yahoo_news("MSFT", 2, 500, "MSFT fresh")))
check(len(merged_bad) == 2, "битая строка кэша: слияние работает, история = свежий фетч")

# Неудачный фетч НЕ затирает накопленную историю
seed_cache("US:TSLA", old_posts)
mock_yahoo(None)  # фетч вернёт {'error': ...} -> fetch_yahoo_news -> []
kept_news, kept_reval = asyncio.run(svc.fetch_us_ticker_news("TSLA", force_refresh=True))
check([p["ts"] for p in kept_news] == [105, 100],
      "неудачный force_refresh сохраняет накопленную историю")
check(kept_reval is False, "force_refresh: revalidating=False")

# === 3. SWR-ветки fetch_us_ticker_news (ключ US:AAPL) =======================
fixture_news = make_yahoo_news("AAPL", 3, 1_800_000_000, "AAPL fresh")

# 3а. Полный промах кэша -> синхронный фетч + сохранение в кэш
clear_cache("US:AAPL")
calls = mock_yahoo({"news": fixture_news})
sync_news, sync_reval = asyncio.run(svc.fetch_us_ticker_news("AAPL"))
check(len(sync_news) == 3 and not sync_reval,
      f"промах кэша: синхронный фетч, revalidating=False (получено {len(sync_news)})")
check(len(calls) == 1 and "/v1/finance/search" in calls[0]
      and "newsCount=50" in calls[0] and "q=AAPL" in calls[0],
      f"запрошен search-эндпоинт с newsCount=50 ({calls[:1]})")
check(len(read_cache("US:AAPL")) == 3,
      "результат фетча сохранён в кэш 'US:AAPL'")

# 3б. Свежий кэш -> мгновенный ответ БЕЗ сети
calls = mock_yahoo({"news": make_yahoo_news("AAPL", 9, 1_800_000_500)})
cached_news, cached_reval = asyncio.run(svc.fetch_us_ticker_news("AAPL"))
check(len(cached_news) == 3 and not cached_reval and len(calls) == 0,
      "свежий кэш (TTL 300с): ответ из БД, сетевых обращений 0")


async def stale_scenario():
    """stale-кэш: отдача мгновенно + фоновый фетч, дожданный через wait."""
    news, reval = await svc.fetch_us_ticker_news("AAPL")
    refreshed = await svc.wait_for_background_refresh("US:AAPL", timeout=10)
    return news, reval, refreshed


# 3в. stale-кэш -> revalidating=True, фоновый фетч завершается
seed_cache("US:AAPL", old_posts, age_seconds=600)  # возраст 10 мин > TTL
calls = mock_yahoo({"news": fixture_news})
stale_news, stale_reval, refreshed = asyncio.run(stale_scenario())
check(sorted([p["ts"] for p in stale_news], reverse=True) == [105, 100],
      "stale-кэш: мгновенно отдана накопленная история")
check(stale_reval is True, "stale-кэш: revalidating=True")
check(refreshed is True, "wait_for_background_refresh: фоновый фетч завершён")
after_bg = read_cache("US:AAPL")
check([p["ts"] for p in after_bg] == [1_800_000_000, 1_799_999_999, 1_799_999_998, 105, 100],
      f"фоновый фетч: кэш = свежие Yahoo + история (ts {[p['ts'] for p in after_bg]})")
check(len(calls) == 1, "фоновый фетч: ровно один сетевой запрос")

# 3г. Повторный stale-цикл при уже завершённом фоне: событие пересоздаётся,
#     wait снова дожидается переобновления
seed_cache("US:AAPL", old_posts, age_seconds=600)
_, reval2, refreshed2 = asyncio.run(stale_scenario())
check(reval2 is True and refreshed2 is True,
      "повторный stale-цикл работает (событие пересоздано)")

# 3д. wait без запущенного обновления -> False (фронт не зависает)
check(asyncio.run(svc.wait_for_background_refresh("US:NOBODY")) is False,
      "wait для ключа без обновления: False")

mock_yahoo({})  # санитарно: оставляем подмену безобидной

# === 4. Обогащение избранных Yahoo-новостей по ссылке =======================
# Флажок ставится в ленте US:AAPL (фронт шлёт ticker 'US:AAPL'); вкладка
# «Избранные» должна достать full_text/время из news_cache по точной ссылке
# (у Yahoo-ссылок нет числового id поста t.me — их обогащает
# _collect_posts_by_link).
from backend.services import news_favorites_service as nfs

yahoo_post = parsed_yahoo_news("AAPL", 1, 1_800_100_000, "Apple megacap")[0]
seed_cache("US:AAPL", [yahoo_post])
nfs.set_favorite(yahoo_post["link"], "US:AAPL", yahoo_post["title"])
fav_items = nfs.list_favorites("US:AAPL")
fav = next((i for i in fav_items if i["link"] == yahoo_post["link"]), None)
check(fav is not None, "избранная Yahoo-новость найдена в list_favorites")
check((fav or {}).get("full_text") == yahoo_post["title"],
      "обогащение по ссылке: full_text из news_cache")
check((fav or {}).get("time") == yahoo_post["time"],
      f"обогащение по ссылке: время из news_cache ({(fav or {}).get('time')})")
check((fav or {}).get("ticker") == "US:AAPL", "принадлежность тикеру US:AAPL")
nfs.remove_favorite(yahoo_post["link"])  # санитарно: снимаем флажок

# --- Уборка: тестовые строки кэша не должны остаться в dev-базе -------------
# (фикстурный ts мог бы навсегда всплывать первым в ленте реального тикера)
clear_cache("US:TSLA", "US:KO", "US:AAPL", "US:MSFT", "US:RU")

# === 5. Перевод заголовков (en -> ru) + t.me-guard _post_id =================
svc._translate_texts = REAL_TRANSLATE  # возвращаем настоящий перевод

translate_calls = []


def mock_translate(payload):
    """Подменяет HTTP-слой перевода (urllib-батч, не aiohttp): синхронный
    _translate_chunk_sync отдаёт payload, прогнанный через НАСТОЯЩИЙ парсер
    ответа Google — форма ответа (sl=auto/строки/рассинхрон) проверяется по-
    настоящему, сети при этом нет. payload=None имитирует HTTP-сбой."""
    def fake_chunk_sync(chunk):
        translate_calls.append(chunk)
        return svc._parse_translate_response(payload, len(chunk))
    svc._translate_chunk_sync = fake_chunk_sync


# t.me-guard: чужие ссылки не получают числовой id — иначе хвостовые цифры
# Yahoo-ссылок (.../aapl-0 -> 0) совпали бы с id постов t.me и обогащение
# избранного шло бы по ложному ключу
check(nfs._post_id("https://finance.yahoo.com/news/aapl-0") is None,
      "_post_id: Yahoo-ссылка без числового id")
check(nfs._post_id("https://t.me/newssmartlab/123") == 123,
      "_post_id: t.me-ссылка по-прежнему даёт id")

en_news = [
    yahoo_item("Apple hits record high", "https://finance.yahoo.com/news/ru-1",
               900, ["AAPL"]),
    yahoo_item("Micron stock jumps 8 percent", "https://finance.yahoo.com/news/ru-2",
               800, ["AAPL"]),
]
# Ответ translate_a/t (sl=auto): ['перевод', 'детект'] — по одному на q=, по порядку
mock_translate([
    ["Apple бьёт рекорд", "en"],
    ["Акции Micron подскочили на 8 процентов", "en"],
])
en_fresh = svc._parse_news_block({"news": en_news}, "AAPL")
merged_ru = asyncio.run(svc.save_news_to_cache("RU", en_fresh))
check(len(merged_ru) == 2, f"перевод: обе записи сохранены (получено {len(merged_ru)})")
check(merged_ru[0]["title"] == "Apple бьёт рекорд", "заголовок переведён на русский")
check(merged_ru[0]["orig"] == "Apple hits record high", "оригинал сохранён в поле orig")
check(merged_ru[0]["full_text"] == "Apple бьёт рекорд", "full_text — русский текст")
check(merged_ru[0]["time"] == "01.01.1970 00:15"
      and merged_ru[1]["time"] == "01.01.1970 00:13",
      f"время не тронуто переводом ({merged_ru[0]['time']}, {merged_ru[1]['time']})")
check(merged_ru[0]["ts"] == 900, "ts не тронут переводом")

# Повторное сохранение уже переведённых записей: запроса к переводчику нет
calls_before = len(translate_calls)
merged_ru2 = asyncio.run(svc.save_news_to_cache("RU", merged_ru))
check(len(translate_calls) == calls_before,
      "переведённая история не пере-переводится (без метки 'нет orig' запросов нет)")

# Сбой переводчика: оригинал остаётся, метки orig нет -> ретрай при следующем
# сохранении. (Фикстуру перепарсиваем: словари из первого сохранения уже
# переведены in-place, а реальный фетч всегда приносит свежие дикты.)
mock_translate(None)
failed = asyncio.run(svc.save_news_to_cache(
    "RU", svc._parse_news_block({"news": en_news}, "AAPL")))
check(failed[0]["title"] == "Apple hits record high"
      and "orig" not in failed[0],
      "сбой перевода: заголовок остаётся оригинальным, без метки orig")
mock_translate([
    ["Apple бьёт рекорд", "en"],
    ["Акции Micron подскочили на 8 процентов", "en"],
])
retried = asyncio.run(svc.save_news_to_cache("RU", failed))
check(retried[0]["title"] == "Apple бьёт рекорд" and retried[0]["orig"],
      "ретрай: сбойный перевод повторён при следующем сохранении")

# Формат без авто-детекта (просто строки) тоже принимается
mock_translate(["Apple бьёт рекорд", "Акции Micron подскочили на 8 процентов"])
plain = asyncio.run(REAL_TRANSLATE(
    ["Apple hits record high", "Micron stock jumps 8 percent"]))
check(plain == ["Apple бьёт рекорд", "Акции Micron подскочили на 8 процентов"],
      "формат translate_a/t со строками тоже принимается")

# Рассинхрон длины ответа -> None (лента останется на языке оригинала)
mock_translate(["только один"])
bad = asyncio.run(REAL_TRANSLATE(["заголовок a", "заголовок b"]))
check(bad == [None, None], "рассинхрон ответа -> None, без исключения")

# Парсер ответа Google: формы sl=auto и мусор
check(svc._parse_translate_response([["a", "en"], ["b", "ru"]], 2) == ["a", "b"],
      "парсер ответа: форма sl=auto распаковывается")
check(svc._parse_translate_response({"error": "x"}, 2) == [None, None],
      "парсер ответа: не-список -> [None, None]")

# Кулдаун после 429: перевод временно молчит, без сетевых запросов
svc._translate_cooldown_until = time.monotonic() + 5
cool = asyncio.run(REAL_TRANSLATE(["заголовок"]))
check(cool == [None], "кулдаун после 429: перевод возвращает None без запросов")
svc._translate_cooldown_until = 0.0
mock_translate(["Тестовый заголовок"])
ok_after = asyncio.run(REAL_TRANSLATE(["заголовок"]))
check(ok_after == ["Тестовый заголовок"],
      "после сброса кулдауна перевод снова работает")

# --- Итог -------------------------------------------------------------------
print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки пройдены")
