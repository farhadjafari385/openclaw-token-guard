#!/usr/bin/env python3
"""Side-by-side comparison of two `token-audit.py --json` reports (before, after)."""
import json
import sys


def load(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def change(before, after):
    if not before:
        return "n/a"
    return f"{(after - before) / before * 100:+.1f}%"


def over_200k(report):
    buckets = report.get("max_context_buckets") or {}
    return buckets.get("200-500k", 0) + buckets.get(">500k", 0), sum(buckets.values())


def main(argv):
    if len(argv) != 2:
        print("usage: compare.py before.json after.json", file=sys.stderr)
        return 2
    before, after = load(argv[0]), load(argv[1])
    rows = [("weighted units", before["weighted_total"], after["weighted_total"])]
    for kind in ("input", "output", "cache_read", "cache_write"):
        rows.append((f"{kind} tokens", before["totals"][kind], after["totals"][kind]))
    bp, ap = before["polling"], after["polling"]
    rows.append(("tool calls", bp["total_calls"], ap["total_calls"]))
    rows.append(("polling calls", bp["polling_calls"], ap["polling_calls"]))
    print(f"{'':22}{'before':>18}{'after':>18}{'change':>10}")
    for name, b, a in rows:
        print(f"{name:22}{b:>18,.0f}{a:>18,.0f}{change(b, a):>10}")
    print(f"{'polling share':22}{bp['share'] * 100:>17.1f}%{ap['share'] * 100:>17.1f}%")
    (bo, bt), (ao, at) = over_200k(before), over_200k(after)
    print(f"{'sessions past 200k':22}{f'{bo} of {bt}':>18}{f'{ao} of {at}':>18}")
    days_b, days_a = len(before.get("by_day") or {}), len(after.get("by_day") or {})
    if days_b and days_a:
        print(f"{'weighted per active day':22}{before['weighted_total'] / days_b:>18,.0f}{after['weighted_total'] / days_a:>18,.0f}"
              f"{change(before['weighted_total'] / days_b, after['weighted_total'] / days_a):>10}")
        print(f"\nActive days: {days_b} before, {days_a} after. Totals only compare fairly when the work was similar.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
