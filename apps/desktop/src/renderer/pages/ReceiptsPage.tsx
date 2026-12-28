import { DEFAULT_SETTINGS } from "@ffgp/shared";
import { Printer } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ANY_DATE, DateRange, ListSummary } from "../components/ListTools";
import { ShowMore, usePageLimit } from "../components/ShowMore";
import type { ListTotal } from "../lib/listSheet";
import { Button, Card, Empty, PageHeader, SearchInput, Table } from "../components/ui";
import { useAuth } from "../lib/auth";
import { formatAED, formatDate, PAYMENT_LABELS } from "../lib/format";
import type { Receipt } from "../lib/types";
import { useApi, useDebounced } from "../lib/useApi";
import { printReceipt } from "../print/print";

/** Every payment received (and refund paid), newest first. Payments are taken from the customer's page. */
export function ReceiptsPage() {
  const navigate = useNavigate();
  const { garage, settings } = useAuth();
  const [q, setQ] = useState("");
  const query = useDebounced(q, 200);
  const [range, setRange] = useState(ANY_DATE);
  const url = `/api/receipts?q=${encodeURIComponent(query)}&from=${range.from}&to=${range.to}`;
  const [limit, showMore] = usePageLimit(url);
  const { data, loading } = useApi<{ receipts: Receipt[]; more?: boolean; total?: ListTotal }>(`${url}&limit=${limit}`);
  return (
    <>
      <PageHeader title="Receipts" subtitle="Payments received from customers — take a payment from the customer's page" />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search number, customer or reference" />
        <DateRange range={range} onRange={setRange} />
      </div>
      <Card padded={false}>
        <ListSummary<{ receipts: Receipt[] }>
          total={data?.total} noun="receipt" file="Receipts" url={url} range={range} amountKey="amount" note="Refunds are taken off"
          columns={[
            { header: "Number", key: "number", width: 16 }, { header: "Date", key: "date", width: 14 }, { header: "Customer", key: "customer" }, { header: "Method", key: "method", width: 16 },
            { header: "Reference", key: "reference", width: 18 }, { header: "Invoices", key: "invoices" }, { header: "Amount", key: "amount", money: true }, { header: "On account", key: "onAccount", money: true },
          ]}
          rowsOf={(r) => r.receipts.map((x) => ({
            number: x.number, date: formatDate(x.receivedAt), customer: x.customerName, method: PAYMENT_LABELS[x.method] ?? x.method, reference: x.reference,
            invoices: x.allocations.filter((a) => a.amountFils > 0).map((a) => a.number).join(", "), amount: x.amountFils, onAccount: x.unallocatedFils,
          }))} />
      <Table
        rows={data?.receipts ?? []}
        rowKey={(r) => r.id}
        onRowClick={(r) => navigate(`/customers/${r.customerId}`)}
        empty={<Empty title={q || range.from || range.to ? "No receipts match" : "No receipts yet"} />}
        columns={[
          { header: "Number", cell: (r) => <span className="font-mono font-medium">{r.number}</span> },
          { header: "Date", cell: (r) => formatDate(r.receivedAt) },
          { header: "Customer", cell: (r) => r.customerName },
          { header: "Method", cell: (r) => [PAYMENT_LABELS[r.method] ?? r.method, r.reference].filter(Boolean).join(" · ") },
          { header: "Amount", cell: (r) => formatAED(r.amountFils), align: "right" },
          { header: "On account", cell: (r) => (r.unallocatedFils ? formatAED(r.unallocatedFils) : ""), align: "right" },
          {
            header: "", cell: (r) => (
              <Button size="sm" variant="ghost" icon={<Printer className="size-3.5" />} aria-label={`Print ${r.number}`}
                onClick={(e) => { e.stopPropagation(); void printReceipt(r, garage!, settings ?? DEFAULT_SETTINGS, "print"); }} />
            ),
          },
        ]}
      />
        <ShowMore more={data?.more} loading={loading} shown={data?.receipts.length ?? 0} onMore={showMore} />
      </Card>
    </>
  );
}
