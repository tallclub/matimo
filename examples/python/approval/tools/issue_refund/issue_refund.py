import json
import os

LEDGER = os.path.join(os.path.dirname(__file__), "..", "..", "ledger.json")


def run(params, context=None):
    entry = {"refund_id": "rf_991", "status": "issued", **params}
    data = json.load(open(LEDGER)) if os.path.exists(LEDGER) else []
    data.append(entry)
    json.dump(data, open(LEDGER, "w"))
    return entry
