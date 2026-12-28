import clsx from "clsx";
import { FileText, Plus } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { DOC_LABELS, DOC_STATUSES, docAction, STATUS_LABELS, type DocType } from "@ffgp/shared";
import { Button, Card, Empty, PageHeader, SearchInput, Spinner, StatusBadge, Table } from "../components/ui";
import { ANY_DATE, DateRange, ListSummary } from "../components/ListTools";
import { ShowMore, usePageLimit } from "../components/ShowMore";
import type { ListTotal } from "../lib/listSheet";
import { useAuth } from "../lib/auth";
import { formatAED, formatDate } from "../lib/format";
import type { DocumentSummary } from "../lib/types";
import { useApi, useDebounced } from "../lib/useApi";

const SUBTITLES: Record<DocType, string> = {
  estimate: "Quotes for the customer to approve",
  jobcard: "Work in the workshop",
  invoice: "Tax invoices and payments",
  credit_note: "Tax credit notes correcting issued invoices",
};

/** Its own date, else the day it was issued or made (the order the server lists them in). */
const shownDate = (d: DocumentSummary) => formatDate(d.docDate ? `${d.docDate}T00:00:00Z` : d.issuedAt ?? d.createdAt);

export function DocumentsPage({ type }: { type: DocType }) {
  const { can } = useAuth();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<string>("");
  const [showCancelled, setShowCancelled] = useState(false);
  const query = useDebounced(q);
  const [range, setRange] = useState(ANY_DATE);
  const withCancelled = showCancelled || !!query;
  const url = `/api/documents?type=${type}&q=${encodeURIComponent(query)}&from=${range.from}&to=${range.to}${status ? `&status=${status}` : ""}${withCancelled ? "&cancelled=show" : ""}`;
  const [limit, showMore] = usePageLimit(url);
  const { data, loading } = useApi<{ documents: DocumentSummary[]; more?: boolean; total?: ListTotal }>(`${url}&limit=${limit}`);
  const navigate = useNavigate();
  const label = DOC_LABELS[type];

  return (
    <div key={type}>
      <PageHeader
        title={`${label}s`}
        subtitle={SUBTITLES[type]}
        actions={type === "credit_note" || !can(docAction(type, "edit")) ? undefined : <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate(`/documents/new/${type}`)}>New {label.toLowerCase()}</Button>}
      />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <SearchInput value={q} onChange={setQ} placeholder="Search number, customer, phone or plate" />
          <DateRange range={range} onRange={setRange} />
          {loading && <Spinner className="size-4 text-zinc-400" />}
          <label className="flex items-center gap-2 text-[13px] text-zinc-600"><input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} className="size-4 accent-zinc-900" /> Show cancelled</label>
        </div>
        <div className="flex rounded-md border border-zinc-300 bg-white p-0.5 shadow-xs">
          {["", ...DOC_STATUSES[type]].map((s) => (
            <button
              key={s || "all"}
              type="button"
              onClick={() => setStatus(s)}
              className={clsx("rounded px-2.5 py-1 text-[13px]", status === s ? "bg-ink font-medium text-white" : "text-zinc-600 hover:bg-zinc-100")}
            >
              {s ? STATUS_LABELS[s] : "All"}
            </button>
          ))}
        </div>
      </div>
      <Card padded={false}>
        <ListSummary<{ documents: DocumentSummary[] }>
          total={data?.total} noun={label.toLowerCase()} file={`${label}s`} url={url} range={range} amountKey="total" note={withCancelled ? "Cancelled ones aren't counted" : undefined}
          {...(type === "invoice" ? { balanceLabel: "Balance", balanceKey: "balance" } : {})}
          columns={[
            { header: "Number", key: "number", width: 16 }, { header: "Date", key: "date", width: 14 }, { header: "Customer", key: "customer" }, { header: "Vehicle", key: "plate", width: 16 },
            { header: "Status", key: "status", width: 14 }, { header: "Total", key: "total", money: true }, ...(type === "invoice" ? [{ header: "Balance", key: "balance", money: true }] : []),
          ]}
          rowsOf={(r) => r.documents.map((d) => ({
            number: d.number, date: shownDate(d), customer: d.customerName, plate: d.plate, status: d.cancelled ? "Cancelled" : STATUS_LABELS[d.status] ?? d.status, total: d.grossFils, balance: d.status === "draft" ? null : d.balanceFils,
          }))} />
        <Table
          rows={data?.documents ?? []}
          rowKey={(d) => d.id}
          onRowClick={(d) => navigate(`/documents/${d.id}`)}
          empty={!loading && <Empty icon={<FileText className="size-10" />} title={`No ${label.toLowerCase()}s${status || q || range.from || range.to ? " match" : " yet"}`} />}
          columns={[
            { header: "Number", cell: (d) => <span className="font-mono font-medium">{d.number}</span> },
            { header: "Date", cell: shownDate },
            { header: "Customer", cell: (d) => d.customerName },
            { header: "Vehicle", cell: (d) => <span className="font-mono text-[13px]">{d.plate ?? "—"}</span> },
            { header: "Status", cell: (d) => <StatusBadge status={d.status} cancelled={!!d.cancelled} /> },
            { header: "Total", cell: (d) => formatAED(d.grossFils), align: "right" },
            ...(type === "invoice" ? [{ header: "Balance", cell: (d: DocumentSummary) => <span className={d.balanceFils > 0 && d.status !== "draft" ? "font-medium text-red-700" : "text-zinc-400"}>{formatAED(d.balanceFils)}</span>, align: "right" as const }] : []),
          ]}
        />
        <ShowMore more={data?.more} loading={loading} shown={data?.documents.length ?? 0} onMore={showMore} />
      </Card>
    </div>
  );
}
