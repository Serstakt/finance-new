"""Проверка раздела «Отчетность» (services/reports_service.py).

Тест собирает PDF в памяти (PyMuPDF) со структурой, типичной для
бухгалтерской отчётности, и проверяет, что парсер:
  • находит таблицу «Отчет о прибылях и убытках» и её колонки;
  • отличает шапку от строки-раздела и не тащит годы в данные;
  • склеивает перенос названия статьи на следующую строку;
  • сохраняет отрицательные значения в скобках как есть;
  • помечает жирные итоги;
  • достаёт PDF из ZIP и 7z и отвергает неподдерживаемые файлы.

Запуск: python -m backend.tests_reports
"""
import io
import re
import zipfile

import py7zr
import pymupdf

from backend.services import report_metrics_service
from backend.services import reports_service as svc

# Шрифт с кириллицей: на Windows — Arial, на Linux — DejaVu.
FONT_PAIRS = [
    ("C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/arialbd.ttf"),
    ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
     "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
    ("/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
     "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
]

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def find_fonts():
    for regular, bold in FONT_PAIRS:
        try:
            return pymupdf.Font(fontfile=regular), pymupdf.Font(fontfile=bold), regular, bold
        except Exception:  # noqa: BLE001 — шрифта нет, пробуем следующий
            continue
    return None


def build_pdf(regular, bold, regular_path, bold_path) -> bytes:
    """PDF с одной таблицей: шапка, раздел, данные, перенос, итоги."""
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    def put(x, y, text, is_bold=False, size=9):
        page.insert_text(
            (x, y), text,
            fontname="f-bold" if is_bold else "f-reg",
            fontfile=bold_path if is_bold else regular_path,
            fontsize=size,
        )

    def right(x_right, y, text, is_bold=False, size=9):
        font = bold if is_bold else regular
        put(x_right - font.text_length(text, size), y, text, is_bold, size)

    put(60, 70, "Раскрываемый консолидированный промежуточный сокращенный отчет")
    put(60, 84, "о прибылях и убытках")
    put(60, 106, "(в миллионах рублей)", size=8)
    put(60, 132, "Показатель", size=8)
    right(470, 132, "За 6 мес. 2026", size=8)
    right(550, 132, "За 6 мес. 2025", size=8)
    right(470, 148, "2026", size=8)
    right(550, 148, "2025", size=8)

    y = 175
    put(60, y, "Выручка от реализации", is_bold=True)
    y += 16
    put(70, y, "Выручка от реализации углеводородов")
    right(470, y, "816 587")
    right(550, y, "783 073")
    y += 16
    put(70, y, "Налоги, кроме налога на прибыль")
    right(470, y, "(153 487)")
    right(550, y, "(101 199)")
    y += 16
    put(70, y, "Экономия (расходы)")
    y += 16
    put(70, y, "по отложенному налогу на прибыль, нетто")
    right(470, y, "13 635")
    right(550, y, "20 368")
    y += 16
    put(60, y, "Прибыль", is_bold=True)
    right(470, y, "221 013", is_bold=True)
    right(550, y, "227 291", is_bold=True)

    data = doc.tobytes()
    doc.close()
    return data


def build_sber_pdf(regular, bold, regular_path, bold_path) -> bytes:
    """PDF с шапкой Сбербанка: подписи периодов НАД строкой единиц.

    У Сбера (3м2026) «За три месяца, закончившихся 31 марта» и даты
    колонок стоят над строкой «в миллиардах российских рублей», а годы
    («2026 года» / «2025 года») — прямо на этой строке. Раньше шапка
    собиралась только ниже строки единиц, колонки оставались
    «Значение 1/2», и загрузка падала с ошибкой «периоды не найдены».
    В ОПиУ есть статья «Расходы на содержание персонала…»: слово
    «содержание» не должно помечать страницу оглавлением.
    """
    doc = pymupdf.open()

    def put(x, y, text, is_bold=False, size=9):
        page.insert_text(
            (x, y), text,
            fontname="f-bold" if is_bold else "f-reg",
            fontfile=bold_path if is_bold else regular_path,
            fontsize=size,
        )

    def right(x_right, y, text, is_bold=False, size=9):
        font = bold if is_bold else regular
        put(x_right - font.text_length(text, size), y, text, is_bold, size)

    # Страница 1: ОПиУ — годы на строке единиц, подзаголовок периода выше.
    page = doc.new_page(width=595, height=842)
    put(60, 70, "Промежуточный консолидированный отчет о прибылях и убытках")
    right(550, 90, "За три месяца,")
    right(550, 100, "закончившихся 31 марта")
    put(60, 110, "(неаудированные данные)")
    put(60, 120, "в миллиардах российских рублей")
    right(470, 120, "2026 года")
    right(550, 120, "2025 года")

    y = 140
    put(60, y, "Расходы на содержание персонала и административные расходы")
    right(470, y, "303,5")
    right(550, y, "262,1")
    y += 16
    put(60, y, "Прибыль за период", is_bold=True)
    right(470, y, "507,9", is_bold=True)
    right(550, y, "436,1", is_bold=True)
    y += 16
    put(70, y, "Прибыль за период, приходящаяся на:", is_bold=True)
    y += 16
    put(80, y, "- акционеров Банка")
    right(470, y, "508,5")
    right(550, y, "436,0")
    y += 16
    put(80, y, "- неконтрольную долю участия")
    right(470, y, "(0,6)")
    right(550, y, "0,1")

    # Страница 2: баланс — даты и годы колонок над строкой единиц.
    page = doc.new_page(width=595, height=842)
    put(60, 70, "Промежуточный консолидированный отчет о финансовом положении")
    right(470, 90, "31 марта")
    right(470, 100, "2026 года")
    right(550, 90, "31 декабря")
    right(550, 100, "2025 года")
    put(60, 110, "в миллиардах российских рублей")

    y = 130
    put(60, y, "Денежные средства и их эквиваленты")
    right(470, y, "2 812,3")
    right(550, y, "3 938,0")
    y += 16
    put(60, y, "Средства физических лиц")
    right(470, y, "33 941,3")
    right(550, y, "33 465,6")
    y += 16
    put(60, y, "Средства корпоративных клиентов")
    right(470, y, "15 905,0")
    right(550, y, "15 907,9")
    y += 16
    put(60, y, "ИТОГО АКТИВОВ", is_bold=True)
    right(470, y, "69 034,7", is_bold=True)
    right(550, y, "68 814,5", is_bold=True)
    y += 16
    put(60, y, "Итого собственных средств", is_bold=True)
    right(470, y, "8 871,4", is_bold=True)
    right(550, y, "8 351,6", is_bold=True)

    data = doc.tobytes()
    doc.close()
    return data


def build_sber_halfyear_pdf(regular, bold, regular_path, bold_path) -> bytes:
    """ОПиУ Сбербанка за 6 месяцев: четыре колонки на одной шапке.

    Над строкой единиц стоят ДВА заголовка периода на одной строке:
    «За шесть месяцев,» над парой полугодий и «За три месяца,» над парой
    кварталов, причем «За три месяца,» выровнена по правому краю и сама
    по себе накрывает только правую колонку пары. Раньше оба заголовка
    становились общим префиксом всех колонок, квартал сливался с
    полугодием («2026 1п»), и квартальные колонки не распознавались.
    """
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    def put(x, y, text, is_bold=False, size=9):
        page.insert_text(
            (x, y), text,
            fontname="f-bold" if is_bold else "f-reg",
            fontfile=bold_path if is_bold else regular_path,
            fontsize=size,
        )

    def right(x_right, y, text, is_bold=False, size=9):
        font = bold if is_bold else regular
        put(x_right - font.text_length(text, size), y, text, is_bold, size)

    put(60, 70, "Промежуточный консолидированный отчет о прибылях и убытках")
    right(455, 90, "За шесть месяцев,")
    right(549, 90, "За три месяца,")
    right(455, 100, "закончившихся 30")
    right(549, 100, "закончившихся 30")
    right(455, 110, "июня")
    right(549, 110, "июня")
    put(60, 120, "(неаудированные данные)")
    put(60, 130, "в миллиардах российских рублей")
    right(408, 130, "2026 года")
    right(455, 130, "2025 года")
    right(502, 130, "2026 года")
    right(549, 130, "2025 года")

    y = 150
    put(60, y, "Чистые процентные доходы")
    right(408, y, "2 051,1")
    right(455, y, "1 674,2")
    right(502, y, "1 066,8")
    right(549, y, "841,8")
    y += 16
    put(60, y, "Операционные доходы", is_bold=True)
    right(408, y, "3 412,7")
    right(455, y, "2 894,5")
    right(502, y, "1 706,4")
    right(549, y, "1 447,2")
    y += 16
    put(60, y, "Прибыль за период", is_bold=True)
    right(408, y, "1 247,7", is_bold=True)
    right(455, y, "1 043,8", is_bold=True)
    right(502, y, "684,7", is_bold=True)
    right(549, y, "436,1", is_bold=True)

    data = doc.tobytes()
    doc.close()
    return data


def build_vtb_nine_months_pdf(regular, bold, regular_path, bold_path) -> bytes:
    """PDF с шапкой ВТБ 9м2026: подписи пар колонок НИЖЕ строки единиц.

    У ВТБ подзаголовок «за три месяца И девять месяцев, закончившихся
    30 сентября» — один токен на всю ширину таблицы, а под строкой единиц
    стоят подписи пар: «За три месяца,» (перекрывает только ПРАВУЮ
    колонку своей пары) + «закончившихся 30 сентября» (обе колонки пары).
    Без кластеризации подписей шапки левая колонка пары оставалась без
    «за три месяца», распознавалась как «9 месяцев» и поглощала значения
    квартала.
    """
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    def put(x, y, text, is_bold=False, size=9):
        page.insert_text(
            (x, y), text,
            fontname="f-bold" if is_bold else "f-reg",
            fontfile=bold_path if is_bold else regular_path,
            fontsize=size,
        )

    def right(x_right, y, text, is_bold=False, size=9):
        font = bold if is_bold else regular
        put(x_right - font.text_length(text, size), y, text, is_bold, size)

    put(60, 60, "ОБОБЩЕННЫЙ ПРОМЕЖУТОЧНЫЙ КОНСОЛИДИРОВАННЫЙ "
                "ОТЧЕТ О ПРИБЫЛЯХ И УБЫТКАХ")
    put(60, 74, "ЗА ТРИ МЕСЯЦА И ДЕВЯТЬ МЕСЯЦЕВ, ЗАКОНЧИВШИХСЯ "
                "30 СЕНТЯБРЯ (НЕПРОАУДИРОВАНО)")
    put(60, 88, "(В МИЛЛИАРДАХ РОССИЙСКИХ РУБЛЕЙ)", size=8)

    # Подписи пар ниже строки единиц: «За три месяца,» прижата к правой
    # колонке пары (x 340-382 против колонок 318-338 и 359-380).
    right(382, 102, "За три месяца,")
    right(516, 102, "За девять месяцев,")
    right(400, 112, "закончившихся 30 сентября")
    right(528, 112, "закончившихся 30 сентября")
    put(275, 122, "Прим.", size=8)
    right(338, 122, "2026 г.", size=8)
    right(380, 122, "2025 г.", size=8)
    right(423, 122, "Изменение", size=8)
    right(465, 122, "2026 г.", size=8)
    right(508, 122, "2025 г.", size=8)
    right(550, 122, "Изменение", size=8)

    def data_row(y, label, note, q3_2026, q3_2025, nine_2026, nine_2025,
                 is_bold=False):
        put(60, y, label, is_bold=is_bold)
        if note:
            put(281, y, note, size=8)
        right(338, y, q3_2026, is_bold=is_bold)
        right(380, y, q3_2025, is_bold=is_bold)
        right(465, y, nine_2026, is_bold=is_bold)
        right(508, y, nine_2025, is_bold=is_bold)

    y = 142
    data_row(y, "Процентные доходы, рассчитанные по методу эффективной "
                "процентной ставки", "3", "1 075,4", "1 204,4",
             "3 244,5", "3 732,4")
    y += 14
    data_row(y, "Процентные расходы", "3", "(872,4)", "(1 096,8)",
             "(2 670,9)", "(3 508,1)")
    y += 14
    data_row(y, "Чистые процентные доходы", "3", "219,8", "121,1",
             "625,4", "267,9", is_bold=True)
    y += 14
    data_row(y, "Чистые комиссионные доходы", "4", "102,4", "80,1",
             "278,2", "203,2", is_bold=True)
    y += 14
    data_row(y, "Чистая прибыль", "", "182,3", "141,4", "407,5", "353,9",
             is_bold=True)
    y += 14
    data_row(y, "Акционеров материнского банка", "", "177,0", "136,8",
             "393,1", "332,7")

    data = doc.tobytes()
    doc.close()
    return data


def build_tbank_halfyear_pdf(regular, bold, regular_path, bold_path) -> bytes:
    """ОПиУ Т-Банка за 6 месяцев: заголовок переносится, шапки — по словам.

    Название таблицы занимает две строки, и шаблон названия заканчивается
    в его середине («…отчет о прибылях и убытках и прочем / совокупном
    доходе за три и шесть месяцев…»). Раньше хвост заголовка попадал
    в шапку колонок, склеивался с «30 июня» в один кластер, и квартал
    сливался с полугодием. Подписи колонок стоят столбиком по словам
    («За шесть» / «месяцев,» / «закончив-» / «шихся» / «30 июня»), годы
    на строке единиц — со сноской («2025 года*»).
    """
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    def put(x, y, text, is_bold=False, size=9):
        page.insert_text(
            (x, y), text,
            fontname="f-bold" if is_bold else "f-reg",
            fontfile=bold_path if is_bold else regular_path,
            fontsize=size,
        )

    def right(x_right, y, text, is_bold=False, size=9):
        font = bold if is_bold else regular
        put(x_right - font.text_length(text, size), y, text, is_bold, size)

    # Колонки: 6м 2026 (370), 3м 2026 (427), 6м 2025 (491), 3м 2025 (553).
    put(60, 70, "Консолидированный сокращенный промежуточный отчет о "
                "прибылях и убытках и прочем")
    put(60, 82, "совокупном доходе за три и шесть месяцев, закончившихся "
                "30 июня 2026 года")
    put(300, 94, "Не аудировано")
    for x_right, words in ((370, ("За шесть", "месяцев,")),
                           (427, ("За три", "месяца,")),
                           (491, ("За шесть", "месяцев,")),
                           (553, ("За три", "месяца,"))):
        right(x_right, 106, words[0])
        right(x_right, 116, words[1])
        right(x_right, 126, "закончившихся")
        right(x_right, 136, "30 июня")
    put(60, 146, "В млрд руб.")
    right(370, 146, "2026 года")
    right(427, 146, "2026 года")
    right(491, 146, "2025 года*")
    right(553, 146, "2025 года*")

    y = 165
    put(60, y, "Процентная выручка")
    right(370, y, "558,7")
    right(427, y, "282,6")
    right(491, y, "515,1")
    right(553, y, "261,2")
    y += 16
    put(60, y, "Процентные расходы")
    right(370, y, "(247,4)")
    right(427, y, "(120,4)")
    right(491, y, "(243,6)")
    right(553, y, "(130,5)")
    y += 16
    put(60, y, "Прибыль за период", is_bold=True)
    right(370, y, "74,5", is_bold=True)
    right(427, y, "39,5", is_bold=True)
    right(491, y, "80,2", is_bold=True)
    right(553, y, "46,7", is_bold=True)

    data = doc.tobytes()
    doc.close()
    return data


fonts = find_fonts()
if fonts is None:
    print("SKIP: не найден шрифт с кириллицей (Arial/DejaVu/Liberation)")
    raise SystemExit(0)

pdf_bytes = build_pdf(*fonts)
parsed = svc.parse_pdf(pdf_bytes, "fixture.pdf")

# =============================================================================
# 1. Таблица найдена, колонки распознаны
# =============================================================================
check(len(parsed["tables"]) == 1, "найдена одна таблица")
income = parsed["tables"][0] if parsed["tables"] else {}
check(income.get("key") == "income", "таблица — «Отчет о прибылях и убытках»")
check(income.get("page") == 1, "страница таблицы определена")
check(
    income.get("columns") == ["Показатель", "За 6 мес. 2026", "За 6 мес. 2025"],
    "колонки: подпись + два периода",
)
check(income.get("units") == "(в миллионах рублей)", "единицы измерения в шапке")

rows = income.get("rows", [])
labels = [row["label"] for row in rows]
cells_by_label = {row["label"]: row["cells"] for row in rows}

# =============================================================================
# 2. Структура строк
# =============================================================================
check(labels[:1] == ["Выручка от реализации"], "первая строка — раздел, а не шапка")
check(
    rows and rows[0]["section"] and rows[0]["bold"],
    "строка-раздел помечена как раздел и выделена",
)
check(
    cells_by_label.get("Выручка от реализации углеводородов") == ["816 587", "783 073"],
    "значения статьи извлечены в свои колонки",
)
check(
    cells_by_label.get("Налоги, кроме налога на прибыль") == ["(153 487)", "(101 199)"],
    "отрицательные значения сохранены в скобках",
)
check(
    "Экономия (расходы) по отложенному налогу на прибыль, нетто" in cells_by_label,
    "перенос названия статьи склеен в одну строку",
)
check(
    cells_by_label.get("Прибыль") == ["221 013", "227 291"],
    "итоговая строка на месте",
)
check(
    next((r["bold"] for r in rows if r["label"] == "Прибыль"), False),
    "жирный итог помечен bold",
)
check(
    next((r["indent"] for r in rows if r["label"] == "Выручка от реализации углеводородов"), 0) > 0,
    "подстатьи получили отступ",
)
check(
    not any("2026" == cell for row in rows for cell in row["cells"]),
    "строка годов не попала в данные",
)

# =============================================================================
# 2б. Шапка Сбербанка: подписи периодов над строкой единиц
# =============================================================================
check(
    not svc._is_toc_page([
        svc.Line(
            tokens=[svc.Token(text="Расходы на содержание персонала", x0=60,
                              x1=200, y0=0, y1=10, size=9, bold=False)],
            y=5, page_width=595,
        ),
    ]),
    "строка «на содержание персонала» — не оглавление",
)

# =============================================================================
# 2в. Шапка-дата над колонками (ВТБ, баланс-скан)
# =============================================================================
# Строка «31 марта 2026 г.» стоит над колонками, а год «2026» попадает
# внутрь первой колонки. Если такую строку считать статьёй, шапка ниже
# строки единиц не попадёт в названия колонок, и обе колонки баланса
# получат одно имя из заголовка («на 31 марта 2026 года и 31 декабря
# 2025 года») — одну колонку 2025Q1 вместо 2026Q1 и 2025.
def line_from_words(words):
    tokens = []
    x = 0.0
    for word in words:
        tokens.append(svc.Token(text=word, x0=x, x1=x + 20,
                                y0=0, y1=10, size=10, bold=False))
        x += 30
    return svc.Line(tokens=tokens, y=0, page_width=1000)


check(
    svc._is_headerish(line_from_words(["31", "марта", "2026", "г."])),
    "строка-дата «31 марта 2026 г.» — шапка, а не статья",
)
check(
    svc._is_headerish(line_from_words(["(31", "марта", "2026", "года)"])),
    "дата в скобках — тоже шапка",
)
check(
    not svc._is_headerish(line_from_words(
        ["Сальдо", "на", "31", "декабря", "2024", "г."])),
    "«Сальдо на 31 декабря 2024 г.» — статья, не шапка",
)

# OCR читает цифру как букву-двойник внутри числа («38 018,з» — итог
# активов ВТБ): чиним, только если слово целиком становится числом.
check(svc._ocr_fix_digits("018,з") == "018,3", "OCR: «018,з» → «018,3»")

# =============================================================================
# 2г. Оглавление с подписью колонки («Содержание Стр.», Мосбиржа 1 кв. 2026)
# =============================================================================
# Такая страница — оглавление: без этого отчет о прибылях и убытках
# «находился» в строке оглавления, и таблица собиралась из мусора.
def toc_line(text):
    token = svc.Token(text=text, x0=10, x1=10 + len(text) * 5,
                      y0=0, y1=10, size=10, bold=False)
    return svc.Line(tokens=[token], y=0, page_width=1000)


check(svc._is_toc_page([toc_line("Содержание Стр.")]),
      "«Содержание Стр.» — страница-оглавление")
check(svc._is_toc_page([toc_line("Содержание")]),
      "«Содержание» — страница-оглавление")
check(not svc._is_toc_page([toc_line("Содержание операций с драгоценными металлами")]),
      "строка-статья со словом «Содержание» — не оглавление")

# =============================================================================
# 2д. Слияние двух чтений OCR одной страницы (Мосбиржа 3 кв. 2026)
# =============================================================================
# В одном чтении ячейка оборвана («15» вместо «15 081,1»), в другом
# строка прочитана целиком — из второго чтения забираем полные числа;
# ячейки, которых в базовом чтении нет вовсе («Расходы на персонал»
# за квартал, пропущенная движком), добавляются.
def ocr_line(y, words):
    tokens = []
    x = 40.0
    for text in words:
        x1 = x + len(text) * 6.0
        tokens.append(svc.Token(text=text, x0=x, x1=x1,
                                y0=y - 5, y1=y + 5, size=10, bold=False))
        x = x1 + 8.0
    return svc.Line(tokens=tokens, y=y, page_width=1000)


# База: в строке «Процентные доходы» число оборвано («15»), строка
# «Прочие доходы» без чисел — движок пропустил ячейку.
base = [
    ocr_line(100, ["Комиссионные", "доходы"]),
    ocr_line(112, ["Процентные", "доходы", "15"]),
    ocr_line(124, ["Прочие", "доходы"]),
]
# Второе чтение: числа полные, пропущенная ячейка на месте.
alt = [
    ocr_line(101, ["Комиссионные", "доходы"]),
    ocr_line(113, ["Процентные", "доходы", "15", "081,1"]),
    ocr_line(125, ["Прочие", "доходы", "(4", "784,1)"]),
]
merged = svc._merge_ocr_lines(base, alt)
texts_by_y = {
    round(line.y): [t.text for t in line.tokens] for line in merged
}
check("081,1" in texts_by_y.get(112, []),
      "OCR-слияние: обрыв «15» дополнен вторым чтением")
check("(4" in texts_by_y.get(124, []),
      "OCR-слияние: пропущенная ячейка добавлена из второго чтения")
check(len(merged) == 3 and 136 not in texts_by_y,
      "OCR-слияние: строки без пары по Y не переносятся")
# Токен, накрывающий число базы с бо́льшим числом цифр, заменяет его
# («15 081,1» одним словом поверх обрыва «15»).
base2 = [ocr_line(112, ["Процентные", "доходы", "15"])]
alt2 = [ocr_line(112, ["Процентные", "доходы", "15 081,1"])]
merged2 = svc._merge_ocr_lines(base2, alt2)
check([t.text for t in merged2[0].tokens]
      == ["Процентные", "доходы", "15 081,1"],
      "OCR-слияние: полное число заменяет обрыв")
check(svc._ocr_fix_digits("38") == "38", "OCR: число без двойников не меняется")
check(svc._ocr_fix_digits("ООО") == "ООО", "OCR: «ООО» не превращается в «000»")
check(svc._ocr_fix_digits("з") == "з", "OCR: одиночный двойник чинит только контекст")

# =============================================================================
# 2е. Апостроф-разделитель, принятый OCR за единицу (НОВАТЭК 6м2026)
# =============================================================================
# В одном чтении «793'299», в другом апостроф стал цифрой 1 —
# «7931299», и у искажённого варианта цифр формально больше. При
# разногласии чтение с разделителем разрядов вернее — в обоих
# направлениях слияния, кто бы ни был базой.
base3 = [ocr_line(112, ["Итого", "обязательства", "7931299"])]
alt3 = [ocr_line(112, ["Итого", "обязательства", "793'299"])]
merged3 = svc._merge_ocr_lines(base3, alt3)
check([t.text for t in merged3[0].tokens]
      == ["Итого", "обязательства", "793'299"],
      "OCR-слияние: «7931299» (апостроф → 1) заменен чтением с разделителем")
# Обратная база: испорченное чтение в базе, верное — во втором.
base4 = [ocr_line(112, ["Итого", "обязательства", "793'299"])]
alt4 = [ocr_line(112, ["Итого", "обязательства", "7931299"])]
merged4 = svc._merge_ocr_lines(base4, alt4)
check([t.text for t in merged4[0].tokens]
      == ["Итого", "обязательства", "793'299"],
      "OCR-слияние: база с разделителем не вытесняется фантомной единицей")
# Согласные чтения не трогаем: «2907269» (=2'907'269 без разделителей)
# в обоих чтениях — настоящие 7 цифр капитала НОВАТЭК.
base5 = [ocr_line(112, ["Итого", "капитал", "2907269"])]
alt5 = [ocr_line(112, ["Итого", "капитал", "2907269"])]
merged5 = svc._merge_ocr_lines(base5, alt5)
check([t.text for t in merged5[0].tokens]
      == ["Итого", "капитал", "2907269"],
      "OCR-слияние: согласованные чтения без разделителей сохраняются")
check(svc._token_has_group_sep("793'299")
      and svc._token_has_group_sep("423' 192")
      and svc._token_has_group_sep("15 081,1"),
      "разделитель разрядов: апостроф и пробел между цифрами")
check(not svc._token_has_group_sep("7931299")
      and not svc._token_has_group_sep("337925"),
      "склеенное чтение без разделителей не выглядит разделенным")

# =============================================================================
# 2ж. Вырожденный текстовый слой над таблицей-картинкой
# =============================================================================
# Скан с текстовым слоем из одного колонтитула («ПАО «НОВАТЭК»» над
# таблицей-картинкой) таблицы не даст: страницу нужно распознавать OCR,
# как и полностью пустую. Настоящая страница с таблицей — десятки строк
# и сотни цифр.
def plain_line(text):
    return toc_line(text)


check(svc._page_needs_ocr([]), "пустая страница — кандидат на OCR")
check(svc._page_needs_ocr(
    [plain_line("ПАО «НОВАТЭК»"), plain_line("5")],
), "колонтитул и номер страницы над таблицей-картинком — кандидат")
check(svc._page_needs_ocr([
    plain_line("ПАО «НОВАТЭК»"),
    plain_line("по состоянию на 30 июня 2026 г."),
    plain_line("На 30 июня 2026 г. На 31 декабря 2025 г."),
]), "шапка отчета над таблицей-картинком — кандидат на OCR")
check(not svc._page_needs_ocr([
    plain_line("Основные средства 1'298'176"),
    plain_line("Прочие долгосрочные активы 1'593'452"),
    plain_line("Итого долгосрочные активы 2'891'628"),
    plain_line("Итого активы 3'715'375"),
]), "страница с числами таблицы — не кандидат")


# =============================================================================
# 2з. Причина ошибки без маскировки справкой об OCR
# =============================================================================
# Справка «страницы-сканы распознаны OCR» не должна подменять собой
# причину «таблицы не распознаны» — иначе пользователь не видит, какие
# формы не нашлись.
check(svc._primary_reason([
    {"title": "Распознавание OCR", "reason": "Страницы-сканы распознаны OCR."},
    {"title": "Бухгалтерский баланс", "reason": "Таблица не найдена."},
]) == "Таблица не найдена.",
      "причина по таблице информативнее справки об OCR")
check(svc._primary_reason([
    {"title": "Распознавание OCR", "reason": "Страницы-сканы распознаны OCR."},
]) == "Страницы-сканы распознаны OCR.",
      "без причин по таблицам остаётся справка об OCR")
check(svc._primary_reason([]) == "таблицы отчётности не найдены",
      "без заметок — общий текст причины")


sber_parsed = svc.parse_pdf(build_sber_pdf(*fonts), "sber.pdf")
sber_tables = {t["key"]: t for t in sber_parsed["tables"]}
check(
    "income" in sber_tables and "balance" in sber_tables,
    "Сбер: ОПиУ и баланс найдены (слово «содержание» в статье — не оглавление)",
)
income_sber = sber_tables.get("income") or {}
income_names = [str(name) for name in income_sber.get("columns") or []]
check(
    len(income_names) == 3
    and "За три месяца, закончившихся 31 марта" in income_names[1]
    and income_names[1].endswith("2026 года")
    and income_names[2].endswith("2025 года"),
    "Сбер: подзаголовок периода и годы со строки единиц — в названиях колонок",
)
balance_sber = sber_tables.get("balance") or {}
check(
    balance_sber.get("columns") == [
        "Показатель", "31 марта 2026 года", "31 декабря 2025 года",
    ],
    "Сбер: даты и годы над строкой единиц — названия колонок баланса",
)

sber_columns = report_metrics_service.build_columns(sber_parsed["tables"])
check(
    [c["label"] for c in sber_columns] == ["2025", "2026Q1"],
    "Сбер: балансовый 2025 и текущий квартал 2026 — сравнительный "
    "1кв 2025 колонку не создает",
)
sber_2025 = {c["label"]: c["values"] for c in sber_columns}
year_2025 = sber_2025.get("2025") or {}
check(year_2025.get("total_assets") == {"v": 68814.5, "u": "bn"}
      and year_2025.get("equity") == {"v": 8351.6, "u": "bn"},
      "Сбер: сравнительный баланс «31 декабря 2025» — годовая колонка")
check("net_profit_total" not in year_2025,
      "Сбер: в балансовой колонке 2025 нет статей ОПиУ")
sber_values = {c["label"]: c["values"] for c in sber_columns}
q1 = sber_values.get("2026Q1") or {}
check(q1.get("net_profit_total") == {"v": 507.9, "u": "bn"},
      "Сбер: «Прибыль за период» — чистая прибыль за квартал")
check(q1.get("total_assets") == {"v": 69034.7, "u": "bn"},
      "Сбер: «ИТОГО АКТИВОВ» приклеен к кварталу")
check(q1.get("equity") == {"v": 8871.4, "u": "bn"},
      "Сбер: «Итого собственных средств» — капитал")
check(q1.get("deposits") == {"v": 49846.3, "u": "bn"},
      "Сбер: депозиты = физлица + корпоративные клиенты")
check(q1.get("roe") == {"v": 22.9276, "u": "pct"},
      "Сбер: ROE годовые = прибыль акционерам / капитал × 4")

# Полугодовой отчет Сбербанка: два заголовка периода над строкой единиц,
# квартальные колонки не должны сливаться с колонками нарастающего итога.
half_parsed = svc.parse_pdf(build_sber_halfyear_pdf(*fonts), "sber_6m.pdf")
half_tables = {t["key"]: t for t in half_parsed["tables"]}
half_income = half_tables.get("income") or {}
check(
    half_income.get("columns") == [
        "Показатель",
        "За шесть месяцев, закончившихся 30 июня 2026 года",
        "За шесть месяцев, закончившихся 30 июня 2025 года",
        "За три месяца, закончившихся 30 июня 2026 года",
        "За три месяца, закончившихся 30 июня 2025 года",
    ],
    "Сбер 6м: квартальные и полугодовые колонки получили свои заголовки",
)
half_columns = report_metrics_service.build_columns(half_parsed["tables"])
check(
    [c["label"] for c in half_columns] == ["2026 1п", "2026Q2"],
    "Сбер 6м: квартал и полугодие 2026 — отдельные колонки, "
    "сравнительные 1п и Q2 2025 колонок не создают",
)
half_values = {c["label"]: c["values"] for c in half_columns}
check(half_values.get("2026Q2", {}).get("net_interest_income") ==
      {"v": 1066.8, "u": "bn"},
      "Сбер 6м: ЧПД квартала из своей колонки, а не из полугодия")
check(half_values.get("2026 1п", {}).get("net_interest_income") ==
      {"v": 2051.1, "u": "bn"},
      "Сбер 6м: ЧПД полугодия не перебивается квартальным")
check(not any(c.get("year") == 2025 for c in half_columns),
      "Сбер 6м: сравнительные колонки 2025 не создаются")

# Полугодовой отчет Т-Банка: заголовок переносится на вторую строку
# («…и прочем / совокупном доходе за три и шесть месяцев…»), подписи
# колонок стоят столбиком, годы — со сноской («2025 года*»).
tbank_parsed = svc.parse_pdf(build_tbank_halfyear_pdf(*fonts), "tbank_6m.pdf")
tbank_income = next(
    (t for t in tbank_parsed["tables"] if t["key"] == "income"), {},
)
check(
    "совокупном доходе" in str(tbank_income.get("raw_title", "")).lower(),
    "Т-Банк: хвост перенесенного заголовка остался в названии таблицы",
)
tbank_columns = report_metrics_service.build_columns(tbank_parsed["tables"])
check(
    [c["label"] for c in tbank_columns] == ["2026 1п", "2026Q2"],
    "Т-Банк: квартал и полугодие 2026 — отдельные колонки, "
    "сравнительные 1п и Q2 2025 колонок не создают",
)
tbank_values = {c["label"]: c["values"] for c in tbank_columns}
check(tbank_values.get("2026Q2", {}).get("net_interest_income") ==
      {"v": 162.2, "u": "bn"},
      "Т-Банк: ЧПД квартала из колонки «За три месяца»")
check(tbank_values.get("2026Q2", {}).get("net_profit_total") ==
      {"v": 39.5, "u": "bn"},
      "Т-Банк: прибыль квартала не смешалась с полугодием")
check(not any(c.get("year") == 2025 for c in tbank_columns),
      "Т-Банк: сравнительные колонки 2025 не создаются")

# =============================================================================
# 2г. Шапка ВТБ 9м2026: «За три месяца,» / «закончившихся 30 сентября»
# стоят НИЖЕ строки единиц, и «За три месяца,» перекрывает только правую
# колонку своей пары. Без кластеризации подписей шапки левая колонка
# теряет «за три месяца», распознаётся как «9 месяцев» и поглощает
# значения квартала (у квартала остаются только ЧП и баланс).
# =============================================================================
vtb9m_income = svc.parse_pdf(
    build_vtb_nine_months_pdf(*fonts), "vtb_9m.pdf",
)
vtb9m_columns = report_metrics_service.build_columns(vtb9m_income["tables"])
check(
    [c["label"] for c in vtb9m_columns] == ["2026 9м", "2026Q3"],
    "ВТБ 9м: квартал и 9 месяцев 2026 — отдельные колонки, "
    "сравнительные 2025 колонок не создают",
)
vtb9m_values = {c["label"]: c["values"] for c in vtb9m_columns}
check(vtb9m_values.get("2026Q3", {}).get("net_interest_income") ==
      {"v": 219.8, "u": "bn"},
      "ВТБ 9м: ЧПД квартала из колонки «За три месяца»")
check(vtb9m_values.get("2026Q3", {}).get("net_fee_income") ==
      {"v": 102.4, "u": "bn"},
      f"ВТБ 9м: комиссионные квартала не уехали в «9 месяцев» "
      f"({vtb9m_values.get('2026Q3', {}).get('net_fee_income')})")
check(vtb9m_values.get("2026 9м", {}).get("net_interest_income") ==
      {"v": 625.4, "u": "bn"},
      "ВТБ 9м: у колонки 9 месяцев свои нарастающие значения")
check(not any(c.get("year") == 2025 for c in vtb9m_columns),
      "ВТБ 9м: сравнительные колонки 2025 не создаются")

# =============================================================================
# 3. ZIP и валидация файла
# =============================================================================
buffer = io.BytesIO()
with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("reports/Novatek.pdf", pdf_bytes)
files = svc.extract_pdfs("upload.zip", buffer.getvalue())
check(len(files) == 1 and files[0][0] == "Novatek.pdf", "PDF извлечён из ZIP")

# 7z: расширение и сигнатура файла, тип исходника для скачивания.
sevenz_buffer = io.BytesIO()
with py7zr.SevenZipFile(sevenz_buffer, "w") as archive:
    archive.writestr(pdf_bytes, "reports/Novatek.pdf")
files = svc.extract_pdfs("upload.7z", sevenz_buffer.getvalue())
check(len(files) == 1 and files[0][0] == "Novatek.pdf", "PDF извлечён из 7z")
files = svc.extract_pdfs("upload.bin", sevenz_buffer.getvalue())
check(len(files) == 1 and files[0][0] == "Novatek.pdf",
      "7z распознаётся по сигнатуре файла без расширения")
check(svc._file_kind("report.7z") == "7z", "file_kind для 7z")


def _text_line(text, y):
    """Строка-заглушка страницы: слова токенами, как после OCR."""
    tokens = [
        svc.Token(text=word, x0=i * 8, x1=i * 8 + 7, y0=y, y1=y + 10,
                  size=10, bold=False)
        for i, word in enumerate(text.split())
    ]
    return svc.Line(tokens=tokens, y=float(y), page_width=600)


# OCR искажает заголовки сканов («прибыли или убыпже» вместо «прибылях
# и убытках», совмещённая форма «отчет о прибыли … и прочем совокупном
# Доходе») — паттерны _TABLE_DEFS должны их находить.
ocr_lines = [
    _text_line("Промежуточный сокращенный отчет о прибыли или убыпже и "
               "прочем совокупном Доходе", 0),
    _text_line("за три и шесть месяцев, закончившихся 30 июня 2026 года", 14),
    _text_line("Выручка 35 651 425 31 689 473 80 595 849 68 458 489", 28),
]
table_defs = {d["key"]: d for d in svc._TABLE_DEFS}
for table_key in ("income", "comprehensive"):
    heading = svc._find_heading(
        ocr_lines, re.compile(table_defs[table_key]["pattern"], re.IGNORECASE))
    check(heading is not None, f"OCR-заголовок «{table_key}» распознаётся")

# Шапка ОПиУ-скана (координаты — Россети Ленэнерго 6м2026): подзаголовок
# документа-баннер «за три и шесть месяцев…» на всю ширину таблицы (строка
# единиц при этом не распознана) и подписи ПАР колонок — «За три месяца»
# над парой 2026/2025, «За шесть месяцев» над второй парой. Баннер не
# должен склеить пары, иначе квартал прилипает к полугодию.
def _money(label, values, y):
    tokens = [(label, 250.0, 300.0)]
    tokens += [(v, right - 52.0, right)
               for v, right in zip(values, (362.3, 425.8, 489.9, 550.6))]
    return _ocr_line(tokens, y)


def _ocr_line(tokens, y):
    """Строка OCR-скана: слова с координатами (текст, x0, x1)."""
    return svc.Line(
        tokens=[svc.Token(text=w, x0=a, x1=b, y0=y, y1=y + 10, size=10,
                          bold=False) for w, a, b in tokens],
        y=float(y), page_width=620)


# OCR коверкает заголовок баланса («ОТЧЕТ О ФИНАНСОВОМ ПОЛОЖЕНИИ» →
# «…ФИНАНСОВОМ / ПОЛО>КЕНИИ», ВТБ 9м2025 стр. 7-скан) — шаблон должен
# находить баланс с мусором внутри слова, иначе ключ «balance» перехватывает
# обзорная таблица финобзора с колонками «Значение 1..N» без периодов.
def _balance_row(label, note, v2025, v2024, y):
    tokens = [(word, 40.0 + i * 9, 46.0 + i * 9)
              for i, word in enumerate(label.split())]
    if note:
        tokens.append((note, 262.0, 288.0))
    tokens.append((v2025, 306.0, 362.0))
    tokens.append((v2024, 386.0, 442.0))
    return _ocr_line(tokens, y)


vtbr_balance_lines = [
    _ocr_line([("БАНК", 60.0, 100.0), ("ВТБ", 105.0, 140.0)], 0),
    _ocr_line([("ОБОБЩЕННЫЙ", 60.0, 150.0), ("ПРОМЕЖУТОЧНЫЙ", 155.0, 270.0),
               ("КОНСОЛИДИРОВАННЫЙ", 275.0, 420.0), ("ОТЧЕТ", 425.0, 460.0),
               ("О", 465.0, 475.0), ("ФИНАНСОВОМ", 480.0, 570.0)], 14),
    _ocr_line([("ПОЛО>КЕНИИ", 60.0, 150.0)], 28),
    _ocr_line([("НА", 60.0, 80.0), ("30", 85.0, 100.0),
               ("СЕНТЯБРЯ", 105.0, 170.0), ("2025", 175.0, 205.0),
               ("ГОДА", 210.0, 245.0), ("И", 250.0, 260.0),
               ("31", 265.0, 280.0), ("ДЕКАБРЯ", 285.0, 350.0),
               ("2024", 355.0, 385.0), ("ГОДА", 390.0, 425.0)], 42),
    _ocr_line([("(В", 60.0, 75.0), ("МИЛЛИАРДАХ", 80.0, 160.0),
               ("РОССИЙСКИХ", 165.0, 250.0), ("РУБЛЕЙ)", 255.0, 310.0)], 56),
    _ocr_line([("Прим.", 252.0, 282.0), ("30", 296.0, 311.0),
               ("сентября", 316.0, 366.0), ("31", 384.0, 399.0),
               ("декабря", 404.0, 454.0)], 70),
    _ocr_line([("2025", 318.0, 346.0), ("г.", 348.0, 358.0),
               ("2024", 406.0, 434.0), ("г.", 436.0, 446.0)], 84),
    _balance_row("АКТИВЫ", None, "", "", 98),
    _balance_row("Денежные средства и краткосрочные активы", "1",
                 "1 574,8", "2 018,1", 112),
    _balance_row("Кредиты и авансы клиентам", "2", "22 650,6", "22 606,7", 126),
    _balance_row("ИТОГО АКТИВЫ", None, "39 095,9", "36 070,2", 140),
    _balance_row("ИТОГО ОБЯЗАТЕЛЬСТВА", None, "36 365,1", "33 380,9", 154),
    _balance_row("ИТОГО КАПИТАЛ", None, "2 730,8", "2 689,3", 168),
]
vtbr_heading = svc._find_heading(
    vtbr_balance_lines,
    re.compile(table_defs["balance"]["pattern"], re.IGNORECASE),
    denoise=True,
)
check(vtbr_heading is not None,
      "OCR-заголовок баланса «ПОЛО>КЕНИИ» распознается")
vtbr_table = svc._parse_table(
    vtbr_balance_lines, vtbr_heading, 7, table_defs["balance"], ocr=True,
)
vtbr_columns = report_metrics_service.build_columns(
    [vtbr_table] if vtbr_table else [],
)
vtbr_keys = [c["key"] for c in vtbr_columns]
check("2025-09-30:nine" in vtbr_keys and "2024-12-31:year" in vtbr_keys,
      f"баланс «ПОЛО>КЕНИИ» дает колонки 30.09.2025 и 31.12.2024: {vtbr_keys}")
vtbr_values = {c["key"]: c["values"] for c in vtbr_columns}
check(vtbr_values.get("2025-09-30:nine", {}).get("total_assets") ==
      {"v": 39095.9, "u": "bn"}
      and vtbr_values.get("2025-09-30:nine", {}).get("equity") ==
      {"v": 2730.8, "u": "bn"},
      "баланс «ПОЛО>КЕНИИ»: активы и капитал 30.09.2025 собраны")



banner_lines = [
    _ocr_line([("Промежуточный", 60.0, 160.0), ("сокращенный", 165.0, 250.0),
               ("отчет", 255.0, 292.0), ("о", 296.0, 305.0),
               ("прибыли", 309.0, 360.0), ("или", 363.0, 385.0),
               ("убыпже", 388.0, 434.0), ("и", 437.0, 445.0),
               ("прочем", 448.0, 495.0), ("совокупном", 498.0, 560.0),
               ("Доходе", 563.0, 610.0)], 0),
    # Баннер шириной 228 > 0.75 ширины таблицы (242).
    _ocr_line([("за", 329.0, 338.0), ("три", 340.0, 355.0), ("и", 357.0, 362.0),
               ("шесть", 364.0, 389.0), ("месяцев,", 391.0, 424.0),
               ("закончившихся", 426.0, 484.0), ("30", 486.0, 495.0),
               ("июня", 497.0, 517.0), ("2026", 519.0, 538.0),
               ("года", 540.0, 557.0)], 14),
    _ocr_line([("За", 341.0, 350.0), ("три", 352.0, 367.0),
               ("месяца,", 369.0, 400.0), ("За", 459.0, 468.0),
               ("шесть", 471.0, 495.0), ("месяцев,", 498.0, 533.0)], 38),
    _ocr_line([("закончившихся", 318.0, 382.0), ("30", 386.0, 395.0),
               ("июня", 398.0, 420.0), ("закончившихся", 443.0, 508.0),
               ("30", 512.0, 521.0), ("июня", 524.0, 546.0)], 52),
    _ocr_line([("Прим.", 278.0, 303.0), ("2026", 320.0, 338.0),
               ("года", 340.0, 357.0), ("2025", 380.0, 398.0),
               ("года", 400.0, 418.0), ("2026", 452.0, 470.0),
               ("года", 472.0, 490.0), ("2025", 506.0, 524.0),
               ("года", 526.0, 544.0)], 66),
    _money("Выручка", ["35651425", "31689473", "80595849", "68458489"], 84),
    _money("Операционные расходы", ["24792300", "21745656", "51578889",
                                    "45080746"], 98),
    _money("Прибыль за период", ["9273165", "8406259", "24451455",
                                 "20409453"], 112),
]
banner_table = svc._parse_table(
    banner_lines, 0, 5, table_defs["income"], ocr=True)
banner_names = banner_table["columns"]
check("три месяца" in banner_names[1] and "шесть месяцев" in banner_names[3]
      and "шесть месяцев" not in banner_names[1],
      f"пары колонок шапки не склеились баннером: {banner_names[1:3]}")
banner_columns = report_metrics_service.build_columns([banner_table])
banner_labels = sorted(c["label"] for c in banner_columns)
check(banner_labels == ["2026 1п", "2026Q2"],
      f"колонки OCR-ОПиУ: {banner_labels} — сравнительные 2025 колонок не создают")
banner_values = {c["label"]: c["values"] for c in banner_columns}
check(banner_values["2026Q2"]["revenue"]["v"] == 35651425
      and banner_values["2026 1п"]["revenue"]["v"] == 80595849,
      "значения Q2 и полугодия не смешались")

try:
    svc.extract_pdfs("notes.txt", b"hello")
    check(False, "неподдерживаемый файл должен отвергаться")
except ValueError:
    check(True, "неподдерживаемый файл отвергается")

check(svc._period_from(parsed["tables"]) == "2026 / 2025", "периоды для истории загрузок")

# Сегментное примечание: парсер находит таблицу по заголовку
# «Сегментная информация», а пересбор с reparse дотягивает её в
# tables_json загрузок, сделанных до появления этого ключа; уже
# распознанные таблицы при повторном разборе не трогаются.
def build_segments_pdf(regular, bold, regular_path, bold_path) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    def put(x, y, text, is_bold=False, size=9):
        page.insert_text(
            (x, y), text,
            fontname="f-bold" if is_bold else "f-reg",
            fontfile=bold_path if is_bold else regular_path,
            fontsize=size,
        )

    def right(x_right, y, text, is_bold=False, size=9):
        font = bold if is_bold else regular
        put(x_right - font.text_length(text, size), y, text, is_bold, size)

    put(60, 70, "Сегментная информация (продолжение)", is_bold=True)
    put(60, 106, "(в миллионах российских рублей)", size=8)
    put(60, 132, "Показатель", size=8)
    right(380, 132, "Газовый бизнес", size=8)
    right(500, 132, "Итого", size=8)
    y = 160
    put(60, y, "Выручка от внешних продаж")
    right(380, y, "5 351 114")
    right(500, y, "9 770 671")
    y += 16
    put(60, y, "Амортизация")
    right(380, y, "815 110")
    right(500, y, "1 433 790")

    data = doc.tobytes()
    doc.close()
    return data


fonts = find_fonts()
if fonts:
    segments_pdf = build_segments_pdf(*fonts)
    segments_parsed = svc.parse_pdf(segments_pdf, "gazp_12m25.pdf")
    segments_table = next(
        (t for t in segments_parsed["tables"] if t.get("key") == "segments"),
        None,
    )
    check(segments_table is not None,
          "сегментное примечание распознано как таблица «segments»")
    check(any(
        (row.get("label") or "") == "Амортизация"
        for row in (segments_table or {}).get("rows", [])
    ), "сегментное примечание: строка «Амортизация» на месте")

    from types import SimpleNamespace
    fake_doc = SimpleNamespace(filename="gazp_12m25.pdf", file_data=segments_pdf)
    merged = svc._merge_reparsed_tables(fake_doc, [])
    check(merged is not None and len(merged) == 1
          and merged[0].get("key") == "segments",
          "пересборка с reparse добавляет таблицу нового ключа")
    stored = [{"key": "segments", "columns": [], "rows": []}]
    check(svc._merge_reparsed_tables(fake_doc, stored) is None,
          "пересборка с reparse: известные таблицы не дублируются")

# =============================================================================
# ЗАГОЛОВОК ФОРМЫ ПО ПРИЗНАКАМ СТРОК (_find_statement_heading)
#
# Страницы-сканы Ленэнерго 6м2025/год 2025: OCR искажает название формы
# («оп∙щет о финансовом положении», «°яўхет о Движении Денежных средств»),
# и оба шаблона заголовка не совпадают. Форма узнается по строкам таблицы.
# Фикстуры повторяют строки OCR-страницы (Line/Token в координатах PDF).
# =============================================================================
def ocr_line(y, words):
    """Строка OCR-страницы: слова с координатами (как в _ocr_page_lines)."""
    tokens = []
    x = 40.0
    for text in words:
        width = max(30.0, 6.0 * len(text))
        tokens.append(svc.Token(text=text, x0=x, x1=x + width,
                                y0=y, y1=y + 10.0, size=9.0, bold=False))
        x += width + 8.0
    return svc.Line(tokens=tokens, y=y, page_width=595.0)


balance_def = next(
    d for d in svc._TABLE_DEFS if d["key"] == "balance"
)
cashflow_def = next(
    d for d in svc._TABLE_DEFS if d["key"] == "cashflow"
)

# Баланс: заголовок искалечен, итоговые строки читаются чисто.
balance_page = [
    ocr_line(50, ["ПАО", "«Россети", "Ленэнерго»"]),
    ocr_line(60, ["опщет", "о", "финансовом", "положении"]),
    ocr_line(70, ["на", "30", "июня", "2025", "года"]),
    ocr_line(80, ["(в", "пуыс·чах", "российских", "рублях,", "если",
                  "не", "указано", "иное)"]),
    ocr_line(120, ["Итого", "внеоборотные", "активы", "256", "951", "776",
                   "243", "632", "461"]),
    ocr_line(130, ["Итого", "активы", "304", "762", "425", "299", "209",
                   "453"]),
    ocr_line(140, ["Итого", "капитал", "213", "673", "552", "199", "187",
                   "863"]),
    ocr_line(150, ["Итого", "обязательства", "91", "088", "873", "100",
                   "021", "590"]),
]
heading = svc._find_statement_heading(balance_page, balance_def)
check(heading == 1,
      "искаженный заголовок баланса найден по строкам «Итого …»")

# ОДДС, первая страница: секции инвестиций и финансов — на продолжении,
# форма узнается по шапке «Движение денежных средств» и итоговой строке.
cashflow_page = [
    ocr_line(50, ["ПАО", "«Россети", "Ленэнерго»"]),
    ocr_line(60, ["юпўўпя", "о", "Движении", "Делых¤эых", "средств"]),
    ocr_line(70, ["за", "шесть", "месяцев,", "закончтвшихся", "30", "июня",
                  "2025", "года"]),
    ocr_line(80, ["(в", "тысячах", "российских", "рублях,", "если", "не",
                  "указано", "иное)"]),
    ocr_line(165, ["ДВИЖЕНИЕ", "ДЕНЕЖНЫХ", "СРЕДСТВ"]),
    ocr_line(175, ["ОТ", "ОПЕРАЦИОННОЙ", "ДЕЯТЕЛЬНОСТИ"]),
    ocr_line(185, ["Прибыль", "за", "период", "20", "409", "453", "18",
                   "991", "409"]),
    ocr_line(195, ["Амортизация", "основных", "средств,", "нематериальных",
                   "активов", "9", "10", "070", "473", "9", "492", "420"]),
    ocr_line(205, ["Чистые", "денежные", "средства,", "полученные", "от",
                   "операционной", "685", "836", "26", "900", "713"]),
]
heading = svc._find_statement_heading(cashflow_page, cashflow_def)
check(heading == 1,
      "искаженный заголовок ОДДС найден по строкам первой страницы")

# Страница с одним признаком («операционной деятельности» в прозе) —
# не форма ОДДС: у признаков должно сойтись минимум две группы.
prose_page = [
    ocr_line(50, ["Примечание", "о", "сегментах"]),
    ocr_line(60, ["Выручка", "сегмента", "учитывает", "операционную",
                  "деятельность", "группы", "за", "период"]),
    ocr_line(70, ["Показатели", "сегментов", "за", "2025", "год", "2024",
                  "год", "итого"]),
    ocr_line(80, ["Газовый", "бизнес", "10", "000", "9", "000"]),
    ocr_line(90, ["Нефтяной", "бизнес", "12", "000", "11", "000"]),
    ocr_line(100, ["Электроэнергетика", "8", "000", "7", "500"]),
    ocr_line(110, ["Прочие", "1", "500", "1", "200"]),
    ocr_line(120, ["Итого", "31", "500", "28", "700"]),
]
check(svc._find_statement_heading(prose_page, cashflow_def) is None,
      "страница с одним признаком не считается ОДДС")
check(svc._find_statement_heading(prose_page, balance_def) is None,
      "страница без итогов баланса не считается балансом")

# У страницы-оглавления признаков хватает, но таблицы там нет.
toc_lines = [
    ocr_line(50, ["СОДЕРЖАНИЕ"]),
    ocr_line(60, ["Бухгалтерский", "баланс", "………", "6"]),
    ocr_line(70, ["Отчет", "о", "движении", "денежных", "средств", "………",
                  "7"]),
]
check(svc._find_statement_heading(toc_lines, balance_def) is None,
      "страница-оглавление не выдается за баланс")

# Мало чисел под заголовком — обзорная страница, не форма.
review_page = [
    ocr_line(50, ["ПАО", "«Россети", "Ленэнерго»"]),
    ocr_line(60, ["опщет", "о", "финансовом", "положении"]),
    ocr_line(70, ["(в", "тысячах", "российских", "рублях)"]),
    ocr_line(80, ["Итого", "активы", "304", "762", "425"]),
]
check(svc._find_statement_heading(review_page, balance_def) is None,
      "страница без чисел данных не выдается за форму")

# Определение таблицы без признаков — прежнее поведение.
check(svc._find_statement_heading(balance_page, {"key": "income"}) is None,
      "определение без признаков не находит заголовок")

print()
if failures:
    print(f"❌ Провалено проверок: {failures}")
    raise SystemExit(1)
print("✅ Все проверки раздела «Отчетность» пройдены")
