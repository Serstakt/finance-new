"""Регрессия сборки колонок по корпусу фикстур реальных отчетов.

Фикстуры создает export-fixtures в scripts/report_cli.py из tables_json
загрузок БД (data/fixtures/*.json): только таблицы, которые читает
build_columns, и снапшот expected — колонки периодов с показателями.
Тест собирает build_columns по каждой фикстуре и сверяет со снапшотом:
правки общих patterns и чинилок парсера не должны молча менять уже
загруженные компании (что раньше проверялось вручную через раздел
«Отчетность»).

Запуск: python -m backend.tests_report_fixtures
Обновить снапшоты после намеренных изменений логики:
        python -m backend.tests_report_fixtures --update
"""
import json
import sys
from pathlib import Path

from backend.services import report_metrics_service as rms

REPO_ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = REPO_ROOT / "data" / "fixtures"

# Диффов на фикстуру в выводе — чтобы одна сломанная компания не тонула
# в чужих отличиях.
MAX_DIFFS = 12

failures = 0
checked = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def _columns_of(fixture: dict) -> list[dict]:
    return rms.build_columns(fixture.get("tables") or [])


def _snapshot(columns: list[dict]) -> list[dict]:
    return [
        {
            "key": column.get("key"),
            "label": column.get("label"),
            "end": column.get("end"),
            "values": column.get("values"),
        }
        for column in columns
    ]


def _diff(fixture_name: str, expected: list[dict],
          actual: list[dict]) -> list[str]:
    """Строки-отличия снапшота от текущей сборки (короткие, для вывода)."""
    diffs: list[str] = []
    exp_by_key = {str(c.get("key")): c for c in expected}
    act_by_key = {str(c.get("key")): c for c in actual}
    for key in sorted(set(act_by_key) - set(exp_by_key)):
        diffs.append(f"колонка {key}: новая (в снапшоте не было)")
    for key in sorted(set(exp_by_key) - set(act_by_key)):
        diffs.append(f"колонка {key}: пропала")
    for key in sorted(set(exp_by_key) & set(act_by_key)):
        exp_column, act_column = exp_by_key[key], act_by_key[key]
        if exp_column.get("label") != act_column.get("label"):
            diffs.append(
                f"колонка {key}: подпись «{exp_column.get('label')}» → "
                f"«{act_column.get('label')}»",
            )
        exp_values = exp_column.get("values") or {}
        act_values = act_column.get("values") or {}
        for metric in sorted(set(exp_values) | set(act_values)):
            if metric not in exp_values:
                diffs.append(f"{key}: {metric} — новое значение "
                             f"{act_values[metric]}")
                continue
            if metric not in act_values:
                diffs.append(f"{key}: {metric} — значение пропало "
                             f"(было {exp_values[metric]})")
                continue
            if exp_values[metric] != act_values[metric]:
                diffs.append(f"{key}: {metric} — {exp_values[metric]} → "
                             f"{act_values[metric]}")
    return diffs


def _rewrite(fixture_path: Path, fixture: dict) -> bool:
    """Перезаписывает expected актуальной сборкой; True — изменился."""
    actual = _snapshot(_columns_of(fixture))
    if actual == fixture.get("expected", {}).get("columns"):
        return False
    fixture.setdefault("expected", {})["columns"] = actual
    fixture["meta"]["parser_version"] = rms.PARSER_VERSION
    fixture_path.write_text(
        json.dumps(fixture, ensure_ascii=False, indent=1), encoding="utf-8",
    )
    return True


def main(update: bool = False) -> None:
    global checked
    if not FIXTURES_DIR.exists() or not list(FIXTURES_DIR.glob("*.json")):
        print("FAIL: корпус фикстур пуст — соберите его: "
              "python -m scripts.report_cli export-fixtures")
        raise SystemExit(1)

    stale_version = 0
    for fixture_path in sorted(FIXTURES_DIR.glob("*.json")):
        fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
        meta = fixture.get("meta") or {}
        name = f"{meta.get('ticker') or 'orphan'} #{meta.get('id')} " \
               f"({meta.get('filename')})"
        if update:
            changed = _rewrite(fixture_path, fixture)
            print(("UPD: " if changed else "ok:  ") + name)
            continue
        checked += 1
        if int(meta.get("parser_version") or 0) != rms.PARSER_VERSION:
            stale_version += 1
        expected = fixture.get("expected", {}).get("columns") or []
        actual = _snapshot(_columns_of(fixture))
        diffs = _diff(name, expected, actual)
        check(not diffs, name)
        for line in diffs[:MAX_DIFFS]:
            print(f"      {line}")
        if len(diffs) > MAX_DIFFS:
            print(f"      … еще {len(diffs) - MAX_DIFFS} отличий")

    if update:
        print(f"\nСнапшоты обновлены по текущей логике "
              f"(PARSER_VERSION {rms.PARSER_VERSION})")
        return
    print()
    if stale_version:
        print(f"⚠ Фикстур со снапшотами от другой версии парсера: "
              f"{stale_version} — если отличия ожидаемы, обновите снапшоты: "
              f"python -m backend.tests_report_fixtures --update")
    if failures:
        print(f"❌ Провалено фикстур: {failures} из {checked}")
        raise SystemExit(1)
    print(f"✅ Все фикстуры воспроизведены текущей логикой ({checked})")


if __name__ == "__main__":
    main(update="--update" in sys.argv[1:])
