#!/usr/bin/env python3
"""Profile an AutoHub Stripe invoice export before the pull test.

Answers the questions the pull test depends on: what the connector will be
asked to replicate, which of it it cannot map yet, and which edge cases are
real rather than hypothetical.

  python3 scripts/analyze-stripe-invoices.py ~/Downloads/autohub-july-2026-invoices.csv
  python3 scripts/analyze-stripe-invoices.py june.csv july.csv      # compares
"""
import csv, sys, collections
from decimal import Decimal

def money(s):
    s = (s or '').strip()
    return Decimal(s) if s else Decimal(0)

def profile(path):
    rows = list(csv.DictReader(open(path, encoding='utf-8-sig')))
    p = {'path': path, 'rows': rows, 'n': len(rows)}

    p['status'] = collections.Counter(r['Status'] for r in rows)
    p['total_by_status'] = collections.defaultdict(Decimal)
    for r in rows:
        p['total_by_status'][r['Status']] += money(r['Total'])

    p['gross']    = sum(money(r['Subtotal']) for r in rows)
    p['discount'] = sum(money(r['Total Discount Amount']) for r in rows)
    p['net']      = sum(money(r['Total']) for r in rows)
    p['paid']     = sum(money(r['Amount Paid']) for r in rows)

    p['negative'] = [r for r in rows if money(r['Total']) < 0]
    p['zero']     = [r for r in rows if money(r['Total']) == 0]
    p['revisions']= [r for r in rows if (r.get('From Invoice Invoice') or '').strip()]
    p['no_name']  = [r for r in rows if not (r.get('Customer Name') or '').strip()]
    p['discounted'] = [r for r in rows if money(r['Total Discount Amount']) > 0]

    p['customers'] = {r['Customer'] for r in rows}
    p['coupons']   = collections.Counter(
        c for r in rows for c in (r.get('Applied Coupons') or '').split(';') if c)
    p['by_customer'] = collections.Counter(r.get('Customer Name') or '(blank)' for r in rows)

    dates = sorted(r['Date (UTC)'] for r in rows if r['Date (UTC)'])
    p['range'] = (dates[0], dates[-1]) if dates else ('', '')
    p['collection'] = collections.Counter(r['Billing'] for r in rows)
    return p

def report(p):
    print(f"\n{'='*66}\n  {p['path']}\n{'='*66}")
    print(f"  {p['n']} invoices   {p['range'][0]}  ->  {p['range'][1]}")

    print("\n-- status ------------------------------------------------------")
    for s, n in p['status'].most_common():
        print(f"  {s:<16} {n:>5}   {p['total_by_status'][s]:>14,.2f}")

    print("\n-- amounts (Q2: gross - discount = net) ------------------------")
    print(f"  subtotal (gross)   {p['gross']:>14,.2f}")
    print(f"  discount           {p['discount']:>14,.2f}")
    print(f"  total (net)        {p['net']:>14,.2f}")
    check = p['gross'] - p['discount']
    flag = 'OK' if check == p['net'] else f'MISMATCH by {check - p["net"]:,.2f}'
    print(f"  gross - discount   {check:>14,.2f}   {flag}")
    print(f"  amount paid        {p['paid']:>14,.2f}")

    print("\n-- edge cases the connector will hit ---------------------------")
    print(f"  negative total          {len(p['negative']):>5}   credits/adjustments")
    print(f"  zero total              {len(p['zero']):>5}   100% discount or nil")
    print(f"  discounted              {len(p['discounted']):>5}   exercises AMOUNT_DERIVATION")
    print(f"  revisions               {len(p['revisions']):>5}   void+reissue pairs")
    print(f"  blank customer name     {len(p['no_name']):>5}   customer map risk")
    print(f"  distinct customers      {len(p['customers']):>5}   <- customer map size")
    print(f"  distinct coupons        {len(p['coupons']):>5}   <- item/discount map size")

    print("\n-- collection method -------------------------------------------")
    for m, n in p['collection'].most_common():
        print(f"  {m:<22} {n:>5}")

    print("\n-- top customers by invoice count -------------------------------")
    for name, n in p['by_customer'].most_common(8):
        print(f"  {n:>4}  {name}")

    if p['negative']:
        print("\n-- negative invoices (each needs an accounting answer) ---------")
        for r in p['negative'][:12]:
            print(f"  {money(r['Total']):>11,.2f}  {r['Status']:<9} {r['Number']:<18} {r.get('Customer Name','')}")
        if len(p['negative']) > 12:
            print(f"  ... {len(p['negative'])-12} more")

def main(paths):
    ps = [profile(p) for p in paths]
    for p in ps:
        report(p)
    if len(ps) > 1:
        print(f"\n{'='*66}\n  COMBINED\n{'='*66}")
        print(f"  invoices           {sum(p['n'] for p in ps):>14,}")
        print(f"  gross              {sum(p['gross'] for p in ps):>14,.2f}")
        print(f"  discount           {sum(p['discount'] for p in ps):>14,.2f}")
        print(f"  net                {sum(p['net'] for p in ps):>14,.2f}")
        print(f"  paid               {sum(p['paid'] for p in ps):>14,.2f}")
        allc = set().union(*(p['customers'] for p in ps))
        print(f"  distinct customers {len(allc):>14,}   <- the customer map to build")

if __name__ == '__main__':
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(sys.argv[1:])
