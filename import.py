"""Build a D1 SQL file for a single initial export. Treat the result as private."""
import csv
import datetime
import decimal
import json
import os
import sqlite3
import sys

os.umask(0o077)
db = sqlite3.connect(":memory:")
def quote(value):
    if isinstance(value, str) and "\x00" in value:
        raise ValueError("Unexpected NUL")
    return db.execute("SELECT quote(?)", (value,)).fetchone()[0]

with open(sys.argv[1], encoding="utf-8-sig", newline="") as source:
    statements = []
    for index, row in enumerate(csv.DictReader(source)):
        datetime.date.fromisoformat(row["date"])
        amount = decimal.Decimal(row["amount"]) * 100
        if amount != int(amount):
            raise ValueError("Fractional cents")
        account = (row["account"] + " " + row["account mask"]).strip()
        values = [f"c{index:06}", row["date"], row["name"], int(amount),
                  account, row["category"], row["type"], row["status"],
                  "copilot", json.dumps(row, ensure_ascii=False)]
        statements.append("INSERT INTO ledger(id,day,name,cents,account,category,kind,status,source,raw) VALUES(" +
                          ",".join(map(quote, values)) + ");\n")
with open(sys.argv[2], "x", encoding="utf-8") as out:
    out.writelines(statements)
print(len(statements), "transactions")
