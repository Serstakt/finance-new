from contextlib import asynccontextmanager
import asyncio

from fastapi import FastAPI, HTTPException, Query, File, Form, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, Response
from pathlib import Path

from .services import moex_service, crypto_service, telegram_news_service
from .services import us_service
from .services import us_news_service
from .services import crypto_news_service
from .services import us_financials_service
from .services import portfolio_service
from .services import watchlist_service
from .services import news_favorites_service
from .services import alert_service
from .services import notification_service
from .services import candle_store_service
from .services import heatmap_service
from .services import symbol_search_service
from .services import futoi_service
from .services import reports_service
from .services import report_metrics_service
from .services import market_status_service
from .services import fear_greed_service
from .services import bonds_service
from .models import schemas

# Путь к фронтенду
FRONTEND_PATH = Path(__file__).parent.parent / "frontend"


class NoCacheStaticFiles(StaticFiles):
    """Статика фронтенда без эвристического кэша браузера: правки CSS/JS
    видны после обычной перезагрузки страницы (etag-ревалидация остаётся),
    как у index.html, который и так отдаётся с Cache-Control: no-cache."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


@asynccontextmanager
async def lifespan(application: FastAPI):
    """Монтируем статику фронтенда при старте, чтобы "/..." не перехватывал /api/*-маршруты."""
    application.mount("/css", NoCacheStaticFiles(directory=FRONTEND_PATH / "css"), name="css")
    application.mount("/js", NoCacheStaticFiles(directory=FRONTEND_PATH / "js"), name="js")
    # img — иконки фронтенда (favicon.svg/favicon.ico/apple-touch-icon.png):
    # без маунта ссылки из index.html дают 404 и вкладка остаётся с глобусом.
    application.mount("/img", NoCacheStaticFiles(directory=FRONTEND_PATH / "img"), name="img")

    # Фоновый цикл проверки ценовых алертов: алерты живут в таблице
    # price_alerts и проверяются сервером каждые 60 с — даже когда вкладка
    # браузера закрыта (раньше проверка шла только в JS при открытом терминале).
    stop_event = asyncio.Event()
    checker_task = asyncio.create_task(alert_service.run_background_checker(stop_event=stop_event))
    # Поток новостей @newssmartlab обновляется в фоне: вкладка «🚩 Избранные
    # новости» читает заголовки/время постов напрямую из news_cache и не
    # должна зависеть от того, открывал ли кто-то вкладку «Новости».
    news_task = asyncio.create_task(_news_stream_watcher(stop_event))
    # Автоподкачка кредитных рейтингов облигаций из CCI Мосбиржи: первые
    # 20 с сервер готовится, затем цикл докачивает рейтинги бумагам без них
    # (см. bonds_service.run_ratings_backfill). Ручной справочник
    # data/bonds_ratings.json всегда приоритетнее автокэша.
    ratings_task = asyncio.create_task(bonds_service.run_ratings_backfill(stop_event))
    try:
        yield
    finally:
        stop_event.set()
        checker_task.cancel()
        news_task.cancel()
        ratings_task.cancel()
        for task in (checker_task, news_task, ratings_task):
            try:
                await task
            except BaseException:  # noqa: BLE001 — graceful shutdown (CancelledError и пр.)
                pass


app = FastAPI(title="Financial Terminal API", lifespan=lifespan)

# CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Главная страница
@app.get("/")
async def root():
    return FileResponse(FRONTEND_PATH / "index.html", headers={"Cache-Control": "no-cache"})


# Иконка сайта: без неё браузер просит /favicon.ico и запрос «висит»,
# из-за чего вкладка показывает бесконечную загрузку. Файл лежит в
# frontend/img/favicon.ico (туда же указывает <link rel="icon"> в
# index.html); маршрут нужен как фолбэк автозапроса браузера по /favicon.ico.
@app.get("/favicon.ico", include_in_schema=False)
async def favicon():
    icon = FRONTEND_PATH / "img" / "favicon.ico"
    if icon.exists():
        return FileResponse(icon, headers={"Cache-Control": "no-cache"})
    # Пустой ответ 204 вместо зависающего/бесконечного 404
    return Response(status_code=204)


# =============================================================================
# ЦЕНЫ (MOEX + крипто CoinGecko + Yahoo Finance: NYSE/NASDAQ 'US:',
# индексы/форекс/фьючерсы 'USIDX:')
# =============================================================================

@app.get("/api/prices/batch", response_model=schemas.BatchPriceResponse)
async def get_prices_batch(
    symbols: str = Query(..., description="Тикеры через запятую: MOEX:SBER,BINANCE:BTCUSDT,US:AAPL,USIDX:^GSPC,IMOEX"),
):
    """Батч цен для real-time автообновления watchlist.

    Один вызов вместо запроса на каждый тикер: MOEX-тикеры группируются по
    источникам (акции TQBR и валюты CETS — одним снапшотом доски, индексы —
    параллельные одиночные запросы), крипта — батч CoinGecko, Yahoo-тикеры
    ('US:' — акции NYSE/NASDAQ, 'USIDX:' — индексы/форекс/фьючерсы) —
    батч Yahoo spark. Группы идут параллельно; ошибки одной группы не
    ломают остальные.
    """
    requested = list(dict.fromkeys(
        s.strip().upper() for s in symbols.split(",") if s.strip()))
    if not requested:
        raise HTTPException(status_code=400, detail="Empty symbols list")

    binance_pairs: list[str] = []
    us_tickers: list[str] = []               # тикеры без префикса 'US:'
    usidx_tickers: list[str] = []            # тикеры без префикса 'USIDX:'
    moex_plain: list[tuple[str, str]] = []   # (полный символ, тикер без префикса)
    for s in requested:
        if s.startswith("BINANCE:"):
            binance_pairs.append(s.replace("BINANCE:", ""))
        elif s.startswith("US:"):
            us_tickers.append(s.replace("US:", ""))
        elif s.startswith("USIDX:"):
            usidx_tickers.append(s.replace("USIDX:", ""))
        else:
            moex_plain.append((s, s.replace("MOEX:", "") if s.startswith("MOEX:") else s))

    coros = []
    if binance_pairs:
        coros.append(crypto_service.fetch_crypto_prices_batch(binance_pairs))
    if us_tickers:
        coros.append(us_service.fetch_us_prices_batch(us_tickers))
    if usidx_tickers:
        coros.append(us_service.fetch_us_prices_batch(usidx_tickers, prefix="USIDX"))
    if moex_plain:
        coros.append(moex_service.fetch_moex_prices_batch([t for _, t in moex_plain]))

    out: dict[str, schemas.PriceResponse] = {}
    if coros:
        results = await asyncio.gather(*coros, return_exceptions=True)
        i = 0
        if binance_pairs:
            binance_result = results[i] if not isinstance(results[i], BaseException) else {}
            i += 1
            for pair in binance_pairs:
                r = binance_result.get(pair) if isinstance(binance_result, dict) else None
                out[f"BINANCE:{pair}"] = r or {"symbol": f"BINANCE:{pair}", "error": "No data"}
        if us_tickers:
            us_result = results[i] if not isinstance(results[i], BaseException) else {}
            i += 1
            for t in us_tickers:
                r = us_result.get(t) if isinstance(us_result, dict) else None
                out[f"US:{t}"] = r or {"symbol": f"US:{t}", "error": "No data"}
        if usidx_tickers:
            usidx_result = results[i] if not isinstance(results[i], BaseException) else {}
            i += 1
            for t in usidx_tickers:
                r = usidx_result.get(t) if isinstance(usidx_result, dict) else None
                out[f"USIDX:{t}"] = r or {"symbol": f"USIDX:{t}", "error": "No data"}
        if moex_plain:
            moex_result = results[i] if not isinstance(results[i], BaseException) else {}
            for full, plain in moex_plain:
                r = moex_result.get(plain) if isinstance(moex_result, dict) else None
                out[full] = r or {"symbol": full, "error": "No data"}
    return {"prices": out}


@app.get("/api/prices/{symbol}", response_model=schemas.PriceResponse)
async def get_price(symbol: str):
    try:
        upper = symbol.upper()
        if upper.startswith("MOEX:"):
            return await moex_service.fetch_moex_price(upper.replace("MOEX:", ""))
        if upper.startswith("BINANCE:"):
            return await crypto_service.fetch_crypto_price(upper.replace("BINANCE:", ""))
        if upper.startswith("US:"):
            return await us_service.fetch_us_price(upper.replace("US:", ""))
        if upper.startswith("USIDX:"):
            return await us_service.fetch_us_price(upper.replace("USIDX:", ""), prefix="USIDX")
        # Неизвестная биржа — считаем тикером Мосбиржи (US-тикеры — только с 'US:')
        return await moex_service.fetch_moex_price(upper)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# ПОИСК ИНСТРУМЕНТОВ (автодополнение ввода тикеров, как поиск TradingView)
# =============================================================================

@app.get("/api/search/symbols")
async def search_symbols_endpoint(
    q: str = Query(..., min_length=1, description="Запрос: тикер или название (SBER, Сбербанк, BTCUSDT)"),
    limit: int = Query(default=8, ge=1, le=20),
):
    """Поиск инструментов для выпадающих подсказок (добавление в watchlist,
    поле тикера графика). Совпадения по тикеру и названию, у каждой
    подсказки — тип актива (stock/currency/index/crypto) и логотип для
    крипты. MOEX ищется через ISS /securities.json?q=..., крипта — по
    справочнику торгуемых пар Binance exchangeInfo (имена/логотипы — из
    кэшей CoinGecko). Недоступность одного источника не ломает другой.
    """
    try:
        return await symbol_search_service.search_symbols(q, limit)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# СТАТУС МОСБИРЖИ (индикатор в навбаре: 🟢 открыта / 🔴 закрыта / 🟡 аукцион)
#
# Данные — MOEX ISS /iss/engines/stock/schedules (расписание сессий доски
# TQBR). Сервис market_status_service сам выбирает активную сессию,
# различает основную и утреннюю/вечернюю (аукционные) и отдаёт время,
# до которого идёт текущее состояние — фронт считает по нему таймер.
# =============================================================================

@app.get("/api/market/status")
async def get_market_status():
    """Текущий статус Мосбиржи + границы окна для отсчёта таймера.

    Возвращает {"status": "open|auction|closed|unknown", "label": str,
    "until": ISO-время конца окна (при closed — начало следующей сессии),
    "next": ISO-время следующего открытия, "degraded": bool}.
    Расписание кэшируется на 5 минут; отказ ISS не роняет endpoint —
    отдаётся последний известный снимок со degraded=true.
    """
    try:
        return await market_status_service.get_market_status()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# ИНДЕКС СТРАХА И ЖАДНОСТИ (вкладка «Индекс страха» правой колонки нижней
# панели «Графика», рядом с «Алерты»)
#
# Крипто — Alternative.me (без ключа); акции США — неофициальный JSON CNN,
# который отдаётся только с браузерными заголовками и без CORS, поэтому
# фронт берёт оба индекса через эти прокси. Ответы кэшируются на 10 минут
# (см. services/fear_greed_service.py).
# =============================================================================

@app.get("/api/fear-greed/crypto")
async def get_fear_greed_crypto():
    """Индекс страха и жадности крипторынка (Alternative.me) + история 30 дней."""
    try:
        return await fear_greed_service.get_crypto_index()
    except Exception as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/fear-greed/stocks")
async def get_fear_greed_stocks():
    """Индекс страха и жадности рынка США (неофициальный CNN) + история."""
    try:
        return await fear_greed_service.get_stocks_index()
    except Exception as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/fear-greed/moex")
async def get_fear_greed_moex():
    """Собственный индекс страха и жадности Мосбиржи + история 30 дней.

    Принцип — как у CNN: моментум IMOEX к MA125, ширина рынка (доля акций
    вселенной выше MA50), волатильность IMOEX и RGBI-vs-IMOEX за 20 дней,
    поровну, каждая компонента нормализована в 0–100. Сырьё — дневные
    свечи ISS через moex_service (см. services/fear_greed_service.py).
    """
    try:
        return await fear_greed_service.get_moex_index()
    except Exception as e:
        raise HTTPException(status_code=502, detail=str(e))


# =============================================================================
# ТЕПЛОВАЯ КАРТА «ГЛАВНАЙ» (treemap тикеров всех watchlist-списков)
#
# Цвет плитки — % изменения за выбранный период. «День» фронт берёт из
# /api/prices/batch (changeDay), а вне торгов (выходные/до открытия) — из
# period=day этого сервиса (последняя сессия по свечам); «неделя»/«месяц»
# считаются здесь из дневных свечей (interval=24), которые проект копит в
# candle_store (см. services/heatmap_service.py) — первый запрос может
# докачивать историю, повторные отдаются из процессного TTL-кэша.
# =============================================================================

@app.get("/api/heatmap/changes")
async def get_heatmap_changes(
    symbols: str = Query(..., description="Тикеры через запятую: MOEX:SBER,BINANCE:BTCUSDT"),
    period: str = Query(..., description="Период окраски: day (последняя сессия) | week (7 дней) | month (30 дней)"),
):
    """Батч % изменения тикеров за период (day/week/month) из дневных свечей.

    day — изменение ПОСЛЕДНЕЙ сессии (последняя дневная свеча против
    предыдущей): фронт показывает его вне торгов, когда в батче цен нет
    live changeDay. week/month — окно от текущей даты. Возвращает
    {"changes": {symbol: {"changePct": float, "partial": bool}}};
    partial=True — накопленной истории не хватило на всё окно, расчёт от
    самой ранней доступной свечи. Ошибка одного тикера не ломает остальные
    (его запись — {"error": ...}).
    """
    requested = [s.strip() for s in symbols.split(",") if s.strip()]
    if not requested:
        raise HTTPException(status_code=400, detail="Empty symbols list")
    try:
        changes = await heatmap_service.get_period_changes(requested, period.strip().lower())
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    return {"changes": changes}


# =============================================================================
# FUTOI — ОТКРЫТЫЕ ПОЗИЦИИ ПО ФЬЮЧЕРСАМ (физ. и юр. лица)
#
# Данные MOEX ISS+ (/iss/analyticalproducts/futoi/...): по корню фьючерса
# (MX — все серии на индекс МосБиржи) отдаются лонги/шорты физлиц и юрлиц.
# С токеном MOEX_API_TOKEN — apim.moex.com (без задержки), без токена —
# анонимный iss.moex.com. На бесплатном тарифе ISS+ последние 14 дней
# недоступны: сервис сам укорачивает диапазон и помечает ответ delayed.
# Фронтенд (js/futoi.js) строит дневной линейный график.
# =============================================================================

@app.get("/api/futoi/instruments")
async def get_futoi_instruments():
    """Инструменты FUTOI для селектора + дата последнего доступного снимка."""
    try:
        return await futoi_service.fetch_instruments()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/futoi/{ticker}")
async def get_futoi_series(
    ticker: str,
    days: int = Query(default=365, ge=7, le=3000,
                      description="Глубина истории в календарных днях (30/90/180/365/3000)"),
    force: bool = Query(default=False,
                        description="Игнорировать 5-минутный кэш (кнопка «Обновить»)"),
):
    """Дневной ряд открытых позиций FUTOI по инструменту (FIZ/YUR + total)."""
    try:
        return await futoi_service.fetch_futoi_series(ticker, days, force=force)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# ОТЧЁТНОСТЬ — финансовые показатели компаний из загруженных PDF/ZIP
#
# Пользователь выбирает бумагу из watchlist (кроме crypto) и загружает
# файл отчётности. Сервис reports_service ищет в документе таблицы
# (ОПиУ, ДДС, баланс), а report_metrics_service приводит статьи к
# единому набору показателей (выручка, EBITDA, чистая прибыль, долг…)
# и раскладывает их по периодам. Сам PDF не хранится — только таблицы
# и уже посчитанные колонки. Фронтенд — js/reports.js: список бумаг,
# таблица показателей и кнопка «Добавить колонку».
# =============================================================================

@app.get("/api/reports")
async def get_reports():
    """История загруженных отчётов (без таблиц — только шапки)."""
    try:
        return {"reports": reports_service.list_documents()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/reports/companies")
async def get_report_companies():
    """Бумаги watchlist (без crypto) и число загруженных по ним отчётов."""
    try:
        return report_metrics_service.list_companies()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/reports/company")
async def get_report_company(ticker: str = Query(..., description="MOEX:SBER или SBER")):
    """Таблица показателей компании по периодам + список её документов."""
    try:
        # Пересбор/чтение колонок — синхронная работа с SQLite: в
        # threadpool, чтобы не останавливать event loop на время запроса.
        company = await run_in_threadpool(
            report_metrics_service.company_financials, ticker,
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if company is None:
        raise HTTPException(status_code=400, detail="Бумага не поддерживается")
    return company


@app.post("/api/reports/upload")
async def upload_report(
    file: UploadFile = File(...),
    ticker: str = Form(default="", description="Бумага: MOEX:SBER или SBER"),
):
    """Загрузка PDF/ZIP/7z: разбор таблиц в фоновом потоке и сохранение в БД.

    Разбор CPU-зависимый (PyMuPDF), поэтому выполняется в threadpool,
    чтобы не блокировать event loop и остальные запросы терминала.
    ticker связывает загрузку с бумагой — её периоды появятся в таблице
    раздела «Отчетность».
    """
    data = await file.read(reports_service.MAX_UPLOAD_BYTES + 1)
    if len(data) > reports_service.MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Файл слишком большой (максимум 30 МБ)")
    try:
        return await run_in_threadpool(
            reports_service.ingest_upload,
            file.filename or "report.pdf",
            data,
            ticker or None,
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Не удалось разобрать файл: {e}")


@app.get("/api/reports/{report_id}")
async def get_report(report_id: int):
    """Распознанные таблицы одного отчёта."""
    try:
        report = reports_service.get_document(report_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if not report:
        raise HTTPException(status_code=404, detail="Отчёт не найден")
    return report


@app.get("/api/reports/{report_id}/file")
async def download_report_file(report_id: int):
    """Скачивание исходного файла загрузки (PDF или ZIP).

    Файл сохраняется при загрузке; для записей, сделанных до появления
    этой возможности, отдаётся 404 с пояснением. filename с кириллицей
    уходит и в ASCII-фолбэке, и в filename* (RFC 5987).
    """
    try:
        report_file = await run_in_threadpool(
            reports_service.get_document_file, report_id,
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if not report_file:
        raise HTTPException(
            status_code=404,
            detail="Исходный файл не сохранён (загрузка сделана до появления "
                   "скачивания) или отчёт не найден",
        )
    from urllib.parse import quote as _urlquote  # локально: только для этой выдачи
    name = report_file["filename"] or f"report.{report_file.get('content_type')}"
    ascii_name = name.encode("ascii", "ignore").decode("ascii").strip() or "report"
    disposition = (
        f"attachment; filename=\"{ascii_name}\"; "
        f"filename*=UTF-8''{_urlquote(name)}"
    )
    return Response(
        content=report_file["data"],
        media_type=report_file["content_type"],
        headers={"Content-Disposition": disposition},
    )


@app.post("/api/reports/delete-batch")
async def delete_reports_batch(payload: schemas.ReportsDeleteBatch):
    """Пачка удалений загрузок: один запрос вместо цикла DELETE.

    Отсутствующие id не мешают удалять остальные: в ответе — сколько
    удалено и каких id не нашлось.
    """
    if not payload.ids:
        raise HTTPException(status_code=400, detail="Список ids пуст")
    try:
        return await run_in_threadpool(
            reports_service.delete_documents, payload.ids,
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/reports/rebuild-columns")
async def rebuild_report_columns(payload: schemas.ReportsRebuild):
    """Пересборка колонок периодов из сохранённых таблиц загрузок.

    Применяет актуальную логику разбора (шаблоны строк, формулы
    производных, чинилки OCR) к columns_json старых загрузок без
    повторной отправки файлов. Без тикера пересобирается всё.
    reparse — повторный разбор сохраненных файлов: в tables_json
    дотягиваются формы, которые парсер начал распознавать после
    загрузки (медленнее — с OCR страниц-сканов).
    """
    try:
        return await run_in_threadpool(
            reports_service.rebuild_columns, payload.ticker, payload.reparse,
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/api/reports/{report_id}")
async def delete_report(report_id: int):
    """Удаление загрузки из истории (вместе с распознанными таблицами)."""
    try:
        deleted = reports_service.delete_document(report_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if not deleted:
        raise HTTPException(status_code=404, detail="Отчёт не найден")
    return {"ok": True}


@app.get("/api/us-financials/{ticker}")
async def get_us_financials(ticker: str):
    """Отчётность USA-бумаги (ОПиУ/баланс/ДДС, год и квартал) из Yahoo Finance.

    Отличается от /api/reports/company источником: вместо загруженных PDF —
    fundamentals-timeseries Yahoo (us_financials_service, кэш внутри
    сервиса). Тикер принимает 'AAPL' или 'US:AAPL' — префикс срезается
    как в /api/news/us.
    """
    clean_ticker = ticker.replace("US:", "").upper().strip()
    data = await us_financials_service.fetch_us_financials(clean_ticker)
    if data.get("error"):
        raise HTTPException(status_code=502, detail=data["error"])
    return data


# =============================================================================
# СВЕЧИ (акции — MOEX ISS, данные с задержкой ~15 мин; крипто — Binance
# /api/v3/klines, реальное время; Yahoo Finance v8 chart: NYSE/NASDAQ — 'US:',
# индексы/форекс/фьючерсы — 'USIDX:').
# Раздел «Тест график»: KLineChart на фронте читает отсюда. Префикс биржи
# выбирает источник: MOEX:, BINANCE:, US: или USIDX: (без префикса считаем
# тикером Мосбиржи).
#
# Свечи накапливаются в БД (services/candle_store_service.py): каждый запрос
# сохраняет полученное и далее докачивает только свежие свечи от последней
# сохранённой, остальные ТФ тикера добираются фоновой задачей. При недоступности
# источника отдаётся накопленная история.
# =============================================================================

# Разрешённые интервалы для раздела «Тест график»:
# 60 (час), 24 (день), 7 (неделя), 31 (месяц). Минутные (1, 10) убраны.
CANDLE_INTERVALS = (60, 24, 7, 31)

# Незавершённые задачи фоновой докачки (symbol_full, interval): чтобы
# параллельные запросы не запускали дубли докачки одного и того же ТФ.
_backfill_inflight: set[tuple[str, int]] = set()
# Ссылки на задачи держим, чтобы asyncio не собрал их GC-ом до завершения.
_backfill_tasks: set[asyncio.Task] = set()


async def _fetch_candles_from_source(ticker: str, source: str, interval: int,
                                     from_date: str | None, till_date: str | None,
                                     prev_begin: str | None = None) -> dict:
    """Запрос свечей у источника (MOEX ISS, Binance или Yahoo) без накопления в БД.

    prev_begin — begin последней свечи из хранилища: Yahoo штампует
    формирующийся бар моментом котировки, и для стабилизации begin
    (_normalize_forming_bar в us_service) нужен штамп предыдущего бара,
    когда ответ пришёл без него (дозапрос одного дня).
    """
    if source == "binance":
        return await crypto_service.fetch_binance_candles(
            ticker, interval=interval, from_date=from_date, till_date=till_date,
        )
    # Yahoo обслуживает оба префикса одним API — префиксом различаем только
    # символ в ответе ('US:AAPL' / 'USIDX:^GSPC')
    if source in ("us", "usidx"):
        return await us_service.fetch_us_candles(
            ticker, interval=interval, from_date=from_date, till_date=till_date,
            prefix="US" if source == "us" else "USIDX",
            prev_begin=prev_begin,
        )
    return await moex_service.fetch_moex_candles(
        ticker, interval=interval, from_date=from_date, till_date=till_date
    )


def _symbol_source(symbol_full: str) -> tuple[str, str]:
    """Полный символ -> (источник, тикер без префикса).

    'BINANCE:BTCUSDT' -> ('binance', 'BTCUSDT'), 'US:AAPL' -> ('us', 'AAPL'),
    'USIDX:^GSPC' -> ('usidx', '^GSPC'),
    'MOEX:SBER' и без префикса -> ('moex', 'SBER').
    """
    upper = symbol_full.upper()
    if upper.startswith("BINANCE:"):
        return "binance", upper.replace("BINANCE:", "")
    if upper.startswith("US:"):
        return "us", upper.replace("US:", "")
    if upper.startswith("USIDX:"):
        return "usidx", upper.replace("USIDX:", "")
    return "moex", upper.replace("MOEX:", "")


async def _backfill_other_intervals(symbol_full: str, requested_interval: int) -> None:
    """Фоновая докачка остальных ТФ тикера (историчность на каждом таймфрейме).

    Для каждого из CANDLE_INTERVALS, кроме запрошенного: если ТФ уже копился —
    в API уходит from = дата последней сохранённой свечи (инкремент), иначе —
    полная история. Ошибка одного ТФ не мешает остальным.
    """
    source, ticker = _symbol_source(symbol_full)
    for tf in CANDLE_INTERVALS:
        if tf == requested_interval:
            continue
        key = (symbol_full, tf)
        if key in _backfill_inflight:
            continue
        _backfill_inflight.add(key)
        try:
            last = candle_store_service.get_last_begin(symbol_full, tf)
            from_date = last[:10] if last else None
            result = await _fetch_candles_from_source(ticker, source, tf, from_date, None,
                                                      prev_begin=last)
            candles = result.get("candles") or []
            if not result.get("error") and candles:
                saved = candle_store_service.save_candles(symbol_full, tf, candles)
                print(f"🕯 Фоновая докачка {symbol_full} ТФ {tf}: "
                      f"+{saved['affected']} свечей (всего {saved['candle_count']})")
        except Exception as e:  # noqa: BLE001 — докачка не должна ронять сервер
            print(f"⚠ Фоновая докачка {symbol_full} ТФ {tf} не удалась: {e}")
        finally:
            _backfill_inflight.discard(key)


def _schedule_backfill(symbol_full: str, requested_interval: int) -> None:
    """Запускает докачку остальных ТФ в фоне, не блокируя ответ пользователю."""
    task = asyncio.create_task(_backfill_other_intervals(symbol_full, requested_interval))
    _backfill_tasks.add(task)
    task.add_done_callback(_backfill_tasks.discard)


async def _instrument_name(ticker: str, source: str) -> str | None:
    """Имя инструмента для шапки «Тест график» («Сбербанк», «Bitcoin», «Apple Inc.»).

    Некритичная приправа к свечам: таймаут 6 с — при молчащем источнике
    имени просто не будет, свечи не задержатся. Повторные запросы дёшевы:
    у всех сервисов имена кэшируются в процессе.
    """
    try:
        if source == "binance":
            coro = crypto_service.fetch_coin_name(ticker)
        elif source == "us":
            coro = us_service.fetch_us_name(ticker)
        elif source == "usidx":
            # Название из каталога (без сети): shortName Yahoo для индексов
            # английский, каталог несёт русские названия для шапки графика
            coro = us_service.fetch_usidx_name(ticker)
        else:
            coro = moex_service.fetch_moex_name(ticker)
        return await asyncio.wait_for(coro, timeout=6)
    except Exception:  # noqa: BLE001 — имя не критично, важнее вовремя отдать свечи
        return None


@app.get("/api/candles/{symbol}")
async def get_candles(symbol: str,
                      interval: int = Query(default=24, ge=1),
                      from_date: str | None = Query(default=None, alias="from"),
                      till_date: str | None = Query(default=None, alias="till"),
                      slice_mode: bool = Query(default=False, alias="slice")):
    if interval not in CANDLE_INTERVALS:
        raise HTTPException(status_code=400,
                            detail="interval must be one of 60, 24, 7, 31")

    upper = symbol.upper()
    source, ticker = _symbol_source(upper)
    symbol_full = upper if upper.startswith(("MOEX:", "BINANCE:", "US:", "USIDX:")) else f"MOEX:{ticker}"

    # Оконный режим (?slice=1) для «Тест график»: вернуть ТОЛЬКО запрошенный
    # срез источника, без выгрузки всего хранилища. В хранилище срез при этом
    # пишется (историчность копится). Нужен, чтобы начальная загрузка графика
    # отдавала последний экран истории быстро, а более старые экраны фронт
    # дозагружал при скролле влево (loadMore KLineChart).
    if slice_mode:
        try:
            result = await _fetch_candles_from_source(
                ticker, source, interval, from_date, till_date,
                prev_begin=candle_store_service.get_last_begin(symbol_full, interval))
            if result.get("error"):
                return result
            fresh = result.get("candles") or []
            if fresh:
                candle_store_service.save_candles(symbol_full, interval, fresh)
            return {
                "symbol": symbol_full,
                "interval": interval,
                "name": await _instrument_name(ticker, source),
                # Код биржи TradingView (только US:/Yahoo; иначе None) —
                # фронт подставляет его в виджет (US:NVDA -> NASDAQ:NVDA)
                "exchange": result.get("exchange"),
                # Полный код TV для USIDX ('^GSPC' -> 'SP:SPX', из каталога);
                # для US-акций всегда None (там биржа в exchange)
                "tvSymbol": result.get("tvSymbol"),
                # Какой источник реально отдал свечи ('apim'|'iss'|'binance'|'yahoo')
                # — фронт показывает его в статусе и подбирает период поллинга
                "source": result.get("source"),
                "candles": fresh,
            }
        except Exception as e:  # noqa: BLE001 — как и основной путь, не роняем сервер
            raise HTTPException(status_code=500, detail=str(e))

    try:
        last = candle_store_service.get_last_begin(symbol_full, interval)
        # Явный from пользователя приоритетнее; иначе инкремент от последней
        # сохранённой свечи (inclusive — последняя перекачается и обновится,
        # т.к. она ещё формируется). Нет истории — полная выгрузка, как раньше.
        fetch_from = from_date or (last[:10] if last else None)

        result = await _fetch_candles_from_source(ticker, source, interval,
                                                  fetch_from, till_date,
                                                  prev_begin=last)
        fresh = result.get("candles") or []

        if not result.get("error") and fresh:
            candle_store_service.save_candles(symbol_full, interval, fresh)
            candles = candle_store_service.load_candles(symbol_full, interval)
            _schedule_backfill(symbol_full, interval)
            return {
                "symbol": symbol_full,
                "interval": interval,
                "name": await _instrument_name(ticker, source),
                "exchange": result.get("exchange"),
                "tvSymbol": result.get("tvSymbol"),
                # Источник свежей подкачки ('apim'|'iss'|'binance'|'yahoo'); свечи в
                # ответе — из хранилища, но их «свежесть» определяется им же
                "source": result.get("source"),
                "candles": candles,
                "stored": candle_store_service.stored_candle_counts(symbol_full),
                "incremental": bool(last),
            }

        # API недоступен (лимит/таймаут/ошибка сети), но история накоплена —
        # отдаём её, чтобы график продолжал строиться.
        stored_candles = candle_store_service.load_candles(symbol_full, interval)
        if stored_candles:
            return {
                "symbol": symbol_full,
                "interval": interval,
                "name": await _instrument_name(ticker, source),
                "candles": stored_candles,
                "stored": candle_store_service.stored_candle_counts(symbol_full),
                "note": f"Источник недоступен ({result.get('error')}); "
                        f"отдаём накопленную историю",
            }
        return result  # ошибки нет, но свечей нет / ошибка и копить нечего
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# ОБЛИГАЦИИ — сводная таблица рынка и купонные графики (бесплатный ISS)
#
# Раздел собирается со снапшотов досок T+ облигаций (ОФЗ, корпоративные,
# субфедеральные, валютные выпуски — см. bonds_service.BOARDS): по каждой
# бумаге сразу цена (% номинала), доходность, купон, НКД, погашение и
# дюрация. Карточка облигации догружает купонный график (bondization):
# купоны со ставками, амортизация номинала и оферты. Токен Algopack,
# если задан, снимает 15-минутный лаг анонимного ISS. Фронтенд —
# js/bonds.js: фильтр по типу, поиск, сортировка и карточка с графиком.
# =============================================================================

@app.get("/api/bonds")
async def get_bonds(
    force: bool = Query(default=False,
                        description="Игнорировать 5-минутный кэш (кнопка «Обновить»)"),
):
    """Все облигации основных досок T+: цены, доходности, купоны, погашение."""
    try:
        return await bonds_service.fetch_bonds(force=force)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/bonds/{secid}")
async def get_bond_detail(
    secid: str,
    force: bool = Query(default=False,
                        description="Игнорировать часовой кэш карточки"),
):
    """Купонный график облигации: купоны со ставками, амортизация, оферты."""
    try:
        return await bonds_service.fetch_bond_detail(secid, force=force)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# ПОРТФЕЛЬ
# =============================================================================

@app.get("/api/portfolios")
async def get_portfolios():
    """Все именованные портфели с числом позиций, в порядке селектора.

    position_count — счётчик в дропдауне: состав позиций (полный
    /api/portfolio с живыми ценами) фронтенд подтягивает только для
    активного портфеля.
    """
    return {"portfolios": portfolio_service.get_all_portfolios()}


@app.post("/api/portfolios")
async def create_portfolio(payload: schemas.PortfolioCreate):
    """Создаёт портфель (upsert названия существующего, как /api/watchlist/create).

    id генерирует фронтенд (pf_<timestamp>); не передан — генерирует бэкенд.
    400 — пустое название.
    """
    try:
        return portfolio_service.create_portfolio(payload.id, payload.name)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/portfolios/rename")
async def rename_portfolio(payload: schemas.PortfolioRename):
    """Переименовывает портфель. 404 — нет такого; 400 — пустое название."""
    try:
        return portfolio_service.rename_portfolio(payload.portfolio_id, payload.name)
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/portfolios/reorder")
async def reorder_portfolios(payload: schemas.PortfolioReorder):
    """Сохраняет порядок портфелей в селекторе (portfolios.position)."""
    return portfolio_service.set_portfolios_order(payload.order)


@app.delete("/api/portfolios/{portfolio_id}")
async def delete_portfolio(portfolio_id: str):
    """Удаляет портфель вместе с позициями и журналом сделок.

    400 — попытка удалить последний портфель (селектор всегда непустой).
    """
    try:
        return portfolio_service.delete_portfolio(portfolio_id)
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.get("/api/portfolio")
async def get_portfolio(portfolio_id: str = Query(default=portfolio_service.DEFAULT_PORTFOLIO_ID)):
    """Позиции с живыми ценами + сводка портфеля, включая «реальный итог»:

    total_value/invested/pnl — открытые позиции как прежде; realized_pnl —
    прибыль закрытых сделок (реплей журнала), total_income — полученные
    дивиденды/купоны (portfolio_income), total_pnl_real/total_value_real —
    полный результат и стоимость с учётом истории.
    """
    return await portfolio_service.get_portfolio_with_pnl(portfolio_id)


@app.post("/api/portfolio")
async def add_position_endpoint(position: schemas.PositionCreate):
    sector = getattr(position, 'sector', 'Не указан')
    return await portfolio_service.add_position(
        position.symbol,
        position.quantity,
        position.avg_price,
        sector,
        portfolio_id=position.portfolio_id
    )


@app.put("/api/portfolio/{symbol}")
async def update_position_endpoint(symbol: str, payload: schemas.PositionUpdate):
    """Правит позицию напрямую (ручная сверка с брокером).

    Количество/средняя цена/сектор — каждое поле опционально (None = не
    менять). Правка количества/средней документируется в журнале сделок
    корректирующими сделками (их нетто = отредактированная позиция),
    иначе «Пересчитать по журналу» откатывал бы правку к прежним сделкам;
    правка только сектора журнал не трогает.
    404 — позиции нет; 400 — некорректные поля.
    """
    try:
        return portfolio_service.update_position(
            symbol, payload.quantity, payload.avg_price, payload.sector,
            portfolio_id=payload.portfolio_id)
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.get("/api/portfolio/transactions")
async def get_transactions_endpoint(
        symbol: str | None = Query(default=None),
        portfolio_id: str | None = Query(default=None)):
    """Журнал сделок портфеля (portfolio_transactions), новые сверху.

    Фильтр ?symbol=MOEX:SBER отдаёт сделки одного тикера — историю в
    модалке «История сделок» раздела Портфель. ?portfolio_id= ограничивает
    журнал одним портфелем; без параметра — все портфели (метки сделок
    на графике watchlist собираются по всему журналу). Фронтенд для меток
    фильтрует по базовому тикеру сам: позиция может храниться без
    префикса ('SBER').
    """
    return {"transactions": portfolio_service.list_transactions(
        symbol=symbol, portfolio_id=portfolio_id)}


@app.post("/api/portfolio/transactions")
async def add_transaction_endpoint(payload: schemas.TransactionCreate):
    """Записывает сделку (покупку/продажу) и обновляет позицию.

    Покупка доливает в позицию по средневзвешенной цене (позиция
    создаётся при её отсутствии), продажа уменьшает количество — ноль
    удаляет позицию. note — необязательный комментарий к сделке.
    400 — некорректные поля или продажа без позиции.
    """
    try:
        return portfolio_service.add_transaction(
            payload.symbol, payload.side, payload.quantity,
            payload.price, payload.traded_at,
            portfolio_id=payload.portfolio_id, note=payload.note
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.delete("/api/portfolio/transactions/{txn_id}")
async def delete_transaction_endpoint(txn_id: int):
    """Удаляет запись из журнала сделок. Позиция не пересчитывается:

    журнал — история для модалки и меток на графике, удаление записи
    убирает метку с графика, количества/среднюю цену не трогает.
    """
    try:
        return portfolio_service.delete_transaction(txn_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="Сделка не найдена")


@app.put("/api/portfolio/transactions/{txn_id}")
async def update_transaction_endpoint(txn_id: int,
                                      payload: schemas.TransactionUpdate):
    """Правит запись журнала сделок (side/quantity/price/traded_at/note,
    каждое поле опционально) и пересчитывает позицию тикера.

    Позиция базового тикера после правки = реплей всех его сделок
    («Пересчитать по журналу», только один тикер): правка покупки меняет
    среднюю позиции, продажа в ноль удаляет её. Символ не правится;
    note пустой строкой очищает комментарий.
    404 — записи нет; 400 — некорректные поля.
    """
    try:
        return portfolio_service.update_transaction(
            txn_id, payload.side, payload.quantity,
            payload.price, payload.traded_at, note=payload.note)
    except LookupError:
        raise HTTPException(status_code=404, detail="Сделка не найдена")
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.get("/api/portfolio/income")
async def get_income_endpoint(
        symbol: str | None = Query(default=None),
        portfolio_id: str | None = Query(default=None)):
    """Журнал выплат (дивиденды/купоны, portfolio_income), новые сверху.

    ?symbol= — выплаты одного тикера (модалка «История сделок», вкладка
    «Выплаты»); ?portfolio_id= ограничивает одним портфелем (лента
    «История операций»); без параметров — все портфели, как у сделок.
    """
    return {"income": portfolio_service.list_income(
        symbol=symbol, portfolio_id=portfolio_id)}


@app.post("/api/portfolio/income")
async def add_income_endpoint(payload: schemas.IncomeCreate):
    """Записывает выплату (дивиденд/купон) в журнал выплат.

    amount — вся сумма за количество бумаг на дату. Позиции не касается,
    идёт в историю, ленту операций и «реальный итог» портфеля
    (GET /api/portfolio: total_income, total_pnl_real, total_value_real).
    400 — некорректный kind или сумма <= 0.
    """
    try:
        return portfolio_service.add_income(
            payload.symbol, payload.kind, payload.amount,
            payload.paid_at, payload.note,
            portfolio_id=payload.portfolio_id
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.delete("/api/portfolio/income/{income_id}")
async def delete_income_endpoint(income_id: int):
    """Удаляет запись журнала выплат (позиции не пересчитываются)."""
    try:
        return portfolio_service.delete_income(income_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="Выплата не найдена")


@app.post("/api/portfolio/recalculate")
async def recalculate_positions_endpoint(
        portfolio_id: str = Query(default=portfolio_service.DEFAULT_PORTFOLIO_ID)):
    """Пересобирает позиции из журнала сделок (кнопка «Пересчитать по журналу»).

    Количество = нетто сделок тикера (покупки минус продажи), средняя =
    средневзвешенная покупок; ноль в журнале удаляет позицию, положительное
    нетто без позиции создаёт её. Позиции без сделок в журнале (заведённые
    до его появления) не изменяются. Пересчёт — внутри одного портфеля.
    """
    return portfolio_service.recalculate_positions_from_journal(portfolio_id)


@app.post("/api/portfolio/fill-sectors")
async def fill_portfolio_sectors_endpoint():
    """Заполняет секторы «Не указан» из справочника отчётности.

    Кнопка «Заполнить секторы» в шапке круговой диаграммы (режим «По
    секторам»): report_metrics_service знает подтип бизнеса тикера
    (банк, биржа, нефтегаз, ИТ, сырьё…) — он отображается на название
    сектора из списка портфеля. Позиции с явно заданным сектором и тикеры
    вне справочника не трогаются: {"updated": [...], "missed": [...]}.
    """
    return portfolio_service.fill_sectors_from_reference()


@app.get("/api/portfolio-symbols")
async def get_portfolio_symbols():
    """Символы позиций без котировок: {"symbols": [...]}.

    Лёгкий запрос для бейджа «в портфеле» в модалке алерта: полный
    /api/portfolio тянет живые цены через внешние API и для значка
    не нужен.
    """
    return {"symbols": portfolio_service.list_position_symbols()}


@app.get("/api/portfolio/avg-prices")
async def get_portfolio_avg_prices():
    """Средние цены позиций без котировок: {"positions": [...]}.

    Лёгкий запрос для линии средней цены на графике watchlist: полный
    /api/portfolio тянет живые цены через внешние API и для линии
    не нужен. Средняя — средневзвешенная по всем портфелям, где есть
    тикер («тикер есть в портфеле» — факт глобальный, как у
    /api/portfolio-symbols и меток сделок на графике).
    """
    return {"positions": portfolio_service.list_position_avg_prices()}


@app.delete("/api/portfolio/{symbol}")
async def remove_position_endpoint(
        symbol: str,
        portfolio_id: str = Query(default=portfolio_service.DEFAULT_PORTFOLIO_ID)):
    return await portfolio_service.remove_position(symbol, portfolio_id=portfolio_id)


# =============================================================================
# WATCHLIST - ХРАНЕНИЕ В БД
# =============================================================================

@app.get("/api/watchlist/{list_id}")
async def get_watchlist(list_id: str):
    """Возвращает список тикеров из БД в порядке позиции + название списка из БД.

    Если в watchlist_items есть элементы, а строки в watchlists нет (список
    появился до того, как названия стали храниться в БД, или не сохранилось
    название) — запись создаётся автоматически, чтобы таблицы были согласованы.
    """
    items = watchlist_service.get_list_symbols(list_id)
    name = watchlist_service.get_name(list_id)
    if name is None and items:
        watchlist_service.ensure_list(list_id)
        name = watchlist_service.get_name(list_id)
    return {
        "list_id": list_id,
        "name": name,
        # выбранный тикер списка — колонка БД watchlists.active_symbol
        # (раньше жил только в localStorage 'multi_watchlists_state')
        "active_symbol": watchlist_service.get_active_symbol(list_id),
        "symbols": [i["symbol"] for i in items],
        # расширенные данные: флажок/свёрнутость/заметка/разметка каждого элемента —
        # источник истины для избранного, свёрнутых разделов, заметок и разметки
        # графика (БД, а не localStorage)
        "items": [
            {
                "symbol": i["symbol"],
                "flag_color": i["flag_color"],
                "collapsed": i["collapsed"],
                "note": i.get("note"),
                "markup": i.get("markup"),
            }
            for i in items
        ],
    }


@app.get("/api/watchlists")
async def get_watchlists():
    """Возвращает все списки (id -> name) с названиями из БД + счётчики тикеров.

    ticker_counts нужен фронтенду для счётчика в селекторе списков: полный
    состав (symbols) подтягивается только для активного списка, поэтому для
    остальных списков счётчик тикеров приходит отдельно (SECTION-заголовки
    не считаются). Списки идут в порядке селектора (watchlists.position —
    порядок после drag&drop пунктов дропдауна).
    """
    return {
        "lists": watchlist_service.get_all_names(),
        "ticker_counts": watchlist_service.get_ticker_counts(),
    }


@app.post("/api/watchlists/reorder")
async def reorder_watchlists(payload: schemas.WatchlistReorder):
    """Сохраняет порядок списков после drag&drop в дропдауне селектора.

    Порядок хранится в БД (watchlists.position) — переживает смену
    браузера/устройства, как названия и составы списков.
    """
    return watchlist_service.set_lists_order(payload.order)


@app.get("/api/watchlists/symbols")
async def get_watchlists_symbols():
    """Состав ВСЕХ списков одним запросом: {"symbols_by_list": {id: [symbol]}}.

    Для тепловой карты «Главная»: собирает тикеры всех watchlist-списков без
    N вызовов /api/watchlist/{id}. SECTION-заголовки исключаются — карте нужны
    только тикеры; порядок внутри списка соответствует порядку в БД.
    """
    return {"symbols_by_list": watchlist_service.get_all_symbols_by_list()}


@app.get("/api/watchlist-flags")
async def get_watchlist_flags():
    """Все цветные флажки (избранное) из БД: {"list_id|SYMBOL": color}.

    Фронтенд вызывает при загрузке раздела WATCHLIST, чтобы восстановить
    избранное на любом браузере/устройстве.
    """
    return {"flags": watchlist_service.get_all_flags()}


@app.get("/api/watchlist-notes")
async def get_watchlist_notes():
    """Все непустые заметки к тикерам из БД: {"list_id|SYMBOL": note}.

    Аналог /api/watchlist-flags: фронтенд вызывает при загрузке раздела
    WATCHLIST, чтобы показать иконки 📝 со tooltip даже для списков, которые
    ещё не открывались в этой сессии.
    """
    return {"notes": watchlist_service.get_all_notes()}


@app.get("/api/watchlist-markups")
async def get_watchlist_markups():
    """Все непустые разметки графиков из БД: {"list_id|SYMBOL": json-массив}.

    Аналог /api/watchlist-notes: фронтенд вызывает при загрузке раздела
    WATCHLIST, чтобы разметка графика (watchlist_chart.js) восстановилась
    в новом браузере без localStorage.
    """
    return {"markups": watchlist_service.get_all_markups()}


@app.post("/api/watchlist/create")
async def create_watchlist(payload: schemas.WatchlistRename):
    """Создаёт список в таблице watchlists с указанным названием.

    Вызывается фронтендом сразу при создании нового списка, чтобы запись
    появилась в БД немедленно (а не только после добавления первого тикера).
    Если список уже существует — обновляет его название (upsert).
    """
    try:
        return watchlist_service.set_name(payload.list_id, payload.name)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/watchlist/repair")
async def repair_watchlists(payload: schemas.WatchlistRepair):
    """Чинит строки-заглушки в watchlists («Новый список», list_<timestamp>).

    Фронтенд вызывает при загрузке раздела WATCHLIST: если локально у
    списка настоящее имя, а в БД заглушка — перезаписываем. Настоящие
    названия в БД не трогаем. Возвращает актуальные {id: name} после починки.
    """
    return {"lists": watchlist_service.repair_names(payload.names)}


@app.post("/api/watchlist/rename")
async def rename_watchlist(payload: schemas.WatchlistRename):
    """Переименовывает список: название сохраняется в БД (watchlists.name)."""
    try:
        return watchlist_service.set_name(payload.list_id, payload.name)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/watchlist/active")
async def set_watchlist_active(payload: schemas.WatchlistActive):
    """Запоминает выбранный тикер списка в БД (watchlists.active_symbol).

    Раньше activeSymbol был частью appState в localStorage
    ('multi_watchlists_state') — втором источнике истины. Теперь выбор
    живёт на сервере и возвращается GET /api/watchlist/{list_id}.
    """
    return watchlist_service.set_active_symbol(payload.list_id, payload.symbol)


@app.delete("/api/watchlist/{list_id}")
async def delete_watchlist(list_id: str):
    """Удаляет список и его элементы из БД."""
    return watchlist_service.delete_list(list_id)


@app.post("/api/watchlist/add")
async def add_watchlist_ticker(payload: schemas.WatchlistAdd):
    """Добавляет тикер в watchlist (сохраняется в БД).

    list_name (если передан) используется, чтобы при автосоздании строки в
    watchlists сразу записывалось настоящее название списка с UI.
    """
    try:
        return watchlist_service.add_symbol(payload.list_id, payload.symbol, payload.list_name)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/watchlist/remove")
async def remove_watchlist_ticker(payload: schemas.WatchlistRemove):
    """Удаляет тикер из watchlist (удаляется из БД)."""
    result = watchlist_service.remove_symbol(payload.list_id, payload.symbol)
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Тикер не найден в списке")
    return result


@app.post("/api/watchlist/move")
async def move_watchlist_ticker(payload: schemas.WatchlistMove):
    """Перемещает один элемент списка (drag&drop) без перезаписи всего состава.

    Сервер читает актуальный порядок из БД и вставляет перемещаемый символ на
    target_index — поэтому одновременные правки с двух устройств не затирают
    друг друга, а payload остаётся маленьким на списках любого размера.
    Возвращает новый порядок (symbols), чтобы фронтенд мог сверить UI с БД.
    """
    try:
        result = watchlist_service.move_symbol(
            payload.list_id, payload.symbol, payload.target_index
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Тикер не найден в списке")
    return result


@app.post("/api/watchlist/move-block")
async def move_watchlist_block(payload: schemas.WatchlistMoveBlock):
    """Перемещает раздел вместе с его тикерами (drag&drop заголовка раздела).

    В плоском списке раздел — это заголовок и все строки до следующего
    заголовка. Блок переставляется одним куском, иначе тикеры остались бы на
    старом месте и привязались к предыдущему разделу.
    """
    try:
        result = watchlist_service.move_block(
            payload.list_id, payload.symbols, payload.target_index
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Элементы блока не найдены в списке")
    return result


@app.post("/api/watchlist/order")
async def set_watchlist_order(payload: schemas.WatchlistOrder):
    """Сохраняет новый порядок/состав списка (разделы, импорт, миграция).

    Для обычного drag&drop предпочтителен /api/watchlist/move — он передаёт
    только перемещённый элемент и не затирает параллельные изменения других
    устройств. /order остаётся для операций, где состав действительно меняется
    целиком (добавление/удаление раздела, переименование, импорт бэкапа).

    Флажки и свёрнутость существующих элементов сохраняются в БД автоматически;
    через items можно передать flag_color/collapsed для новых элементов.
    """
    items = [i.model_dump() for i in payload.items] if payload.items else None
    return watchlist_service.set_order(payload.list_id, payload.symbols, payload.list_name, items)


@app.post("/api/watchlist/flag")
async def set_watchlist_flag(payload: schemas.WatchlistFlag):
    """Ставит/снимает цветной флажок (избранное) у элемента списка.

    Флаг хранится в колонке watchlist_items.flag_color — избранное больше не
    зависит от localStorage и переживает смену браузера/устройства.
    """
    try:
        result = watchlist_service.set_flag(payload.list_id, payload.symbol, payload.color)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Тикер не найден в списке")
    return result


@app.post("/api/watchlist/collapse")
async def set_watchlist_collapse(payload: schemas.WatchlistCollapse):
    """Запоминает состояние свёрнутого раздела (SECTION:...) в БД."""
    try:
        result = watchlist_service.set_collapsed(payload.list_id, payload.symbol, payload.collapsed)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Раздел не найден в списке")
    return result


@app.post("/api/watchlist/note")
async def set_watchlist_note(payload: schemas.WatchlistNote):
    """Ставит/обновляет/снимает текстовую заметку к тикеру элемента списка.

    Заметка хранится в колонке watchlist_items.note — тезисы «почему слежу»
    больше не зависят от localStorage и переживают смену браузера/устройства.
    Пустая строка/null снимает заметку; форматирование хранится как безопасный
    HTML (санитайзер в watchlist_service), длина не ограничивается.
    """
    result = watchlist_service.set_note(payload.list_id, payload.symbol, payload.note)
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Тикер не найден в списке")
    return result


@app.post("/api/watchlist/markup")
async def set_watchlist_markup(payload: schemas.WatchlistMarkup):
    """Сохраняет разметку графика тикера (см. frontend/js/watchlist_chart.js).

    Разметка — JSON-массив сериализованных фигур (уровни/отметки/текст),
    рисуемых поверх графика; сериализует её watchlist_chart.js
    (overlaySpec). Хранится в колонке watchlist_items.markup — переживает
    смену браузера/устройства. Пустой массив/null очищает разметку;
    невалидный JSON -> 400.
    """
    try:
        result = watchlist_service.set_markup(payload.list_id, payload.symbol, payload.markup)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if result.get("status") == "not_found":
        raise HTTPException(status_code=404, detail="Тикер не найден в списке")
    return result


# =============================================================================
# ЦЕНОВЫЕ АЛЕРТЫ (таблица price_alerts; проверка условий — на бэкенде)
# =============================================================================

@app.get("/api/alerts")
async def get_alerts(symbol: str | None = Query(default=None),
                     status: str | None = Query(default=None)):
    """Список алертов из БД. Фильтры: ?symbol=MOEX:SBER&status=active."""
    try:
        return {"alerts": alert_service.list_alerts(symbol=symbol, status=status)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/alerts")
async def create_alert_endpoint(payload: schemas.AlertCreate):
    """Создаёт алерт и сохраняет его в таблицу price_alerts."""
    try:
        return alert_service.create_alert(
            payload.symbol, payload.condition, payload.target, payload.price_at_creation
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/alerts/{alert_id}/cancel")
async def cancel_alert_endpoint(alert_id: int):
    """Отменяет активный алерт (запись остаётся в истории со статусом 'cancelled')."""
    try:
        return alert_service.cancel_alert(alert_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="Алерт не найден")


@app.put("/api/alerts/{alert_id}")
async def update_alert_endpoint(alert_id: int, payload: schemas.AlertUpdate):
    """Изменяет условие/цель активного алерта (без создания новой записи).

    Коды ответа: 404 — алерта нет; 409 — он уже исполнен/отменён (история
    неизменна); 400 — некорректные значения или дубликат активного алерта.
    """
    try:
        return alert_service.update_alert(
            alert_id, condition=payload.condition, target=payload.target,
            price_at_creation=payload.price_at_creation
        )
    except LookupError:
        raise HTTPException(status_code=404, detail="Алерт не найден")
    except RuntimeError as re_:
        raise HTTPException(status_code=409, detail=str(re_))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.delete("/api/alerts/{alert_id}")
async def delete_alert_endpoint(alert_id: int):
    """Полностью удаляет запись алерта из БД."""
    try:
        return alert_service.delete_alert(alert_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="Алерт не найден")


@app.post("/api/alerts/check")
async def check_alerts_endpoint():
    """Принудительная проверка всех активных алертов против текущих цен.

    Вызывается фронтендом после каждой загрузки цен, чтобы мгновенно получить
    свежие статусы (звук/уведомление в браузере) не дожидаясь фонового цикла.
    Возвращает список сработавших за эту итерацию алертов.
    """
    try:
        return {"triggered": await alert_service.check_all_active()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/alerts/migrate")
async def migrate_alerts_endpoint(payload: schemas.AlertMigrate):
    """Переносит старые алерты из localStorage ('price_alerts') в БД.

    Фронтенд вызывает один раз при первой загрузке, если в localStorage
    остались записи клиентской версии; после успешного переноса ключ очищается.
    """
    try:
        return alert_service.migrate_from_client(payload.alerts)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# PUSH-УВЕДОМЛЕНИЯ О СРАБОТАВШИХ АЛЕРТАХ (Telegram-бот)
# =============================================================================

@app.get("/api/notifications/status")
async def notifications_status():
    """Настроен ли Telegram-бот и сколько уведомлений уже доставлено.

    Ответ не содержит токен — только факт настройки и хвост chat_id, чтобы
    можно было проверить конфигурацию без утечки секретов во фронтенд.
    """
    token, chat_id = notification_service.get_credentials()
    with_get_updates_hint = bool(token)
    sent_count = notification_service.sent_notifications_count()
    return {
        "configured": notification_service.is_configured(),
        "has_token": bool(token),
        "chat_id_masked": (chat_id[:4] + "…") if chat_id else None,
        "sent_notifications": sent_count,
        "get_updates_url": (f"https://api.telegram.org/bot<TOKEN>/getUpdates"
                            if with_get_updates_hint else None),
        "how_to": ("Задайте TELEGRAM_BOT_TOKEN (от @BotFather) и TELEGRAM_CHAT_ID "
                   "в файле .env или переменных окружения сервера"),
    }


@app.post("/api/notifications/test")
async def notifications_test(payload: schemas.NotificationTest | None = None):
    """Тестовая отправка сообщения в Telegram (для проверки настроек бота)."""
    if payload and payload.text:
        result = await notification_service.send_telegram_message(payload.text)
    else:
        result = await notification_service.send_test_message()
    return result


# =============================================================================
# НОВОСТИ (Telegram @newssmartlab)
# =============================================================================

@app.get("/api/news/telegram/{ticker}")
async def get_telegram_news(ticker: str, force_refresh: bool = Query(default=False)):
    """Новости из @newssmartlab по тикеру

    revalidating=True — отдана устаревшая лента и парсинг уже идёт в фоне:
    фронт дожидается его через GET /api/news/refresh/wait и перезапрашивает
    ленту (force_refresh=false), не дожидаясь перезагрузки страницы.
    """
    clean_ticker = ticker.replace("MOEX:", "").upper()

    news, revalidating = await telegram_news_service.fetch_smartlab_telegram_news(
        clean_ticker,
        force_refresh=force_refresh
    )
    return {"symbol": f"MOEX:{clean_ticker}", "news": news, "revalidating": revalidating}


@app.get("/api/news/us/{ticker}")
async def get_us_ticker_news(ticker: str, force_refresh: bool = Query(default=False)):
    """Новости NYSE/NASDAQ из Yahoo Finance по тикеру (v1/finance/search).

    Кэш и накопление истории — в news_cache под ключом 'US:<TICKER>' (то же
    TTL/лимит/SWR-механика, что у Telegram-ленты). revalidating=True — отдана
    устаревшая лента и фетч уже идёт в фоне: фронт дожидается его через
    GET /api/news/refresh/wait и перезапрашивает ленту.
    """
    clean_ticker = ticker.replace("US:", "").upper().strip()
    news, revalidating = await us_news_service.fetch_us_ticker_news(
        clean_ticker,
        force_refresh=force_refresh
    )
    return {"symbol": f"US:{clean_ticker}", "news": news, "revalidating": revalidating}


@app.get("/api/news/crypto/{ticker}")
async def get_crypto_ticker_news(ticker: str, force_refresh: bool = Query(default=False)):
    """Новости криптопары (BINANCE:BTCUSDT) из Yahoo Finance (v1/finance/search).

    Yahoo ищет новости по ИМЕНИ монеты ('BTCUSDT' -> 'Bitcoin' через
    crypto_service.fetch_coin_name; по символу 'BTC-USD' его блок news
    пуст), в ленту идут только записи с 'BTC-USD' среди relatedTickers.
    Кэш и накопление истории — в news_cache под ключом 'BINANCE:PAIR' (то
    же TTL/лимит/SWR-механика, что у Telegram- и Yahoo-лент; перевод
    заголовков en -> ru — общий с us_news_service). revalidating=True —
    отдана устаревшая лента и фетч уже идёт в фоне: фронт дожидается его
    через GET /api/news/refresh/wait и перезапрашивает ленту. Тикер
    принимает 'BTCUSDT' или 'BINANCE:BTCUSDT' — префикс срезается.
    """
    clean_ticker = ticker.replace("BINANCE:", "").upper().strip()
    news, revalidating = await crypto_news_service.fetch_crypto_ticker_news(
        clean_ticker,
        force_refresh=force_refresh
    )
    return {"symbol": f"BINANCE:{clean_ticker}", "news": news, "revalidating": revalidating}


@app.get("/api/news/refresh/wait")
async def wait_news_refresh(ticker: str | None = Query(default=None)):
    """Long-poll: ждёт завершения фонового переобновления кэша новостей.

    ticker — лента, которую переобновляет фон: 'US:AAPL' — Yahoo-кэш
    (us_news_service), 'BINANCE:BTCUSDT' — крипто-кэш (crypto_news_service),
    пустой/прочее — Telegram-кэш (''). Возвращает
    {"refreshed": bool}: True — фетч завершился (фронт перезапрашивает
    ленту), False — обновление не запускалось или не уложилось в таймаут.
    """
    requested = (ticker or "").replace("MOEX:", "").upper()
    if requested.startswith("US:"):
        # US-ключи ведёт свой сервис: события переобновления живут в нём
        refreshed = await us_news_service.wait_for_background_refresh(requested)
    elif requested.startswith("BINANCE:"):
        # Крипто-ключи ('BINANCE:PAIR') — свой сервис, ключи не пересекаются
        refreshed = await crypto_news_service.wait_for_background_refresh(requested)
    else:
        refreshed = await telegram_news_service.wait_for_background_refresh(
            requested, timeout=90.0
        )
    return {"refreshed": refreshed}


# === ИЗБРАННЫЕ НОВОСТИ (вкладка «Новости» раздела WATCHLIST) ===
# Флажок 🚩 ставится слева от конкретной новости; идентификатор новости —
# постоянная ссылка на пост в Telegram. Хранится в БД (news_favorites),
# поэтому избранное не теряется при смене браузера/устройства.

@app.get("/api/news/favorites")
async def get_news_favorites(ticker: str | None = Query(default=None)):
    """Избранные новости: {link: {"ticker": ..., "title": ...}}.

    С параметром ticker — только флажки выбранного тикера (лента новостей
    и вкладка «Избранные» работают индивидуально по каждому тикеру);
    без него — все избранные новости (для видимости вкладки «Избранные»).
    """
    return {"favorites": news_favorites_service.get_all(ticker)}


# === ФОНОВОЕ ОБНОВЛЕНИЕ НОВОСТНОГО КЭША (для избранных новостей) ===
# Вкладка «🚩 Избранные новости» раздела Watchlist тянет заголовки/время
# постов напрямую из таблицы news_cache (см. news_favorites_service), НЕ
# дожидаясь, пока пользователь откроет вкладку «Новости». Чтобы базе было
# что отдать даже когда ленту никто не запрашивал, вотчер в фоне парсит
# последние посты @newssmartlab в общий кэш (ticker=''). Обычные запросы
# вкладки «Новости» при этом идут как раньше — через свой ticker-кэш.
NEWS_STREAM_TICKER = ""            # строка кэша с общим потоком новостей
NEWS_STREAM_REFRESH_SECONDS = 300  # 5 минут — тот же TTL, что у ticker-кэша


async def _news_stream_watcher(stop_event: asyncio.Event) -> None:
    """Периодически обновляет общий новостной поток в БД, пока работает сервер."""
    while not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(),
                                   timeout=NEWS_STREAM_REFRESH_SECONDS)
            return  # сервер останавливается — выходим без лишнего парсинга
        except asyncio.TimeoutError:
            pass
        try:
            posts, _ = await telegram_news_service.fetch_smartlab_telegram_news(
                NEWS_STREAM_TICKER
            )
            if posts:
                print(f"🛰 Фоновое обновление потока новостей: {len(posts)} постов в БД")
        except Exception as e:  # сеть/парсер могли упасть — следующий цикл повторит
            print(f"⚠ Фоновое обновление потока новостей не удалось: {e}")


@app.get("/api/news/favorites/list")
async def get_news_favorites_list(ticker: str | None = Query(default=None)):
    """Избранные новости списком для вкладки «Избранные Новости».

    ticker — выбранный тикер: возвращаются только его избранные новости.
    Данные берутся НАПРЯМУЮ из БД (news_favorites + news_cache): вкладке не
    нужно дожидаться загрузки ленты во вкладке «Новости» — заголовки и время
    постов подтягиваются из кэша, а сам кэш дополнительно наполняется фоном
    (_news_stream_watcher). Записи отсортированы (свежие сверху).
    """
    return {"news": news_favorites_service.list_favorites(ticker)}


@app.post("/api/news/favorite")
async def toggle_news_favorite(payload: schemas.NewsFavoriteToggle):
    """Ставит/снимает красный флажок «избранное» у новости."""
    link = (payload.link or "").strip()
    if not link:
        raise HTTPException(status_code=400, detail="Пустая ссылка на новость")
    if payload.favorite:
        return news_favorites_service.set_favorite(link, payload.ticker, payload.title)
    result = news_favorites_service.remove_favorite(link)
    if result.get("status") == "not_found":
        # снятие уже снятого флажка — не ошибка, идемпотентный no-op
        return {"status": "ok", "link": link, "favorite": False}
    return result


if __name__ == "__main__":
    import uvicorn

    # ВАЖНО: приложение передаётся import-строкой, иначе uvicorn не может
    # включить reload/workers ("You must pass the application as an import string")
    uvicorn.run("backend.main:app", host="127.0.0.1", port=8000)
