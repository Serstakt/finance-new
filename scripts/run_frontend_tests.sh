#!/usr/bin/env bash
# Прогон всех standalone-тестов фронтенда одним скриптом.
#
# Каждый тест в frontend/tests/ — самостоятельный node-скрипт без раннера:
# пишет PASS/FAIL в stdout и завершается с кодом 0 (успех) или 1 (провал).
# Раньше их запускали по одному руками (node frontend/tests/<name>_test.js);
# этот раннер гоняет все *_test.js по очереди и сводит итог: список упавших
# и общий exit-код (0 — все зелёные, 1 — есть провалы). Запуск:
#
#   bash scripts/run_frontend_tests.sh            # все тесты
#   bash scripts/run_frontend_tests.sh portfolio  # только *portfolio* (фильтр)
set -u
cd "$(dirname "$0")/.."

filter="${1:-}"
pass=0
fail=0
failed=()

for f in frontend/tests/*_test.js; do
  if [ -n "$filter" ] && [[ "$f" != *"$filter"* ]]; then
    continue
  fi
  echo "=== $f"
  if node "$f"; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    failed+=("$f")
  fi
  echo
done

echo "ИТОГ: пройдено $pass, упало $fail"
if [ "$fail" -gt 0 ]; then
  printf 'Упавшие тесты:\n'
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
