# Lists, search and paying suppliers (December 2026)

From a garage's own recommendations. The database goes to version 40 (one new column on purchase orders): **update the
cloud first, then the PCs**. A linked PC doesn't sync until both are on this version; its work waits and goes up after.

- **Pay supplier** lists what's owed. Tick what you're paying, or type less to pay part of it. **Pay oldest first**
  splits one amount. Nothing is ticked at first. Anything not put against a bill is kept as an advance, and it says so.
- **Suppliers** can be searched (name, phone, email, TRN), and every supplier field is type-to-search.
- **Estimates, job cards, invoices and purchase orders** are listed by the date they show, so a backdated one is in its place.
- **Dates, totals and Excel** on estimates, job cards, invoices, credit notes, purchase orders, bills, expenses, payments
  made and receipts. The total covers everything that matches, not only the rows shown, and leaves out cancelled ones.
  Excel takes up to 10,000 rows at a time.
- **Purchase orders** can be searched by number or supplier. Cancelled ones are hidden unless **Show cancelled** is ticked.
- **Purchase orders can be changed after they're sent**, until the first delivery: parts, quantities, prices, supplier
  and notes. The order says **Changed since it was sent** until it's sent again or **They've been told** is pressed. The
  activity log records each change. If a part is taken off on one computer while another receives it, it stays on the
  order and the sync messages say so.
- **Saving an order without "See costs"** no longer sets its prices to zero.
- **Plates** are found without their spaces (K48213 finds DXB K 48213), and customers by VIN.
- **New customer** from a phone number nobody has: the number goes in Phone, not Name.
- **Delete** from the Customers and Vehicles lists. One with history is archived instead, as before.
- **Bills:** a status tab now looks through every bill, not only the newest 500.
