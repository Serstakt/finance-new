"""Полуавтоматическая добыча отчетности MOEX-компаний.

Источник — smart-lab.ru (он же источник справочных значений в плейбуке):
страница /q/ТИКЕР/f/q/MSFO/ содержит таблицу показателей (стабильные
field-атрибуты) и служебные строки date/report_url — прямые ссылки на
файлы отчетов (e-disclosure FileLoad.ashx, сайты эмитентов). Это снимает
ручной шаг «найти и скачать PDF для каждой компании»:

  python -m scripts.fetch_report reports SBER          — список отчетов
  python -m scripts.fetch_report download SBER --latest 3
      скачать PDF/ZIP в data/reports/SBER/ (потом — report_cli ingest);
  python -m scripts.fetch_report smartlab SBER         — таблица значений
      (для *_REFERENCE_VALUES: field, подпись, значения по колонкам);
  python -m scripts.fetch_report name SBER             — имена эмитента
      (MOEX ISS, для поиска/проверки компании).

Сеть — stdlib urllib (в проекте requests нет). smart-lab отдаёт HTML
только с браузерным User-Agent; файлы идут без авторизации, но
«Скачать таблицу» (download-эндпоинт) — премиум, не используется.
"""
import argparse
import json
import re
import ssl
import sys
import urllib.request
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")
REPORTS_DIR = _REPO_ROOT / "data" / "reports"
_PERIOD_RE = re.compile(r"^(20\d{2})(?:Q([1-4]))?$")
_CELLS_RE = re.compile(r"<t[dh][^>]*>(.*?)</t[dh]>", re.S)
_ROW_FIELD_RE = re.compile(r'<tr\s+field="([^"]+)">(.*?)</tr>', re.S)
_HEADER_ROW_RE = re.compile(r'<tr class="header_row"[^>]*>(.*?)</tr>', re.S)


class FetchError(Exception):
    pass


# =============================================================================
# HTTP
# =============================================================================

def _open(url: str, timeout: int = 60) -> bytes:
    """GET с браузерным UA; SSL-ошибка Windows-сертификатов — без проверки."""

    def _get(verify: bool) -> bytes:
        request = urllib.request.Request(url, headers={
            "User-Agent": UA,
            "Accept": "*/*",
        })
        context = None
        if not verify:
            # Только публичные read-only URL; без проверки — у части
            # эмитентов (storage.ir.mts.ru) self-signed сертификат.
            context = ssl.create_default_context()
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        with urllib.request.urlopen(request, timeout=timeout,
                                    context=context) as response:
            code = response.getcode()
            if code != 200:
                raise FetchError(f"{url}: HTTP {code}")
            return response.read()

    try:
        return _get(verify=True)
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", None)
        is_bad_cert = isinstance(reason, ssl.SSLCertVerificationError) or (
            isinstance(reason, OSError)
            and "CERTIFICATE_VERIFY_FAILED" in str(reason)
        )
        if not is_bad_cert:
            raise FetchError(f"{url}: сеть недоступна ({reason})") from exc
        try:
            return _get(verify=False)
        except urllib.error.URLError as retry_exc:
            raise FetchError(
                f"{url}: сеть недоступна ({getattr(retry_exc, 'reason', retry_exc)})",
            ) from retry_exc
    except urllib.error.HTTPError as exc:
        raise FetchError(f"{url}: HTTP {exc.code}") from exc


def _html(url: str) -> str:
    return _open(url, timeout=30).decode("utf-8", errors="replace")


# =============================================================================
# РАЗБОР ТАБЛИЦЫ SMART-LAB
# =============================================================================

def _text(fragment: str) -> str:
    """Внутренний текст ячейки: без тегов, пробелы схлопнуты."""
    value = re.sub(r"<[^>]+>", " ", fragment)
    value = value.replace("&nbsp;", " ")
    return re.sub(r"\s+", " ", value).strip()


def _number(text: str):
    """«1 251» / «270.5» / «-12,3» → float; пустые ячейки → None."""
    clean = text.replace("\u00a0", " ").replace("&nbsp;", " ").strip()
    if not clean or clean == "?":
        return None
    clean = re.sub(r"(?<=\d)[\s'’](?=\d)", "", clean).replace(",", ".")
    try:
        return float(clean)
    except ValueError:
        return None


def _cell_payload(fragment: str) -> dict:
    """Ячейка: текст, число и первая ссылка, если есть."""
    link = re.search(r'href="([^"]+)"', fragment)
    text = _text(fragment)
    return {
        "text": text,
        "value": _number(text),
        "url": link.group(1).strip() if link else None,
    }


def _period_cells(fragment: str, count: int) -> tuple[list[str], list[str]]:
    """Ячейки строки: колонки периодов + LTM.

    Строка на smart-lab: <th>подпись</th><th>?</th><td>…chart…</td>
    затем значение на каждый период, разделитель <td class="ltm_spc">
    и ячейка LTM. Ведущий chart-td у части строк без класса, поэтому
    берем ровно count последних td до разделителя (сдвиг не терпит
    сопоставление «период → дата/файл»).
    """
    parts = re.split(r'<td class="ltm_spc"', fragment, maxsplit=1)
    before = parts[0]
    cells = re.findall(r"<td(?:\s+class=\"[^\"]*\")?\s*>(.*?)</td>",
                       before, re.S)
    periods = cells[-count:] if len(cells) >= count else cells
    ltm = []
    if len(parts) > 1:
        ltm = re.findall(r"<td(?:\s+class=\"[^\"]*\")?\s*>(.*?)</td>",
                         parts[1], re.S)[:1]
    return periods, ltm


def parse_smartlab(html: str) -> dict:
    """Таблица /q/ТИКЕР/f/…/ → {"periods": [...], "rows": {field: …}}.

    periods — шапка («2025Q3», «2021»); rows[field] — dict с label
    (текст первого th) и values (по колонкам periods; LTM отдельным
    ключом, smart-lab ставит его после колонок периода).
    """
    table = re.search(
        r'<table class="simple-little-table financials".*?</table>',
        html, re.S,
    )
    if table is None:
        raise FetchError("smart-lab: таблица financials не найдена "
                         "(тикер есть на smart-lab? страница не заблокирована?)")
    body = table.group(0)

    header = _HEADER_ROW_RE.search(body)
    if header is None:
        raise FetchError("smart-lab: строка шапки не найдена")
    periods: list[str] = []
    for fragment in _CELLS_RE.findall(header.group(1)):
        token = _text(fragment)
        if _PERIOD_RE.match(token):
            periods.append(token)
    if not periods:
        raise FetchError("smart-lab: в шапке нет колонок периодов")

    rows: dict[str, dict] = {}
    for field, fragment in _ROW_FIELD_RE.findall(body):
        label_match = re.search(r"<th[^>]*>(.*?)</th>", fragment, re.S)
        values: dict[str, object] = {}
        period_cells, ltm_cells = _period_cells(fragment, len(periods))
        for period, cell in zip(periods, period_cells):
            values[period] = _cell_payload(cell)
        if ltm_cells:
            values["LTM"] = _cell_payload(ltm_cells[0])
        rows[field] = {
            "label": _text(label_match.group(1)) if label_match else field,
            "values": values,
        }
    return {"periods": periods, "rows": rows}


def _smartlab_url(ticker: str, annual: bool, source: str = "MSFO") -> str:
    period = "y" if annual else "q"
    return f"https://smart-lab.ru/q/{ticker.upper()}/f/{period}/{source}/"


def _reports_from_page(ticker: str, annual: bool) -> list[dict]:
    """Доступные отчеты: период колонки, дата отчета, ссылка на файл."""
    data = parse_smartlab(_html(_smartlab_url(ticker, annual)))
    rows = data["rows"]
    dates = rows.get("date", {}).get("values", {})
    links = rows.get("report_url", {}).get("values", {})
    reports: list[dict] = []
    for period in data["periods"]:
        url = links.get(period, {}).get("url")
        if not url:
            continue
        url = url if url.startswith("http") else f"https://smart-lab.ru{url}"
        reports.append({
            "period": period,
            "date": dates.get(period, {}).get("text") or "",
            "url": url,
        })
    return reports


# =============================================================================
# КОМАНДЫ
# =============================================================================

def _print_reports(reports: list[dict]) -> None:
    if not reports:
        print("Ссылок на файлы отчетов в таблице нет "
              "(smart-lab не знает отчетов или колонки без report_url).")
        return
    print(f"Отчеты ({len(reports)}):")
    for report in reports:
        print(f"  {report['period']:8} от {report['date'] or '—':10} "
              f"{report['url']}")


def cmd_reports(args: argparse.Namespace) -> int:
    reports = _reports_from_page(args.ticker, annual=args.annual)
    _print_reports(reports)
    return 0


def cmd_download(args: argparse.Namespace) -> int:
    ticker = args.ticker.upper()
    reports = _reports_from_page(ticker, annual=args.annual)
    if not reports:
        print("Ссылок на файлы нет (см. reports).")
        return 1
    if args.quarter:
        wanted = [q.upper().replace("-", "Q") if len(q) == 6 else q.upper()
                  for q in args.quarter]
        chosen = [r for r in reports if r["period"] in wanted]
        missing = [q for q in wanted
                   if q not in {r["period"] for r in reports}]
        if missing:
            print(f"⚠ Периодов нет на smart-lab: {', '.join(missing)}")
    elif args.all:
        chosen = reports
    else:
        chosen = reports[-args.latest:]
    if not chosen:
        print("Ничего не выбрано (см. reports для списка периодов).")
        return 1

    out_dir = REPORTS_DIR / ticker
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.year:
        chosen = [r for r in chosen if r["period"].startswith(args.year)]
    failed = 0
    for report in chosen:
        try:
            payload = _open(report["url"], timeout=180)
        except FetchError as exc:
            print(f"⚠ {report['period']}: {exc}")
            failed += 1
            continue
        # Расширение по сигнатуре: content_type у FileLoad.ashx — поток.
        if payload.startswith(b"%PDF"):
            ext = "pdf"
        elif payload.startswith(b"PK"):
            ext = "zip"  # extract_pdfs в report_cli достает PDF сам
        elif payload.startswith(b"7z\xbc\xaf\x27\x1c"):
            ext = "7z"  # часть эмитентов (Ростелеком) шлет 7z
        else:
            print(f"⚠ {report['period']}: не PDF/ZIP/7z "
                  f"(начало: {payload[:16]!r})")
            failed += 1
            continue
        date_slug = re.sub(r"[^0-9]", "", report["date"])[:8]
        name = f"{report['period']}_{date_slug}.{ext}" if date_slug \
            else f"{report['period']}.{ext}"
        target = out_dir / name
        target.write_bytes(payload)
        print(f"✅ {target.relative_to(_REPO_ROOT)} "
              f"({len(payload) // 1024} КБ)")
    if not failed:
        print(f"\nДальше: python -m scripts.report_cli ingest "
              f"data/reports/{ticker} --ticker {ticker}")
    return 1 if failed else 0


def cmd_smartlab(args: argparse.Namespace) -> int:
    data = parse_smartlab(_html(_smartlab_url(args.ticker, annual=args.annual,
                                              source=args.source)))
    print(f"smart-lab {args.ticker.upper()} "
          f"{'годовые' if args.annual else 'квартальные'} "
          f"({args.source}): колонки {', '.join(data['periods'])} "
          f"(+ LTM)")
    for field, row in data["rows"].items():
        cells = []
        for period in data["periods"] + ["LTM"]:
            cell = row["values"].get(period)
            if cell is None:
                continue
            value = cell["value"]
            if value is None and cell["url"]:
                cells.append(f"{period}: {cell['url']}")
            elif value is not None:
                cells.append(f"{period}: {value:g}")
            elif cell["text"]:
                cells.append(f"{period}: {cell['text']}")
        if not cells:
            continue
        print(f"  {field:32} {row['label']:40} {' | '.join(cells)}")
    return 0


def cmd_name(args: argparse.Namespace) -> int:
    xml = _open(
        f"https://iss.moex.com/iss/securities/{args.ticker.upper()}.xml",
        timeout=30,
    ).decode("utf-8", errors="replace")
    fields = dict(re.findall(
        r'<row name="([^"]+)"[^>]*value="([^"]*)"', xml,
    ))
    if not fields:
        raise FetchError(f"MOEX ISS: тикер {args.ticker} не найден")
    for key in ("SECID", "SHORTNAME", "NAME", "ISSUENAME", "ISIN",
                "SECTYPE", "ISQUALIFIEDINVESTORS"):
        if fields.get(key):
            print(f"  {key}: {fields[key]}")
    return 0


# =============================================================================
# АРГУМЕНТЫ
# =============================================================================

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m scripts.fetch_report",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(dest="command", required=True)

    p = commands.add_parser("reports", help="список отчетов тикера")
    p.add_argument("ticker", help="тикер Мосбиржи (SBER)")
    p.add_argument("--annual", action="store_true",
                   help="годовая таблица вместо квартальной")
    p.set_defaults(func=cmd_reports)

    p = commands.add_parser("download", help="скачать файлы отчетов")
    p.add_argument("ticker", help="тикер Мосбиржи (SBER)")
    p.add_argument("--latest", type=int, default=1,
                   help="скачать N последних (по умолчанию 1)")
    p.add_argument("--quarter", nargs="+",
                   help="периоды: 2026Q3 или 2026-Q3 (можно несколько)")
    p.add_argument("--year", help="только этот год: 2026")
    p.add_argument("--all", action="store_true", help="все доступные")
    p.add_argument("--annual", action="store_true",
                   help="годовая таблица вместо квартальной")
    p.set_defaults(func=cmd_download)

    p = commands.add_parser("smartlab",
                            help="таблица показателей (для REFERENCE_VALUES)")
    p.add_argument("ticker", help="тикер Мосбиржи (SBER)")
    p.add_argument("--annual", action="store_true",
                   help="годовые вместо квартальных")
    p.add_argument("--source", default="MSFO", choices=["MSFO", "RSBU"],
                   help="МСФО (по умолчанию) или РСБУ")
    p.set_defaults(func=cmd_smartlab)

    p = commands.add_parser("name", help="имена эмитента по MOEX ISS")
    p.add_argument("ticker", help="тикер Мосбиржи (SBER)")
    p.set_defaults(func=cmd_name)

    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except FetchError as exc:
        print(f"Ошибка: {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
