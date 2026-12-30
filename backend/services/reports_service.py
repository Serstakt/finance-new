"""Отчётность — бухгалтерская (финансовая) отчётность из PDF/ZIP/7z.

Раздел справа от FUTOI: пользователь сам загружает PDF (или ZIP/7z с PDF),
сервис находит в нём таблицы отчётности и сохраняет результат в SQLite,
фронтенд (js/reports.js) рисует вкладки и таблицы.

Парсер не привязан к конкретному эмитенту. Конфиг таблиц (_TABLE_DEFS)
ищет в тексте страницы заголовки «Отчет о прибылях и убытках», «… о
совокупном доходе», «… о движении денежных средств», «… об изменениях
в капитале» и «Бухгалтерский баланс», а колонки определяет геометрически:
в финансовых таблицах числа выровнены по правому краю, поэтому правые
края чисел образуют устойчивые кластеры-колонки. Так распознаются
2- и 3-колоночные таблицы, переносы строк в названиях статей, отступы
(иерархия статей), жирные итоги и отрицательные значения в скобках.

Страницы-сканы без текстового слоя (обычно баланс) честно помечаются
в notes — для них нужен OCR, выдумывать данные нельзя.

Хранение: распознанные таблицы лежат в БД как JSON. Исходный файл
(PDF/ZIP/7z) сохраняется рядом в колонке file_data, чтобы раздел мог отдать
его на скачивание (GET /api/reports/{id}/file); повторный разбор при
этом не нужен — таблицы уже в tables_json.
"""
from __future__ import annotations

import io
import json
import logging
import py7zr
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from statistics import median
from typing import Optional

try:  # PyMuPDF 1.24+; в старых сборках модуль назывался fitz
    import pymupdf as fitz
except ImportError:  # pragma: no cover — совместимость со старыми сборками
    try:
        import fitz
    except ImportError:  # пакет не установлен — приложение продолжает работать
        fitz = None  # разбор PDF вернёт понятную ошибку при загрузке файла

from backend.database.database import engine, get_session, safe_create_all
from backend.database.models import ReportDocument
from backend.services import report_metrics_service

safe_create_all()


def _ensure_schema() -> None:
    """Добавляет колонки, появившиеся после первых версий раздела.

    create_all() не меняет уже существующую таблицу, поэтому для баз,
    созданных до привязки отчётов к бумаге, нужен лёгкий ALTER TABLE.
    """
    with engine.begin() as connection:
        rows = connection.exec_driver_sql(
            "PRAGMA table_info(report_documents)"
        ).fetchall()
        columns = {row[1] for row in rows}
        if "ticker" not in columns:
            connection.exec_driver_sql(
                "ALTER TABLE report_documents ADD COLUMN ticker VARCHAR"
            )
        if "columns_json" not in columns:
            connection.exec_driver_sql(
                "ALTER TABLE report_documents ADD COLUMN columns_json "
                "TEXT NOT NULL DEFAULT '[]'"
            )
        # Версия парсера кэша columns_json (см. PARSER_VERSION в
        # report_metrics_service): NULL у старых загрузок — первый показ
        # таблицы компании пересоберет колонки и проставит её.
        if "columns_version" not in columns:
            connection.exec_driver_sql(
                "ALTER TABLE report_documents ADD COLUMN columns_version INTEGER"
            )
        # Исходный файл и его тип — для скачивания из раздела (у записей,
        # загруженных до появления этой колонки, файла нет: NULL).
        if "file_data" not in columns:
            connection.exec_driver_sql(
                "ALTER TABLE report_documents ADD COLUMN file_data BLOB"
            )
        if "file_kind" not in columns:
            connection.exec_driver_sql(
                "ALTER TABLE report_documents ADD COLUMN file_kind VARCHAR"
            )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_report_documents_ticker "
            "ON report_documents (ticker)"
        )


_ensure_schema()

logger = logging.getLogger(__name__)

# Ограничения загрузки (защита от «тяжёлых» файлов и zip-бомб).
MAX_UPLOAD_BYTES = 30 * 1024 * 1024
MAX_ARCHIVE_BYTES = 120 * 1024 * 1024
MAX_PDFS_PER_ARCHIVE = 8

# Таблицы, которые ищем в документе. pattern — регулярка по тексту страницы
# (регистр не важен); label — короткое имя для вкладки в интерфейсе.
# Паттерны заголовков прощают OCR-искажения сканов: «прибылях и убытках»
# читается как «прибыли или убыпже», «совокупном доходе» отъезжает от
# «отчет о» («отчет о прибыли … и прочем совокупном Доходе» — это одна
# совмещённая форма). Ложные совпадения в прозе примечаний отсеивает
# _parse_table: таблица без чисел не считается найденной.
# «отчеты о …» (мн. ч., Северсталь: «Раскрываемые … сокращенные отчеты о
# совокупном доходе») — тот же заголовок формы.
_TABLE_DEFS = (
    {
        "key": "income",
        "label": "Отчет о прибылях и убытках",
        "pattern": r"отч[её]т[ыа]?\s+о\s+прибыл\w*(?:\s+(?:и|или)\s+)?убы\w*",
        # Страницы-сканы: OCR склеивает и коверкает слова заголовка целиком
        # («сокращенныеютчеты о прибылях и убытках» — «отчеты» слиплось с
        # «сокращенные», Северсталь 1кв2026), строгий шаблон не спасает.
        # Строки самого ОПиУ читаются надежно. min_hits=3: «прибыль до
        # налога» и «прибыль за период» есть и в ОДДС косвенного метода —
        # только выручка/себестоимость/валовая прибыль отделяют ОПиУ.
        "signature": (
            r"выручка",
            r"себестоимост\w*",
            r"валов\w* прибыль",
            r"прибыль до налогообложен\w*|прибыль до налога",
            r"прибыль\w*\s+за\s+период|чистая прибыль",
            r"прибыль на акцию",
        ),
        "min_hits": 3,
    },
    {
        "key": "comprehensive",
        "label": "Отчет о совокупном доходе",
        "pattern": r"отч[её]т[ыа]?\s+о\s+(?:\S+\s+){0,6}?совокупном\s+доходе",
    },
    {
        "key": "cashflow",
        "label": "Отчет о движении денежных средств",
        "pattern": r"отч[её]т[ыа]?\s+о\s+движении\s+денежных\s+средств",
        # Страницы-сканы, у которых OCR исказил заголовок («юпўўпя о
        # ─тш¤■хэшш ─хыЄёэ√ї ёЁхдсЄв», Ленэнерго 6м2025): форма узнается
        # по строкам самой таблицы. Секции деятельности стоят не на одной
        # странице (операционная — на первой, инвестиции и финансы — на
        # продолжении), поэтому маркеры дополняются шапкой «Движение
        # денежных средств» и итоговой строкой «Чистые денежные
        # средства, полученные/использованные…».
        "signature": (
            r"операционн\w* деятельност",
            r"инвестиционн\w* деятельност",
            r"финансов\w{1,3} деятельност",
            r"движение денежных средств",
            r"чист\w* денежн\w* средств",
        ),
    },
    {
        "key": "equity",
        "label": "Отчет об изменениях в капитале",
        "pattern": r"отч[её]т[ыа]?\s+об?\s+изменениях\s+в\s+капитале",
    },
    {
        "key": "balance",
        "label": "Бухгалтерский баланс",
        # «пол\S{0,5}нии» вместо «положении»: OCR читает заголовок
        # «ОТЧЕТ О ФИНАНСОВОМ ПОЛОЖЕНИИ» с искажениями («ПОЛО>КЕНИИ»,
        # «ПОЛОКЕНИИ», «ПОПОЖЕНИИ» — ВТБ 9м2025, стр. 7-скан) — без этого
        # баланс не находится, и ключ перехватывает обзорная таблица
        # финобзора с колонками «Значение 1..N» без периодов.
        # «оmчет» — текстовый слой с латинской m на месте «т» (кривая
        # кодировка шрифта, Сургутнефтегаз 2023).
        "pattern": (
            r"бухгалтерск\w*\s+баланс"
            r"|(?:отч[её]т[ыа]?|оmчет)\s+о\s+финансовом\s+пол\S{0,5}нии"
        ),
        # То же для заголовка «оп∙щет о финансовом положении»
        # (Ленэнерго 6м2025, годовой 2025): итоговые строки баланса
        # («Итого активы / обязательства / капитал») OCR читает чисто.
        "signature": (
            r"итого\b.{0,20}актив",
            r"итого\b.{0,20}обязател",
            r"итого\b.{0,20}капитал",
        ),
    },
    {
        # Примечание о сегментах: у отчетов с ОДДС прямого метода
        # (Газпром) амортизация за период раскрыта только здесь.
        # Последняя в списке: строится после первичных форм, чтобы
        # периоды блоков сверялись с их статьями. Заголовок страницы-
        # оглавления отсеивается сам: у него нет строк с числами.
        "key": "segments",
        "label": "Сегментная информация",
        "pattern": r"сегментн\w*\s+информац\w*",
    },
)

# Подписи шапки: «За 6 мес. 2026», «на 31 декабря 2025», «Показатель»,
# «тыс. руб.» и т.п. Нужны, чтобы отличить шапку от строки-раздела,
# которая тоже может стоять над первыми данными. Проверяется только
# текстовая часть строки (без чисел): иначе статья «Остаток на 1 января
# 2026» принималась бы за шапку из-за года в названии.
_HEADER_LABEL_RE = re.compile(
    r"^\s*(?:за|на)\s|^\s*прим\.?\s|показател|стать|примечан|тыс\.|млн|руб",
    re.IGNORECASE,
)
_UNITS_RE = re.compile(
    r"\(?\s*в\s+(?:миллионах|миллиардах|тысячах|млн|млрд|тыс\.)",
    re.IGNORECASE,
)
# Единицы в OCR-шапке стоят отдельными токенами («Прим. млн руб. …») без
# «в миллионах…». На границу шапки такая строка претендовать не должна
# (в OCR-отчётах она ниже подписей колонок), но для пересчёта значений
# в млрд ₽ годится — см. _parse_table.
_UNITS_FALLBACK_RE = re.compile(r"\b(?:млн|млрд|тыс\.?)\s*руб", re.IGNORECASE)
_NUMERIC_RE = re.compile(r"^[([]?[-−–]?\d[\d\s\u00a0'’.,]*[)\]]?$")
_DIGIT_RE = re.compile(r"\d")
# Пунктуация и мусорные символы, вставленные OCR внутрь слова («сред,ств»
# вместо «средств», «ПОЛО>КЕНИИ» вместо «ПОЛОЖЕНИИ»): запятая, точка или
# знак между двумя буквами. Числа («1,5») не задеваются — вокруг цифр,
# не букв.
_INTRA_WORD_NOISE_RE = re.compile(r"(?<=[а-яёa-z])[,.>](?=[а-яёa-z])")
# Латинские двойники кириллицы (битый текстовый слой PDF, «оmчет о
# финансовом положении» — Сургутнефтегаз 2023): заменяются при denoise-
# проходе поиска заголовков, как и внутрисловная пунктуация.
_LATIN_HOMOGLYPHS = str.maketrans({
    "a": "а", "c": "с", "e": "е", "o": "о", "p": "р", "x": "х",
    "y": "у", "k": "к", "m": "м", "h": "н", "b": "в", "t": "т",
    "A": "А", "B": "В", "C": "С", "E": "Е", "H": "Н", "K": "К",
    "M": "М", "O": "О", "P": "Р", "T": "Т", "X": "Х", "Y": "У",
})
_YEAR_RE = re.compile(r"^(?:19|20)\d{2}$")
_FOOTER_RE = re.compile(r"^(?:\d{1,3}|стр\.\s*\d+|page\s*\d+)$", re.IGNORECASE)
# Подписи и примечание под таблицей: после них данных уже нет, а номер
# страницы внизу может случайно попасть в последнюю колонку.
_TABLE_END_RE = re.compile(
    r"^(?:данн|настоящ|временно\s+исполняющ|заместитель\s+генеральн"
    r"|генеральный\s+директор|главный\s+бухгалтер|председатель\s+правления"
    r"|управляющий\s+директор)\w*",
    re.IGNORECASE,
)
_DOT_LEADER_RE = re.compile(r"[\s.]{4,}\d{1,3}\s*$")
# Жирные подписи-«зонтики» над колонками (даты блоков, группы капитала):
# в отличие от строки-раздела их нельзя считать первой статьёй таблицы.
_GROUP_HEADER_RE = re.compile(
    r"январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр"
    r"|капитал|акционер|доля неконтрол",
    re.IGNORECASE,
)
# Заголовок страницы-оглавления: отдельная строка, а не слово в тексте
# («Расходы на содержание персонала» — статья ОПиУ, не оглавление).
# После слова может стоять подпись колонки («Содержание Стр.», Мосбиржа).
_TOC_TITLE_RE = re.compile(
    r"^\s*(?:содержание|оглавление|table of contents)\b\s*(?:стр\.?|page)?[^\wа-яa-z]*$",
    re.IGNORECASE,
)
# Подпись периода над строкой единиц («За три месяца, закончившихся
# 31 марта») — общая для всех колонок, даже если геометрически стоит
# над одной из них. Части заголовка («закончившихся», «30 сентября»,
# «июня») кластеризуются вместе, поэтому в шаблон входят и стемы
# месяцев. Даты и годы колонок («31 марта», «2026 года») без слов
# «за / закончившихся» остаются привязанными к своим колонкам.
_SUBTITLE_PERIOD_RE = re.compile(
    r"\bза\b.{0,40}?\b(?:мес|квартал|полугод|год)\w*"
    r"|закончивш\w*|завершивш\w*|истекш\w*"
    r"|\b(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр"
    r"|октябр|ноябр|декабр)\w*",
    re.IGNORECASE,
)
# Свой период в названии колонки: месяц/дата, «N месяцев», квартал,
# полугодие или «закончившихся». Голое «2026 года» периодом не считается —
# это только год, тип периода колонке добавляет общий префикс шапки.
_PERIOD_INFO_RE = re.compile(
    r"\b(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр"
    r"|ноябр|декабр)\w*"
    r"|\b(?:3|6|9|12)\s*мес\b|\bмесяц\w*|квартал|полугод"
    r"|закончивш\w*|завершивш\w*|истекш\w*",
    re.IGNORECASE,
)
# Отдельный год в шапке («2026», «2026 года», «2026 г.», «2025 года*»
# со сноской) — запасное название колонки, когда подписи периода
# не распознались.
_YEAR_LABEL_RE = re.compile(r"^\(?\s*(?:19|20)\d{2}\s*(?:год\w*|г\.)?[\W]*$")
# Дата в шапке («30.09.2026», «31.12.2025») — тот же запасной период:
# Совкомфлот ставит годы колонок именно датами («9 месяцев, … 30.09.2026»).
_DATE_LABEL_RE = re.compile(
    r"^\(?\s*\d{1,2}\s*[.,]\s*\d{1,2}\s*[.,]\s*(?:19|20)\d{2}\s*\)?[\W]*$"
)


@dataclass
class Token:
    """Кусок текста строки с координатами: колонки в PDF — это геометрия."""

    text: str
    x0: float
    x1: float
    y0: float
    y1: float
    size: float
    bold: bool


@dataclass
class Line:
    """Строка PDF: токены, выровненные по одной базовой линии."""

    tokens: list[Token]
    y: float
    page_width: float

    @property
    def text(self) -> str:
        return " ".join(t.text for t in self.tokens if t.text.strip())

    @property
    def label_x(self) -> float:
        return min((t.x0 for t in self.tokens), default=0.0)

    @property
    def bold(self) -> bool:
        labels = [t for t in self.tokens if not _is_number(t.text)]
        if not labels:
            return False
        return sum(1 for t in labels if t.bold) >= max(1, len(labels) // 2)


@dataclass
class Column:
    """Числовая колонка: правый край чисел и границы для отнесения."""

    right: float
    left: float
    right_bound: float


def _clean(text: str) -> str:
    """Нормализует пробелы (в т.ч. неразрывные) внутри токена."""
    return re.sub(r"\s+", " ", text.replace("\u00a0", " ")).strip()


def _is_number(text: str) -> bool:
    raw = _clean(text)
    return bool(raw) and bool(_DIGIT_RE.search(raw)) and bool(_NUMERIC_RE.match(raw))


def _is_year(text: str) -> bool:
    return bool(_YEAR_RE.match(_clean(text)))


def _span_bold(span: dict) -> bool:
    """Жирность: флаг 16 в PyMuPDF или имя шрифта с Bold/Black/Heavy."""
    if int(span.get("flags") or 0) & 16:
        return True
    font = (span.get("font") or "").lower()
    return any(word in font for word in ("bold", "black", "heavy", "semibold"))


def _page_lines(page) -> list[Line]:
    """Собирает строки страницы: символы склеиваются в токены по разрывам.

    Разрыв больше ~0.9em означает новую ячейку таблицы, обычный пробел —
    часть названия статьи («816 587» с пробелом-разделителем остаётся
    одним числом).

    Важно: сырые «строки» PyMuPDF — это структура блоков PDF, а не
    визуальные строки. В отчётностях название статьи и её числа часто
    лежат в разных блоках на одной высоте, поэтому токены со всех блоков
    дополнительно группируются по Y (одна базовая линия = одна строка).
    """
    raw = page.get_text("rawdict")
    tokens: list[Token] = []
    current: Optional[dict] = None
    pending_space = False
    for block in raw.get("blocks", []):
        if block.get("type") != 0:  # только текст, картинки пропускаем
            continue
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                size = float(span.get("size") or 10.0)
                bold = _span_bold(span)
                span_start = True

                for char in span.get("chars", []):
                    symbol = char.get("c", "")
                    bbox = char.get("bbox") or (0.0, 0.0, 0.0, 0.0)
                    if not symbol.strip():
                        if current is not None:
                            pending_space = True
                        continue

                    # Смена базовой линии — новая строка: токен завершается
                    # независимо от близости следующего куска по X (правый
                    # край числа одной строки стоит рядом с началом левого
                    # края колонки следующей).
                    if current is not None:
                        char_center = (bbox[1] + bbox[3]) / 2
                        line_gap = abs(char_center - (current["y0"] + current["y1"]) / 2)
                        if line_gap > max(2.5, current["size"] * 0.45):
                            tokens.append(Token(**_finish(current)))
                            current = None
                            pending_space = False

                    gap = bbox[0] - current["x1"] if current else None
                    if current is not None and gap is not None \
                            and gap > size * 0.9:
                        # Разрыв больше ~0.9em — новая ячейка таблицы.
                        tokens.append(Token(**_finish(current)))
                        current = None
                        pending_space = False
                    if current is None:
                        current = {
                            "text": symbol, "x0": bbox[0], "x1": bbox[2],
                            "y0": bbox[1], "y1": bbox[3], "size": size, "bold": bold,
                        }
                        pending_space = False
                        span_start = False
                        continue
                    # Продолжение токена (зазор впритык). На границе спанов
                    # разметка PDF рвет число на куски («2», «302», «522»
                    # вместо «2 302 522» — Сургутнефтегаз 2023): склеиваем
                    # только ЧИСЛА — у соседних слов зазор той же ширины,
                    # но склеенное слово ломает сопоставление статей
                    # («Итоговвыручка» вместо «Итого выручка»).
                    if span_start and not (
                        _is_number(current["text"])
                        and (symbol.isdigit() or symbol in "([)]")
                    ):
                        tokens.append(Token(**_finish(current)))
                        current = {
                            "text": symbol, "x0": bbox[0], "x1": bbox[2],
                            "y0": bbox[1], "y1": bbox[3], "size": size, "bold": bold,
                        }
                        pending_space = False
                        span_start = False
                        continue
                    if pending_space:
                        current["text"] += " "
                    current["text"] += symbol
                    current["x0"] = min(current["x0"], bbox[0])
                    current["x1"] = max(current["x1"], bbox[2])
                    current["y0"] = min(current["y0"], bbox[1])
                    current["y1"] = max(current["y1"], bbox[3])
                    pending_space = False

    if current:
        tokens.append(Token(**_finish(current)))

    tokens = [t for t in tokens if t.text]
    if not tokens:
        return []
    tokens.sort(key=lambda t: ((t.y0 + t.y1) / 2, t.x0))

    lines: list[Line] = []
    for token in tokens:
        center = (token.y0 + token.y1) / 2
        tolerance = max(2.5, token.size * 0.45)
        if lines and abs(center - lines[-1].y) <= tolerance:
            line = lines[-1]
            line.tokens.append(token)
            line.y = (line.y * (len(line.tokens) - 1) + center) / len(line.tokens)
        else:
            lines.append(Line(tokens=[token], y=center, page_width=page.rect.width))

    for line in lines:
        line.tokens.sort(key=lambda t: t.x0)
    lines.sort(key=lambda ln: ln.y)
    return lines


def _finish(token: dict) -> dict:
    token["text"] = _clean(token["text"])
    return token


def _page_text(
    lines: list[Line], denoise: bool = False,
) -> tuple[str, list[tuple[int, int, int]]]:
    """Текст страницы одной строкой + карта (начало, конец, номер строки).

    denoise=True убирает запятые и точки между буквами одного слова —
    мусор OCR («сред,ств»); позиции пересчитаны по очищенному тексту,
    поэтому _line_at продолжает указывать на верную строку.
    """
    parts: list[str] = []
    spans: list[tuple[int, int, int]] = []
    pos = 0
    for idx, line in enumerate(lines):
        text = line.text
        if not text:
            continue
        if denoise:
            text = _INTRA_WORD_NOISE_RE.sub("", text)
            # Латинские двойники кириллицы в текстовом слое («оmчет о
            # финансовом положении» — латинское m, Сургутнефтегаз 2023):
            # строгий паттерн названия формы на них не срабатывает.
            text = text.translate(_LATIN_HOMOGLYPHS)
        spans.append((pos, pos + len(text), idx))
        parts.append(text)
        pos += len(text) + 1
    return " ".join(parts), spans


def _line_at(spans: list[tuple[int, int, int]], offset: int) -> Optional[int]:
    for start, end, idx in spans:
        if start <= offset <= end:
            return idx
    return None


def _is_footer(text: str) -> bool:
    return bool(_FOOTER_RE.match(text.strip()))


def _is_toc_page(lines: list[Line]) -> bool:
    """Страница-оглавление: заголовок «СОДЕРЖАНИЕ» отдельной строкой.

    Поиск слова подстрокой по всей странице отбрасывал настоящие таблицы:
    статья «Расходы на содержание персонала и административные расходы»
    (Сбербанк) содержит «содержание», и страницы ОПиУ и ДДС выпадали
    из разбора целиком.
    """
    return any(_TOC_TITLE_RE.match(line.text) for line in lines)


def _find_heading(
    lines: list[Line], pattern: re.Pattern, denoise: bool = False,
) -> Optional[int]:
    """Индекс строки, в которой заканчивается заголовок таблицы.

    Заголовки в отчётности переносятся на 2–3 строки, поэтому ищем по
    склеенному тексту страницы. Страницы оглавления пропускаем — там
    названия всех таблиц встречаются до самих таблиц. Из нескольких
    совпадений берём то, под которым больше чисел (настоящая таблица,
    а не упоминание в сноске).

    denoise=True — второй проход по тексту с убранной пунктуацией между
    буквами: OCR вставляет ее внутрь слова («денежных сред,ств» в ОДДС
    Газпрома 6м2026) и строгий паттерн названия не находит.
    """
    text, spans = _page_text(lines, denoise=denoise)
    if not text or _is_toc_page(lines):
        return None
    # Оглавление без слова «Содержание»: несколько строк с точками-выносками.
    if sum(1 for line in lines if _DOT_LEADER_RE.search(line.text)) >= 3:
        return None

    best: Optional[tuple[int, int]] = None  # (score, line_idx)
    low = text.lower()
    for match in pattern.finditer(low):
        idx = _line_at(spans, match.end() - 1)
        if idx is None:
            continue
        line = lines[idx]
        if len(line.text) > 200:
            continue
        if _DOT_LEADER_RE.search(line.text):
            continue
        # Упоминание внутри абзаца не считаем заголовком: фраза должна
        # начинаться недалеко от начала строки.
        span_start = next((s for s, _e, i in spans if i == idx), match.start())
        if match.start() - span_start > 100:
            continue
        numbers = sum(
            1 for ln in lines[idx + 1:] for t in ln.tokens if _is_number(t.text)
        )
        if numbers < 4:
            continue
        if best is None or numbers > best[0]:
            best = (numbers, idx)
    return best[1] if best else None


def _find_statement_heading(
    lines: list[Line], definition: dict,
) -> Optional[int]:
    """Заголовок формы на странице-скане по признакам её строк.

    OCR читает названия форм так искаженно, что не спасает ни строгий
    шаблон, ни очистка пунктуации: «оп∙щет о финансовом положении»
    (Ленэнерго 6м2025), «Консолидированный °яўхет о Движении Денежных
    средств» (годовой 2025), «юпўўпя о ─тш¤■хэшш ─хыЄёэ√ї ёЁхдсЄв».
    Строки самой таблицы при этом распознаются надежно: у баланса это
    итоги «Итого активы / обязательства / капитал», у ОДДС — секции
    «операционной / инвестиционной / финансовой деятельности». Форма
    узнается по ним (нужно ≥ 2 разных признака — у страниц других форм
    и примечаний встречается максимум один), а заголовком становится
    самая длинная строка над строкой единиц: название формы всегда
    длиннее подписей-дат вокруг нее, а строки данных лежат ниже единиц.
    """
    patterns = definition.get("signature")
    if not patterns:
        return None
    if _is_toc_page(lines):
        return None
    # Оглавление без слова «Содержание» — как в _find_heading.
    if sum(1 for line in lines if _DOT_LEADER_RE.search(line.text)) >= 3:
        return None
    hits: set[int] = set()
    for line in lines:
        text = line.text.lower()
        for order, pattern in enumerate(patterns):
            if order not in hits and re.search(pattern, text, re.IGNORECASE):
                hits.add(order)
    # min_hits — для форм с широкоходовыми признаками: у ОДДС косвенного
    # метода совпадают два признака ОПиУ («прибыль до налога», «прибыль за
    # период»), поэтому ОПиУ узнается минимум по трем (Северсталь 1кв2026:
    # отсканированный ОПиУ с заголовком «сокращенныеютчеты»).
    if len(hits) < definition.get("min_hits", 2):
        return None

    units_idx = next(
        (i for i, line in enumerate(lines) if _UNITS_RE.search(line.text)),
        None,
    )
    limit = units_idx if units_idx is not None else min(len(lines), 8)
    best: Optional[int] = None
    for idx in range(min(limit, len(lines))):
        line = lines[idx]
        text = line.text.strip()
        if len(text) < 25 or _is_headerish(line) or _is_footer(text):
            continue
        # Название формы — текст без чисел («сокращённ1» OCR вставляет
        # внутрь слова, и токен числом не считается). Когда строка единиц
        # не распознана и верхней границей служат первые 8 строк, это
        # отсекает строки данных: они длиннее короткого заголовка.
        if any(_is_number(t.text) for t in line.tokens):
            continue
        if best is None or len(text) > len(lines[best].text):
            best = idx
    if best is None:
        return None
    numbers = sum(
        1 for line in lines[best + 1:] for t in line.tokens if _is_number(t.text)
    )
    if numbers < 4:
        return None
    return best


def _cluster(values: list[float], tolerance: float) -> list[list[float]]:
    if not values:
        return []
    ordered = sorted(values)
    groups: list[list[float]] = [[ordered[0]]]
    for value in ordered[1:]:
        if value - groups[-1][-1] <= tolerance:
            groups[-1].append(value)
        else:
            groups.append([value])
    return groups


def _build_columns(lines: list[Line], page_width: float) -> list[Column]:
    """Колонки по правым краям чисел: числа в финтаблицах выровнены вправо."""
    numbers = []
    for line in lines:
        numeric = [t for t in line.tokens if _is_number(t.text)]
        # Строка только из годов шапки («2026 2025 2026 2025», Северсталь
        # 9м2026) — это подписи колонок, а не данные: без этого исключения
        # годы сдвигали границы колонок и попадали в значения.
        if numeric and all(_is_year(t.text) for t in numeric):
            continue
        numbers.extend((t.x1, t.x0, t.size, t.text) for t in numeric)
    if not numbers:
        return []

    base_size = median([size for _, _, size, _ in numbers]) or 10.0
    groups = _cluster(
        [x1 for x1, _, _, _ in numbers],
        tolerance=max(5.0, base_size * 0.9),
    )

    # Слишком близкие кластеры — одна колонка (разные варианты выравнивания).
    # Вместе с координатами храним тексты: по ним отсеиваются «колонки»
    # из дат в названиях статей («Сальдо на 31 декабря 2024 г.») и номеров
    # примечаний — они тоже выровнены вправо, но данными не являются.
    merged: list[list[float]] = []
    for group in groups:
        if merged and median(group) - median(merged[-1]) < max(18.0, base_size * 2.2):
            merged[-1].extend(group)
        else:
            merged.append(list(group))

    # Кластеры-одиночки — не колонки: годы из дат в названиях статей и
    # шапке («на 31 декабря 2023»), случайные числа. Настоящая колонка
    # держит десятки значений, у «кластера» из дат 1-2 (Сургутнефтегаз
    # 2023: годы шапки давали три лишних колонки между двумя данными).
    if len(merged) > 1:
        support = max(len(g) for g in merged)
        kept = [g for g in merged if len(g) >= max(2, support * 0.1)]
        if kept:
            merged = kept

    def group_texts(group: list[float]) -> list[str]:
        texts = []
        for x1, _x0, _size, text in numbers:
            if any(abs(x1 - center) <= 0.01 for center in group):
                texts.append(_clean(text))
        return texts

    def is_data_group(texts: list[str]) -> bool:
        if not texts:
            return False
        # Доля шума — по РАЗНЫМ текстам и только годы: короткие числа бывают
        # и настоящими данными (эффект пересчета валюты «81», неконтроли-
        # рующие доли «(1)» — Северсталь 9м2026; квартал ОСД из значений
        # 16/57/73 — 1кв2026), а годы в данных не встречаются. Номера
        # примечаний и битые фрагменты отсеиваются ниже — по названию
        # колонки («Прим.») и по отсутствию периода.
        unique = set(texts)
        noise = sum(1 for text in unique if _is_year(text))
        return noise < max(1, len(unique)) * 0.5

    data_groups = [group for group in merged if is_data_group(group_texts(group))]
    finals = sorted(median(group) for group in (data_groups or merged))
    if not finals:
        return []

    # Колонка номеров примечаний («7 Продажи 2 302 522 …», Сургутнефтегаз
    # 2023): короткие числа у левого края, вдвое ближе к нему, чем к первой
    # настоящей колонке. Став первой колонкой данных, она обрезает окно
    # названий статей — названия целиком попадают «внутрь» колонки, и
    # таблица разваливается. Имена «Прим.» такой колонке не помогает:
    # заголовок над ней бывает пуст. Настоящая колонка коротких значений
    # (эффект пересчета валюты «16/81», неконтролирующие доли) стоит в
    # общем ряду колонок — вдвое ближе она не бывает.
    while len(finals) > 1 and finals[0] * 2 < finals[1]:
        first_texts = group_texts(
            min(merged, key=lambda g: abs(median(g) - finals[0])),
        )
        if all(re.fullmatch(r"\d{1,2}", t) for t in first_texts):
            finals.pop(0)
        else:
            break
    if not finals:
        return []

    # Левый край первой колонки — по числам, которые к ней действительно
    # относятся (иначе годы/номера страниц сместили бы границу названий).
    limit = max(10.0, base_size * 1.4)
    first_column_lefts = [
        x0 for x1, x0, _size, _text in numbers if abs(x1 - finals[0]) <= limit
    ]
    first_left = min(first_column_lefts) if first_column_lefts else finals[0] - 60

    columns: list[Column] = []
    for i, right in enumerate(finals):
        left = first_left - 8 if i == 0 else (finals[i - 1] + right) / 2
        right_bound = page_width if i == len(finals) - 1 else (right + finals[i + 1]) / 2
        columns.append(Column(right=right, left=left, right_bound=right_bound))
    return columns


def _column_index(columns: list[Column], token: Token) -> Optional[int]:
    """Колонка для числа — по правому краю (у чисел он выровнен)."""
    best: Optional[int] = None
    best_dist = float("inf")
    for idx, column in enumerate(columns):
        dist = abs(token.x1 - column.right)
        if dist < best_dist:
            best, best_dist = idx, dist
    if best is not None and best_dist <= max(12.0, token.size * 1.4):
        return best
    # Фолбэк — по центру токена внутри границ колонки (числа с «руб.» и т.п.).
    center = (token.x0 + token.x1) / 2
    for idx, column in enumerate(columns):
        if column.left <= center <= column.right_bound:
            return idx
    return None


def _label_of(line: Line, columns: list[Column]) -> str:
    """Название статьи — текст левее первой числовой колонки.

    Числа внутри названия («Сальдо на 31 декабря 2024 г.») сохраняем:
    они стоят вплотную к словам. Одиночные числа далеко справа (номера
    примечаний) в название не попадают.
    """
    limit = columns[0].left + 2
    parts: list[str] = []
    for index, token in enumerate(line.tokens):
        if token.x1 > limit:
            continue
        if not _is_number(token.text):
            parts.append(token.text)
            continue
        neighbours = line.tokens[max(0, index - 1):index] + line.tokens[index + 1:index + 2]
        adjacent = any(
            not _is_number(other.text)
            and min(abs(other.x0 - token.x1), abs(token.x0 - other.x1))
            <= max(4.0, token.size * 2.0)
            for other in neighbours
        )
        if adjacent:
            parts.append(token.text)
    return " ".join(parts).strip()


def _header_column(columns: list[Column], token: Token) -> Optional[int]:
    """Колонка для подписи шапки: подписи бывают по центру, а не вправо.

    Допуск шире, чем у чисел: расстояние между колонками делится пополам,
    поэтому подпись «Нераспределенная прибыль» попадает в свою колонку,
    даже если её правый край не совпадает с правым краем чисел.
    """
    gaps = [columns[i + 1].right - columns[i].right for i in range(len(columns) - 1)]
    tolerance = (min(gaps) / 2 + 12) if gaps else 60.0

    best = min(range(len(columns)), key=lambda i: abs(token.x1 - columns[i].right))
    if abs(token.x1 - columns[best].right) <= tolerance:
        return best

    center = (token.x0 + token.x1) / 2
    for i, column in enumerate(columns):
        if column.left <= center <= column.right_bound:
            return i
    return None


def _is_headerish(line: Line) -> bool:
    """Похожа ли строка на шапку таблицы (а не на статью или раздел).

    Шапка — это подписи периодов («За 6 мес. 2026», «на 31 декабря 2025»),
    заголовок столбца названий («Показатель»), строка единиц измерения
    («(в миллионах рублей)») или строка только из годов («2026 2025»).
    """
    text = line.text.strip()
    if not text:
        return True
    if _UNITS_RE.search(text):
        return True

    numeric = [t for t in line.tokens if _is_number(t.text)]
    if numeric and len(numeric) == len(line.tokens):
        # Только числа: годы шапки («2026 2025») или короткие подписи.
        return all(_is_year(t.text) or len(_clean(t.text)) <= 2 for t in numeric)
    if numeric and all(_is_year(t.text) for t in numeric):
        # Числа строки — только годы («2026 г. 31 Декабря», «(не
        # аудировано) 2025 г.»): это шапка, а не статья с данными.
        return True

    # Дата в начале строки («31 марта 2026 г.», «(30 июня 2026)») —
    # подпись колонки: в названиях статей день с месяцем в начале не
    # встречается. Без этого строка «31 марта 2026 г.» с годом внутри
    # колонки (ВТБ, баланс-скан) считается первой строкой данных, и
    # подписи колонок ниже строки единиц не попадают в шапку — у колонок
    # остаются только общие подписи заголовка («на 31 марта 2026 года
    # и 31 декабря 2025 года») и обе колонки получают один период.
    if re.match(
        r"^\(?\s*\d{1,2}\s+(?:январ|феврал|март|апрел|ма[йя]|июн|июл"
        r"|август|сентябр|октябр|ноябр|декабр)\w*",
        text,
        re.IGNORECASE,
    ):
        return True

    label = " ".join(t.text for t in line.tokens if not _is_number(t.text))
    return bool(_HEADER_LABEL_RE.search(label))


def _data_start(
    lines: list[Line],
    columns: list[Column],
    min_index: int = 0,
) -> Optional[int]:
    """Первая строка с данными: есть название статьи и хотя бы одно число.

    min_index — не искать выше строки единиц измерения: над ней стоит
    подзаголовок документа («за шесть месяцев, закончившихся 30 июня
    2025 г. (не прошедший аудит)»), который похож на данные из-за года.
    """
    for idx in range(min_index, len(lines)):
        line = lines[idx]
        if _is_headerish(line):
            continue
        label = _label_of(line, columns)
        if not label:
            continue
        if any(
            _column_index(columns, t) is not None
            for t in line.tokens if _is_number(t.text)
        ):
            return idx
    return None


def _header_names(
    header_lines: list[Line],
    columns: list[Column],
    fallback_years: dict[int, str],
    ocr: bool = False,
    subtitle_lines: Optional[list[Line]] = None,
) -> tuple[str, list[str]]:
    """Названия колонок из шапки таблицы.

    Шапка в отчётности многоуровневая: над колонками стоят общие подписи
    («За шесть месяцев, закончившихся», «30 июня»), а на нижнем уровне —
    годы или названия колонок капитала. Поэтому:
      * общий текст, растянутый над несколькими колонками, становится
        префиксом названий всех колонок;
      * остальные подписи накапливаются по своим колонкам сверху вниз —
        так «Капитал, относящийся» + «к акционерам» + «ПАО «НОВАТЭК»»
        складываются в целое название.

    subtitle_lines — строки-подзаголовки НАД строкой единиц измерения
    (Сбербанк ставит туда «За три месяца, закончившихся 31 марта» и даты
    колонок): подписи периода становятся общим префиксом, даты и годы
    привязываются к своим колонкам геометрически.
    """
    subtitle_lines = subtitle_lines or []
    left_parts: list[str] = []
    shared: list[str] = []
    per_column: list[list[str]] = [[] for _ in columns]
    table_left = columns[0].left
    table_width = max(1.0, columns[-1].right - columns[0].left)

    def add_group(group: dict) -> None:
        """Отнести подпись-группу к колонке, префиксу или левой колонке."""
        text = group["text"].rstrip(':').strip()
        if not text:
            return
        if (
            group.get("_shared")
            or (group["x1"] - group["x0"]) > table_width * 0.75
        ):
            if text not in shared:
                shared.append(text)
            return
        # Подпись может охватывать несколько колонок («За три месяца» над
        # парой «2026 / 2025») — тогда она входит в названия всех колонок,
        # с которыми перекрывается.
        overlapped = [
            i for i, column in enumerate(columns)
            if column.left < group["x1"] and column.right > group["x0"]
        ]
        if len(overlapped) > 1:
            for index in overlapped:
                if text not in per_column[index]:
                    per_column[index].append(text)
            return
        # Подписи периодов прижаты к своей колонке — смотрим на правый
        # край с широким допуском, как у чисел.
        token = Token(
            text=text, x0=group["x0"], x1=group["x1"],
            y0=group["y0"], y1=group["y1"], size=group["size"], bold=False,
        )
        index = _header_column(columns, token)
        if index is None:
            if group["x1"] <= table_left:
                left_parts.append(text)
            return
        if text not in per_column[index]:
            per_column[index].append(text)

    # Группы-подписи: подзаголовки над единицами идут первыми (сверху
    # вниз), затем шапка под строкой единиц — порядок накопления названий.
    raw_groups: list[tuple[str, dict]] = []
    for origin, lines_in in (("subtitle", subtitle_lines), ("header", header_lines)):
        for line in lines_in:
            if _UNITS_RE.search(line.text):
                continue
            if all(_is_number(t.text) for t in line.tokens):
                continue

            # OCR отдаёт подпись по словам («30», «июня», «2026», «г.»).
            # Склеиваем слова подписи в группу по небольшим пробелам —
            # иначе «30» уезжает в соседнюю колонку примечаний, а «31» —
            # в предыдущую. В текстовом слое склеивать нельзя: там пробел
            # между словами разделяет колонки.
            groups: list[dict] = []
            for token in line.tokens:
                if groups and ocr:
                    previous = groups[-1]
                    gap = token.x0 - previous["x1"]
                    if gap <= max(2.0, token.size * 1.2):
                        previous["text"] += " " + token.text
                        previous["x1"] = max(previous["x1"], token.x1)
                        previous["y0"] = min(previous["y0"], token.y0)
                        previous["y1"] = max(previous["y1"], token.y1)
                        continue
                groups.append({
                    "text": token.text,
                    "x0": token.x0, "x1": token.x1,
                    "y0": token.y0, "y1": token.y1,
                    "size": token.size,
                })
            for group in groups:
                group["_origin"] = origin
                raw_groups.append((origin, group))

    # Периодные подписи кластеризуем по перекрытию по X: слова одного
    # заголовка («За шесть месяцев,» + «закончившихся 30 июня») образуют
    # группу над своей парой колонок. Подзаголовок над строкой единиц и
    # подписи под ней кластеризуем раздельно: у ВТБ подзаголовок («за три
    # месяца И девять месяцев, закончившихся 30 сентября») — один токен
    # на всю ширину таблицы, и при общей кластеризации он поглотил бы
    # подписи пар («За три месяца,» / «За девять месяцев,»), склеив
    # квартал с девятью месяцами. Один подзаголовок на таблицу — общий
    # префикс всех колонок (Сбербанк 3м2026: «За три месяца, …» прижата
    # к правой колонке); подписи из шапки под единицами всегда
    # привязываются к своей паре.
    for pass_origin in ("subtitle", "header"):
        clusters: list[dict] = []
        for origin, group in raw_groups:
            if origin != pass_origin or not _SUBTITLE_PERIOD_RE.search(group["text"]):
                continue
            # Баннер на всю ширину таблицы — это подзаголовок документа
            # («за три и шесть месяцев, закончившихся 30 июня 2026»), не
            # подпись пары колонок. Если строка единиц не распозналась
            # (OCR читает «в» как «6»), такой баннер оказывается в шапке
            # и, участвуя в кластеризации, склеивает все пары колонок в
            # одну — «за три месяца» прилипает к «за шесть месяцев».
            if (group["x1"] - group["x0"]) > table_width * 0.75:
                group["_shared"] = True
                continue
            best: Optional[tuple[float, dict]] = None
            for cluster in clusters:
                overlap = (
                    min(cluster["x1"], group["x1"]) - max(cluster["x0"], group["x0"])
                )
                if overlap > -3.0 and (best is None or overlap > best[0]):
                    best = (overlap, cluster)
            if best is None:
                clusters.append({
                    "x0": group["x0"], "x1": group["x1"], "groups": [group],
                })
            else:
                cluster = best[1]
                cluster["x0"] = min(cluster["x0"], group["x0"])
                cluster["x1"] = max(cluster["x1"], group["x1"])
                cluster["groups"].append(group)
        for cluster in clusters:
            if len(clusters) == 1 and pass_origin == "subtitle":
                for group in cluster["groups"]:
                    group["_shared"] = True
                continue
            text = " ".join(g["text"] for g in cluster["groups"]).strip()
            overlapped = [
                i for i, column in enumerate(columns)
                # Допуск справа: заголовок выровнен по правому краю своей
                # пары колонок, и его самое левое слово может начинаться
                # на доли пункта правее правого края левой колонки пары
                # (Сбербанк 9м2026: 502.2 против 502.1).
                if column.left < cluster["x1"] and column.right > cluster["x0"] - 6.0
            ]
            if overlapped:
                for index in overlapped:
                    if text not in per_column[index]:
                        per_column[index].append(text)
                for group in cluster["groups"]:
                    group["_done"] = True
            # Заголовок не перекрывает ни одной колонки — add_group сам
            # решит (правый край с допуском или левая колонка).

    for _origin, group in raw_groups:
        if group.get("_done"):
            continue
        add_group(group)

    prefix = " ".join(shared).strip()
    names: list[str] = []
    for i, parts in enumerate(per_column):
        name = re.sub(r"\s+", " ", " ".join(parts)).strip()
        # Общий префикс шапки («за девятимесячный период, завершившийся
        # 30 сентября 2026 г.») нужен колонкам без своего года — иначе
        # он перебивает тип и год самой колонки («за три месяца … 2025»).
        # Префикс без года («За три месяца, закончившихся 31 марта»)
        # дополняет и колонку с годом, если в её названии нет своего
        # периода: год колонки сохраняется, тип периода добавляет префикс.
        if (
            prefix and prefix not in name
            and (
                not re.search(r"\b(?:19|20)\d{2}\b", name)
                or (
                    not re.search(r"\b(?:19|20)\d{2}\b", prefix)
                    and not _PERIOD_INFO_RE.search(name)
                )
            )
        ):
            name = f"{prefix} {name}".strip()
        if not name:
            name = fallback_years.get(i, f"Значение {i + 1}")
        elif fallback_years.get(i):
            # Год добавляем, если его ещё нет (цифры «30 июня» — не год).
            # Северсталь 9м2026: общий префикс «за девять месяцев, … 30
            # сентября 2026 и 2025 года» содержит годы ВСЕХ колонок, а
            # свой год колонки стоит в шапке отдельной строкой. Ищем год
            # после префикса: иначе каждой колонке достанется последний
            # год префикса (2025) и текущий период склеится со
            # сравнительным.
            tail = (
                name[len(prefix):] if prefix and name.startswith(prefix) else name
            )
            if not re.search(r"\b(?:19|20)\d{2}\b", tail):
                name = f"{name} {fallback_years[i]}".strip()
        names.append(re.sub(r":\s*$", "", name).strip())

    left_name = " ".join(left_parts).strip()
    # В левой колонке ожидается «Показатель»/«Статья»; длинная фраза здесь —
    # это общая подпись блока, а не заголовок столбца названий.
    if not re.match(r"^(показател|стать|наименован)", left_name, re.IGNORECASE):
        left_name = "Показатель"
    return left_name, names


def _next_content(lines: list[Line], start: int) -> Optional[Line]:
    for line in lines[start:]:
        if line.text.strip():
            return line
    return None


def _set_indents(rows: list[dict]) -> None:
    """Проставляет уровень отступа статьи (иерархия «Итого → подстатьи»)."""
    if not rows:
        return
    base = min(row["_x"] for row in rows)
    offsets = sorted({round(row["_x"] - base, 1) for row in rows if row["_x"] - base > 2.0})
    step = min(offsets) if offsets else 12.0
    for row in rows:
        level = 0 if row.get("section") else int(round((row["_x"] - base) / max(step, 1.0)))
        row["indent"] = max(0, min(level, 5))
        row.pop("_x", None)


def _parse_rows(row_lines: list[Line], columns: list[Column]) -> list[dict]:
    """Строки таблицы по готовой геометрии колонок (данные, разделы, переносы)."""
    rows: list[dict] = []
    pending_label: Optional[str] = None
    pending_x: Optional[float] = None
    pending_section = ""

    for offset, line in enumerate(row_lines):
        label = _label_of(line, columns)

        cells: list[Optional[str]] = [None] * len(columns)
        for token in (t for t in line.tokens if _is_number(t.text)):
            index = _column_index(columns, token)
            if index is None:
                continue
            cells[index] = (cells[index] + " " + token.text) if cells[index] else token.text

        has_cells = any(cells)
        if not label and not has_cells:
            continue

        # OCR иногда выносит «г.» из даты в названии на отдельную строку.
        if (
            not has_cells
            and rows
            and not rows[-1]["section"]
            and re.fullmatch(r"[гГ]\.?,?", label)
        ):
            rows[-1]["label"] = f"{rows[-1]['label']} {label}".strip()
            continue

        # Номер страницы внизу («9», «стр. 6») — таблица закончилась. Раньше
        # такая строка попадала в данные отдельной строкой «—».
        if not label and line.text.strip().isdigit():
            break
        if not has_cells and _is_footer(line.text):
            break
        if _TABLE_END_RE.search(label) or _TABLE_END_RE.search(line.text.strip()):
            break

        if not has_cells:
            # Строка без чисел — либо раздел, либо перенос названия статьи
            # на следующую строку. Перенос: следующая строка с данными
            # начинается со строчной буквы (или с того же отступа).
            next_line = _next_content(row_lines, offset + 1)
            next_numbers = False
            next_label = ""
            if next_line is not None:
                next_label = _label_of(next_line, columns)
                next_numbers = any(
                    _column_index(columns, t) is not None
                    for t in next_line.tokens if _is_number(t.text)
                )
            if next_numbers and next_label and next_label[0].islower():
                pending_label = f"{pending_section} {label}".strip()
                pending_x = line.label_x
                pending_section = ""
                continue
            # Многострочный заголовок раздела («За шесть месяцев,
            # закончившихся» + «30 июня 2025 г.») склеиваем в одну строку,
            # но только если вторая строка не начинает новую статью.
            if (
                next_line is not None
                and not next_numbers
                and (not next_label or not next_label[0].isupper())
            ):
                pending_section = f"{pending_section} {label}".strip()
                continue
            rows.append({
                "label": f"{pending_section} {label}".strip(),
                "indent": 0,
                "bold": True,
                "section": True,
                "cells": [],
                "_x": line.label_x,
            })
            pending_section = ""
            pending_label = None
            continue

        label_x = line.label_x
        if pending_label:
            label = f"{pending_label} {label}".strip()
            if pending_x is not None:
                label_x = pending_x
            pending_label = None
        rows.append({
            "label": label or "—",
            "indent": 0,
            "bold": line.bold,
            "section": False,
            "cells": cells,
            "_x": label_x,
        })

    # Сноски после последней строки с данными в таблицу не входят.
    while rows and rows[-1]["section"]:
        rows.pop()
    if not any(row["cells"] for row in rows):
        return []

    _set_indents(rows)
    return rows


def _parse_continuation(
    lines: list[Line],
    heading_idx: int,
    columns: list[Column],
) -> list[dict]:
    """Строки продолжения таблицы по колонкам с её первой страницы.

    Продолжение («… (продолжение)») повторяет тот же шаблон, но шапка
    может распознаться с другим числом колонок (например, без «Прим.»).
    Поэтому строки режем по геометрии базовой страницы.
    """
    zone = lines[heading_idx + 1:]
    if not zone:
        return []
    units_index = next(
        (i for i, line in enumerate(zone) if _UNITS_RE.search(line.text)),
        None,
    )
    start = _data_start(
        zone, columns,
        min_index=(units_index + 1) if units_index is not None else 0,
    )
    if start is None:
        return []
    return _parse_rows(zone[start:], columns)


def _parse_table(
    lines: list[Line],
    heading_idx: int,
    page_number: int,
    definition: dict,
    ocr: bool = False,
) -> Optional[dict]:
    """Разбирает таблицу ниже заголовка на строки и колонки."""
    heading_line = lines[heading_idx]
    zone = lines[heading_idx + 1:]
    if not zone:
        return None

    # Название таблицы переносится на несколько строк, а шаблон названия
    # заканчивается в его середине («…отчет о прибылях и убытках и прочем /
    # совокупном доходе за три и шесть месяцев, закончившихся 30 июня…»,
    # Т-Банк). Строки-продолжения начинаются со строчной буквы и не содержат
    # чисел — забираем их в заголовок, иначе хвост с «за три и шесть
    # месяцев» попадает в шапку колонок и склеивает квартал с полугодием.
    heading_parts = [heading_line]
    while (
        zone
        and len(heading_parts) < 4
        and (tail_text := zone[0].text.strip())
        and tail_text[:1].islower()
        and not any(_is_number(t.text) for t in zone[0].tokens)
        and not _UNITS_RE.search(tail_text)
        and not heading_parts[-1].text.rstrip().endswith((".", ":", "!", "?"))
    ):
        heading_parts.append(zone.pop(0))
    if len(heading_parts) > 1:
        heading_line = Line(
            tokens=[t for part in heading_parts for t in part.tokens],
            y=heading_parts[0].y,
            page_width=heading_parts[0].page_width,
        )

    columns = _build_columns(zone, heading_line.page_width)
    if not columns:
        return None

    # Строка единиц измерения отделяет подзаголовок документа от шапки
    # таблицы: над ней стоит «за шесть месяцев, закончившихся 30 июня
    # 2025 г. (не прошедший аудит)», ниже — только подписи колонок.
    units_index: Optional[int] = None
    for index, line in enumerate(zone):
        if _UNITS_RE.search(line.text):
            units_index = index
            break

    start = _data_start(
        zone, columns,
        min_index=(units_index + 1) if units_index is not None else 0,
    )
    if start is None:
        return None

    # Шапка — подписи колонок над первыми данными. Между шапкой и данными
    # может стоять строка-раздел («Выручка от реализации»): она относится
    # к строкам таблицы, а не к названиям колонок. Строки выше единиц
    # измерения (заголовок и подзаголовок документа) в таблицу не входят.
    pre_data = zone[:start]
    lower_bound = (units_index + 1) if units_index is not None else 0
    header_lines: list[Line] = []
    pre_rows: list[Line] = []
    for index, line in enumerate(pre_data):
        if index < lower_bound:
            continue
        if _is_headerish(line):
            header_lines.append(line)
            continue
        # Строка-раздел стоит у левого края. Жирные/нежирные подписи блоков
        # (даты, «капитал, относящийся к акционерам») — это шапка.
        if (
            line.label_x <= columns[0].left
            and not _GROUP_HEADER_RE.search(line.text)
        ):
            pre_rows.append(line)
        else:
            header_lines.append(line)
    row_lines = pre_rows + zone[start:]
    units = zone[units_index].text if units_index is not None else ""
    if not units:
        # OCR-шапка: единицы стоят токенами «млн руб.» среди подписей
        # колонок, а граница данных может пройти выше них (мусорная строка
        # с годом). Смотрим шапку и первые строки «данных».
        for line in header_lines + pre_rows + row_lines[:3]:
            if _UNITS_FALLBACK_RE.search(line.text):
                units = line.text
                break

    # Сбербанк и часть других банков ставят подписи периодов НАД строкой
    # единиц («За три месяца, закончившихся 31 марта», даты и годы колонок),
    # а годы — прямо на строке единиц. В шапку ниже единиц такие строки
    # не попадают, поэтому передаём их в названия колонок отдельно.
    subtitle_lines = zone[:units_index] if units_index is not None else []

    # Годы в шапке («2026 2025», «2026 года 2025 года» — в том числе на
    # строке единиц) — запасные названия колонок, если подписи не нашлись.
    fallback_years: dict[int, str] = {}
    header_source_lines = subtitle_lines + header_lines + (
        [zone[units_index]] if units_index is not None else []
    )
    # Строка только из годов («2026 2025 2026 2025», Северсталь 9м2026):
    # год стоит у ЛЕВОГО края своей колонки, вдали от правого края данных,
    # поэтому привязываем по ЦЕНТРУ токена внутри границ колонки — по
    # правому краю с допуском ±47pt год уезжает в соседнюю колонку, и
    # текущий период склеивается со сравнительным.
    for line in header_source_lines:
        if len(line.tokens) >= 2 and all(
            _is_year(t.text) for t in line.tokens
        ):
            for token in sorted(line.tokens, key=lambda t: t.x0):
                center = (token.x0 + token.x1) / 2
                index = next(
                    (i for i, column in enumerate(columns)
                     if column.left <= center <= column.right_bound),
                    None,
                )
                if index is None:
                    index = min(
                        range(len(columns)),
                        key=lambda i: abs(token.x1 - columns[i].right),
                    )
                fallback_years.setdefault(index, token.text)
    for line in header_source_lines:
        if line.tokens and len(line.tokens) >= 2 and all(
            _is_year(t.text) for t in line.tokens
        ):
            continue
        for token in line.tokens:
            if not (_YEAR_LABEL_RE.match(token.text)
                    or _DATE_LABEL_RE.match(token.text)):
                continue
            index = _header_column(columns, token)
            if index is not None:
                fallback_years.setdefault(index, token.text)

    left_name, column_names = _header_names(
        header_lines, columns, fallback_years, ocr=ocr,
        subtitle_lines=subtitle_lines,
    )

    rows = _parse_rows(row_lines, columns)

    # Строка из одних тире с числами — потерянная OCR подпись итога
    # секции (Северсталь 9м2026: «— | 314 875 …» под заголовком
    # «Выручка» и строками «от продажи третьим / связанным сторонам» —
    # без наследования выручкой становится продажа связанным сторонам).
    # Название наследуется от ближайшей (в пределах 4 строк) строки без
    # ячеек, чье название лучше всего соответствует статьям каталога:
    # итог секции точнее описывается ее заголовком («Выручка»), чем
    # широкой подстрокой («от продажи связанным сторонам»).
    for row_index, row in enumerate(rows):
        row_label = str(row.get("label") or "").strip()
        row_cells = row.get("cells") or []
        if not row_label or not row_cells \
                or not re.fullmatch(r"[-−–‐‑—\s]+", row_label) \
                or not any(str(c or "").strip() for c in row_cells):
            continue
        best: Optional[tuple[int, str]] = None
        for j in range(max(0, row_index - 4), row_index):
            prev = rows[j]
            prev_cells = prev.get("cells") or []
            if any(str(c or "").strip() for c in prev_cells):
                continue
            prev_label = str(prev.get("label") or "").strip()
            if not prev_label:
                continue
            priority = report_metrics_service.best_metric_priority(prev_label)
            if priority is not None and (best is None or priority < best[0]):
                best = (priority, prev_label)
        if best is not None:
            row["label"] = best[1]

    # Колонка «Примечания» (номера примечаний к статьям) — не данные
    # отчётности: в таблице она только мешает. OCR читает её как «Прим.»,
    # а общий префикс шапки («за девять месяцев, … года Прим.», Северсталь
    # 9м2026) уводит «прим.» с начала названия — ищем по границе слова.
    # «Приме- чания» (Норникель 2025): заголовок «Приме-» уходит в общий
    # префикс, у колонки остается «чания» — слово узнаем и по хвосту.
    def _is_notes_column(name: object) -> bool:
        text = str(name or "")
        if re.search(
            r"примечан|чания|(?:^|\s)прим\.?(?:\s|$)|(?:^|\s)стр\.?\s*\d",
            text, re.IGNORECASE,
        ):
            return True
        compact = re.sub(r"[\s\u00a0]*-\s*", "", text)
        return bool(re.search(r"примечан", compact, re.IGNORECASE))

    keep = [
        i for i, name in enumerate(column_names)
        if not _is_notes_column(name)
    ]
    if keep and len(keep) < len(column_names):
        column_names = [column_names[i] for i in keep]
        for row in rows:
            if row["cells"]:
                row["cells"] = [row["cells"][i] for i in keep]

    return {
        "key": definition["key"],
        "title": definition["label"],
        "raw_title": heading_line.text,
        "page": page_number,
        "units": units,
        "columns": [left_name] + column_names,
        "rows": rows,
        # Индексы колонок, оставшихся после отбрасывания «Прим.» — нужны,
        # чтобы так же отфильтровать строки продолжения таблицы.
        "_keep": keep,
    }


def _scan_pages(pages: list[list[Line]]) -> list[int]:
    """Номера страниц без текстового слоя (сканы) — 1-based."""
    return [i + 1 for i, lines in enumerate(pages) if not lines]


# Страница с вырожденным текстовым слоем: строк мало, и цифр в них
# немного. Настоящая страница с таблицей держит десятки строк и сотни
# цифр; «вырожденная» — это скан, у которого текстовым слоем остался
# только колонтитул («ПАО «НОВАТЭК»» над таблицей-картинкой) или шапка
# отчета, либо страница с битой кодировкой шрифта, из которой таблица
# не собирается. Такой слой таблицу не даст — страницу нужно распознать
# OCR, как и полностью пустую.
_PAGE_SUSPECT_LINES = 6
_PAGE_SUSPECT_DIGITS = 24


def _page_needs_ocr(lines: list[Line]) -> bool:
    """Пустая или почти пустая страница: контент лежит картинкой."""
    if not lines:
        return True
    if len(lines) > _PAGE_SUSPECT_LINES:
        return False
    digits = sum(
        sum(ch.isdigit() for ch in token.text)
        for line in lines for token in line.tokens
    )
    return digits < _PAGE_SUSPECT_DIGITS


def _toc_entries(pages: list[list[Line]]) -> dict[int, str]:
    """Страница -> название раздела по оглавлению (если оно есть в PDF)."""
    for lines in pages[:8]:
        if not _is_toc_page(lines):
            continue
        mapping: dict[int, str] = {}
        for line in lines:
            match = re.match(r"(.+?)[\s.]{1,}(\d{1,3})\s*$", line.text)
            if match:
                title = _clean(match.group(1))
                if title:
                    mapping[int(match.group(2))] = title
        if mapping:
            return mapping
    return {}


# =============================================================================
# OCR СТРАНИЦ-СКАНОВ
#
# Многие эмитенты публикуют отчётность сканом (текстового слоя нет —
# например, Интер РАО). Для таких страниц используется встроенный OCR
# Windows (Windows.Media.Ocr, языковой пакет «ru»), вызываемый через
# services/ocr.ps1: страница рендерится в PNG, слова возвращаются с
# координатами и попадают в тот же табличный парсер, что и текстовый слой.
#
# Если OCR недоступен (не Windows / нет языкового пакета) — раздел честно
# сообщает, что нужен OCR, и продолжает работать с текстовыми страницами.
# =============================================================================
_OCR_SCRIPT = Path(__file__).with_name("ocr.ps1")
# Windows OCR нестабилен к масштабу рендера: на одной и той же странице
# 300 dpi может дочитать ячейку, потерянную на 600, и наоборот (Мосбиржа
# 3 кв. 2026: «Расходы на персонал» за квартал читается на 300/600, но
# не на 400/500). Страницы-сканы распознаются на ДВУХ плотностях, из
# результатов выбирается чтение с бо́льшим числом распознанных цифр.
_OCR_DPIS = (300, 600)
_OCR_ALT_SUFFIX = "x"
# Скан-копии промежуточных МСФО-отчетов часто длиннее 24 страниц
# (аудиторские заключения ~40: текстовая часть + все формы), а ОПиУ
# стоит ближе к концу — обрезка раньше отрезала саму нужную форму.
_OCR_MAX_PAGES = 40
# Базовый бюджет OCR; для больших пачек растет из расчета ~10 с на
# страницу (каждая рендерится в двух плотностях и узнается одной
# очередью PowerShell). Без этого 40 страниц упираются в таймаут и
# роняют распознавание всех страниц разом.
_OCR_TIMEOUT = 240
_OCR_TIMEOUT_PER_PAGE = 10
_OCR_NUM_CHARS = set("0123456789()[]-−–—.,%'’ \u00a0")
# OCR путает цифры с похожими буквами («3 193 878» → «з 193 878»).
# Одиночный токен-двойник нормализуем до склейки числовых токенов,
# иначе «з» не приклеивается и число теряет старший разряд. Латинские
# двойники (o→0, l→1) встречаются в латинизированном шрифте отчетов
# («23 058,o» вместо «23 058,0», Мосбиржа).
_OCR_DIGIT_LOOKALIKES = {
    "з": "3", "З": "3",
    "о": "0", "О": "0", "o": "0", "O": "0",
    "б": "6", "Б": "6",
    "l": "1", "I": "1",
}


def _ocr_supported() -> bool:
    return sys.platform == "win32" and _OCR_SCRIPT.exists()


def _ocr_numeric(text: str) -> bool:
    """Похоже ли слово OCR на число (включая половину «(416» / «623)»)."""
    raw = text.strip()
    return bool(raw) and any(ch.isdigit() for ch in raw) and all(
        ch in _OCR_NUM_CHARS for ch in raw
    )


def _ocr_fix_digits(text: str) -> str:
    """Буква-двойник цифры внутри числового слова (ВТБ: «38 018,з»).

    Одиночные слова-двойники чинит соседний контекст при склейке, внутри
    слова цифру подставляем, только если после неё слово целиком
    становится числом: «ООО» и прочие слова из букв-двойников без
    настоящей цифры не трогаем.
    """
    if len(text) <= 1 or not any(ch.isdigit() for ch in text):
        return text
    fixed = "".join(_OCR_DIGIT_LOOKALIKES.get(ch, ch) for ch in text)
    return fixed if all(ch in _OCR_NUM_CHARS for ch in fixed) else text


def _ocr_page_lines(
    raw_lines: list[dict],
    scale: float,
    page_width: float,
) -> list[Line]:
    """Слова OCR -> строки/токены в координатах PDF.

    OCR отдаёт числа по частям («430» + «059»), поэтому соседние
    числовые слова склеиваются обратно в одну ячейку. Группировка по Y
    нужна потому, что OCR часто кладёт числа правой колонки в отдельную
    «строку» — парсеру же нужна вся строка таблицы целиком.
    """
    words: list[dict] = []
    for raw_line in raw_lines:
        line_words: list[dict] = []
        for raw in raw_line.get("words") or []:
            text = _ocr_fix_digits(_clean(str(raw.get("t") or "")))
            if not text:
                continue
            try:
                x = float(raw.get("x") or 0.0) * scale
                y = float(raw.get("y") or 0.0) * scale
                width = float(raw.get("w") or 0.0) * scale
                height = float(raw.get("h") or 0.0) * scale
            except (TypeError, ValueError):
                continue
            line_words.append({
                "text": text,
                "x0": x, "x1": x + width,
                "y0": y, "y1": y + height,
            })
        # Одиночные цифры-двойники («3 193 878» OCR читает как «з 193
        # 878») чиним только вплотную к числу — иначе предлог «о» в
        # заголовке «отчет о совокупном доходе» превращался бы в «0».
        glue_limit = max(
            (word["y1"] - word["y0"]) * 1.2 for word in line_words
        ) if line_words else 0.0
        for index, word in enumerate(line_words):
            if len(word["text"]) != 1 or word["text"] not in _OCR_DIGIT_LOOKALIKES:
                continue
            neighbours = line_words[max(0, index - 1):index] + \
                line_words[index + 1:index + 2]
            near_number = any(
                _ocr_numeric(other["text"])
                and min(
                    abs(other["x0"] - word["x1"]),
                    abs(word["x0"] - other["x1"]),
                ) <= max(2.0, glue_limit)
                for other in neighbours
            )
            if near_number:
                word["text"] = _OCR_DIGIT_LOOKALIKES[word["text"]]
        words.extend(line_words)
    if not words:
        return []

    words.sort(key=lambda word: ((word["y0"] + word["y1"]) / 2, word["x0"]))

    groups: list[dict] = []
    for word in words:
        center = (word["y0"] + word["y1"]) / 2
        tolerance = max(1.5, (word["y1"] - word["y0"]) * 0.6)
        if groups and abs(center - groups[-1]["center"]) <= tolerance:
            group = groups[-1]
            group["words"].append(word)
            group["center"] = (
                group["center"] * (len(group["words"]) - 1) + center
            ) / len(group["words"])
        else:
            groups.append({"center": center, "words": [word]})

    lines: list[Line] = []
    for group in groups:
        merged: list[dict] = []
        for word in sorted(group["words"], key=lambda item: item["x0"]):
            if merged:
                previous = merged[-1]
                gap = word["x0"] - previous["x1"]
                limit = max(1.5, (word["y1"] - word["y0"]) * 0.7)
                if (
                    _ocr_numeric(previous["text"])
                    and _ocr_numeric(word["text"])
                    and gap <= limit
                ):
                    previous["text"] += " " + word["text"]
                    previous["x1"] = max(previous["x1"], word["x1"])
                    previous["y0"] = min(previous["y0"], word["y0"])
                    previous["y1"] = max(previous["y1"], word["y1"])
                    continue
            merged.append(dict(word))

        if not merged:
            continue
        size = median([token["y1"] - token["y0"] for token in merged]) or 8.0
        tokens = [
            Token(
                text=token["text"], x0=token["x0"], x1=token["x1"],
                y0=token["y0"], y1=token["y1"], size=size, bold=False,
            )
            for token in merged
        ]
        lines.append(Line(tokens=tokens, y=group["center"], page_width=page_width))

    lines.sort(key=lambda line: line.y)
    return lines


def _run_windows_ocr(document, page_indices: list[int]) -> dict[int, list[Line]]:
    """Распознаёт указанные страницы через Windows OCR (services/ocr.ps1).

    Каждая страница рендерится на двух плотностях (_OCR_DPIS); за основу
    берется чтение с бо́льшим числом распознанных цифр, недостающие
    ячейки и обрывы чисел дополняются из второго чтения
    (_merge_ocr_lines).
    """
    if not page_indices:
        return {}

    with tempfile.TemporaryDirectory(prefix="reports_ocr_") as folder:
        # Отдельные масштаб и суффикс имени на каждую плотность; ocr.ps1
        # обрабатывает все *.png из папки за один вызов.
        scales: dict[tuple[int, int], float] = {}
        for page_idx in page_indices:
            page = document[page_idx]
            for dpi in _OCR_DPIS:
                suffix = "" if dpi == _OCR_DPIS[0] else _OCR_ALT_SUFFIX
                pixmap = page.get_pixmap(dpi=dpi)
                name = f"p{page_idx + 1:04d}{suffix}.png"
                pixmap.save(str(Path(folder) / name))
                scales[(page_idx, dpi)] = (
                    page.rect.width / pixmap.width if pixmap.width else 0.24
                )

        out_path = Path(folder) / "ocr.json"
        command = [
            "powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", str(_OCR_SCRIPT),
            "-ImageDir", folder,
            "-OutFile", str(out_path),
        ]
        completed = subprocess.run(
            command, capture_output=True, text=True,
            # PowerShell пишет в UTF-8/UTF-16; кодировка консоли (cp1251
            # на русской Windows) ломает чтение вывода и роняет OCR.
            encoding="utf-8", errors="replace",
            timeout=max(_OCR_TIMEOUT, _OCR_TIMEOUT_PER_PAGE * len(page_indices)),
        )
        if completed.returncode != 0:
            message = (completed.stderr or completed.stdout or "OCR failed").strip()
            raise RuntimeError(message[:300])
        if not out_path.exists():
            raise RuntimeError("OCR не вернул результат")

        payload = json.loads(out_path.read_text(encoding="utf-8-sig"))
        if isinstance(payload, list):
            entries = payload
        elif isinstance(payload, dict) and isinstance(payload.get("files"), list):
            entries = payload["files"]
        elif isinstance(payload, dict):
            entries = [payload]
        else:
            entries = []
        reads: dict[tuple[int, int], list[Line]] = {}
        for entry in entries:
            match = re.fullmatch(rf"p(\d+)({_OCR_ALT_SUFFIX})?\.png", entry.get("name") or "")
            if not match:
                continue
            page_idx = int(match.group(1)) - 1
            dpi = _OCR_DPIS[1] if match.group(2) else _OCR_DPIS[0]
            scale = scales.get((page_idx, dpi))
            if not scale:
                continue
            lines = _ocr_page_lines(
                entry.get("lines") or [], scale, document[page_idx].rect.width,
            )
            if lines:
                reads[(page_idx, dpi)] = lines

        # На каждой странице оставляем чтение с максимальным числом цифр:
        # пропущенные ячейки и потерянные разряды встречаются чаще, чем
        # галлюцинации движка, поэтому «больше цифр» = полнее таблица.
        result: dict[int, list[Line]] = {}
        for page_idx in page_indices:
            options = [
                reads[(page_idx, dpi)]
                for dpi in _OCR_DPIS
                if (page_idx, dpi) in reads
            ]
            if not options:
                continue
            options.sort(key=_ocr_digit_score, reverse=True)
            merged = options[0]
            for other in options[1:]:
                merged = _merge_ocr_lines(merged, other)
            result[page_idx] = merged
        return result


def _ocr_digit_score(lines: list[Line]) -> int:
    """Число цифр в распознанных числовых токенах — мера полноты чтения."""
    return sum(
        sum(ch.isdigit() for ch in token.text)
        for line in lines
        for token in line.tokens
        if _ocr_numeric(token.text)
    )


def _token_digits(token: Token) -> int:
    """Число цифр в одном числовом токене."""
    return sum(ch.isdigit() for ch in token.text) if _ocr_numeric(token.text) else 0


def _token_has_group_sep(text: str) -> bool:
    """В числовом токене есть разделитель разрядов («793'299», «15 081,1»).

    НОВАТЭК и другие эмитенты пишут числа с апострофом-разделителем, а OCR
    принимает его то за единицу («793'299» → «7931299» — на одну цифру
    больше), то вовсе теряет («337'925» → «337925»). Чтение, где
    разделитель уцелел, — свидетельство, что движок видел ячейку целиком.
    """
    return bool(re.search(r"['’´`]\s*\d|\d[\s\u00a0]\d", text))


def _token_covers(outer: Token, inner: Token) -> bool:
    """Диапазон x одного токена содержит диапазон другого."""
    return outer.x0 <= inner.x0 + 1.0 and outer.x1 >= inner.x1 - 1.0


def _merge_ocr_lines(base: list[Line], alt: list[Line]) -> list[Line]:
    """Дополняет чтение OCR ячейками из второго чтения той же страницы.

    Движок OCR в разных масштабах читает одну страницу по-разному: в
    одном чтении ячейка пропущена целиком («Расходы на персонал»,
    Мосбиржа 3 кв.), в другом число оборвано («15» вместо «15 081,1»).
    Полнее чтение — база; из второго берём только числовые токены:

      * чьих мест в базе нет вовсе (ячейка пропущена);
      * которые накрывают токен базы с бо́льшим числом цифр (в базе
        число оборвано);
      * с разделителем разрядов там, где в базе токен без разделителей
        и с другим числом цифр (НОВАТЭК 6м2026: «793'299» в одном чтении
        и «7931299» во втором — апостроф принят за единицу, и у
        искажённого чтения цифр формально больше; «больше цифр» тут
        верит именно испорченному варианту, поэтому при разногласии
        чтение с разделителем перевешивает).

    Токены, пересекающие в базе две и больше ячеек, не переносим — это
    склейка соседних колонок. Не-числа и строки без пары по Y не
    переносим: текст и так читается в базовом разборе, а «лишние» строки
    второго чтения — обычно шапка, прочитанная иначе.
    """
    merged: list[Line] = [
        Line(tokens=list(line.tokens), y=line.y, page_width=line.page_width)
        for line in base
    ]
    for alt_line in alt:
        host = min(
            merged, key=lambda line: abs(line.y - alt_line.y), default=None,
        )
        if host is None or abs(host.y - alt_line.y) > 3.0:
            continue
        for token in alt_line.tokens:
            if not _ocr_numeric(token.text):
                continue
            overlapped = [
                t for t in host.tokens
                if _ocr_numeric(t.text)
                and t.x0 < token.x1 and token.x0 < t.x1
            ]
            if not overlapped:
                host.tokens.append(token)
                host.tokens.sort(key=lambda item: item.x0)
                continue
            if len(overlapped) != 1:
                continue
            host_token = overlapped[0]
            host_digits = _token_digits(host_token)
            alt_digits = _token_digits(token)
            if host_digits == alt_digits:
                continue
            host_sep = _token_has_group_sep(host_token.text)
            alt_sep = _token_has_group_sep(token.text)
            if host_sep and not alt_sep:
                # «Лишняя» цифра alt — фантом от апострофа-разделителя,
                # база с разделителем вернее.
                continue
            replaces = (
                _token_covers(token, host_token)
                and (alt_digits > host_digits or (alt_sep and not host_sep))
            ) or (
                # Токен базы чуть шире (край ячейки дочитан иначе), но
                # только у alt есть настоящий разделитель разрядов.
                _token_covers(host_token, token)
                and alt_sep and not host_sep
            )
            if replaces:
                host.tokens[host.tokens.index(host_token)] = token
                host.tokens.sort(key=lambda item: item.x0)
    return merged


def parse_pdf(data: bytes, source_name: str) -> dict:
    """Разбирает PDF и возвращает таблицы + пояснения (без записи в БД)."""
    if fitz is None:
        raise ValueError(
            "Для разбора PDF не установлен PyMuPDF. "
            "Выполните: pip install -r backend/requirements.txt"
        )
    try:
        document = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:  # noqa: BLE001 — битый/зашифрованный файл
        raise ValueError(
            f"Не удалось открыть PDF «{source_name}» — файл повреждён или это не PDF."
        ) from exc

    try:
        if document.needs_pass:
            raise ValueError(f"PDF «{source_name}» защищён паролем")
        pages = [_page_lines(page) for page in document]
        page_count = document.page_count

        # Страницы-сканы (нет текстового слоя или он вырожденный — только
        # колонтитул над таблицей-картинкой) пробуем распознать OCR.
        # Ошибка OCR не должна ломать загрузку: остаётся текстовый слой
        # и пояснение, что для сканов нужен OCR.
        ocr_candidates = [
            idx for idx, lines in enumerate(pages) if _page_needs_ocr(lines)
        ]
        ocr_pages: set[int] = set()
        ocr_error = ""
        if ocr_candidates and _ocr_supported():
            try:
                recognized = _run_windows_ocr(
                    document, ocr_candidates[:_OCR_MAX_PAGES],
                )
            except Exception as exc:  # noqa: BLE001 — OCR не критичен
                recognized = {}
                ocr_error = str(exc)
                logger.warning("OCR страниц-сканов не сработал: %s", exc)
            for page_idx, lines in recognized.items():
                if lines:
                    pages[page_idx] = lines
                    ocr_pages.add(page_idx)
    finally:
        document.close()

    if not any(pages):
        message = f"В PDF «{source_name}» нет текстового слоя — это скан."
        if not _ocr_supported():
            message += " Для распознавания нужен OCR."
        elif ocr_error:
            message += f" OCR не сработал: {ocr_error}"
        else:
            message += " Распознать страницы не удалось."
        raise ValueError(message)

    tables: list[dict] = []
    continuation_notes: list[dict] = []
    # Страницы, у которых заголовок нашла предыдущая форма. Сигнатурный
    # проход (третий, для сканов) их пропускает: признаки строк («операционная
    # деятельность», «финансовая деятельность») есть и в ОПиУ — Северсталь
    # 9м2026 без этой защиты отдавала отсканированный ОПиУ под ключ
    # «cashflow», и настоящий ОДДС со следующей страницы терялся. Паттерн
    # заголовка точнее, поэтому совмещенные формы («…о прибылях и убытках
    # и прочем совокупном доходе», Т-Банк) матчатся обоими паттернами, как
    # и прежде — защита не распространяется на два первых прохода.
    claimed_pages: set[int] = set()
    for definition in _TABLE_DEFS:
        pattern = re.compile(definition["pattern"], re.IGNORECASE)

        # Все страницы, где встречается заголовок таблицы. Одна таблица
        # может занимать несколько страниц («… (продолжение)»), поэтому
        # фрагменты склеиваются, а не выбирается один «лучший».
        fragments: list[tuple[int, int, dict]] = []
        for page_idx, lines in enumerate(pages):
            if not lines:
                continue
            heading_idx = _find_heading(lines, pattern)
            if heading_idx is None:
                # Второй проход с очисткой внутрисловной пунктуации:
                # OCR-мусор в заголовке («денежных сред,ств») ломал
                # строгий паттерн, и таблица целиком выпадала из разбора.
                heading_idx = _find_heading(lines, pattern, denoise=True)
            if heading_idx is None and page_idx in ocr_pages \
                    and page_idx not in claimed_pages:
                # Третий проход — только для страниц-сканов: заголовок
                # искалечен OCR целиком, форма узнается по строкам
                # таблицы (см. _find_statement_heading).
                heading_idx = _find_statement_heading(lines, definition)
            if heading_idx is None:
                continue
            table = _parse_table(
                lines, heading_idx, page_idx + 1, definition,
                ocr=page_idx in ocr_pages,
            )
            if table and any(row["cells"] for row in table["rows"]):
                fragments.append((page_idx, heading_idx, table))
                claimed_pages.add(page_idx)
        if not fragments:
            continue

        fragments.sort(key=lambda item: item[0])

        # Соседние страницы — одна таблица. Выбираем цепочку с наибольшим
        # числом РАЗЛИЧНЫХ периодов в колонках (не колонок: у примечаний
        # с сегментами «НПФ / СК» колонок с периодами больше, чем у самого
        # отчета), при равенстве — первую по порядку страниц: примечания
        # всегда идут после самой отчетности. Раньше решало только число
        # строк — и примечание к отчету («Эффект изменений…», Мосбиржа
        # 1 кв. 2026, страница-скан) побеждало отчет о прибылях и убытках.
        runs: list[list[tuple[int, int, dict]]] = []
        for page_idx, heading_idx, table in fragments:
            if runs and page_idx == runs[-1][-1][0] + 1:
                runs[-1].append((page_idx, heading_idx, table))
            else:
                runs.append([(page_idx, heading_idx, table)])

        def run_score(items: list[tuple[int, int, dict]]) -> tuple[int, int]:
            table = items[0][2]
            raw_title = str(table.get("raw_title") or "")
            periods = {
                report_metrics_service.period_key(label, raw_title)
                for _index, label in report_metrics_service.table_columns(table)
            }
            periods.discard("")
            cells = sum(
                1
                for _, _, fragment in items
                for row in fragment["rows"]
                for cell in row["cells"] if cell
            )
            return len(periods), cells

        best_run, best_score = runs[0], run_score(runs[0])
        for candidate in runs[1:]:
            score = run_score(candidate)
            if score > best_score:
                best_run, best_score = candidate, score
        run = best_run

        # База цепочки — лучший фрагмент (периоды, ячейки), а не обязательно
        # первый: страница обзорной проверки аудитора перед самим балансом
        # (РусГидро 1п 2026) тоже матчится по упоминанию отчетов во
        # «Введении» — её строки без периодов не должны становиться базой,
        # к которой приклеивается настоящая таблица.
        base_index = 0
        base_score = None
        for offset, item in enumerate(run):
            fragment_score = run_score([item])
            if base_score is None or fragment_score > base_score:
                base_index, base_score = offset, fragment_score

        base_page_idx, base_heading_idx, base = run[base_index]
        base_columns = _build_columns(
            pages[base_page_idx][base_heading_idx + 1:],
            pages[base_page_idx][base_heading_idx].page_width,
        )
        base_keep = base.get("_keep") or list(range(len(base_columns)))
        base_pages = [base["page"]]

        for offset, (page_idx, heading_idx, fragment) in enumerate(run):
            if offset == base_index:
                continue
            # Продолжение режем по геометрии колонок базовой страницы —
            # шапка на продолжении может распознаться иначе (без «Прим.»).
            alt_rows = (
                _parse_continuation(pages[page_idx], heading_idx, base_columns)
                if base_columns else []
            )
            if alt_rows and base_keep and len(base_keep) < len(base_columns):
                for row in alt_rows:
                    if row["cells"]:
                        row["cells"] = [row["cells"][i] for i in base_keep]

            own_cells = sum(
                1 for row in fragment["rows"] for cell in row["cells"] if cell
            )
            alt_cells = sum(
                1 for row in alt_rows for cell in row["cells"] if cell
            )
            if alt_rows and alt_cells >= own_cells:
                base["rows"].extend(alt_rows)
                base_pages.append(fragment["page"])
            elif len(fragment["columns"]) == len(base["columns"]):
                base["rows"].extend(fragment["rows"])
                base_pages.append(fragment["page"])
            else:
                continuation_notes.append({
                    "title": definition["label"],
                    "page": fragment["page"],
                    "reason": "Продолжение таблицы на другой странице "
                              "не удалось совместить с первой частью.",
                })
                continue

        base.pop("_keep", None)
        base["pages"] = base_pages
        base["ocr"] = any((page - 1) in ocr_pages for page in base_pages)
        base["source"] = source_name
        tables.append(base)

    notes: list[dict] = list(continuation_notes)
    if ocr_pages:
        ocr_text = ", ".join(str(page + 1) for page in sorted(ocr_pages)[:10])
        notes.insert(0, {
            "title": "Распознавание OCR",
            "reason": (
                f"Страницы-сканы (стр. {ocr_text}) распознаны встроенным OCR "
                "Windows — проверяйте числа по исходному PDF."
            ),
        })
        if len(ocr_candidates) > _OCR_MAX_PAGES:
            notes.insert(1, {
                "title": "OCR обработал не все страницы",
                "reason": (
                    f"Страниц-сканов {len(ocr_candidates)}, распознаны первые "
                    f"{_OCR_MAX_PAGES} — остальные не попали в таблицы."
                ),
            })
    scanned = _scan_pages(pages)
    toc = _toc_entries(pages)
    found_keys = {table["key"] for table in tables}
    for definition in _TABLE_DEFS:
        if definition["key"] in found_keys:
            continue
        pattern = re.compile(definition["pattern"], re.IGNORECASE)
        toc_page = next(
            (page for page, title in toc.items() if pattern.search(title)),
            None,
        )
        if toc_page in scanned:
            notes.append({
                "title": definition["label"],
                "page": toc_page,
                "reason": "Страница без текстового слоя (скан) — для распознавания нужен OCR.",
            })
        elif toc_page:
            notes.append({
                "title": definition["label"],
                "page": toc_page,
                "reason": "Таблица найдена в оглавлении, но распознать её не удалось.",
            })
        elif scanned:
            scanned_text = ", ".join(str(page) for page in scanned[:5])
            notes.append({
                "title": definition["label"],
                "reason": (
                    "Таблица не найдена в текстовом слое — возможно, она на "
                    f"странице-скане (стр. {scanned_text}). Для распознавания нужен OCR."
                ),
            })

    return {
        "source": source_name,
        "pages": page_count,
        "scanned_pages": scanned,
        "tables": tables,
        "notes": notes,
    }


SEVENZ_MAGIC = b"7z\xbc\xaf'\x1c"


def extract_pdfs(filename: str, data: bytes) -> list[tuple[str, bytes]]:
    """Достаёт PDF из загруженного файла: сам PDF или ZIP/7z с PDF внутри."""
    safe_name = Path(filename or "report").name
    lowered = safe_name.lower()

    if lowered.endswith(".zip") or data[:2] == b"PK":
        try:
            archive = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile as exc:
            raise ValueError("Файл не похож на ZIP-архив") from exc
        result: list[tuple[str, bytes]] = []
        total = 0
        with archive:
            for info in archive.infolist():
                if info.is_dir() or "__MACOSX" in info.filename:
                    continue
                if not info.filename.lower().endswith(".pdf"):
                    continue
                total += info.file_size
                if total > MAX_ARCHIVE_BYTES:
                    raise ValueError("Распакованный архив слишком большой (более 120 МБ)")
                if len(result) >= MAX_PDFS_PER_ARCHIVE:
                    break
                result.append((Path(info.filename).name, archive.read(info)))
        if not result:
            raise ValueError("В ZIP-архиве нет PDF-файлов")
        return result

    if lowered.endswith(".7z") or data[:6] == SEVENZ_MAGIC:
        try:
            archive = py7zr.SevenZipFile(io.BytesIO(data))
        except py7zr.Bad7zFile as exc:
            raise ValueError("Файл не похож на 7z-архив") from exc
        except py7zr.PasswordRequired as exc:
            raise ValueError("Зашифрованные 7z-архивы не поддерживаются") from exc
        result = []
        with archive:
            # Размеры распакованных PDF известны из заголовков архива —
            # проверяем лимит до распаковки, а не после.
            infos = [
                info for info in archive.list()
                if not info.is_directory and "__MACOSX" not in info.filename
                and info.filename.lower().endswith(".pdf")
            ]
            if sum(info.uncompressed for info in infos) > MAX_ARCHIVE_BYTES:
                raise ValueError("Распакованный архив слишком большой (более 120 МБ)")
            selected = infos[:MAX_PDFS_PER_ARCHIVE]
            if selected:
                # py7zr 1.x умеет распаковывать только на диск — во
                # временную папку, из неё читаем байты PDF.
                tmp_root = Path(tempfile.mkdtemp(prefix="reports-7z-")).resolve()
                try:
                    archive.extract(
                        path=str(tmp_root),
                        targets=[info.filename for info in selected])
                    for info in selected:
                        target = (tmp_root / info.filename).resolve()
                        if tmp_root not in target.parents:
                            raise ValueError("7z-архив содержит небезопасные пути")
                        result.append((Path(info.filename).name,
                                       target.read_bytes()))
                finally:
                    shutil.rmtree(tmp_root, ignore_errors=True)
        if not result:
            raise ValueError("В 7z-архиве нет PDF-файлов")
        return result

    if not lowered.endswith(".pdf") or data[:4] != b"%PDF":
        raise ValueError("Поддерживаются только PDF, ZIP и 7z с PDF")
    return [(safe_name, data)]


# =============================================================================
# ХРАНЕНИЕ
# =============================================================================

def _period_from(tables: list[dict]) -> str:
    """Подписи периодов для списка загрузок.

    В заголовках колонок («За шесть месяцев, закончившихся 30 июня 2025»)
    полезнее всего годы: полные подписи в истории загрузок не помещаются.
    Если годов в названиях нет (например, колонки капитала) — показываем
    сами названия.
    """
    for table in tables:
        columns = [c for c in table.get("columns", [])[1:] if c]
        years: list[str] = []
        for column in columns:
            for match in re.finditer(r"\b(?:19|20)\d{2}\b", column):
                if match.group(0) not in years:
                    years.append(match.group(0))
        if len(years) >= 2:
            return " / ".join(years)
        if columns and not any(c.startswith("Значение") for c in columns):
            return " / ".join(columns)
    return ""


def _document_to_dict(row: ReportDocument) -> dict:
    try:
        tables = json.loads(row.tables_json or "[]")
    except json.JSONDecodeError:
        tables = []
    try:
        notes = json.loads(row.notes_json or "[]")
    except json.JSONDecodeError:
        notes = []
    try:
        columns = json.loads(row.columns_json or "[]")
    except json.JSONDecodeError:
        columns = []
    return {
        "id": row.id,
        "filename": row.filename,
        "ticker": row.ticker or "",
        "period": row.period or "",
        "pages": row.pages or 0,
        "tables": tables,
        "columns": columns,
        "notes": notes,
        # Исходник сохранился не у всех записей: файлы до появления
        # колонки file_data не хранились — кнопке скачивания не быть.
        "has_file": bool(row.file_data),
        "uploaded_at": (row.uploaded_at.isoformat() + "Z") if row.uploaded_at else "",
    }


# Информационные заметки о самом OCR: когда таблиц не нашлось вовсе,
# в ошибку загрузки идёт причина по таблицам, а не эта справка —
# «проверяйте числа по исходному PDF» не объясняет, что не распозналось.
_OCR_NOTE_TITLES = frozenset((
    "Распознавание OCR",
    "OCR обработал не все страницы",
))


def _primary_reason(notes: list[dict]) -> str:
    """Причина неудачи разбора для ошибки загрузки: заметка о конкретной
    таблице информативнее справки об OCR (НОВАТЭК 6м2026: «Страницы-сканы
    (стр. 1, 2, 3) распознаны…» маскировала, какая форма не распознана)."""
    informative = next(
        (note for note in notes if note.get("title") not in _OCR_NOTE_TITLES),
        None,
    )
    if informative and informative.get("reason"):
        return informative["reason"]
    return notes[0]["reason"] if notes else "таблицы отчётности не найдены"


def ingest_upload(filename: str, data: bytes,
                  ticker: str | None = None) -> dict:
    """Разбирает загруженный PDF/ZIP/7z, сохраняет таблицы в БД и отдаёт запись.

    ticker — бумага, выбранная в разделе «Отчетность». Если он передан,
    загрузка становится колонками её таблицы показателей; без ticker
    документ сохраняется в общую историю (совместимость со старыми
    вызовами и загрузками без компании).
    """
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValueError("Файл слишком большой (максимум 30 МБ)")

    symbol = None
    if ticker:
        symbol = report_metrics_service.canonical_symbol(ticker)
        if not symbol:
            raise ValueError(
                "Выберите бумагу Мосбиржи — для криптовалют отчётность "
                "не поддерживается"
            )

    files = extract_pdfs(filename, data)
    tables: list[dict] = []
    notes: list[dict] = []
    columns: list[dict] = []
    pages_total = 0
    for name, pdf_bytes in files:
        parsed = parse_pdf(pdf_bytes, name)
        tables.extend(parsed["tables"])
        notes.extend(parsed["notes"])
        pages_total += parsed["pages"]
        columns.extend(report_metrics_service.build_columns(parsed["tables"]))

    if not tables:
        raise ValueError(f"Таблицы не распознаны: {_primary_reason(notes)}")

    # ZIP может содержать несколько PDF; один и тот же период (например,
    # год из годового отчёта и из баланса промежуточного) должен остаться
    # одной колонкой. Более поздний файл уточняет значения.
    merged_columns: dict[str, dict] = {}
    for column in columns:
        key = str(column.get("key") or "")
        if not key:
            continue
        existing = merged_columns.get(key)
        if existing is None:
            merged_columns[key] = column
            continue
        merged = dict(existing)
        merged.update({
            field: column.get(field)
            for field in ("label", "full_label", "kind", "year",
                          "quarter", "end", "sort")
            if column.get(field) is not None
        })
        values = dict(existing.get("values") or {})
        values.update(column.get("values") or {})
        merged["values"] = values
        merged_columns[key] = merged
    columns = sorted(
        merged_columns.values(),
        key=lambda column: int(column.get("sort") or 0),
    )

    if symbol and not columns:
        raise ValueError(
            "Таблицы распознаны, но периоды финансовых показателей не "
            "найдены. Нужен документ с ОПиУ, ДДС или балансом."
        )

    period = _period_from(tables)
    # columns_version не ставится: здесь колонки — слияние по файлам одной
    # загрузки, а чтение показывает пересбор build_columns из tables_json
    # (совпадает не во всех деталях). Первый показ таблицы компании
    # пересоберет и закэширует колонки текущей версии парсера.
    with get_session() as db:
        record = ReportDocument(
            filename=Path(filename or "report").name,
            ticker=symbol,
            period=period,
            pages=pages_total,
            tables_json=json.dumps(tables, ensure_ascii=False),
            columns_json=json.dumps(columns, ensure_ascii=False),
            notes_json=json.dumps(notes, ensure_ascii=False),
            file_data=data,
            file_kind=_file_kind(filename),
            uploaded_at=datetime.utcnow(),
        )
        db.add(record)
        db.commit()
        db.refresh(record)
        return _document_to_dict(record)


def _file_kind(filename: str) -> str:
    """Тип исходного файла по расширению: pdf, zip или 7z."""
    name = (filename or "").lower()
    if name.endswith(".zip"):
        return "zip"
    if name.endswith(".7z"):
        return "7z"
    return "pdf"


def get_document_file(report_id: int) -> Optional[dict]:
    """Исходный файл загрузки: {filename, data, content_type} или None."""
    with get_session() as db:
        row = db.query(ReportDocument).filter(ReportDocument.id == report_id).first()
        if not row or not row.file_data:
            return None
        content_type = {
            "zip": "application/zip",
            "7z": "application/x-7z-compressed",
        }.get(row.file_kind, "application/pdf")
        return {
            "filename": row.filename,
            "data": bytes(row.file_data),
            "content_type": content_type,
        }


def rebuild_columns(ticker: Optional[str] = None,
                    reparse: bool = False) -> dict:
    """Пересборка columns_json из сохранённых tables_json.

    tables_json в БД — исходник распознанных таблиц, columns_json —
    производный кэш колонок периодов (шаблоны строк, формулы производных,
    чинилки OCR). Пересборка применяет актуальную логику разбора к старым
    загрузкам без повторной отправки файлов. Без тикера пересобираются
    все загрузки, с тикером («GAZP» или «MOEX:GAZP») — только его.

    reparse — повторный разбор сохраненного файла (file_data): формы,
    которые парсер начал распознавать после загрузки («Сегментная
    информация» для отчетов с ОДДС прямого метода), дотягиваются в
    tables_json. Известные таблицы не трогаются — у страниц-сканов они
    распознаны OCR при загрузке, и повторный OCR может дать другие
    числа; добавляются только отсутствующие ключи.

    Колонки годов, которые текущая сборка уже не создает (сравнительные
    2025 у загрузок старее отказа от них), сохраняются из прежнего кэша —
    те же «extras», что возвращает _columns_for_document при чтении:
    обновление кэша не должно убирать данные, которые пользователь видит.
    Пересобранным загрузкам проставляется версия парсера (PARSER_VERSION),
    чтобы чтение таблицы компании работало от кэша без пересбора.
    """
    symbol = None
    if ticker and str(ticker).strip():
        symbol = report_metrics_service.canonical_symbol(ticker)
        if not symbol:
            return {"rebuilt": 0, "changed": 0, "ids": [], "ticker": ticker}
    with get_session() as db:
        query = db.query(ReportDocument)
        if symbol:
            query = query.filter(ReportDocument.ticker == symbol)
        rows = query.order_by(ReportDocument.id.asc()).all()
        changed_ids: list[int] = []
        for row in rows:
            try:
                tables = json.loads(row.tables_json or "[]")
                stored = json.loads(row.columns_json or "[]")
            except ValueError:
                continue  # битый JSON не чинится пересборкой — только перезагрузкой
            if not isinstance(tables, list) or not tables:
                continue
            if reparse and row.file_data:
                merged = _merge_reparsed_tables(row, tables)
                if merged is not None:
                    tables = merged
                    row.tables_json = json.dumps(tables, ensure_ascii=False)
                    if row.id not in changed_ids:
                        changed_ids.append(row.id)
            columns = report_metrics_service.build_columns(tables)
            if columns:
                years = {int(column.get("year") or 0) for column in columns}
                extras = [
                    column for column in stored
                    if isinstance(column, dict)
                    and int(column.get("year") or 0) not in years
                ]
                columns = columns + extras
            # Кэш собран текущей логикой — чтение таблицы компании дальше
            # берет его без пересбора (см. PARSER_VERSION).
            row.columns_version = report_metrics_service.PARSER_VERSION
            payload = json.dumps(columns, ensure_ascii=False)
            if payload != (row.columns_json or ""):
                row.columns_json = payload
                if row.id not in changed_ids:
                    changed_ids.append(row.id)
        db.commit()
        return {
            "rebuilt": len(rows),
            "changed": len(changed_ids),
            "ids": changed_ids,
            "ticker": symbol,
        }


def _merge_reparsed_tables(row: ReportDocument, stored: list) -> Optional[list]:
    """Дотягивает в tables_json формы, которых старый разбор не знал.

    Файл хранится рядом с записью (file_data): повторный разбор
    склеивается с сохраненным — уже распознанные таблицы не трогаются
    (повторный OCR страниц-сканов может дать другие числа), добавляются
    только ключи, которых в tables_json еще нет. None — добавлять
    нечего или файл не разобрался.
    """
    try:
        files = extract_pdfs(row.filename, bytes(row.file_data))
    except Exception:  # noqa: BLE001 — битый архив не ломает пересборку
        return None
    known_keys = {str(table.get("key") or "") for table in stored}
    added: list[dict] = []
    for name, pdf_bytes in files:
        try:
            parsed = parse_pdf(pdf_bytes, name)
        except Exception:  # noqa: BLE001 — часть архива не читается — обходится
            continue
        for table in parsed.get("tables") or []:
            key = str(table.get("key") or "")
            if key and key not in known_keys:
                known_keys.add(key)
                added.append(table)
    return stored + added if added else None


def delete_documents(ids: list[int]) -> dict:
    """Пачка удалений одним вызовом: сколько удалено и каких id не было.

    Один запрос вместо последовательных DELETE с фронтенда; отсутствие
    части документов не отменяет удаление остальных.
    """
    wanted = sorted({int(i) for i in ids if i is not None})
    if not wanted:
        return {"deleted": 0, "missing": []}
    with get_session() as db:
        found = db.query(ReportDocument).filter(
            ReportDocument.id.in_(wanted)
        ).all()
        missing = sorted(set(wanted) - {row.id for row in found})
        for row in found:
            db.delete(row)
        db.commit()
        return {"deleted": len(found), "missing": missing}


def list_documents() -> list[dict]:
    """История загрузок: без самих таблиц (они тяжёлые), только шапка."""
    with get_session() as db:
        rows = db.query(ReportDocument).order_by(ReportDocument.id.desc()).all()
        result = []
        for row in rows:
            entry = _document_to_dict(row)
            entry.pop("tables", None)
            entry.pop("notes", None)
            result.append(entry)
        return result


def get_document(report_id: int) -> Optional[dict]:
    with get_session() as db:
        row = db.query(ReportDocument).filter(ReportDocument.id == report_id).first()
        return _document_to_dict(row) if row else None


def delete_document(report_id: int) -> bool:
    with get_session() as db:
        row = db.query(ReportDocument).filter(ReportDocument.id == report_id).first()
        if not row:
            return False
        db.delete(row)
        db.commit()
        return True
