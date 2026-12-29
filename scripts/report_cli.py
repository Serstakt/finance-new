"""CLI для быстрого цикла работы с разделом «Отчетность».

Весь цикл допиливания разбора — без сервера и браузера, командами из
корня репозитория (см. docs/reports-sector-playbook.md):

  python -m scripts.report_cli list                     — загрузки в БД
  python -m scripts.report_cli ingest FILE... --ticker SBER
      разбор локальных PDF/ZIP/7z в БД (те же ingest_upload, батч);
  python -m scripts.report_cli tables FILE|#ID [--json]
      дамп распознанных таблиц — как парсер увидел документ;
  python -m scripts.report_cli coverage FILE|#ID|--ticker SBER
      прочерки шаблона сектора + непойманные строки с числами
      (report_metrics_service.diagnose_tables) — что докрутить;
  python -m scripts.report_cli match "формулировка статьи"
      какой показатель и с каким приоритетом ловит строку;
  python -m scripts.report_cli rebuild [--ticker SBER] [--reparse]
      пересборка columns_json из tables_json (как /api/reports/rebuild-columns);
  python -m scripts.report_cli export-fixtures
      корпус фикстур data/fixtures/*.json для tests_report_fixtures.

SOURCE — путь к файлу (PDF/ZIP/7z) или «#123» — id загрузки в БД
(id виден в list). Тикер принимает «MOEX:SBER» или «SBER».
"""
import argparse
import json
import re
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from backend.database.database import get_session          # noqa: E402
from backend.database.models import ReportDocument         # noqa: E402
from backend.services import reports_service as rs         # noqa: E402
from backend.services import report_metrics_service as rms  # noqa: E402

FIXTURES_DIR = _REPO_ROOT / "data" / "fixtures"
# Ключи таблиц, которые читает build_columns (остальные в разборе не
# участвуют — в фикстуры они попали бы зря).
_FIXTURE_TABLE_KEYS = ("income", "cashflow", "comprehensive", "balance",
                       "segments")
_LABEL_WIDTH = 58


# =============================================================================
# ЧТЕНИЕ ИСТОЧНИКОВ
# =============================================================================

def _tables_from_file(path: Path) -> tuple[list[dict], list[dict], int]:
    """Таблицы из локального файла (PDF/ZIP/7z) — как при загрузке."""
    data = path.read_bytes()
    tables: list[dict] = []
    notes: list[dict] = []
    pages = 0
    for name, pdf_bytes in rs.extract_pdfs(path.name, data):
        parsed = rs.parse_pdf(pdf_bytes, name)
        tables.extend(parsed["tables"])
        notes.extend(parsed["notes"])
        pages += parsed["pages"]
    return tables, notes, pages


def _tables_from_db(doc_id: int) -> tuple[list[dict], dict]:
    """tables_json загрузки из БД."""
    with get_session() as db:
        row = db.query(ReportDocument).filter(
            ReportDocument.id == doc_id,
        ).one_or_none()
        if row is None:
            raise SystemExit(f"Загрузка #{doc_id} не найдена (см. list)")
        meta = {
            "id": row.id,
            "ticker": row.ticker or "",
            "filename": row.filename,
            "pages": row.pages or 0,
        }
        tables = json.loads(row.tables_json or "[]")
    return tables, meta


def _load_source(source: str) -> tuple[list[dict], str]:
    """Таблицы из SOURCE: файл или #id. Второе значение — подпись."""
    raw = str(source or "").strip()
    if raw.startswith("#"):
        tables, meta = _tables_from_db(int(raw[1:]))
        return tables, f"#{meta['id']} {meta['filename']}"
    path = Path(raw)
    if not path.exists():
        raise SystemExit(f"Файл не найден: {path}")
    tables, _notes, _pages = _tables_from_file(path)
    return tables, path.name


def _resolve_symbol(ticker: str | None) -> str | None:
    """Канонический тикер («SBER» → «MOEX:SBER»); крипта — ошибка."""
    if not ticker or not str(ticker).strip():
        return None
    symbol = rms.canonical_symbol(ticker)
    if not symbol:
        raise SystemExit(
            "Тикер не похож на бумагу Мосбиржи (крипта не поддерживается)"
        )
    return symbol


def _symbol_tables(symbol: str) -> list[tuple[int, str, list[dict]]]:
    """tables_json всех загрузок тикера: [(id, filename, tables), ...]."""
    result: list[tuple[int, str, list[dict]]] = []
    with get_session() as db:
        rows = db.query(ReportDocument).filter(
            ReportDocument.ticker == symbol,
        ).order_by(ReportDocument.id.asc()).all()
        for row in rows:
            try:
                tables = json.loads(row.tables_json or "[]")
            except ValueError:
                continue
            result.append((row.id, row.filename, tables))
    return result


# =============================================================================
# ВЫВОД
# =============================================================================

def _clip(text: str, width: int = _LABEL_WIDTH) -> str:
    value = str(text or "").replace("\n", " ").strip()
    return value if len(value) <= width else value[: width - 1] + "…"


def _print_tables(tables: list[dict], notes: list[dict],
                  max_rows: int) -> None:
    """Дамп таблиц: заголовок, единицы, шапка колонок, строки с числами."""
    if not tables:
        print("Таблицы не распознаны.")
        for note in notes:
            print(f"  примечание разбора: {json.dumps(note, ensure_ascii=False)}")
        return
    for index, table in enumerate(tables, start=1):
        key = table.get("key") or "?"
        title = table.get("title") or table.get("raw_title") or ""
        page = table.get("page")
        print(f"Таблица {index}/{len(tables)}: {key} — {_clip(title, 70)}"
              f" (стр. {page})")
        units = str(table.get("units") or "").strip()
        if units:
            print(f"  Единицы: {_clip(units, 90)}")
        headers = [str(h or "") for h in table.get("columns") or []]
        if headers:
            print("  Колонки: " + " | ".join(_clip(h, 30) for h in headers))
        rows = table.get("rows") or []
        shown = 0
        for row in rows:
            label = str(row.get("label") or "")
            cells = [str(c) for c in (row.get("cells") or [])
                     if c is not None and str(c).strip()]
            if not cells:
                continue  # шапки/разделы без чисел не мешают обзору
            if shown >= max_rows:
                print(f"  … еще {len(rows) - shown} строк "
                      f"(—max, чтобы показать все)")
                break
            mark = "[sec] " if row.get("section") else ""
            indent = "  " * int(row.get("indent") or 0)
            print(f"    {mark}{indent}{_clip(label)} | "
                  + " | ".join(_clip(c, 16) for c in cells))
            shown += 1
        print()


def _print_unmatched(unmatched: list[dict]) -> None:
    if not unmatched:
        print("Непойманные строки: все строки с числами сопоставлены ✅")
        return
    print(f"Непойманные строки ({len(unmatched)}) — числа есть, "
          "метрики нет (кандидаты в patterns):")
    for entry in unmatched:
        where = f"[{entry['table']}"
        if entry.get("title"):
            where += f" · {_clip(entry['title'], 40)}"
        where += "]"
        repeat = f" ×{entry['repeat']}" if entry["repeat"] > 1 else ""
        print(f"  {where} «{_clip(entry['label'])}» ({entry['norm']}) → "
              f"«{entry['sample']}»{repeat}")
    print()


def _print_coverage(sector: str, columns: list[dict],
                    unmatched: list[dict], skip_derived: bool) -> None:
    """Прочерки шаблона сектора по колонкам + непойманные строки."""
    catalog = rms.metrics_catalog(sector)
    catalog_keys = [metric["key"] for metric in catalog]
    derived = {metric["key"] for metric in catalog if metric["derived"]}
    print(f"=== COVERAGE: сектор «{sector}», строк каталога "
          f"{len(catalog_keys)}, колонок {len(columns)} ===")

    missing_total: dict[str, int] = {}
    for column in columns:
        values = column.get("values") or {}
        missing = [
            key for key in catalog_keys
            if key not in values and not (skip_derived and key in derived)
        ]
        for key in missing:
            missing_total[key] = missing_total.get(key, 0) + 1
        label = column.get("label") or column.get("key")
        print(f"  {column.get('key')}: {label} — показателей "
              f"{len(values)}, прочерков {len(missing)}")
    print()

    if missing_total:
        print("Прочерки каталога (ключ: в скольких колонках пусто):")
        for key in sorted(missing_total, key=lambda k: -missing_total[k]):
            metric = next(
                (m for m in catalog if m["key"] == key), None,
            )
            mark = " (расчетный — зависит от исходных статей)" \
                if key in derived else ""
            print(f"  {key} «{metric['label'] if metric else key}»: "
                  f"{missing_total[key]}{mark}")
        print()

    _print_unmatched(unmatched)


# =============================================================================
# КОМАНДЫ
# =============================================================================

def cmd_list(args: argparse.Namespace) -> int:
    with get_session() as db:
        query = db.query(ReportDocument)
        if args.ticker:
            symbol = _resolve_symbol(args.ticker)
            query = query.filter(ReportDocument.ticker == symbol)
        rows = query.order_by(ReportDocument.id.asc()).all()
    if not rows:
        print("Загрузок нет.")
        return 0
    print(f"Загрузок: {len(rows)}")
    for row in rows:
        tables_count = len(json.loads(row.tables_json or "[]"))
        columns_count = len(json.loads(row.columns_json or "[]"))
        file_mark = "" if row.file_data else " (файл не сохранен)"
        print(f"  #{row.id} {row.ticker or '—':10} стр.{row.pages:>3} "
              f"табл.{tables_count:>2} кол.{columns_count:>2} "
              f"{_clip(row.filename, 60)}{file_mark}")
    return 0


def cmd_ingest(args: argparse.Namespace) -> int:
    symbol = _resolve_symbol(args.ticker) if args.ticker else None
    paths: list[Path] = []
    for raw in args.files:
        path = Path(raw)
        if path.is_dir():
            paths.extend(sorted(p for p in path.iterdir() if p.is_file()))
        elif path.exists():
            paths.append(path)
        elif any(ch in raw for ch in "*?"):
            # Маска, которую не раскрыл шелл: data/reports/SBER/*.zip
            paths.extend(sorted(path.parent.glob(path.name)))
        else:
            paths.append(path)  # не существует — ingest ругнется ниже
    if not paths:
        raise SystemExit("Не указаны файлы (PDF/ZIP/7z или папка)")
    failed = 0
    for path in paths:
        if not path.exists():
            print(f"⚠ {path}: файл не найден")
            failed += 1
            continue
        try:
            document = rs.ingest_upload(path.name, path.read_bytes(), symbol)
        except ValueError as exc:
            print(f"⚠ {path.name}: {exc}")
            failed += 1
            continue
        column_keys = [c.get("key") for c in document.get("columns") or []]
        print(f"✅ {path.name} → #{document['id']} "
              f"{document.get('ticker') or '—'} стр.{document.get('pages')} "
              f"табл.{len(document.get('tables') or [])} "
              f"колонки: {', '.join(str(k) for k in column_keys) or '—'}")
    if failed:
        print(f"Не разобрано файлов: {failed}")
    return 1 if failed else 0


def cmd_tables(args: argparse.Namespace) -> int:
    raw = args.source.strip()
    if raw.startswith("#"):
        tables, meta = _tables_from_db(int(raw[1:]))
        notes: list[dict] = []
        origin = f"#{meta['id']} {meta['filename']}"
    else:
        path = Path(raw)
        tables, notes, _pages = _tables_from_file(path)
        origin = path.name
    if args.json:
        print(json.dumps(tables, ensure_ascii=False, indent=1))
        return 0
    print(f"=== ТАБЛИЦЫ: {origin} ===")
    _print_tables(tables, notes, args.max)
    return 0


def cmd_coverage(args: argparse.Namespace) -> int:
    symbol = _resolve_symbol(args.ticker) if args.ticker else None
    if args.source:
        tables, origin = _load_source(args.source)
        columns = rms.build_columns(tables)
        sector = rms.sector_for_columns(symbol, columns)
        print(f"Источник: {origin} (без загрузки в БД; расчетные строки "
              "каталога не показываются — они собираются на уровне компании)")
        _print_coverage(sector, columns, rms.diagnose_tables(tables),
                        skip_derived=True)
        return 0

    if not symbol:
        raise SystemExit("Укажите SOURCE (файл или #id) либо --ticker")
    company = rms.company_financials(symbol)
    if company is None:
        raise SystemExit(f"Бумага {symbol} не поддерживается")
    columns = company["columns"]
    unmatched: list[dict] = []
    documents = _symbol_tables(symbol)
    for _doc_id, _filename, tables in documents:
        unmatched.extend(rms.diagnose_tables(tables))
    # Повторы одной статьи в разных загрузках склеиваются тем же ключом.
    seen: dict[tuple, dict] = {}
    for entry in unmatched:
        dedup = (entry["table"], entry["norm"])
        if dedup in seen:
            seen[dedup]["repeat"] += entry["repeat"]
        else:
            seen[dedup] = entry
    print(f"Компания {symbol}, сектор «{company['sector']}», "
          f"загрузок {len(documents)}")
    _print_coverage(company["sector"], columns, list(seen.values()),
                    skip_derived=False)
    return 0


def cmd_match(args: argparse.Namespace) -> int:
    label = args.label
    print(f"Строка: «{label}»\nНормализованная: «{rms._norm(label)}»")
    matches: list[tuple[int, object]] = []
    for metric in rms.PARSING_METRICS:
        if args.source and metric.source not in (args.source, "any"):
            continue
        priority = rms._match_priority(metric, label)
        if priority is not None:
            matches.append((priority, metric))
    if not matches:
        print("Ни один показатель не поймал эту строку.")
        return 1
    matches.sort(key=lambda item: (item[0], item[1].key))
    print(f"Поймано показателей: {len(matches)}")
    for priority, metric in matches[:args.limit]:
        patterns = " | ".join(metric.patterns)
        print(f"  p{priority} {metric.key} «{metric.label}» "
              f"({metric.source}, {metric.unit}"
              f"{', absolute' if metric.absolute else ''})")
        if args.patterns:
            print(f"      patterns: {patterns}")
    if len(matches) > args.limit:
        print(f"  … еще {len(matches) - args.limit} (—limit, чтобы показать все)")
    return 0


def cmd_rebuild(args: argparse.Namespace) -> int:
    symbol = _resolve_symbol(args.ticker) if args.ticker else None
    result = rs.rebuild_columns(symbol, reparse=args.reparse)
    print(f"Пересобрано загрузок: {result['rebuilt']}, "
          f"изменилось: {result['changed']}")
    if result.get("ids"):
        print(f"Измененные id: {', '.join(str(i) for i in result['ids'])}")
    return 0


# =============================================================================
# ФИКСТУРЫ
# =============================================================================

def _fixture_name(doc_id: int, ticker: str, filename: str) -> str:
    """data/fixtures/<id>_<тикер>_<имя файла>.json."""
    clean_ticker = (ticker or "orphan").replace("MOEX:", "").lower()
    slug = re.sub(r"[^a-z0-9]+", "-", filename.lower()).strip("-")[:40]
    return f"{doc_id}_{clean_ticker}_{slug}.json"


def _trim_table(table: dict) -> dict:
    """Таблица без полей, которые build_columns не читает."""
    trimmed = {key: table[key] for key in (
        "key", "units", "page", "pages", "title", "raw_title", "columns",
        "rows",
    ) if table.get(key) is not None}
    return trimmed


def _fixture_payload(meta: dict, tables: list[dict]) -> dict:
    """Фикстура: мета, таблицы и снапшот expected (build_columns)."""
    columns = rms.build_columns(tables)
    expected = [
        {
            "key": column.get("key"),
            "label": column.get("label"),
            "end": column.get("end"),
            "values": column.get("values"),
        }
        for column in columns
    ]
    return {
        "meta": {
            **meta,
            "parser_version": rms.PARSER_VERSION,
        },
        "tables": tables,
        "expected": {"columns": expected},
    }


def cmd_export_fixtures(args: argparse.Namespace) -> int:
    out_dir = Path(args.out) if args.out else FIXTURES_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    with get_session() as db:
        query = db.query(ReportDocument).order_by(ReportDocument.id.asc())
        if args.ticker:
            query = query.filter(
                ReportDocument.ticker == _resolve_symbol(args.ticker),
            )
        rows = query.all() if not args.ids else [
            row for row in query.all() if row.id in args.ids
        ]
    written = skipped = 0
    for row in rows:
        try:
            tables = json.loads(row.tables_json or "[]")
        except ValueError:
            tables = []
        trimmed = [
            _trim_table(table) for table in tables
            if table.get("key") in _FIXTURE_TABLE_KEYS
        ]
        if not trimmed:
            print(f"  ⚠ #{row.id}: таблиц для фикстуры нет, пропущена")
            continue
        meta = {
            "id": row.id,
            "ticker": row.ticker or "",
            "filename": row.filename,
            "pages": row.pages or 0,
        }
        name = _fixture_name(row.id, row.ticker or "", row.filename)
        target = out_dir / name
        if target.exists() and not args.force:
            skipped += 1
            continue
        payload = _fixture_payload(meta, trimmed)
        target.write_text(
            json.dumps(payload, ensure_ascii=False, indent=1),
            encoding="utf-8",
        )
        written += 1
    print(f"Фикстуры: записано {written}, уже были (—force для перезаписи) "
          f"{skipped} → {out_dir}")
    return 0


# =============================================================================
# АРГУМЕНТЫ
# =============================================================================

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m scripts.report_cli",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(dest="command", required=True)

    p = commands.add_parser("list", help="загрузки в БД (id для #источников)")
    p.add_argument("--ticker", default="", help="фильтр по бумаге")
    p.set_defaults(func=cmd_list)

    p = commands.add_parser("ingest", help="разбор файлов в БД (батч)")
    p.add_argument("files", nargs="+", help="PDF/ZIP/7z или папка")
    p.add_argument("--ticker", default="", help="бумага (MOEX:SBER или SBER)")
    p.set_defaults(func=cmd_ingest)

    p = commands.add_parser("tables", help="дамп распознанных таблиц")
    p.add_argument("source", help="файл или #id загрузки")
    p.add_argument("--json", action="store_true", help="полный JSON таблиц")
    p.add_argument("--max", type=int, default=40,
                   help="строк на таблицу (по умолчанию 40)")
    p.set_defaults(func=cmd_tables)

    p = commands.add_parser("coverage",
                            help="прочерки шаблона + непойманные строки")
    p.add_argument("source", nargs="?", default="",
                   help="файл или #id (без него обязателен --ticker)")
    p.add_argument("--ticker", default="", help="бумага: колонки компании")
    p.set_defaults(func=cmd_coverage)

    p = commands.add_parser("match",
                            help="какой показатель ловит формулировку")
    p.add_argument("label", help="название статьи как в отчете")
    p.add_argument("--source", default="",
                   choices=["income", "cashflow", "balance"],
                   help="только показатели из таблиц этого типа")
    p.add_argument("--limit", type=int, default=10)
    p.add_argument("--patterns", action="store_true",
                   help="показать сработавшие regularки")
    p.set_defaults(func=cmd_match)

    p = commands.add_parser("rebuild",
                            help="пересборка columns_json из tables_json")
    p.add_argument("--ticker", default="", help="бумага (по умолчанию всё)")
    p.add_argument("--reparse", action="store_true",
                   help="повторный разбор сохраненных файлов (медленно, OCR)")
    p.set_defaults(func=cmd_rebuild)

    p = commands.add_parser("export-fixtures",
                            help="корпус фикстур для tests_report_fixtures")
    p.add_argument("--out", default="", help="папка (по умолчанию data/fixtures)")
    p.add_argument("--ticker", default="", help="только эта бумага")
    p.add_argument("--ids", type=lambda s: [int(x) for x in s.split(",")],
                   help="только эти id: 31,32")
    p.add_argument("--force", action="store_true",
                   help="перезаписать существующие фикстуры")
    p.set_defaults(func=cmd_export_fixtures)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
