"""Produce the browser intake examples using the real Stockroom routes."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient

from stockroom.api import create_app


def capture_intake(database, items):
    path = "/reservation-batches"
    batch_id = "checkout-301"
    with TestClient(create_app(database, clock=lambda: 100)) as api:
        with closing(sqlite3.connect(database)) as conn, conn:
            conn.execute("INSERT INTO products VALUES ('WRAP-01',2,2)")

        def preview():
            return api.post(path + "/preview", json={"items": items}).raise_for_status().json()

        def submit():
            return api.post(path, headers={"Idempotency-Key": batch_id}, json={"items": items})

        initial = preview()
        api.post("/reservations", headers={"Idempotency-Key": "competing-checkout"},
                 json={"sku": "WRAP-01", "quantity": 1}).raise_for_status()
        conflict = submit()
        blocked = preview()
        missing = api.get(f"{path}/{batch_id}")
        api.delete("/reservations/competing-checkout").raise_for_status()
        refreshed = preview()
        saved = submit()
        found = api.get(f"{path}/{batch_id}").raise_for_status()
        assert initial["can_reserve"] and not blocked["can_reserve"] and refreshed == initial
        assert (conflict.status_code, missing.status_code, saved.status_code, found.status_code) == (409, 404, 201, 200)
        receipt = found.json()
        assert receipt == saved.json()
        receipt["items"] = [{key: item[key] for key in ("sku", "quantity")} for item in receipt["items"]]
        return {
            "initial": initial, "blocked": blocked, "receipt": receipt,
            "conflict_status": conflict.status_code, "missing_status": missing.status_code,
            "create_status": saved.status_code, "lookup_status": found.status_code,
        }


if __name__ == "__main__":
    example = Path(__file__).resolve().parent / "examples" / "reservation-batch-demo.json"
    data = json.loads(example.read_bytes())
    with TemporaryDirectory() as temp:
        data["intake"] = capture_intake(Path(temp) / "intake.sqlite", data["requested"])
    print(json.dumps(data, ensure_ascii=True, indent=2))
