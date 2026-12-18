"""Сервис хранения watchlist в БД (SQLite через SQLAlchemy).

Каждая запись — это строка (list_id, symbol, position, flag_color, collapsed)
в таблице watchlist_items. Символы вида SECTION:... (заголовки разделов) тоже
хранятся как элементы списка, чтобы сохранять порядок и группировку.

flag_color и collapsed раньше жили только в localStorage браузера — теперь они
колонки БД, поэтому избранное (флажки) и свёрнутые разделы не теряются при
смене браузера/устройства.
"""
import html as html_lib
import json
import re
import sqlite3

from bs4 import BeautifulSoup
from sqlalchemy import func

from backend.database.database import Base, DB_PATH, engine, get_session, safe_create_all
from backend.database.models import Watchlist, WatchlistItem

safe_create_all()

# Допустимые цвета флажков (должны совпадать с FLAG_COLORS на фронтенде).
VALID_FLAG_COLORS = {"red", "blue", "yellow", "orange", "green"}

# --- Санитайзер HTML заметок (вкладка «Заметки», редактор Quill 2) ---
# Фронтенд сохраняет разметку (заголовки, списки, цитаты, ссылки, цвет),
# поэтому «note» теперь может содержать HTML. Хранить произвольный HTML
# нельзя (stored XSS), поэтому сервер ещё раз фильтрует его по тому же
# whitelist, что и DOMPurify на клиенте. Длина заметки не ограничивается:
# колонка TEXT хранит весь введённый пользователем текст.
NOTE_ALLOWED_TAGS = {
    "b", "strong", "i", "em", "u", "s", "strike", "font", "br", "div", "p",
    "ul", "ol", "li", "span", "blockquote", "pre", "code", "h1", "h2", "h3", "a",
}
NOTE_ALLOWED_ATTRS = {
    "a": {"href", "target", "rel"},
    "li": {"class", "data-list"},
    "ol": {"class"},
    "ul": {"class"},
    "div": {"class"},
    "p": {"class"},
    "h1": {"class"},
    "h2": {"class"},
    "h3": {"class"},
    "blockquote": {"class"},
    "pre": {"class"},
    "code": {"class"},
    "span": {"class", "style"},
    "font": {"color", "size", "face"},
}
NOTE_ALLOWED_CLASS_RE = re.compile(
    r"^(?:ql-align-(?:center|right|justify)|ql-indent-[1-8]|ql-direction-rtl"
    r"|ql-size-(?:small|large|huge)|ql-syntax)$"
)
NOTE_ALLOWED_STYLE_PROPS = {"color", "background-color", "text-align", "font-family", "font-size"}
NOTE_SAFE_HREF_RE = re.compile(r"^(?:https?:|mailto:|tel:)", re.IGNORECASE)
NOTE_LIST_VALUES = {"bullet", "ordered", "checked", "unchecked"}
_NOTE_HAS_TAG_RE = re.compile(r"<\s*[a-zA-Z][^>]*>")


def _sanitize_note_html(raw: str) -> str:
    """Оставляет только безобидную разметку редактора заметок."""
    soup = BeautifulSoup(raw, "html.parser")
    for tag in soup.find_all(True):
        name = str(tag.name).lower()
        if name not in NOTE_ALLOWED_TAGS:
            tag.unwrap()
            continue
        allowed = NOTE_ALLOWED_ATTRS.get(name, set())
        clean_attrs = {}
        for attr_name, attr_value in list(tag.attrs.items()):
            attr_name = str(attr_name).lower()
            if attr_name not in allowed:
                continue
            if isinstance(attr_value, list):
                attr_value = " ".join(str(v) for v in attr_value)
            value = str(attr_value)
            if attr_name == "class":
                classes = [c for c in value.split() if NOTE_ALLOWED_CLASS_RE.match(c)]
                if classes:
                    clean_attrs["class"] = " ".join(classes)
            elif attr_name == "style":
                decls = []
                for decl in value.split(";"):
                    if ":" not in decl:
                        continue
                    prop, val = decl.split(":", 1)
                    prop = prop.strip().lower()
                    val = val.strip()
                    if prop not in NOTE_ALLOWED_STYLE_PROPS:
                        continue
                    if re.search(r"url\s*\(|expression\s*\(|javascript:", val, re.IGNORECASE):
                        continue
                    decls.append(f"{prop}: {val}")
                if decls:
                    clean_attrs["style"] = "; ".join(decls)
            elif attr_name == "data-list":
                if value in NOTE_LIST_VALUES:
                    clean_attrs["data-list"] = value
            elif attr_name == "href":
                if NOTE_SAFE_HREF_RE.match(value.strip()):
                    clean_attrs["href"] = value.strip()
            else:
                clean_attrs[attr_name] = value
        if name == "a":
            if "href" not in clean_attrs:
                tag.unwrap()
                continue
            clean_attrs["target"] = "_blank"
            clean_attrs["rel"] = "noopener noreferrer"
        tag.attrs = clean_attrs
        if name == "span" and not tag.attrs and not tag.get_text(strip=True):
            # служебные пустые span (ql-ui/ql-cursor) в БД не нужны
            tag.unwrap()
    return str(soup)


def _note_visible_text(html_fragment: str) -> str:
    soup = BeautifulSoup(html_fragment, "html.parser")
    for br in soup.find_all("br"):
        br.replace_with(" ")
    return " ".join(soup.get_text(" ").split())


def _normalize_symbol(symbol: str) -> str:
    """Нормализация тикера: верхний регистр; у SECTION:... сохраняем имя раздела."""
    s = (symbol or "").strip()
    if not s.upper().startswith("SECTION:"):
        return s.upper()
    return "SECTION:" + s[8:]


def migrate_columns() -> None:
    """Добавляет недостающие колонки в существующие таблицы watchlist_items/watchlists.

    create_all не изменяет уже созданные таблицы, а SQLite не поддерживает
    ALTER TABLE ... ADD COLUMN IF NOT EXISTS, поэтому проверяем PRAGMA table_info
    и добавляем недостающие колонки сами. Идемпотентно, вызывается при старте.

    watchlists.active_symbol — выбранный тикер списка; раньше жил только в
    localStorage ('multi_watchlists_state'), теперь источник истины — БД.
    """
    try:
        con = sqlite3.connect(str(DB_PATH))
        try:
            cols = {row[1] for row in con.execute("PRAGMA table_info(watchlist_items)")}
            if "flag_color" not in cols:
                con.execute("ALTER TABLE watchlist_items ADD COLUMN flag_color VARCHAR")
            if "collapsed" not in cols:
                # default=0, чтобы NOT NULL прошёл на существующих строках
                con.execute(
                    "ALTER TABLE watchlist_items ADD COLUMN collapsed BOOLEAN NOT NULL DEFAULT 0"
                )
            if "note" not in cols:
                con.execute("ALTER TABLE watchlist_items ADD COLUMN note TEXT")
            if "markup" not in cols:
                con.execute("ALTER TABLE watchlist_items ADD COLUMN markup TEXT")
            wl_cols = {row[1] for row in con.execute("PRAGMA table_info(watchlists)")}
            if wl_cols and "active_symbol" not in wl_cols:
                con.execute("ALTER TABLE watchlists ADD COLUMN active_symbol VARCHAR")
            if wl_cols and "position" not in wl_cols:
                # Порядок списков в селекторе (drag&drop пунктов дропдауна).
                # Бэкфилл по текущему порядку строк (rowid = порядок создания),
                # чтобы существующие БД получили стабильные плотные позиции
                con.execute("ALTER TABLE watchlists ADD COLUMN position INTEGER")
                con.execute(
                    "UPDATE watchlists SET position = ("
                    "  SELECT COUNT(*) FROM watchlists AS w2"
                    "  WHERE w2.rowid <= watchlists.rowid)"
                )
            con.commit()
        finally:
            con.close()
    except sqlite3.Error:
        # Таблицы ещё нет (создастся create_all со всеми колонками) или база
        # недоступна — не роняем приложение, миграция повторится при следующем старте.
        pass


migrate_columns()


def get_name(list_id: str) -> str | None:
    """Возвращает название списка из таблицы watchlists (или None, если списка нет)."""
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        return row.name if row else None


def _ordered_lists(db):
    """Строки watchlists в порядке отображения: position, затем created_at/id.

    Порядок ключей dict сохраняется при JSON-сериализации, поэтому фронтенд
    строит appState.lists (и дропдаун селектора) ровно в этом порядке.
    """
    return (
        db.query(Watchlist)
        .order_by(Watchlist.position.asc().nullslast(),
                  Watchlist.created_at.asc(), Watchlist.id.asc())
        .all()
    )


def get_all_names() -> dict[str, str]:
    """Возвращает все названия списков {id: name} из БД в порядке селектора."""
    with get_session() as db:
        rows = _ordered_lists(db)
        return {r.id: r.name for r in rows}


def set_lists_order(order_ids: list[str]) -> dict:
    """Сохраняет порядок СПИСКОВ из drag&drop в дропдауне селектора.

    order_ids — id списков (watchlists.id) в новом порядке. Упомянутые
    получают плотные позиции 0..N-1; не упомянутые (созданные позже на
    другом устройстве и т.п.) досылаются в конец, сохраняя свой прежний
    относительный порядок. Не путать с set_order() — та сортирует тикеры
    внутри одного списка.
    """
    order_ids = [str(i) for i in (order_ids or [])]
    with get_session() as db:
        known = {r.id for r in db.query(Watchlist.id).all()}
        ordered = [i for i in order_ids if i in known]
        rest = [
            r.id for r in _ordered_lists(db)
            if r.id not in set(ordered)
        ]
        for pos, list_id in enumerate(ordered + rest):
            db.query(Watchlist).filter(Watchlist.id == list_id) \
                .update({"position": pos})
        db.commit()
        return {"status": "ok", "order": ordered + rest}


def get_ticker_counts() -> dict[str, int]:
    """Количество тикеров в каждом списке {list_id: n} (SECTION-заголовки не считаются).

    Фронтенд показывает счётчик в селекторе списков, но полный состав (symbols)
    подтягивает из БД только для активного списка. Для остальных списков счётчик
    берётся из этого словаря (обновляется при каждой загрузке /api/watchlists).
    """
    with get_session() as db:
        rows = (
            db.query(WatchlistItem.list_id, func.count(WatchlistItem.id))
            .filter(~WatchlistItem.symbol.like("SECTION:%"))
            .group_by(WatchlistItem.list_id)
            .all()
        )
        return {list_id: n for list_id, n in rows}


def get_active_symbol(list_id: str) -> str | None:
    """Выбранный тикер списка (колонка watchlists.active_symbol) или None."""
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        return row.active_symbol if row else None


def set_active_symbol(list_id: str, symbol: str | None) -> dict:
    """Запоминает выбранный тикер списка в БД (watchlists.active_symbol).

    Символ нормализуется так же, как элементы списка; SECTION:... и пустое
    значение очищают выбор. Список создаётся автоматически, если его ещё нет.
    """
    ensure_list(list_id)
    sym = _normalize_symbol(symbol or "")
    if not sym or sym == "SECTION:" or sym.upper().startswith("SECTION:"):
        sym = None
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        if row is None:
            row = Watchlist(id=list_id, active_symbol=sym)
            db.add(row)
        else:
            row.active_symbol = sym
        db.commit()
        return {"status": "ok", "list_id": list_id, "active_symbol": sym}


# Название-заглушка, которое ставится в watchlists.name, когда список
# автосоздаётся по данным из watchlist_items (без известного имени с UI).
PLACEHOLDER_NAME = "Новый список"


def _is_placeholder(name: str | None, list_id: str) -> bool:
    """Является ли название заглушкой (не настоящим именем с UI)?

    ВАЖНО: к заглушкам НЕ относится дефолтное имя SQLAlchemy-колонки
    («Основной») и любые настоящие пользовательские имена — иначе старый код
    мог перезаписать настоящее имя списков, созданных до появления таблицы.
    """
    if not name:
        return True
    n = name.strip()
    return n == "" or n == PLACEHOLDER_NAME or n == list_id


def ensure_list(list_id: str, default_name: str | None = None) -> None:
    """Гарантирует, что в таблице watchlists есть строка для list_id.

    Используется при добавлении тикеров/порядка: если списка ещё нет в БД
    (например, фронтенд не успел сохранить название), запись создаётся
    автоматически, чтобы watchlist_items и watchlists были согласованы.

    Если default_name передан и непустой — он используется как название новой
    записи; иначе ставится заглушка «Новый список» (никогда не сам list_id).

    ЗАЩИТА ОТ ПЕРЕБИВАНИЯ ИМЕНИ (главный баг «в БД Новый список вместо
    моего имени»): порядок операций такой:
      1) POST /create (set_name) пишет настоящее имя;
      2) затем любой /add или /order вызывает ensure_list.
    Если на шаге 2 строка уже существует с НАСТОЯЩИМ именем — она не
    трогается вообще, даже если default_name пуст или это заглушка.
    Заглушка из прошлых версий («Новый список», list_<timestamp>)
    перезаписывается только настоящим default_name.
    """
    if not list_id or list_id.startswith("fav_"):
        return
    new_name = (default_name or "").strip()
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        if not row:
            db.add(Watchlist(id=list_id, name=new_name or PLACEHOLDER_NAME))
            db.commit()
        elif new_name and not _is_placeholder(new_name, list_id) and _is_placeholder(row.name, list_id):
            # достраиваем настоящее название поверх заглушки, созданной
            # предыдущим запросом (гонка create/add)
            row.name = new_name
            db.commit()


def set_name(list_id: str, name: str) -> dict:
    """Создаёт/обновляет название списка в таблице watchlists.

    Если запись уже существует, но её название — заглушка ("Новый список"),
    созданная ensure_list при добавлении тикера до сохранения названия,
    она перезаписывается настоящим названием с фронтенда.
    """
    name = (name or "").strip()
    if not name:
        raise ValueError("Пустое название списка")
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        if row:
            row.name = name
        else:
            db.add(Watchlist(id=list_id, name=name))
        db.commit()
        return {"status": "ok", "list_id": list_id, "name": name}


def repair_name(list_id: str, name: str) -> bool:
    """Чинит «осиротевшие»/заглушечные записи в таблице watchlists.

    - Если строки для list_id нет — создаёт её с настоящим названием.
    - Если там заглушка ("Новый список" / list_<timestamp> из ensure_list) —
      заменяет её на настоящее название с фронтенда.
    - Если там уже настоящее имя — НЕ трогает (источник истины — переименование).

    Возвращает True, если что-то было исправлено.
    """
    name = (name or "").strip()
    if not name or not list_id or list_id.startswith("fav_"):
        return False
    # само пользовательское имя не должно быть заглушкой
    if _is_placeholder(name, list_id):
        return False
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        if row is None:
            db.add(Watchlist(id=list_id, name=name))
            db.commit()
            return True
        if _is_placeholder(row.name, list_id):
            row.name = name
            db.commit()
            return True
        return False


def repair_names(names: dict[str, str]) -> dict[str, str]:
    """Массовая починка заглушек: {list_id: настоящее_название}.

    Используется эндпоинтом POST /api/watchlist/repair, чтобы залечить
    строки вида «Новый список»/list_<timestamp>, созданные гонкой
    add-before-create. Настоящие имена НЕ перезаписываются.
    Возвращает актуальные названия после починки.
    """
    for list_id, name in (names or {}).items():
        repair_name(str(list_id), str(name))
    return get_all_names()


def delete_list(list_id: str) -> dict:
    """Удаляет список и его элементы из БД."""
    with get_session() as db:
        row = db.get(Watchlist, list_id)
        existed = bool(row)
        if row:
            db.delete(row)
        items = (
            db.query(WatchlistItem)
            .filter(WatchlistItem.list_id == list_id)
            .all()
        )
        for item in items:
            db.delete(item)
        db.commit()
        return {"status": "ok", "list_id": list_id}


def get_list_symbols(list_id: str) -> list[dict]:
    """Возвращает элементы списка в порядке позиции.

    Каждый элемент — dict {symbol, position, flag_color, collapsed, note, markup}.
    """
    with get_session() as db:
            rows = (
                db.query(WatchlistItem)
                .filter(WatchlistItem.list_id == list_id)
                .order_by(WatchlistItem.position.asc(), WatchlistItem.id.asc())
                .all()
            )
            return [
                {
                    "symbol": r.symbol,
                    "position": r.position,
                    "flag_color": r.flag_color,
                    "collapsed": bool(r.collapsed),
                    "note": r.note,
                    "markup": r.markup,
                }
                for r in rows
            ]


def get_all_symbols_by_list() -> dict[str, list[str]]:
    """Состав всех списков одним запросом: {list_id: [symbol, ...]}.

    SECTION-заголовки исключаются (тепловой карте «Главная» нужны только
    тикеры), порядок — как в get_list_symbols (position, id). Один запрос
    вместо N вызовов /api/watchlist/{id}: фронтенд собирает полный набор
    тикеров всех списков за один заход.
    """
    with get_session() as db:
        rows = (
            db.query(WatchlistItem.list_id, WatchlistItem.symbol)
            .filter(~WatchlistItem.symbol.like("SECTION:%"))
            .order_by(WatchlistItem.list_id.asc(), WatchlistItem.position.asc(),
                      WatchlistItem.id.asc())
            .all()
        )
        out: dict[str, list[str]] = {}
        for list_id, symbol in rows:
            out.setdefault(list_id, []).append(symbol)
        return out


def get_all_flags() -> dict[str, str]:
    """Все непустые флажки из БД: {"list_id|SYMBOL": color}.

    Используется фронтендом при загрузке раздела, чтобы восстановить избранное
    на всех устройствах (раньше appState.favorites жил только в localStorage).
    """
    with get_session() as db:
        rows = db.query(WatchlistItem).filter(WatchlistItem.flag_color.isnot(None)).all()
        return {f"{r.list_id}|{r.symbol}": r.flag_color for r in rows if r.flag_color}


def _resolve_flag_list_id(symbol: str) -> str | None:
    """Возвращает id обычного (не fav_) списка, содержащего тикер.

    Первый по id — чтобы при дублях тикера в нескольких списках выбор был
    детерминированным. None, если тикера нет ни в одном списке.
    """
    with get_session() as db:
        row = (
            db.query(WatchlistItem.list_id)
            .filter(
                WatchlistItem.symbol == symbol,
                ~WatchlistItem.list_id.like("fav\\_%", escape="\\"),
            )
            .order_by(WatchlistItem.list_id.asc())
            .first()
        )
        return row[0] if row else None


def set_flag(list_id: str, symbol: str, color: str | None) -> dict:
    """Ставит/снимает цветной флажок у тикера (избранное) в конкретной строке.

    В отличие от fav_-списков (которые вычисляются из флага на UI), здесь флаг
    хранится именно у элемента конкретного watchlist-списка, поэтому он живёт
    в БД и не теряется при смене браузера.

    color=None/"" снимает флажок. Возвращает 404-сигнал (status=not_found),
    если такого элемента нет.

    fav_-списки («Красный», «Синий»…) на фронтенде вычисляются из флажков и
    сами в БД не хранятся, поэтому запрос с list_id='fav_...' перенаправляем
    в обычный список, где есть этот тикер (первый по id — детерминированно
    при дублях тикера в нескольких списках). Без этого снятие флажка из
    fav_-списка молча пропадало: элемент не находился, и флаг возвращался
    при следующей загрузке избранного из БД.
    """
    symbol = _normalize_symbol(symbol)
    if color is not None:
        color = str(color).strip().lower() or None
        if color and color not in VALID_FLAG_COLORS:
            raise ValueError(f"Недопустимый цвет флажка: {color}")
    if list_id.startswith("fav_"):
        list_id = _resolve_flag_list_id(symbol) or list_id
    with get_session() as db:
        row = (
            db.query(WatchlistItem)
            .filter(WatchlistItem.list_id == list_id, WatchlistItem.symbol == symbol)
            .first()
        )
        if not row:
            return {"status": "not_found", "list_id": list_id, "symbol": symbol}
        row.flag_color = color
        db.commit()
        return {"status": "ok", "list_id": list_id, "symbol": symbol, "flag_color": color}


def set_collapsed(list_id: str, section_symbol: str, collapsed: bool) -> dict:
    """Запоминает состояние свёрнутости раздела (SECTION:...) в БД."""
    symbol = _normalize_symbol(section_symbol)
    if not symbol.upper().startswith("SECTION:"):
        raise ValueError("collapsed можно ставить только разделам SECTION:...")
    with get_session() as db:
        row = (
            db.query(WatchlistItem)
            .filter(WatchlistItem.list_id == list_id, WatchlistItem.symbol == symbol)
            .first()
        )
        if not row:
            return {"status": "not_found", "list_id": list_id, "symbol": symbol}
        row.collapsed = bool(collapsed)
        db.commit()
        return {"status": "ok", "list_id": list_id, "symbol": symbol, "collapsed": bool(collapsed)}


def normalize_note(note: str | None) -> str | None:
    """Приводит заметку к виду для хранения в watchlist_items.note.

    Редактор «Заметки» (Quill 2) сохраняет безопасный HTML: заголовки,
    инлайн-форматы, списки, цитаты, код и ссылки. Сервер повторно фильтрует
    разметку собственным whitelist (защита от stored XSS, если запрос пришёл
    в обход фронтенда). Длина не ограничивается — сохраняется весь текст.

    Старые заметки (plain text без тегов) сохраняются как раньше: пробелы
    схлопываются, HTML-сущности декодируются. Пустая/None возвращает None.
    """
    if note is None:
        return None
    raw = str(note)
    if not _NOTE_HAS_TAG_RE.search(raw):
        # Старый формат: обычный текст (в т.ч. многострочный — как раньше,
        # схлопываем пробелы/переводы строк).
        return " ".join(html_lib.unescape(raw).split()) or None

    safe_html = _sanitize_note_html(raw)
    if not _note_visible_text(safe_html):
        return None
    return safe_html


def set_note(list_id: str, symbol: str, note: str | None) -> dict:
    """Ставит/обновляет/снимает текстовую заметку у элемента списка.

    Заметка хранится в колонке watchlist_items.note (TEXT) — тезис «почему
    слежу за тикером» живёт в БД и не теряется при смене браузера.
    note=None/"" очищает заметку. Возвращает status=not_found, если элемента нет.

    fav_-списки в БД не хранятся: запрос с list_id='fav_...' перенаправляем
    в обычный список, где есть этот тикер (та же подстраховка, что в set_flag —
    заметка редактируется и из цветовых списков «Красный», «Синий»…).
    """
    symbol = _normalize_symbol(symbol)
    cleaned = normalize_note(note)
    if list_id.startswith("fav_"):
        list_id = _resolve_flag_list_id(symbol) or list_id
    with get_session() as db:
        row = (
            db.query(WatchlistItem)
            .filter(WatchlistItem.list_id == list_id, WatchlistItem.symbol == symbol)
            .first()
        )
        if not row:
            return {"status": "not_found", "list_id": list_id, "symbol": symbol}
        row.note = cleaned
        db.commit()
        return {"status": "ok", "list_id": list_id, "symbol": symbol, "note": cleaned}


def get_all_notes() -> dict[str, str]:
    """Все непустые заметки из БД: {"list_id|SYMBOL": note}.

    Аналог get_all_flags: фронтенд получает их разом при загрузке раздела,
    чтобы показать иконки 📝 даже в списках, которые ещё не открывались
    (syncListWithDb подтягивает note и для активного списка).
    """
    with get_session() as db:
        rows = db.query(WatchlistItem).filter(WatchlistItem.note.isnot(None)).all()
        return {f"{r.list_id}|{r.symbol}": r.note for r in rows if r.note}


MARKUP_MAX_LEN = 200_000  # ~ограничение размера JSON-массива объектов разметки


def normalize_markup(markup: str | None) -> str | None:
    """Проверяет, что разметка — корректный JSON-массив, и возвращает его
    канонический вид. Пустой массив/None/'' очищает разметку (возвращает None).

    Храним только массивы — чтобы фронтенд (watchlist_chart.js) никогда не
    получал битый JSON; всё остальное считаем ошибкой ввода.
    """
    if markup is None:
        return None
    s = str(markup).strip()
    if not s or s == "[]":
        return None
    if len(s) > MARKUP_MAX_LEN:
        raise ValueError("Разметка слишком большая")
    try:
        parsed = json.loads(s)
    except (ValueError, TypeError):
        raise ValueError("Разметка должна быть JSON-массивом")
    if not isinstance(parsed, list):
        raise ValueError("Разметка должна быть JSON-массивом")
    return json.dumps(parsed, ensure_ascii=False)


def set_markup(list_id: str, symbol: str, markup: str | None) -> dict:
    """Сохраняет разметку графика тикера в колонку watchlist_items.markup.

    Разметка (уровни/отметки/текст поверх графика) живёт в БД, поэтому
    переживает смену браузера/устройства так же, как заметки.
    markup=None/""/'[]' очищает разметку. status=not_found — если элемента нет.
    """
    symbol = _normalize_symbol(symbol)
    cleaned = normalize_markup(markup)
    with get_session() as db:
        row = (
            db.query(WatchlistItem)
            .filter(WatchlistItem.list_id == list_id, WatchlistItem.symbol == symbol)
            .first()
        )
        if not row:
            return {"status": "not_found", "list_id": list_id, "symbol": symbol}
        row.markup = cleaned
        db.commit()
        return {"status": "ok", "list_id": list_id, "symbol": symbol}


def get_all_markups() -> dict[str, str]:
    """Все непустые разметки графиков из БД: {"list_id|SYMBOL": json-массив}.

    Аналог get_all_notes: фронтенд получает их разом при старте (кэш
    appState.markups), чтобы разметка графика восстановилась в новом браузере
    без localStorage — watchlist_chart.js читает кэш при отрисовке тикера.
    """
    with get_session() as db:
        rows = db.query(WatchlistItem).filter(WatchlistItem.markup.isnot(None)).all()
        return {f"{r.list_id}|{r.symbol}": r.markup for r in rows if r.markup}


def add_symbol(list_id: str, symbol: str, list_name: str | None = None) -> dict:
    """Добавляет тикер в конец списка. Повтор не добавляется (идемпотентно).

    Если списка ещё нет в таблице watchlists, он создаётся там автоматически.
    Если передан list_name — новая запись сразу получает настоящее название
    (иначе — заглушку «Новый список», которую перезапишет следующий create).

    Тикеры нормализуются к верхнему регистру (как в moex_service/portfolio_service),
    чтобы "sber" и "SBER" не создавали дубли записей.
    У заголовков разделов SECTION:... нормализуется только префикс — название
    раздела (часть после ':') сохраняется как ввёл пользователь.
    """
    ensure_list(list_id, list_name)
    symbol = symbol.strip()
    if not symbol.upper().startswith("SECTION:"):
        symbol = symbol.upper()
    else:
        symbol = "SECTION:" + symbol[8:]
    if not symbol or symbol == "SECTION:":
        raise ValueError("Пустой символ")

    with get_session() as db:
            existing = (
                db.query(WatchlistItem)
                .filter(WatchlistItem.list_id == list_id, WatchlistItem.symbol == symbol)
                .first()
            )
            if existing:
                return {"status": "exists", "list_id": list_id, "symbol": symbol}

            max_pos = db.query(WatchlistItem.position).filter(
                WatchlistItem.list_id == list_id
            ).order_by(WatchlistItem.position.desc()).first()
            next_pos = (max_pos[0] + 1) if max_pos else 0

            db.add(WatchlistItem(list_id=list_id, symbol=symbol, position=next_pos))
            db.commit()
            return {"status": "ok", "list_id": list_id, "symbol": symbol, "position": next_pos}


def remove_symbol(list_id: str, symbol: str) -> dict:
    """Удаляет тикер из списка и перенумеровывает позиции.

    Нормализация регистра та же, что и в add_symbol. Если удаляемый тикер
    был выбранным (watchlists.active_symbol), выбор сбрасывается — иначе
    в БД осталась бы ссылка на несуществующий символ (данные разошлись бы
    с состоянием UI; ровно такие рассинхроны давал и localStorage).
    """
    symbol = symbol.strip()
    if not symbol.upper().startswith("SECTION:"):
        symbol = symbol.upper()
    else:
        symbol = "SECTION:" + symbol[8:]
    with get_session() as db:
            row = (
                db.query(WatchlistItem)
                .filter(WatchlistItem.list_id == list_id, WatchlistItem.symbol == symbol)
                .first()
            )
            if not row:
                return {"status": "not_found", "list_id": list_id, "symbol": symbol}

            db.delete(row)
            db.flush()
            # перенумерация оставшихся, чтобы позиции были плотными 0..n-1
            remaining = (
                db.query(WatchlistItem)
                .filter(WatchlistItem.list_id == list_id)
                .order_by(WatchlistItem.position.asc(), WatchlistItem.id.asc())
                .all()
            )
            for i, item in enumerate(remaining):
                item.position = i
            wl = db.get(Watchlist, list_id)
            if wl is not None and wl.active_symbol == symbol:
                first_ticker = next(
                    (it.symbol for it in remaining if not it.symbol.startswith("SECTION:")),
                    None,
                )
                wl.active_symbol = first_ticker
            db.commit()
            return {"status": "ok", "list_id": list_id, "symbol": symbol}


def move_symbol(list_id: str, symbol: str, target_index: int) -> dict:
    """Перемещает один элемент списка на новую позицию (drag&drop).

    В отличие от set_order, который перезаписывает весь список снимком с
    клиента, здесь сервер сам читает актуальный порядок из БД и переставляет
    только указанный символ. Это решает две проблемы:
      1) payload не растёт с размером списка;
      2) гонка двух устройств перестаёт терять данные — изменение второго
         устройства (например, добавленный тикер) сохранится, потому что мы
         не затираем список целиком.
    target_index — позиция в списке БЕЗ перемещаемого элемента (0..len-1);
    значения вне диапазона прижимаются к краям. Позиции после перестановки
    перенумеровываются плотно 0..n-1.
    """
    symbol = _normalize_symbol(symbol or "")
    if not symbol:
        raise ValueError("Пустой символ")
    with get_session() as db:
            rows = (
                db.query(WatchlistItem)
                .filter(WatchlistItem.list_id == list_id)
                .order_by(WatchlistItem.position.asc(), WatchlistItem.id.asc())
                .all()
            )
            idx = next((i for i, r in enumerate(rows) if r.symbol == symbol), None)
            if idx is None:
                return {"status": "not_found", "list_id": list_id, "symbol": symbol}

            row = rows.pop(idx)
            try:
                pos = int(target_index)
            except (TypeError, ValueError):
                pos = idx
            pos = max(0, min(pos, len(rows)))
            rows.insert(pos, row)

            # Перенумеровываем только реально сдвинувшиеся строки;
            # flush одним коммитом — список меняется атомарно.
            for i, r in enumerate(rows):
                if r.position != i:
                    r.position = i
            db.commit()
            return {
                "status": "ok",
                "list_id": list_id,
                "symbol": symbol,
                "position": pos,
                "symbols": [r.symbol for r in rows],
            }


def move_block(list_id: str, symbols: list[str], target_index: int) -> dict:
    """Перемещает блок связанных элементов (раздел вместе с его тикерами).

    В плоском порядке раздел — это строка SECTION:<название>, а его тикеры —
    все строки до следующего раздела. Если перетащить один заголовок, тикеры
    останутся на старом месте и привяжутся к предыдущему разделу, поэтому
    клиент присылает весь блок, а сервер вырезает эти строки из актуального
    порядка БД и вставляет обратно одним куском на target_index.
    target_index — позиция в списке БЕЗ элементов блока. Порядок внутри блока
    задаёт клиент (заголовок первым). Позиции после перестановки
    перенумеровываются плотно 0..n-1.
    """
    block_symbols = []
    for s in symbols or []:
        n = _normalize_symbol(s or "")
        if n and n not in block_symbols:
            block_symbols.append(n)
    if not block_symbols:
        raise ValueError("Пустой блок")
    with get_session() as db:
            rows = (
                db.query(WatchlistItem)
                .filter(WatchlistItem.list_id == list_id)
                .order_by(WatchlistItem.position.asc(), WatchlistItem.id.asc())
                .all()
            )
            by_symbol = {r.symbol: r for r in rows}
            block = [by_symbol[s] for s in block_symbols if s in by_symbol]
            if not block:
                return {"status": "not_found", "list_id": list_id, "symbols": block_symbols}

            block_ids = {r.id for r in block}
            rest = [r for r in rows if r.id not in block_ids]
            try:
                pos = int(target_index)
            except (TypeError, ValueError):
                pos = len(rest)
            pos = max(0, min(pos, len(rest)))
            ordered = rest[:pos] + block + rest[pos:]

            for i, r in enumerate(ordered):
                if r.position != i:
                    r.position = i
            db.commit()
            return {
                "status": "ok",
                "list_id": list_id,
                "symbols": [r.symbol for r in ordered],
                "position": pos,
            }


def set_order(
    list_id: str,
    symbols: list[str],
    list_name: str | None = None,
    items: list[dict] | None = None,
) -> dict:
    """Заменяет содержимое/порядок списка на переданный (используется для drag&drop).

    Флажки, состояние свёрнутости и заметки существующих элементов сохраняются
    за строками БД (обновляется только position); новые элементы получают
    значения из items (если фронтенд передал flag_color/collapsed/note) либо
    умолчания.
    items: необязательный список {symbol, flag_color?, collapsed?, note?} —
    источник метаданных для новых/пересозданных строк.
    """
    cleaned = []
    for s in symbols:
        if not s or not s.strip():
            continue
        cleaned.append(_normalize_symbol(s))
    # map symbol -> (flag_color, collapsed, note) из расширенного payload
    meta: dict[str, tuple[str | None, bool, str | None]] = {}
    for it in (items or []):
        sym = _normalize_symbol(str(it.get("symbol", "")))
        if not sym:
            continue
        color = it.get("flag_color")
        color = str(color).strip().lower() if color else None
        if color and color not in VALID_FLAG_COLORS:
            color = None
        meta[sym] = (color, bool(it.get("collapsed")), normalize_note(it.get("note")))
    ensure_list(list_id, list_name)
    with get_session() as db:
            old = db.query(WatchlistItem).filter(WatchlistItem.list_id == list_id).all()
            old_map = {r.symbol: r for r in old}
            wanted = set(cleaned)

            for sym, row in old_map.items():
                if sym not in wanted:
                    db.delete(row)
            db.flush()

            for i, sym in enumerate(cleaned):
                row = old_map.get(sym)
                if row:
                    row.position = i
                else:
                    color, collapsed, note = meta.get(sym, (None, False, None))
                    db.add(WatchlistItem(
                        list_id=list_id, symbol=sym, position=i,
                        flag_color=color, collapsed=collapsed, note=note,
                    ))
            db.commit()
            return {"status": "ok", "list_id": list_id, "count": len(cleaned)}
