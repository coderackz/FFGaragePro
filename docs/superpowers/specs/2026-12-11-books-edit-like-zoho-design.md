# Books: create, edit and remove like Zoho Books — Design

## Why
A garage's accountant who is used to Zoho Books finds our Books stiff (user, 2026-12-11). Their trouble is with
**bills, expenses and manual journals**: today a bill can only be created or cancelled, an expense and a supplier
payment can only be created, and a posted journal can only be reversed by hand. In Zoho they open the item and change
it, or delete it. Success: the accountant works in these screens the way they do in Zoho, without fighting the app,
and the books stay trustworthy for the owner and an auditor.

## Decided by the user
- Scope: **bills, expenses, manual journals, and supplier payments** (payments added because a paid bill can't be
  changed without them).
- **Customer invoices stay as they are** (cancel → credit note). Nothing on the workshop side changes.
- **Approach A:** the accountant edits the item; the app corrects the books behind the scenes.

## Goals
**Bills** (`supplier_bills`, the bills for anything that isn't parts)
- Save as **Draft** (posts nothing, can be edited or deleted freely) or **Save as Open** (posts).
- **Edit** an open bill at any time: supplier, supplier invoice no., dates, notes, lines (account, description, net,
  VAT treatment). An edit that makes the total lower than what's already paid is refused ("Payments of AED x are
  applied to this bill").
- **Void**: the bill stays in the list marked Void and owes nothing (today's cancel, renamed, keeps its reason).
- **Delete**: the bill disappears from lists.
- Void and delete are refused while payments are applied to the bill ("Remove the payments first"), as in Zoho.
- **Clone** (a new draft with the same supplier and lines, today's date), **Record payment** from the bill (opens the
  payment form with this bill ticked), **attachments** (the supplier's PDF or photo; several files).
- "Bill #" is the supplier's invoice number (bills have no number of their own, as today).
- Statuses shown: Draft / Open / Overdue / Partially paid / Paid / Void.

**Expenses**
- **Itemise**: one expense can have several lines, each with its own account, description, net and VAT. A one-line
  expense stays as quick as today.
- **Edit, delete, clone**, and **attachments** (the existing receipt photo becomes the first attachment).

**Supplier payments (Payments made)**
- **Edit**: date, amount, method, paid-from account, reference, cheque details, and which bills it pays (allocations).
  An amount lower than what's allocated is refused until allocations are removed.
- **Delete**: the bills it paid are owed again.
- Attachments.

**Manual journals**
- **Draft** or **Published**. A published journal can be **edited** and **deleted**. **Clone**, **attachments**.
- A manual journal keeps **one number for life** (JV-…), whatever edits it goes through.
- The existing **Reverse** action stays (useful for accruals); it now makes a new journal (decision 2).
- The opening balances journal keeps its own rules (posted once, dated the day before the start); editing it is out
  of scope.

**List screens** (Bills, Expenses, Payments made, Manual journals) — Zoho layout:
```
Bills  [All ▾]  [Search…]                    [+ New]
☐ Bill #    Supplier      Date     Due      Amount  Status
☐ EO-7781  Emirates Oil  09 Dec   08 Jan   1,050   Open
☐ 20431    DEWA          01 Dec   15 Dec     420   Overdue
                         ┌ EO-7781 ──── [Edit] [Record payment] [⋯ Clone · Void · Delete]
```
- Status tabs/filter, search, date range.
- Tick several rows for **bulk delete** (and bulk void for bills); each row is checked on its own and the result says
  which ones couldn't be done and why.
- Clicking a row opens a detail pane on the right with Edit and a "…" menu; the full-page editor is used for create and
  edit.

## How the books follow (the core of approach A)
- Every editable item carries a **revision** number for people to see ("edited 3 times"); posting goes by content (decision 8).
- Posting stays where it is today: the **catch-up step at the one posting place** (cloud when linked, else the main
  computer or single PC). It compares each item's current revision with the revision it last posted:
  - **changed** → post a **reversal** of the last posted entry, dated that entry's date, and a **new entry** for the
    item as it now stands, dated the item's date. Post keys carry a posting counter (`supplier_bill:<id>:r3`); today's keys
    count as 0.
  - **deleted or voided** → post a reversal of the last posted entry, dated that entry's date.
  - Several edits between catch-ups post once, from the final state.
- Posted entries are still never changed or removed: an edit is always "reverse + new".
- **Hidden edit history:** reversal pairs made by edits and deletes are marked as edit history. The journal list,
  general ledger and account drill-downs hide them by default (both halves, so totals are unchanged), with a
  **"Show edit history"** tick to see them. Trial balance, P&L, balance sheet and VAT figures are unaffected because
  the pairs cancel.
- Each item's detail pane has a **History** tab: who created, edited, voided or deleted it, when, and what changed
  (field before → after), from the activity log.

## Rules that stay strict
- **Locked periods:** an item dated on or before the lock date can't be edited, voided or deleted, and an edit can't
  move its date into a locked period ("The books are locked up to …"). The Owner can still move the lock date.
  A filed VAT return locks its period, so filed VAT can't change.
- **Reconciled items:** an expense or payment whose bank line is matched in bank reconciliation can't be edited or
  deleted until it's unmatched (Zoho does the same). A cheque payment that has cleared, or a cheque deposited, likewise.
- **Goods receipts** (bills for parts) are not edited here; they move stock and stay with Inventory. They still show
  in the supplier's ledger and can still be paid.
- Drafts post nothing and can be deleted outright.
- Every create, edit, void and delete goes to the activity log with who, when, before and after.

## Who can do it (roles)
- Edit and clone follow the existing areas: **Bills, expenses & bank** (`payables`) for bills, expenses and payments;
  **Books & VAT** (`books`) for manual journals. Edit access = create and edit.
- New special right **"Delete & void in Books"** (`books.delete`, needs `payables` or `books`), given to the Owner and
  the starter Admin / Accountant roles. Without it, Delete and Void are hidden.

## Decisions after the builder check (my calls, for checking)
1. **Manual journals become their own item.** A published journal is a synced row with lines, status
   (draft / published / deleted), revision and a lifelong JV number, like a bill. The checks run **when you save**
   (balanced, accounts allowed, VAT tags, not locked), so the accountant sees a problem at once. The posting place
   then posts it through the catch-up step like bills. That means a **linked PC can now create, edit and delete
   journals offline**: today it can't publish one at all.
2. **Reverse makes a new journal.** Reverse creates a new published journal: the mirror of this one, dated as you
   choose, linked both ways ("Reversed by JV-…" / "Reverses JV-…"). It's an ordinary journal: it shows in the lists,
   not as edit history, and either side can be edited or deleted like any other. There are no special guards, so a
   double reversal is just two visible journals the accountant can see and delete.
3. **Void works like Zoho's.** Void and delete both cancel the bill's entry **as of the bill's own date** (hidden as edit
   history), so the bill drops out of that month's figures. A voided bill stays in the bill list marked Void. Bills
   already cancelled before this release keep their existing entries and show as Void.
4. **Offline clashes between items** (settled at the cloud):
   - An allocation that would take a bill or a payment past what it has left is cut to what fits. The rest stays on the
     payment as an advance, and the person who made it gets a sync issue.
   - A bill voided or deleted on one PC while another PC paid it comes back as Open. The payment stands, and the
     person who voided or deleted it gets a sync issue. (This matches how a deleted customer who got new work comes
     back.)
   - So a bill never shows paid without a payment, and a payment is never allocated beyond its amount.
5. **Lock moved before an edit arrives.** The usual late rule applies: the reversal and the new entry post on the first
   open day, the narration says so, and books health lists it. Such a pair is **not** hidden, because its halves sit
   in different periods. Only pairs on the same date are hidden as edit history, so hiding never changes a total.
6. **Advances auto-apply only until someone touches them.** A payment's unused amount still applies itself to the
   supplier's next bill, as today. Once someone removes or edits a payment's allocations by hand, that payment is
   left alone ("kept as advance") until it is allocated by hand. A bill's paid status always follows its allocations.
7. **Drafts count nowhere.** A draft bill can't be paid, and isn't in supplier ledgers, ageing, "owed", overdue, books
   health or the duplicate supplier-invoice check.
8. **Detecting changes doesn't trust a counter.** The posting place records what it last posted for each item (a
   fingerprint of the item's content) and reposts whenever the content differs. A revision count shown to people
   ("edited 3 times") can't cause a missed or doubled posting after a merge.
9. **Roles.** Migration 37 gives "Delete & void in Books" to each garage's existing Admin / Accountant and Admin roles.
   The Owner always has it. Edit access means editing anyone's items, as in Zoho.

## Constraints
- Money in integer fils; every entry balances; the "books agree with the workshop" checks (books health) keep passing.
- Works offline and syncs. Bills, expenses, payments, allocations and manual journals become editable synced rows
  (expenses, payments and allocations are insert-only today). A delete is a soft delete (`deleted_at`) so it syncs and
  the posting place can reverse it.
- Same item edited on two PCs offline: the cloud's field-level merge decides as it does for other rows; the line set of
  an item merges as one unit (the later save wins the whole set). An edit arriving for an item already deleted
  elsewhere doesn't bring it back; the editor gets a sync issue saying so.
- New migration (37): cloud before PCs, as always. Existing bills/expenses/payments/journals become revision 0
  without reposting anything.
- Screens stay English. No icons rule applies only to the document editor (not these screens).

## Approaches
- **A. Edit the item, the books follow (chosen).** One item, one number for the accountant; reverse-and-repost behind
  the scenes. Fits the one-posting-place, offline and lock design; full audit trail. Costs: the largest build —
  expenses, payments and allocations become editable, and sync merge rules for them.
- **B. Rewrite the books in place (as Zoho does internally).** Rejected: PCs that already synced would keep old
  figures, locked months could shift, audit trail lost.
- **C. Edit = cancel and re-enter with a new number.** Rejected: every correction leaves two items — the stiffness the
  accountant complains about.

## Non-goals (later, after the accountant has used this)
- Recurring bills, expenses and journals; journal templates.
- Vendor credits as their own document (supplier returns / debit notes stay as they are).
- Bank rules, budgets, multi-currency, custom fields, approvals, billable expenses re-charged to a customer.
- Editing goods receipts, customer receipts, invoices or credit notes.
- Editing automatic entries directly (they're corrected through their documents, as today).

## Anti-goals
- A posted entry that changes, or a locked period or filed VAT figure that moves.
- An edit posted twice, or not posted at all, after sync or retries.
- A bill showing paid while its payment was deleted (or the reverse).
- Edit history cluttering the reports the accountant reads every day.
- Someone without the right deleting money items.

## Left to the builder
Table and column names; how attachments are stored and synced (the existing receipt photo and message files are
precedents); how the manual journal's lifelong number relates to the internal JV numbers of its entries; screen
layout within the Zoho pattern above; the list filters' exact set; e2e suite name.
