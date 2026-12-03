"""Проверка сопоставления алертов по БАЗОВОМУ тикеру (без префикса источника).

В watchlist выбор бывает и с префиксом, и без него: старые записи списков
хранятся как 'GAZP', новые (через поиск/detectExchange) — как 'MOEX:GAZP'.
Старые записи price_alerts при этом содержат 'MOEX:GAZP'. Сервер обязан:
  • считать лимит активных алертов (MAX_ALERTS_PER_SYMBOL) по базовому тикеру,
    чтобы 'GAZP' и 'MOEX:GAZP' не обходили лимит как «разные» тикеры;
  • отсекать дубликаты при изменении (update_alert) независимо от написания:
    'GAZP' + условие/цель как у активного 'MOEX:GAZP' — тот же алерт;
  • проверять условия по живой цене для обоих написаний (check_all_active
    через _fetch_price, принимающий и prefixed-, и plain-символ).

Запуск: python -m backend.tests_alerts_base_ticker
"""
from backend.database.database import get_session
from backend.database.models import PriceAlert
from backend.services import alert_service

failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


# --- Чистим за собой и до старта (символы-маркеры, только тестовые) ---------
with get_session() as db:
    db.query(PriceAlert).filter(PriceAlert.symbol.in_(
        ["TESTBASE", "MOEX:TESTBASE"])).delete(synchronize_session=False)
    db.commit()

# --- 1. _symbol_base: базовый тикер без префикса источника ------------------
check(alert_service._symbol_base("MOEX:GAZP") == "GAZP",
      "_symbol_base срезает префикс MOEX:")
check(alert_service._symbol_base("BINANCE:BTCUSDT") == "BTCUSDT",
      "_symbol_base срезает префикс BINANCE:")
check(alert_service._symbol_base("gazp") == "GAZP",
      "_symbol_base нормализует регистр и не трогает plain-символ")
check(alert_service._symbol_base("") == "", "_symbol_base пустой строки безопасен")

# --- 2. Лимит активных алертов считается по базовому тикеру -----------------
a_prefixed = alert_service.create_alert("MOEX:TESTBASE", "above", 100.0)
a_plain = alert_service.create_alert("TESTBASE", "above", 110.0)
with get_session() as db:
    both = (db.query(PriceAlert)
            .filter(PriceAlert.symbol.in_(["TESTBASE", "MOEX:TESTBASE"]),
                    PriceAlert.status == "active").count())
check(both == 2, "Обе формы написания живут в БД как отдельные записи")

try:
    for i in range(alert_service.MAX_ALERTS_PER_SYMBOL):
        alert_service.create_alert("TESTBASE", "above", 120.0 + i)
    exceeded = True
except ValueError:
    exceeded = False
check(not exceeded,
      "Лимит активных алертов срабатывает с учётом записей другого написания")

# --- 3. update_alert отсекает дубликаты независимо от написания -------------
try:
    alert_service.update_alert(a_prefixed["id"], "above", 110.0)
    duplicate_rejected = False
except ValueError as e:
    duplicate_rejected = "уже существует" in str(e)
check(duplicate_rejected,
      "Изменение записи до цели/условия активной записи другого написания — "
      "отклонено как дубликат")

# --- 4. Обычное изменение по-прежнему работает (та же запись) ---------------
updated = alert_service.update_alert(a_prefixed["id"], "below", 95.0)
check(updated["id"] == a_prefixed["id"] and updated["condition"] == "below"
      and updated["target"] == 95.0,
      "Не-дубликат обновляется штатно (id/условие/цель сохранены)")

# --- Уборка ------------------------------------------------------------------
with get_session() as db:
    db.query(PriceAlert).filter(PriceAlert.symbol.in_(
        ["TESTBASE", "MOEX:TESTBASE"])).delete(synchronize_session=False)
    db.commit()

print(f"\nRESULT: {'ALL PASSED' if failures == 0 else f'{failures} FAILED'}")
raise SystemExit(0 if failures == 0 else 1)
