"""Проверка порядка списков в дропдауне селектора (watchlists.position).

Сценарий пользователя: пункты дропдауна списков перетаскиваются, новый
порядок сохраняется в БД (watchlist_service.set_order → watchlists.position)
и /api/watchlists (get_all_names) отдаёт списки ровно в этом порядке.
Списки, не попавшие в order, досылаются в конец с сохранением своего
прежнего относительного порядка; неизвестные id отбрасываются.
"""
from backend.database.database import get_session, safe_create_all
from backend.database.models import Watchlist
from backend.services import watchlist_service as svc

safe_create_all()

IDS = ["__test_order_a__", "__test_order_b__", "__test_order_c__"]
failures = 0


def check(cond, msg):
    global failures
    print(("PASS: " if cond else "FAIL: ") + msg)
    if not cond:
        failures += 1


def cleanup():
    with get_session() as db:
        for lid in IDS:
            row = db.get(Watchlist, lid)
            if row:
                db.delete(row)
        db.commit()


def test_order():
    """Относительный порядок тестовых списков в общем словаре get_all_names."""
    names = svc.get_all_names()
    return [lid for lid in names if lid in IDS]


cleanup()

# Создаём списки с «перепутанными» позициями: c=0, a=1, b=2
for lid, pos in [(IDS[2], 0), (IDS[0], 1), (IDS[1], 2)]:
    with get_session() as db:
        db.add(Watchlist(id=lid, name=lid, position=pos))
        db.commit()

check(test_order() == [IDS[2], IDS[0], IDS[1]],
      "Начальный порядок — по watchlists.position")

# --- Нов порядок: b, a; c не упомянут — досылается в конец -------------------
res = svc.set_lists_order([IDS[1], IDS[0]])
check(res.get("status") == "ok", "set_order вернул status=ok")
check(test_order() == [IDS[1], IDS[0], IDS[2]],
      f"Упомянутые — в новом порядке, не упомянутый дослан в конец: {test_order()}")

# --- Неизвестные id отбрасываются, порядок не ломается ------------------------
res = svc.set_lists_order(["__unknown__", IDS[2]])
check(res.get("status") == "ok", "set_order с неизвестным id не падает")
check(test_order() == [IDS[2], IDS[1], IDS[0]],
      f"Неизвестный id отброшен, остальные переставлены: {test_order()}")

# --- Пустой order: прежний порядок сохраняется --------------------------------
svc.set_lists_order([])
check(test_order() == [IDS[2], IDS[1], IDS[0]],
      "Пустой order не меняет порядок")

# --- Позиции плотные и различны ------------------------------------------------
with get_session() as db:
    poss = [r.position for r in db.query(Watchlist).order_by(Watchlist.position.asc())
            .all() if r.id in IDS]
check(len(poss) == 3 and len(set(poss)) == 3,
      f"Позиции после set_order плотные и различны: {poss}")

cleanup()

print("\nALL TESTS PASSED" if not failures else f"\n{failures} TEST(S) FAILED")
raise SystemExit(1 if failures else 0)
