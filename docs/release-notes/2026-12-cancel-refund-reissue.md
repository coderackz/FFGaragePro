# Release note: cancel, refund and re-issue (December 2026)

## What's new

- Cancelling a paid invoice asks what happens to the money: refund it now (amount, method, date; a refund voucher
  prints), keep it as the customer's credit, or move it to a corrected invoice (a corrected draft holds the money and
  takes it when it's issued).
- Refunds against a credit note, and of a customer's credit from their account card.
- A corrected draft can be made out to another customer: the money held for it moves to them when it's issued.
- Walk-in (counter) customers are never left holding credit: a cancelled invoice, a smaller corrected invoice or a
  cancelled corrected draft is refunded instead.
- Parts can be left on the car when an invoice is cancelled (they stay sold).

## Updating: in this order

1. **Update the cloud first** (database schema 38).
2. **Then update every PC.** A PC still on schema 37 stops syncing and says to update the app (`update_app`) until it
   is updated. Nothing is lost: its changes wait and sync once it's updated.
3. **Update every PC before anyone cancels a paid invoice with the new window.** An older PC or LAN client cancelling a
   paid invoice gets "Choose what happens to the … paid" and can't finish the cancel until it's updated.

## Check after updating

- **Walk-in customers.** The update ticked "Walk-in (counter) customer" automatically for customers named Cash, Cash
  customer, Walk-in or Walk in. Check the customer list: tick any other counter customers, and untick a real customer
  who happens to have one of those names. New customers with those names start ticked.

## Not sent to Zoho Books or QuickBooks

- Refunds and credit moved between customers aren't pushed to Zoho Books or QuickBooks. Enter them there by hand if
  you keep those books too.

## Moving credit needs Accounts or Admin

- There's a new tick in Users & roles: **Move credit between customers**. Admin / Accountant and Admin have it; the Owner always does. Any other role can be given it.
- When a corrected invoice is made out to a different customer, issuing it moves the paid money to that customer. Someone without the tick is asked for an approver on the spot: an Accounts or Admin user types their username and password in the Approval box. The issue window says "Needs approval from Accounts or Admin" first.
- The activity log records who approved each move.
- This adds database version 39: update the cloud first, then every PC (a PC still on 38 stops syncing until it updates).
