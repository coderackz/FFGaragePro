# PO parts into the catalogue, and the proforma invoice

Approved by the user 2026-12-18 ("Great fix it now").

## Why

1. Parts bought on a purchase order never reach the parts catalogue. A PO line typed instead of picked from the
   catalogue is plain text (`po_lines.part_id` null). Receiving it adds no stock, and nothing offers to make the part.
2. Garages want a proforma invoice. The app has only Estimate, Job Card, Invoice and Credit Note.

## Approaches considered

Parts:
- A. **Add to catalogue** on the PO line, plus **a second chance in the Receive dialog**. (Picked by the user.)
- B. Receive dialog only. Too late to catch errors while ordering.
- C. Make a part automatically for every unlinked line on receipt. Rejected because of duplicates and misspelt names.

Proforma:
- A. **A print/send version of the estimate or job card.** (Picked by the user.)
- B. Its own PRO- document with advance payments. Rejected for now. Under UAE VAT, an advance is a tax point, so it
  needs a tax invoice for the advance and a customer advances account, and the app has neither.

## Part 1: PO lines reach the catalogue

- **The link rule** is one server function, `linkPoLine(line, partId)`. It sets the PO line's part. It also links the
  job card lines tied to that PO line (`document_lines.po_line_id`) that have no part yet, are new (not used) and are
  on a document that can still change. Then it re-reckons that job card's stock (`reconcileDocumentStock`).
- **When a line can be linked**: it has no part, is new (used parts never join the catalogue), nothing of it has been
  received, the PO isn't cancelled, and any job it was bought for can still change. Shown to the screen as
  `linkable` on each PO line.
  - Nothing received yet: the books post goods receipts in batches by reading the line's part at posting time. Linking
    a line that was already received would post it as inventory with no stock movement, so the books and the shelf
    wouldn't match. Past deliveries are fixed by hand: New part, then Adjust stock (builder's call).
  - Its job must still be changeable: an invoiced job never took the part, so adding it to the shelf would show stock
    that went into a car.
- **Sent orders**: `POST /api/purchase-orders/:id/lines/:lineId/link {partId}`, with the `purchases.manage` right.
  It bumps the PO version.
- **Draft orders**: the editor sets the part on the line as before. When the PO is saved, `replaceLines` runs the same
  link rule for a saved line whose part goes from none to a part. That also fixes a gap where picking a part on a
  typed job line left the job card's line unlinked (builder's call).
- **Screen**: unlinked, linkable lines show **Add to catalogue**. It opens a dialog:
  - The line's text, and up to 5 catalogue parts that look like it ("Did you mean"), searched by the text and then
    by its longest word. There is also a search box. "Use this" links a part.
  - **New part** (needs `inventory.edit`, so advisors don't see it) opens the usual New part form. Name is filled from
    the line and Preferred supplier from the PO's supplier. Kept in stock is on. The part number is typed by the user.
- **Receive dialog**: each unlinked, linkable new line shows "Not in the catalogue" with **Add to catalogue** and
  **One-off**. Record delivery waits until each of those lines with a quantity is linked or marked one-off. Typed
  quantities and invoice details survive a link.

## Part 2: Proforma invoice

- A **Proforma** button on estimates and job cards (not cancelled) opens a small dialog with **Print**, **PDF** and
  **Send**. Send needs `messages.send`.
- The print is the priced layout even for a job card:
  - Title PROFORMA INVOICE, with the document's own number as its number.
  - A "This is not a tax invoice" line under the title.
  - The garage's bank details and terms, the amount in words, and signatures for Customer approval and the garage.
- It changes nothing in the books, stock, VAT or numbering, and it isn't counted as a print.
- Messages get a new event `proforma` ("Proforma invoice"), sent to the contacts who get invoices, with the PDF
  attached. Its default text: "Dear {contact}, please find attached proforma invoice {doc_number} for {plate}, total
  {amount}. {garage}, {garage_phone}". Garages can edit it in Settings → Messages like the others.

## Not in scope

- Customer advance payments against a proforma (a later project if garages ask).
- Re-linking a PO line that already has a part. Linking lines that were already received.

## Release

There's no migration (`messages.event` is free text). Deploy the cloud first, so it accepts the new `proforma` event
and the link route, then update the PCs.
