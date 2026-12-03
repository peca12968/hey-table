"""Private web demo adapter. Runs the normal Stockroom SQLite Store in Pyodide."""
from base64 import b64decode, b64encode
import json
from pathlib import Path
from uuid import uuid4

from store import Conflict, Missing, Store

INITIAL_TIME = 1_796_173_200
DB = Path("/tmp/stockroom-expiry-demo.sqlite")
_now = INITIAL_TIME
store = Store(DB, ttl_seconds=180, clock=lambda: _now)


def _seed():
    global _now
    store.initialize()
    with store.transaction() as conn:
        conn.execute("INSERT INTO products VALUES ('WRAP-01', 10, 10)")
        conn.execute("""INSERT INTO reservations (id, sku, quantity, state)
                        VALUES ('legacy-open', 'KIT-01', 1, 'held')""")
        conn.execute("UPDATE products SET available=available-1 WHERE sku='KIT-01'")
        conn.execute("""INSERT INTO reservations (id, sku, quantity, state, timed_out, expires_at_ms)
                        VALUES ('legacy-dated-out', 'KIT-01', 2, 'released', 1, ?)""",
                     ((INITIAL_TIME - 360) * 1000,))
    _now = INITIAL_TIME - 36_000
    store.reserve("early-kit", "KIT-01", 6)
    store.fulfill("early-kit", "early-box", 2)
    store.release_units("early-kit", "early-release", 1)
    _now = INITIAL_TIME - 60
    store.reserve_batch("morning-load", [("KIT-01", 4), ("WRAP-01", 2)])
    _now = INITIAL_TIME - 30
    store.reserve("dock-kit", "KIT-01", 3)
    _now = INITIAL_TIME


def initialize(snapshot_json):
    global _now
    if snapshot_json:
        try:
            snapshot = json.loads(snapshot_json)
            now = snapshot["now"]
            data = b64decode(snapshot["database"], validate=True)
            if type(now) is not int or not INITIAL_TIME <= now <= INITIAL_TIME + 31_536_000:
                raise ValueError("Invalid demo clock")
            if not data.startswith(b"SQLite format 3\0"):
                raise ValueError("Invalid demo database")
            DB.write_bytes(data)
            store.initialize()
        except (ValueError, KeyError, TypeError):
            DB.unlink(missing_ok=True)
        else:
            _now = now
            return
    _seed()


def snapshot():
    return json.dumps({"now": _now, "database": b64encode(DB.read_bytes()).decode("ascii")})


def _dispatch(request):
    global _now
    path = request["path"]
    query = request.get("query", {})
    sku = query.get("sku")

    def optional(name):
        return int(query[name]) if name in query else None

    if path == "/expiring-reservations":
        return 200, store.expiring_reservations(int(query.get("within_seconds", 900)),
            int(query.get("limit", 50)), sku, optional("through_ms"),
            (optional("after_expires_at_ms"), query.get("after_id")))
    if path == "/reclaimed-reservations":
        return 200, store.reclaim_ledger(int(query.get("since_ms", 0)), optional("until_ms"),
            optional("through_ms"), sku, (optional("before_reclaimed_at_ms"), query.get("before_id")),
            int(query.get("limit", 50)))
    if path == "/reclaimed-reservations.csv":
        return 200, store.reclaim_csv(int(query.get("since_ms", 0)), optional("until_ms"),
            optional("through_ms"), sku)
    if path == "/expired-reservations":
        return 200, store.expiry_history(int(query.get("since_ms", 0)),
            optional("through_ms"), sku, (optional("before_expires_at_ms"), query.get("before_id")),
            int(query.get("limit", 50)))
    prefix = "/reservations/"
    if path.startswith(prefix) and path.endswith("/activity"):
        key = path.removeprefix(prefix).removesuffix("/activity")
        return 200, store.reservation_activity(key, int(query.get("limit", 25)),
            optional("before_expires_at_ms"), optional("after_held"))
    if path == "/renewal-batches" and request["method"] == "POST":
        change = request["body"]
        items = [(row["reservation_id"], row["expected_expires_at_ms"]) for row in change["items"]]
        receipt, created = store.renew_batch(request["key"], items, change["extend_seconds"])
        return (201 if created else 200), receipt
    if path.startswith("/renewal-batches/"):
        return 200, store.renewal_batch_receipt(path.removeprefix("/renewal-batches/"))
    if path == "/demo/advance":
        _now += 120
        return 200, {"now_ms": _now * 1000}
    if path == "/demo/other-renewal":
        active = store.expiring_reservations(86_400, 100, "KIT-01", None, (None, None))["reservations"]
        if not active:
            raise Conflict("目前沒有可續期的 KIT-01。")
        row = active[0]
        store.renew(row["reservation_id"], "other-" + uuid4().hex, row["expires_at_ms"], 300)
        return 200, {"reservation_id": row["reservation_id"]}
    raise Missing("Unknown demo route")


def run_request(request_json):
    try:
        status, body = _dispatch(json.loads(request_json))
    except Missing as error:
        status, body = 404, {"detail": str(error)}
    except Conflict as error:
        status, body = 409, {"detail": str(error)}
    except ValueError as error:
        status, body = 422, {"detail": str(error)}
    return json.dumps({"status": status, "body": body}, ensure_ascii=False)
