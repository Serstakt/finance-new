from datetime import datetime

from pydantic import BaseModel
from typing import Dict, Any, Optional, List


class PriceResponse(BaseModel):
    symbol: str
    price: float | None = None
    changeDay: float | None = None
    changeValue: float | None = None
    changeWeek: float | None = None
    changeMonth: float | None = None
    changeYear: float | None = None
    # Логотип монеты (CoinGecko image, поле приходит из /coins/markets).
    # Для MOEX-тикеров может приходить favicon с сайта эмитента или None.
    logo: str | None = None
    # Капитализация акции в рублях (MOEX ISS, marketdata.ISSUECAPITALIZATION)
    # и время её последнего пересчёта (ISSUECAPITALIZATION_UPDATETIME,
    # строка «ЧЧ:ММ:СС»). Заполняется только для акций Мосбиржи; у крипты,
    # индексов и валют останется None.
    ISSUECAPITALIZATION: float | None = None
    ISSUECAPITALIZATION_UPDATETIME: str | None = None
    # Короткое имя бумаги ISS («Сибур Х1Р06») — только для облигаций Мосбиржи:
    # их SECID (RU000A10B4X6) нечитаем, а тикеры акций читаемы сами по себе.
    # У акций, крипты и US-тикеров останется None.
    name: str | None = None


class BatchPriceResponse(BaseModel):
    """Батч цен для real-time автообновления: {символ: цена}."""
    prices: Dict[str, PriceResponse]


class PositionCreate(BaseModel):
    symbol: str
    quantity: float
    avg_price: float
    sector: str = "Не указан"
    # Портфель позиции; старые клиенты (и запросы без поля) попадают в дефолтный
    portfolio_id: str = "default"


class PositionUpdate(BaseModel):
    """Правка позиции (PUT /api/portfolio/{symbol}) — ручная сверка с брокером.

    Каждое поле опционально: None означает «не менять». Журнал сделок при
    правке не пополняется — это корректировка, а не рыночная сделка.
    """
    quantity: float | None = None
    avg_price: float | None = None
    sector: str | None = None
    portfolio_id: str = "default"


class TransactionCreate(BaseModel):
    """Новая сделка по позиции (POST /api/portfolio/transactions).

    side — buy|sell; сделка синхронно обновляет позицию (покупка доливает
    по средневзвешенной, продажа уменьшает количество, ноль удаляет
    позицию) и попадает в журнал portfolio_transactions — историю в
    разделе «Портфель» и метки на графике watchlist.
    traded_at — дата сделки от формы ('YYYY-MM-DD' или с временем);
    не передана — считается «сейчас». note — необязательный комментарий
    к сделке (колонка «Комментарий» таблицы операций).
    """
    symbol: str
    side: str                    # buy | sell
    quantity: float
    price: float
    traded_at: Optional[datetime] = None
    portfolio_id: str = "default"
    note: Optional[str] = None


class TransactionUpdate(BaseModel):
    """Правка записи журнала сделок (PUT /api/portfolio/transactions/{id}).

    Каждое поле опционально (None = не менять). Символ не правится —
    перенос истории между тикерами делается удалением записи и новой
    записью. Позиция тикера после правки пересчитывается реплеем его
    сделок на бэкенде (журнал — источник истины по истории). note —
    пустая строка очищает комментарий.
    """
    side: Optional[str] = None   # buy | sell
    quantity: Optional[float] = None
    price: Optional[float] = None
    traded_at: Optional[datetime] = None
    note: Optional[str] = None


class IncomeCreate(BaseModel):
    """Полученная выплата — дивиденд/купон (POST /api/portfolio/income).

    amount — вся сумма выплаты за количество бумаг на дату (вводится из
    брокерского отчёта). Запись идёт в историю и «реальный итог» портфеля,
    позиции не касается. paid_at — дата выплаты от формы ('YYYY-MM-DD');
    не передана — считается «сейчас».
    """
    symbol: str
    kind: str                    # dividend | coupon
    amount: float
    paid_at: Optional[datetime] = None
    note: Optional[str] = None
    portfolio_id: str = "default"


class PortfolioCreate(BaseModel):
    """Создание портфеля (POST /api/portfolios) — upsert названия, как у watchlist.

    id генерирует фронтенд (pf_<timestamp>); не передан — генерирует бэкенд.
    """
    id: Optional[str] = None
    name: str


class PortfolioRename(BaseModel):
    portfolio_id: str
    name: str


class PortfolioReorder(BaseModel):
    """Новый порядок портфелей в селекторе (id в порядке отображения)."""
    order: List[str]


class WatchlistAdd(BaseModel):
    list_id: str = "default"
    symbol: str
    # Название списка (опционально): передаётся фронтендом, чтобы при добавлении
    # тикера в ещё не созданный список запись в watchlists появлялась сразу с
    # настоящим именем, а не с заглушкой (закрывает гонку create/add).
    list_name: str | None = None


class WatchlistRemove(BaseModel):
    list_id: str = "default"
    symbol: str


class WatchlistOrderItem(BaseModel):
    """Расширенный элемент для /order: порядок + флажок/свёрнутость/заметка."""
    symbol: str
    flag_color: Optional[str] = None
    collapsed: Optional[bool] = None
    note: Optional[str] = None


class WatchlistOrder(BaseModel):
    list_id: str = "default"
    symbols: List[str]
    # См. WatchlistAdd: настоящее название списка при автосоздании строки в watchlists.
    list_name: str | None = None
    # Необязательные метаданные (flag_color/collapsed/note) — нужны, чтобы при
    # пересоздании строк флажки и заметки не терялись. Для существующих элементов
    # БД значения сохраняются автоматически, даже если items не передан.
    items: Optional[List[WatchlistOrderItem]] = None


class WatchlistMove(BaseModel):
    """Точечное перемещение одного элемента списка (drag&drop).

    В отличие от /order, который перезаписывает весь список целиком, здесь
    передаётся только перемещённый символ и его новая позиция относительно
    актуального состава списка в БД. Это снимает и проблему размера payload
    на больших списках, и гонку двух устройств: сервер переставляет элемент
    поверх текущего состояния, а не затирает его снимком со своей стороны.
    """
    list_id: str = "default"
    symbol: str
    # Новая позиция элемента в списке (0..len-1), считанная фронтендом после
    # drop по актуальному DOM. Значение вне диапазона прижимается к краям.
    target_index: int


class WatchlistMoveBlock(BaseModel):
    """Перемещение блока «раздел + его тикеры» целиком (drag&drop заголовка).

    В плоском порядке раздел — это строка SECTION:<название> и все тикеры до
    следующего раздела. Тянуть заголовок отдельно нельзя: тикеры остались бы
    на старом месте и привязались к предыдущему разделу. Поэтому клиент
    присылает символы блока по порядку, а сервер переставляет их одним куском.
    """
    list_id: str = "default"
    # Символы блока в нужном порядке (заголовок первым); отсутствующие в БД
    # пропускаются, остальные перемещаются как единый блок.
    symbols: List[str]
    # Позиция блока в списке БЕЗ его собственных элементов (0..len-1);
    # значение вне диапазона прижимается к краям.
    target_index: int


class WatchlistFlag(BaseModel):
    """Постановка/снятие цветного флажка (избранное) у элемента списка."""
    list_id: str = "default"
    symbol: str
    # red/blue/yellow/orange/green либо None/"" — снять флажок
    color: Optional[str] = None


class WatchlistCollapse(BaseModel):
    """Сохранение состояния свёрнутого раздела (SECTION:...) в БД."""
    list_id: str = "default"
    symbol: str  # SECTION:<название>
    collapsed: bool = True


class WatchlistNote(BaseModel):
    """Постановка/обновление/снятие текстовой заметки к тикеру элемента списка.

    note=None/"" очищает заметку; иначе сохраняется в watchlist_items.note
    как безопасный HTML (санитайзер на бэкенде, без ограничения длины).
    """
    list_id: str = "default"
    symbol: str
    note: Optional[str] = None


class WatchlistMarkup(BaseModel):
    """Сохранение разметки графика (уровни/отметки/текст) для тикера.

    markup — JSON-массив сериализованных фигур вида
    [{name, extendData, styles, points: [{timestamp, value, f}]}]
    (формат сериализует watchlist_chart.js, overlaySpec); хранится как текст
    в watchlist_items.markup. None/""/"[]" очищает разметку.
    """
    list_id: str = "default"
    symbol: str
    markup: Optional[str] = None


class WatchlistRename(BaseModel):
    list_id: str = "default"
    name: str


class WatchlistActive(BaseModel):
    """Сохранение выбранного тикера списка (watchlists.active_symbol).

    Раньше activeSymbol жил в appState -> localStorage ('multi_watchlists_state');
    теперь источник истины — БД, чтобы не было двух синхронизируемых копий.
    """
    list_id: str = "default"
    symbol: Optional[str] = None


class WatchlistRepair(BaseModel):
    """Массовая починка названий: {list_id: настоящее_название}.

    Фронтенд вызывает POST /api/watchlist/repair при загрузке раздела
    WATCHLIST, чтобы залечить строки-заглушки («Новый список»,
    list_<timestamp>), созданные гонкой add-before-create.
    Настоящие пользовательские названия не перезаписываются.
    """
    names: Dict[str, str]


class WatchlistReorder(BaseModel):
    """Новый порядок списков после drag&drop в дропдауне селектора.

    order — id списков (watchlists.id) в новом порядке отображения.
    Избранные списки (fav_*) виртуальны — строк в таблице нет, их id
    бэкенд пропускает: закреплённые флажками списки всегда остаются после
    обычных, их взаимный порядок определяется порядком флажков.
    """
    order: List[str]


# === ИЗБРАННЫЕ НОВОСТИ (вкладка «Новости» раздела WATCHLIST) ===

class NewsFavoriteToggle(BaseModel):
    """Отметка/снятие флага «избранное» у конкретной новости.

    link — постоянная ссылка на пост в Telegram (https://t.me/newssmartlab/<id>),
    используется как идентификатор новости; favorite=True ставит красный флажок
    слева от новости, favorite=False снимает его.
    """
    link: str
    favorite: bool = True
    ticker: Optional[str] = None   # тикер, по которому найдена новость
    title: Optional[str] = None    # текст заголовка для отображения вне контекста


# === ЦЕНОВЫЕ АЛЕРТЫ (хранятся в БД, таблица price_alerts) ===

class AlertCreate(BaseModel):
    symbol: str
    condition: str = "above"          # above | below
    target: float
    # Текущая цена на момент создания (сохраняется в price_at_creation
    # для отображения «от какой цены ждали»).
    price_at_creation: Optional[float] = None


class AlertUpdate(BaseModel):
    """Изменение существующего активного алерта (PUT /api/alerts/{id}).

    Поля необязательны: что не передано — остаётся прежним. Символ не
    меняется (алерт принадлежит тикеру, с карточки которого открыт).
    """
    condition: Optional[str] = None   # above | below
    target: Optional[float] = None
    # Текущая цена с клиента — только для проверки, что новая цель ещё не
    # достигнута (в БД это поле не перезаписывается).
    price_at_creation: Optional[float] = None


class AlertMigrate(BaseModel):
    """Перенос старых алертов из localStorage ('price_alerts') в БД.

    legacy-формат записи: {id, symbol, condition, target, active, status?, cancelled?}
    """
    alerts: List[Dict[str, Any]]


# === PUSH-УВЕДОМЛЕНИЯ О СРАБОТАВШИХ АЛЕРТАХ (Telegram-бот) ===

class NotificationTest(BaseModel):
    """Необязательное тело для POST /api/notifications/test — свой текст."""
    text: Optional[str] = None



class ReportsDeleteBatch(BaseModel):
    """Тело POST /api/reports/delete-batch — id загрузок к удалению."""
    ids: List[int]


class ReportsRebuild(BaseModel):
    """Тело POST /api/reports/rebuild-columns — тикер или пустая строка.

    Пустой тикер = пересобрать загрузки всех бумаг. reparse — повторный
    разбор сохраненных файлов: в tables_json дотягиваются формы,
    которые парсер начал распознавать после загрузки (медленнее — с OCR
    страниц-сканов).
    """
    ticker: str = ""
    reparse: bool = False
