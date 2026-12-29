/** A how-to page in Knowledge. The body is simple text: "## " starts a heading, "- " a list item, a blank line a paragraph. */
export interface Guide { slug: string; title: string; area: string; body: string }

export const GUIDES: Guide[] = [
  {
    slug: "getting-started", title: "Getting started", area: "Setup",
    body: `## First steps
- Settings → Garage details: name, TRN, address, bank details and logo (they print on every document). The emirate in the address is also your emirate on the VAT return.
- Settings → Users & roles: add your accountant and service advisors and give each a role. Owners see everything; a role decides what the others can open.
- Settings → Tax: whether your prices include VAT, and your VAT return period.
- Settings → Books: the day your books start. Then Books → Opening balances.

## Working on several PCs
Use one PC as the main computer, or link the garage to Fleetfix Cloud: every PC and the browser app then share the same data, and work carries on offline.`,
  },
  {
    slug: "workshop", title: "The workshop: job card to invoice", area: "Operations",
    body: `## The flow
- The advisor inspects the vehicle and opens a **job card** (the complaint, odometer, the work and parts it needs).
- **Create estimate** on the job card: an estimate with its lines, "for JC-…". Price it (part lines show the vendors' prices and a suggested price to Owner and Accountant), then Send it.
- **Signing link** sends the client a link (WhatsApp or email) where they tick the work, sign with a finger and approve. Needs Fleetfix Cloud.
- Or **Record approval** when the client agrees another way (phone call, in person, signed copy, WhatsApp or email reply): who, when, and untick what they declined. The job card takes the approved prices; declined work comes off it.
- Extra work later, or a change after approval: **Re-estimate**. The estimate becomes EST-00012-1 (then -2); the version the client approved is kept under "Earlier versions" with its PDF.
- Ordering parts for work not approved yet asks first.
- Rarely, an estimate comes first: approve it and **Convert to job card**, as before.

## The job card's steps
- **Open**: waiting for the client. Its shelf parts stay on the shelf.
- **Approved**: when its estimate is approved (or, for a walk-in with no estimate, **Record approval** on the job card). Its shelf parts leave stock now. If the shelf runs short, it says so: order more.
- **Start work** → **In progress** → **Ready for QC** → **QC**.
- **QC passed** (with a note if you like): **Completed**, and the customer can be told the vehicle is ready. **QC failed**: say what needs fixing; it goes back to In progress.
- **Reopen** a completed job card if more work turns up.
- Convert the job card to an invoice and issue it (before QC it asks first). An issued invoice can't change: correct it with a credit note.

## Dates
- A job card has a **Date in** (today unless you change it) and, if agreed, a **Promised by** date. An estimate has its date and, if the prices are limited, **Valid until**. Both print.
- An invoice's **Invoice date** is left blank for the day it's issued. Choose an earlier day to enter old paperwork: it can't be in the future, in a month the books are locked or a VAT period already filed. Dated out of order with the invoices numbered around it, it's issued with a warning.
- A credit note, a payment received, a delivery received, a return to the supplier, a core write-off and a warranty claim each take a date too (today unless changed). A purchase order has an order date (the day it's sent, unless chosen) and an expected date.

## Saving
- There's no Save button: the document saves itself a moment after you stop typing ("Saving…", then "Saved").
- A new one gets its number once it has a customer and a line with a title.
- If the app closes or the network drops, your changes are kept on this computer and come back when you open it again.
- If someone changed it on another computer meanwhile, nothing is overwritten: reload to see their version.

## Lines
- Each line is numbered and has a unit (Pc, Box, Hr…): type your own or pick one.
- Labour and other lines can have a description ("Add description"), printed under the title.

## Discounts
- A discount on a line comes off before VAT. For a promo code, see "Promo codes".
- "+ Add discount" in the summary takes a % or an amount off the whole bill, before VAT. Above the limit in
  Settings → Pricing (25% to start), tick the confirmation and write a remark; your name and the remark show under it.
- A document has a promo code or a discount, not both.

## Vehicles: make and model
- Make and Model suggest names as you type. Leaving the box corrects a close misspelling or a short name ("Toyta" → Toyota, "LC200" → Land Cruiser) and says so: press Undo to keep what you typed.
- A model typed with no make fills the make ("Land Cruiser" → Toyota); so does a VIN from a maker we know.
- A car that isn't on the list is kept as typed and suggested from then on.
- Owner: Vehicles → Makes & models lists the names your vehicles use. "Looks like Toyota" marks a likely misspelling; Rename or Change to merges it, on every vehicle and part.

## Cancelling
- **Cancel** is on estimates, job cards (until completed), draft invoices and issued invoices. A remark is required.
- An estimate that has become a job card can't be cancelled: cancel the job card instead. A job card that has been invoiced can't be cancelled either: cancel its invoice.
- A cancelled document keeps its number and shows **Cancelled**. It can't be changed, but you can still print it.
- Lists hide cancelled documents. Tick **Show cancelled** or search for the number to see them.
- Job card: tick the parts that go back to the shelf. Parts you leave unticked stay as used and their cost is written off. Parts bought for the job stay as a cost. Open parts requests are cancelled.
- Draft invoice: the job card goes back to Completed, so you can invoice it again.
- Issued invoice: a full credit note is issued with your remark as its reason ("Cancelled — credited by CN-…") and its parts go back on the shelf. If the invoice was paid, the customer is left in credit. The job card stays invoiced: to bill the customer again, make a new invoice.
- You need the right to edit jobs or invoices, or to issue credit notes, for the document you cancel.
- If one PC cancels and another PC finishes the same document, the finishing action wins and a notice tells you.

## Finding things in lists
- Estimates, job cards, invoices and purchase orders are listed by their date, newest first. Choose dates to see only those days.
- A plate is found with or without its spaces: K48213 finds DXB K 48213. A VIN, or the end of it, finds the car too.
- The line above a list says how many match and what they come to, even when not all are shown yet. Cancelled ones aren't counted.
- **Excel** downloads everything that matches, with the total at the end.
- On a job card or estimate, type a phone number that isn't found, then **New customer**: the number goes in Phone.

## Tips
- Parts supplied by Fleet Fix print at no charge and touch no stock.`,
  },
  {
    slug: "customers-vehicles", title: "Customers and vehicles: archive, delete, new owner", area: "Operations",
    body: `## Where
- Open the customer: **Archive** or **Delete** is at the top. Their vehicles are listed on the same page, each with **Edit**, **History** and **Archive** or **Delete** (Vehicles opens the owner's page). Or press the bin beside them on the Customers or Vehicles list.
- A customer or vehicle with history (documents, payments and so on) shows **Archive**. One with none, such as one added by mistake, shows **Delete**.

## Archive
- **Archive** keeps the history, but hides it from lists and pickers and it can't be used for new work until you **Restore** it.
- Archiving a customer archives their vehicles too. Restoring a customer leaves the vehicles archived: restore each one you want back.
- A vehicle of an archived customer can't be restored on its own: restore the customer first.
- Archive is refused while the customer or vehicle has open estimates or job cards. Finish or cancel them first.

## Delete
- **Delete** removes a customer or vehicle with no history for good (a customer's vehicles go with them).
- If another PC adds work for a customer you delete, the customer is archived instead and a notice tells you.

## A car with a new owner
- On the owner's page, press **Edit** on the vehicle and change **Owner (customer)**.
- Past documents stay with the old owner. The vehicle's History shows every document, whoever owned it then.

All of this needs the right to edit customers.`,
  },
  {
    slug: "getting-paid", title: "Getting paid", area: "Finance",
    body: `## Receipts
- Record a receipt from the invoice or from Receipts. One receipt can pay several invoices; money not put against an invoice stays as the customer's credit.
- Cheques wait in "cheques in hand" until you pay them in from Bank & cash.

## Credit customers
- Set a credit limit and payment terms on the customer. Reports → Aging shows who owes what, by how late.
- Statements go out from the dashboard each month by email or WhatsApp.`,
  },
  {
    slug: "purchases-stock", title: "Purchases and stock", area: "Inventory",
    body: `## Parts for a job: request, prices, order
- You don't need the parts list to buy parts for a job: type the part on the job card. Only what you keep on the shelf needs to be in Parts.
- Typing a part that's on the shelf shows "On the shelf: … — Use it". Use it takes it from stock.
- Service Advisors press **Request part** on a line, or **Request parts (N)** for all of them. The parts go on the job card's request (PO-00012), with no vendor yet. Advisors never see vendors: the job card shows Requested, then On order, then Received.
- Owner or Accountant: Purchases → **Parts requests** (also on the dashboard). Open one, **Ask vendors for prices**: tick saved vendors or add one, then send each by WhatsApp or email. They get the parts, the vehicle and its VIN (never the customer or the plate), and the Mulkiya photo only if you tick it.
- Type each vendor's price as they reply (blank: they don't have it). The cheapest is chosen per part; choose another with its button. **Order** makes one purchase order per vendor; parts with no price stay on a new request.
- **Send to vendor** sends the order with its PDF by WhatsApp or email, and marks it sent. Then receive the delivery as usual: the cost goes on the job.
- Add the Mulkiya (front and back) on the vehicle: Vehicles → the vehicle.

## Buying stock
- Purchases: raise a purchase order to a supplier, send it, then receive the goods with the supplier's invoice number. Stock goes up at the price paid.
- A purchase order can be changed after it's sent, until its first delivery: the parts, quantities, prices, supplier and notes. It then says **Changed since it was sent** until you press **Send to vendor** again, or **They've been told** if you phoned. If you change the supplier, tell the first one their order is off.
- Already bought at a shop: **Already bought** on the job card's line records it in one step.
- Type part of a supplier's name, phone or TRN to choose them, or to find them on Suppliers.
- Cancelled purchase orders are hidden: tick **Show cancelled**, or search for the number.
- VAT starts at 0 for a supplier with no TRN saved. Save the TRN on the supplier if they give VAT bills.

## Used parts
- Tick Used on the part line of an estimate or job card. A used part is bought for that job: it isn't in the parts list and never touches stock. "Used part" prints for the customer.
- It waits in Purchases → Used parts to buy (Owner and Accountant). They press Buy used part: the seller, price, day bought, a VAT bill if there was one, and the warranty.
- The warranty runs from the day it was bought and prints on the invoice. It turns amber on its last two days and red when it has ended.
- A bought part taken off the job keeps its cost there, under "Bought for this job, not charged". Put it back on the job to charge it.
- Until you record a payment to the seller, the purchase shows as owed to them.

## Stock
- Parts shows what's on hand at average cost. Count stock and post the differences from the part's page.
- Bills (Finance) are for everything that isn't parts on a purchase order: rent, utilities, outside work.

## The parts catalogue
- Give a part a category (set them up in Settings → Inventory) and fill in that category's details, such as filter type or size.
- Other numbers: add the OEM and other brands' numbers. Searching any of them finds the part.
- Fits: list the vehicles a part fits (make, model, years, engine). On a job card the part picker shows "Fits" for the job's vehicle and lists fitting parts before you type. "Fits this vehicle" on a part line adds the job's vehicle to that part.
- Packs: say how a part is bought, such as "Box of 10". On a purchase order choose the pack, the number of packs and the price per pack. Stock is still counted in the part's own unit.
- Replaced by: when a supplier replaces a number, mark the old part as replaced. The parts list shows a "Replaced" badge and the picker points to the new part.

## Tyres and batteries, one by one
- On the part, set "Track each unit" to Tyres (by DOT) or Batteries (by serial). For a battery, enter the warranty in months.
- Receiving: type each tyre's DOT (week and year made, like 2524) or each battery's serial, one per unit. You can paste a list.
- On a job card or invoice, the part line lists the tyres on the shelf, oldest DOT first. "Pick the oldest" picks as many as the quantity, or tick the ones you fit.
- The invoice prints each DOT, or the battery's serial and the date its warranty ends (counted from the day it was fitted).
- Parts → "Find a serial or DOT" shows where a battery or tyre was fitted: the job, the customer and the vehicle.
- Taking stock off (damaged, lost) asks which ones went. A credit note that puts a tyre back on the shelf puts that tyre back.

## Kits
- A kit is a service package, such as "Minor service": one part made of other stocked parts (1 oil filter, 4.5 L of oil). Tick "This is a kit" on a new part and add its parts.
- Sold at the kit's own price. Its parts come off the shelf, and its cost is what they cost. The part page shows how many kits the shelf can make.

## Reordering
- On a part: "Reorder when at or below" (the minimum), "Order up to" (the maximum), the preferred supplier and how many days they take to deliver.
- Inventory → Reorder → Suggested orders lists every part at or below its reorder level, counting what's already on order, with the quantity that tops it up. "Make draft purchase orders" makes one draft per supplier at their last price; check and send them as usual.
- Min / max levels suggests levels from the last 90 days: enough for the lead time plus two weeks, up to a further 30 days. Use one, use all, or type your own, then Save levels (Owner).

## Returns, cores and warranty claims
- Inventory → Returns & claims (Owner and Accountant).
- Return parts: choose the supplier and the parts going back (tyres and batteries one by one), what they credit each, and why. The parts come off the shelf and a debit note (RTS-00001) lowers what you owe them; it's in their statement and the books.
- Cores: a part's core deposit (alternators, starters) is set on the part and charged with each delivery. Cores owed lists them until the old units go back ("Return cores" makes a debit note) or you write them off (the customer kept the old one).
- Warranty claims: open one for a part, or for a battery or tyre by its serial (it must have been fitted). Close it when the supplier answers: Replaced (the new one comes onto the shelf at no cost; enter its serial), Credited (a debit note) or Rejected.

## Stock reports
- Reports → Stock reports (Owner and Accountant): ABC (A parts are 80 % of what's used), fast and slow movers, dead stock (nothing used in 6 or 12 months), stock value by category, and aging by when each part was last received.`,
  },
  {
    slug: "books", title: "The books", area: "Accounts",
    body: `## How the books fill up
Invoices, credit notes, receipts, parts received, stock, bills, expenses, payroll and depreciation post to the books by themselves. Your accountant adds journals for anything else.

## Checking them
- Books → Books health compares the books with the workshop: receivables, payables, stock, VAT, fixed assets. Every line should say OK.
- Trial balance, Profit and loss, Balance sheet and the ledger export to Excel or PDF.
- Lock the books up to a date when a month is finished; close the year from Settings → Books.`,
  },
  {
    slug: "changing-entries", title: "Changing bills, expenses and journals", area: "Accounts",
    body: `## Edit it, the books follow
Bills, expenses, payments to suppliers and manual journals are changed like any document: open it, **Edit**, save. The books follow by themselves: the old version is reversed and the new one posted, on the same date. Reports leave those pairs out; tick **Show edit history** (Books → Journals → All entries, or the general ledger) to see them.

## Bills
- **Save as draft** keeps a bill out of the books and off what you owe; **Save as open** puts it in.
- Bills has tabs (Draft, Open, Overdue, Partly paid, Paid, Void), a search, dates, and tick boxes for doing several at once.
- Click a bill for its details: **Record payment**, **Edit**, and under ⋯ **Clone**, **Void** and **Delete**. History shows who changed what; Attachments holds the supplier's invoice.
- A bill with payments on it can't be voided or deleted: remove the payments first (Payments made, or the supplier's page).

## Expenses
- One line as before, or tick **Itemise** to split one receipt across several accounts.
- Edit, Clone and Delete from its details. An expense matched in bank reconciliation must be unmatched first.

## Payments made
- Paying a supplier: Suppliers → the supplier → **Pay supplier**. Tick what you're paying; type less in **Pay** to pay part of it. Or type one amount and press **Pay oldest first**. Anything over is kept as an advance, and the window says so.
- Finance → Payments made lists every payment to suppliers. Change the amount, date, method or account with **Edit**.
- Under **Bills paid**, change what a payment paid, **Remove** it from a bill, or put the unused part against another bill, then **Save what it paid**.
- **Delete** puts the bills it paid back to owed. A cheque that has cleared, or a payment matched in the bank, can't be changed.

## Manual journals
- Books → Journals → Manual journals. **Save draft** keeps it out of the books; **Publish** posts it and gives it its MJ number.
- A published journal can be edited (it must still balance), cloned, reversed on a date you choose, or deleted.

## What stays locked
- Nothing dated in a locked period, or in a filed VAT return's period, can be changed, voided or deleted. Unlock the period first (Owner), or enter a correction in an open period.
- Deleting or voiding needs the "Delete & void in Books" right (Settings → Users & roles).`,
  },
  {
    slug: "vat-return", title: "The VAT return", area: "Accounts",
    body: `## Each period
- Books → VAT return shows the VAT201 boxes for the period, worked out from the books. Click a box to see its entries.
- Zero-rated, exempt, reverse charge and corrections come from journals with the line's VAT box chosen.
- File the return on the FTA portal, then Mark as filed here: it posts the settlement into VAT payable and locks the period.
- Record the payment from the filed return.`,
  },
  {
    slug: "payroll", title: "Payroll and leavers", area: "HR & Payroll",
    body: `## Before the first payroll
Settings → Payroll: your MOHRE establishment ID, the employer's bank routing code, and how pay is worked out (gratuity day rate and cap, leave basis, salary day rate).

## Each month
- Payroll → Run payroll for the month. The app proposes each person's pay: part months, unpaid leave and advance instalments.
- Type cash bonuses and extras, then someone allowed to approve payroll approves. Approval posts the salaries and the gratuity put aside.
- Download the WPS file for your bank, mark WPS paid, print the bonus voucher and payslips, or send payslips by email or WhatsApp.

## Leavers
Enter the last day on the employee, then Final settlement: salary to the last day, leave not taken, end-of-service gratuity (after a year of service), less advances. Change an amount with a reason, approve, pay and print the letter.`,
  },
  {
    slug: "fixed-assets", title: "Fixed assets", area: "Accounts",
    body: `## The register
- Record the purchase as usual (a supplier bill to 1500 Tools and equipment, 1510 Vehicles or 1520 Fit-out), then add the asset in Accounts → Fixed assets with its cost, date in use and useful life.
- Depreciation posts by itself when each month ends: straight line, a full month from the month it goes into use.
- Selling or writing it off: depreciation runs through that month, then the gain or loss posts.`,
  },
  {
    slug: "users-roles", title: "Users and roles", area: "Settings",
    body: `## Users
- Settings → Users & roles → Users: add everyone who signs in, and give each person a role.
- Disable a user instead of deleting them: their work stays in the history.

## Roles
- A role decides what a person can open: for each area (customers, invoices, parts, books and so on) choose No access, View or Edit.
- Tick the extra rights a role needs, such as Issue invoices or See costs & margins. Ticking a right gives the role at least View on the area it belongs to.
- Maximum discount is the biggest discount the role can give without someone else's approval. Anyone whose own limit covers a bigger discount can approve it.
- New role starts from nothing; Copy starts from an existing role.
- The Owner role always has everything and can't be changed. Only the Owner sees Users & roles.
- A role can't be deleted while people have it: give them another role first.`,
  },
  {
    slug: "messages", title: "Messages and templates", area: "Settings",
    body: `## Messages
- Settings → Messages: your mail server and, for each message (vehicle received, estimate ready, invoice, payment, statement, payslip), whether it goes by email, WhatsApp or both, automatically or after asking.
- Texts use placeholders such as {customer}, {plate}, {doc_number} and {amount}.

## Templates
Settings → Message templates: write your own texts and pick one in the Send dialog. The text can still be edited before sending.`,
  },
  {
    slug: "promo-codes", title: "Promo codes", area: "Operations",
    body: `## Making a code
Settings → Promo codes: the code, % or AED off, labour, parts or both, the dates it's valid, a minimum bill, how many times it can be used and whether once per customer.

## Using it
- On a draft estimate, job card or invoice, type the code and Apply. The discount comes off before VAT and prints on the document.
- A use counts when the invoice is issued. Reports → Promo codes shows each code's uses and the discount given.`,
  },
  {
    slug: "integrations", title: "Integrations", area: "Settings",
    body: `## What can connect
- WhatsApp Business API: messages go by themselves, using templates Meta has approved.
- Zoho Books and QuickBooks: customers, invoices, credit notes and payments are sent one way from Fleetfix.

## Where
Integrations run in Fleetfix Cloud: open your garage at garagepro.fleetfix.ae as the owner, then Settings → Integrations. Their keys stay in the cloud and never come to a PC.

## WhatsApp Business API
- In your Meta app (WhatsApp → API Setup) copy the phone number ID and the WhatsApp business account ID. Make a permanent token for a system user, and copy the app secret (Settings → Basic).
- Paste them and press Connect WhatsApp. Then put the webhook URL and verify token shown on the card into Meta (WhatsApp → Configuration) so delivered and read come back.
- On a message template (Settings → Message templates), fill the approved template name, its language and its body parameters in order (for example customer, plate).
- In the Send dialog, pick that template: the button says Send on WhatsApp and the cloud sends it, with the PDF attached. Messages without an approved template still open WhatsApp as before.

## Zoho Books and QuickBooks
- Make a developer app (Zoho: api-console.zoho.com, server-based; QuickBooks: developer.intuit.com, Accounting) with the redirect URI shown on the card.
- Paste its client ID and secret, choose from when to send (blank: from today) and press Connect. Sign in and allow access; you come back to the card.
- Choose the VAT 5% tax and the items for labour, parts and other lines, then Save.
- From then on, issued invoices, credit notes and payments are sent by themselves (Send now sends at once). Nothing there is changed afterwards; anything refused shows on the card with Retry all.`,
  },
  {
    slug: "backups-cloud", title: "Backups and the cloud", area: "Settings",
    body: `## Backups
Settings → Backups: the app backs up by itself every day. Keep a copy off the PC too (a USB drive or a cloud folder).

## Fleetfix Cloud
Link the garage to the cloud to use it from a browser, share data between PCs and send messages. Each PC keeps working offline and catches up when it's back online.`,
  },
];

/** Guides whose title or text holds every word of `q` (all of them for an empty search). */
export function searchGuides(q: string): Guide[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return GUIDES;
  return GUIDES.filter((g) => {
    const text = `${g.title} ${g.area} ${g.body}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
