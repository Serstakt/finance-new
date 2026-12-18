from sqlalchemy import (Boolean, Column, ForeignKey, String, Integer, Float,
                        DateTime, Text, LargeBinary, UniqueConstraint)
from datetime import datetime
from .database import Base


class NewsCache(Base):
    __tablename__ = "news_cache"

    ticker = Column(String, primary_key=True, index=True)
    news_data = Column(Text)
    timestamp = Column(DateTime, default=datetime.utcnow)


class NewsFavorite(Base):
    """Избранная новость из вкладки «Новости» раздела Watchlist.

    Новости парсятся из Telegram-канала и кэшируются в news_cache на 5 минут,
    поэтому идентификатором новости служит постоянная ссылка на пост в t.me
    (news.link). Флажок (красный 🚩) ставится слева от новости и хранится в БД,
    чтобы избранное не терялось при смене браузера/устройства — так же, как
    флажки тикеров в watchlist_items.
    """
    __tablename__ = "news_favorites"

    link = Column(String, primary_key=True)   # постоянная ссылка на пост t.me
    ticker = Column(String, nullable=True, index=True)  # тикер, по которому нашли
    title = Column(String, nullable=True)     # для отображения вне контекста
    created_at = Column(DateTime, default=datetime.utcnow)


class WatchlistItem(Base):
    """Тикер watchlist, привязанный к конкретному списку.

    flag_color — цвет флажка «избранного» (red/blue/yellow/orange/green) или None.
    collapsed — признак свёрнутого раздела (SECTION:...).
    note — пользовательская заметка/комментарий к тикеру (тезис «почему слежу»),
    хранится в TEXT как безопасный HTML без ограничения длины.
    Раньше флажки, свёрнутость и заметки жили только в localStorage браузера;
    теперь это колонки БД, поэтому они не теряются при смене браузера/устройства.
    """
    __tablename__ = "watchlist_items"

    id = Column(Integer, primary_key=True, autoincrement=True)
    list_id = Column(String, nullable=False, index=True, default="default")
    symbol = Column(String, nullable=False, index=True)
    position = Column(Integer, nullable=False, default=0)
    flag_color = Column(String, nullable=True)
    collapsed = Column(Boolean, nullable=False, default=False)
    note = Column(Text, nullable=True)
    # Разметка графика (JSON-массив сериализованных фигур: уровни/отметки/
    # текст), см. frontend/js/watchlist_chart.js. Хранится как текст, чтобы
    # переживать смену браузера/устройства так же, как заметки.
    markup = Column(Text, nullable=True)
    added_at = Column(DateTime, default=datetime.utcnow)


class Watchlist(Base):
    """Список watchlist: id -> название + активный тикер (всё в БД, не в localStorage).

    active_symbol — выбранная строка списка (последний открытый тикер/график).
    Раньше она жила только в appState в localStorage ('multi_watchlists_state');
    теперь это колонка БД, поэтому состояние переживает смену браузера и не
    может разойтись с составом списка.
    """
    __tablename__ = "watchlists"

    id = Column(String, primary_key=True)
    name = Column(String, nullable=False, default="Основной")
    active_symbol = Column(String, nullable=True)
    # Порядок списков в селекторе дропдауна watchlist (drag&drop пунктов).
    # Плотные 0..N-1; списки без позиции (NULL/равные) идут по created_at/id
    position = Column(Integer, nullable=True, default=None)
    created_at = Column(DateTime, default=datetime.utcnow)


class PriceAlert(Base):
    """Ценовой алерт (раньше хранился в localStorage 'price_alerts').

    Статусы: 'active' (ожидает срабатывания), 'triggered' (сработал),
    'cancelled' (отменён вручную). Проверка условий выполняется на бэкенде
    (services/alert_service.py), поэтому алерты живут и проверяются даже
    при закрытой вкладке браузера.
    """
    __tablename__ = "price_alerts"

    id = Column(Integer, primary_key=True, autoincrement=True)
    symbol = Column(String, nullable=False, index=True)
    condition = Column(String, nullable=False, default="above")  # above | below
    target = Column(Float, nullable=False)
    status = Column(String, nullable=False, default="active", index=True)
    price_at_creation = Column(Float, nullable=True)   # цена на момент создания
    triggered_price = Column(Float, nullable=True)     # цена срабатывания
    created_at = Column(DateTime, default=datetime.utcnow)
    triggered_at = Column(DateTime, nullable=True)


class CandleTicker(Base):
    """Справочник тикеров раздела «Тест график» (свечи накапливаются в БД).

    symbol — полное имя с префиксом источника ('MOEX:SBER', 'BINANCE:BTCUSDT'),
    ровно как его собирает GET /api/candles/{symbol}. Отдельная таблица нужна,
    чтобы «тяжёлая» candle_bars ссылалась на компактный integer id, а не
    повторяла строку-тикер в каждой свече.
    """
    __tablename__ = "candle_tickers"

    id = Column(Integer, primary_key=True, autoincrement=True)
    symbol = Column(String, nullable=False, unique=True, index=True)
    first_seen_at = Column(DateTime, default=datetime.utcnow)


class CandleTimeframe(Base):
    """Реестр «тикер × таймфрейм»: метаданные накопленной истории.

    last_begin и candle_count хранятся здесь, чтобы инкрементальная докачка
    и счётчики НЕ агрегировали большую таблицу candle_bars (при десятках
    тысяч свечей на тикер каждый COUNT/OFFSET-запрос по ней дорог).
    """
    __tablename__ = "candle_timeframes"
    __table_args__ = (UniqueConstraint("ticker_id", "interval", name="uq_candle_tf"),)

    id = Column(Integer, primary_key=True, autoincrement=True)
    ticker_id = Column(Integer, ForeignKey("candle_tickers.id"),
                       nullable=False, index=True)
    interval = Column(Integer, nullable=False)  # 60 (час), 24 (день), 7 (нед), 31 (мес)
    last_begin = Column(String, nullable=True)  # begin последней сохранённой свечи
    candle_count = Column(Integer, nullable=False, default=0)
    last_fetched_at = Column(DateTime, default=datetime.utcnow)


class CandleBar(Base):
    """Свеча OHLCV (единственная «объёмная» таблица хранилища свечей).

    begin — строка ровно как отдаёт источник: ISS — локальное время Мосбиржи
    ('YYYY-MM-DD HH:MM:SS'), Binance — UTC с 'Z'. Фронт «Тест график» парсит
    оба формата по-разному осознанно (см. frontend/js/test_chart.js), поэтому
    сохраняем без нормализации. Лексикографическая сортировка begin корректна
    для обоих форматов.
    """
    __tablename__ = "candle_bars"

    ticker_id = Column(Integer, ForeignKey("candle_tickers.id"),
                       nullable=False, primary_key=True)
    interval = Column(Integer, nullable=False, primary_key=True)
    begin = Column(String, nullable=False, primary_key=True)
    open = Column(Float, nullable=False)
    high = Column(Float, nullable=False)
    low = Column(Float, nullable=False)
    close = Column(Float, nullable=False)
    volume = Column(Float, nullable=True)
    value = Column(Float, nullable=True)
    end = Column(String, nullable=True)


class AlertNotificationLog(Base):
    """Журнал push-уведомлений о сработавших алертах (Telegram-бот).

    Фоновый цикл alert_service при срабатывании алерта шлёт сообщение в
    Telegram; чтобы не спамить повторами (например, если сеть дрогнула и
    отправка будет переиграна), факт успешной доставки фиксируется здесь:
    на один alert_id приходится максимум одна строка (уникальный ключ).
    """
    __tablename__ = "alert_notification_log"

    id = Column(Integer, primary_key=True, autoincrement=True)
    alert_id = Column(Integer, nullable=False, unique=True, index=True)
    chat_id = Column(String, nullable=False)
    sent_at = Column(DateTime, default=datetime.utcnow)


class ReportDocument(Base):
    """Загруженная бухгалтерская отчётность и распознанные таблицы.

    Пользователь загружает PDF (или ZIP с PDF) прямо в разделе «Отчетность»;
    сервис reports_service вытаскивает таблицы и складывает их JSON в
    tables_json. Исходный файл сохраняется рядом (file_data/file_kind),
    чтобы раздел мог отдать его на скачивание; разбор на JSON это не
    повторяет — таблицы остаются в tables_json. notes_json — пояснения
    по нераспознанным таблицам (например, баланс на странице-скане без
    текстового слоя), period — подписи колонок для списка загрузок.

    ticker — бумага, к которой отнесена загрузка (MOEX:SBER). По ней
    раздел «Отчетность» строит таблицу показателей (как на smart-lab):
    каждая загрузка добавляет колонки периодов. columns_json — уже
    приведённые к единому виду показатели (см. report_metrics_service):
    [{period, values}, ...]; это избавляет от повторного разбора таблиц
    при каждом открытии раздела.
    """
    __tablename__ = "report_documents"

    id = Column(Integer, primary_key=True, autoincrement=True)
    filename = Column(String, nullable=False)
    ticker = Column(String, nullable=True, index=True)
    period = Column(String, nullable=True)
    pages = Column(Integer, nullable=False, default=0)
    tables_json = Column(Text, nullable=False, default="[]")
    columns_json = Column(Text, nullable=False, default="[]")
    # Версия парсера, собравшего columns_json (PARSER_VERSION в
    # report_metrics_service): чтение берет кэш без пересбора таблиц
    # только при совпадении версии. NULL — кэш еще не подтвержден
    # пересборкой (старые загрузки и только что загруженные файлы).
    columns_version = Column(Integer, nullable=True)
    notes_json = Column(Text, nullable=False, default="[]")
    file_data = Column(LargeBinary, nullable=True)
    file_kind = Column(String, nullable=True)
    uploaded_at = Column(DateTime, default=datetime.utcnow)
