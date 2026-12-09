# Cancel records with a remark; edit, transfer, delete and archive customers and vehicles

Approved by the user 2026-12-09. Built after the roles & permissions release (it uses roles' permissions).

## Why
Garages make mistakes and plans change: an estimate the customer never wanted, a job card opened on the wrong
car, an invoice raised in error, a duplicate customer, a car that changed hands. Today none of these can be
cancelled or removed, so lists fill up with dead records and staff work around it. The garage needs to undo
these cleanly, without breaking the books, VAT, stock or the vehicle's service history.

## Goals
- Cancel an estimate, job card or invoice, always with a remark; nothing is ever deleted.
- Edit customers and vehicles from the screens; move a vehicle to another customer by editing it.
- Delete a customer or vehicle that has no history; archive (and restore) one that has.

## Non-goals
- No hard delete of anything with history; no deleting documents.
- No "un-cancel" (a cancelled record stays cancelled; make a new one or duplicate it).
- No merge of duplicate customers (later, if wanted).

## Anti-goals (a failure even if it works)
- VAT or the books changing silently: an issued tax invoice is never voided — it's credited.
- Stock drifting: a cancelled job card must not keep shelf stock.
- A vehicle's past work vanishing or moving to the new owner after a transfer.

## Approaches considered
- **Cancel = status + remark, keep the record (chosen).** Auditable, sync-friendly (a field change), works offline.
- Delete drafts outright: simpler lists, but loses the trail and fights sync (deletes vs offline edits).
- Void issued invoices in place: not allowed for UAE tax invoices; rejected.
- Customers/vehicles: soft archive flag (chosen) vs. hard delete with cascade (breaks history; rejected) — hard
  delete only when there is no history at all.

## Decisions (the user's)
1. **Cancel with remarks**
   - Estimates, job cards and draft invoices get **Cancel**; a remark is required. The record stays, marked
     **Cancelled**, with remark, who and when. Lists hide cancelled records by default; a filter shows them.
   - Cancelling a **job card** puts back any parts it took from the shelf. If parts were ordered for it, warn
     first. A job card cancelled when Open or Approved returns everything. One cancelled when In progress or QC
     shows its parts in the cancel window, all ticked "return to shelf"; the user unticks parts that were fitted
     or used, and those stay recorded as used on the cancelled job (stock stays true; the cost is a write-off).
   - Cancelling an **issued invoice** makes a full credit note automatically with the remark as its reason; only
     someone allowed to issue credit notes can.
   - Who: anyone who can edit that kind of record (their role).
2. **Customers and vehicles**
   - **Edit** customers and vehicles (name, phone, plate, VIN, make/model…).
   - **Transfer a vehicle**: editing a vehicle includes an **Owner (customer)** drop-down. Past estimates, job
     cards and invoices stay with the old customer; only new work goes to the new owner. If the vehicle has an
     unfinished estimate or job card, warn ("1 open job card stays with Ahmed"). The transfer is in the activity
     log (from, to, who, when). The vehicle's history still shows all past work under any owner.
   - **Delete** only when the record has no history; otherwise the button is **Archive**: hidden from lists and
     pickers, history intact; a filter shows archived records and **Restore** brings one back.
   - Needs Customers "Edit" in the role.
   - One database update (migration), cloud before PCs as usual.

## Builder's calls (for the user to check)
- **What "Cancelled" is.** Not a new status value: `cancelled_at`, `cancelled_by`, `cancel_remark` columns on
  documents; a document with `cancelled_at` set shows **Cancelled** whatever its status (no table rebuild, and
  the derived invoice status in invoice-money.ts keeps working). Allowed before the record is finished:
  estimate draft/sent/approved; job card open/approved/in_progress/qc; invoice draft or issued (issued = via the
  credit note below). Not from converted/completed (cancel the newer record instead). A cancelled record is
  read-only.
- **Job card with an invoice made from it** (converted): can't be cancelled; cancel the invoice.
- **Cancelled estimate/job card linked by the estimate↔job card pair**: cancelling one doesn't cancel the other;
  the other shows a note "Its estimate was cancelled" / "Its job card was cancelled".
- **Issued invoice cancel** = one action that issues a full credit note (all lines, return to stock as the
  credit note screen does today) with the remark as reason, then sets the cancel fields; the invoice shows
  "Cancelled — credited by CN-…". Works offline like any credit note (offline number series). An
  invoice with payments: the credit note leaves the customer in credit, as a manual credit note would; the
  screen says so before confirming. Part-credited invoices: the automatic credit note covers what is left.
- **Parts ordered for a cancelled job card**: "ordered" = any PO line linked to the job card on a PO that isn't
  cancelled. The warning lists them; POs are never cancelled automatically (the part may still be wanted for
  stock). Parts requests for the job card that haven't become a PO yet (open or quoted) are cancelled; ones
  already on a PO are left.
- **Where cancelled records show**: excluded from open-work counts, dashboards, pickers, convert and
  "awaiting" lists; shown (marked Cancelled) in the vehicle's history, the customer page and search. They carry
  no money (draft) or are netted by their credit note (issued), so statements and balances are unaffected.
- **Activity log**: cancel, archive, restore, delete and transfer are all logged.
- **Offline conflicts** (the cloud referees, as today):
  - Cancel vs. a change that finished the record elsewhere (issued, converted, completed, paid): the finishing
    change wins; the cancel is dropped and a sync issue tells the Owner "X was issued on another PC, so it wasn't
    cancelled".
  - Delete of a customer/vehicle vs. new work for it on another PC: the delete is turned into an archive and a
    sync issue is raised; nothing is lost.
- **Numbers**: a cancelled record keeps its number (no gaps, no reuse).
- **Signing link** on a cancelled estimate stops working ("This estimate was cancelled").
- **Reports**: cancelled estimates/job cards drop out of open-work counts; cancelled draft invoices never
  counted. Credited invoices already net out via the credit note.
- **"History" for delete**: a customer has history if any document, payment, vehicle with history, contact
  message or ledger entry refers to it; a vehicle if any document refers to it. Otherwise delete is a real
  delete (synced as a delete).
- **Archive**: an `archived_at` column on customers and vehicles. Archiving is refused while the customer or
  vehicle has an unfinished estimate or job card (finish or cancel it first). Archiving a customer also archives
  their vehicles; restoring a customer doesn't restore vehicles automatically. An archived vehicle must be
  restored before it can be transferred. Archived records can't be picked on
  new documents; existing documents still show them. An archived customer with an open balance: allowed, with
  a warning.
- **Vehicle files** (registration scans) move with the vehicle on transfer and are deleted with it.
- **Transfer**: the owner can't be empty; reminders/service-due follow the vehicle; open parts requests stay
  with their job card.
- **Rights** (restore too): cancel estimate/job card = `jobs.manage`; cancel draft invoice = `invoices.manage`; cancel issued
  invoice = `credit_notes.issue`; edit/transfer/archive/delete customer or vehicle = `customers.manage`. Every
  new route gets its rule in the central access table.

## Left to the builder
Exact screen placement of the buttons (follow existing document action bars and the customer/vehicle pages; no
new icons on document screens), the filter control, and the migration's shape.
