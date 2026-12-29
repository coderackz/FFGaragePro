import { Plus, ShoppingCart } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { PO_STATUSES, STATUS_LABELS } from "@ffgp/shared";
import { PartsRequests } from "../components/PartsRequests";
import { UsedPartsToBuy } from "../components/UsedPartsToBuy";
import { Badge, Button, Card, Empty, PageHeader, SearchInput, Select, Spinner, StatusBadge, Table } from "../components/ui";
import { ANY_DATE, DateRange, ListSummary } from "../components/ListTools";
import { SupplierPicker } from "../components/SupplierPicker";
import type { ListTotal } from "../lib/listSheet";
import { ShowMore, usePageLimit } from "../components/ShowMore";
import { useAuth } from "../lib/auth";
import { formatAED, formatDate } from "../lib/format";
import type { PurchaseOrderSummary, Supplier } from "../lib/types";
import { useApi, useDebounced } from "../lib/useApi";

const shownDate = (p: PurchaseOrderSummary) => formatDate(p.orderDate ? `${p.orderDate}T00:00:00Z` : p.createdAt);

export function PurchaseOrdersPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [status, setStatus] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [q, setQ] = useState("");
  const query = useDebounced(q);
  const [range, setRange] = useState(ANY_DATE);
  const [showCancelled, setShowCancelled] = useState(false);
  // Cancelled ones are out of the way unless asked for: ticked, searched for or chosen as the status.
  const withCancelled = showCancelled || !!query.trim();
  const url = `/api/purchase-orders?${new URLSearchParams({
    ...(status ? { status } : {}), ...(supplierId ? { supplierId } : {}), q: query, ...range, cancelled: withCancelled ? "show" : "hide",
  })}`;
  const [limit, showMore] = usePageLimit(url);
  const { data, loading, reload } = useApi<{ purchaseOrders: PurchaseOrderSummary[]; more: boolean; total?: ListTotal }>(`${url}&limit=${limit}`);
  const suppliers = useApi<{ suppliers: Supplier[] }>("/api/suppliers");
  const showCost = can("costs.view");

  return (
    <>
      <PageHeader title="Purchase orders" subtitle="Parts ordered from suppliers"
        actions={can("purchases.manage") && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate("/purchase-orders/new")}>New purchase order</Button>} />
      <PartsRequests />
      <UsedPartsToBuy onBought={() => void reload()} />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search number or supplier" />
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="!w-44" aria-label="Status filter">
          <option value="">All statuses</option>
          {PO_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
        </Select>
        <SupplierPicker suppliers={suppliers.data?.suppliers ?? []} value={supplierId} onChange={setSupplierId} label="Supplier filter" none="All suppliers" canClear className="w-60" />
        <DateRange range={range} onRange={setRange} />
        <label className="flex items-center gap-2 text-[13px] text-zinc-600"><input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} className="size-4 accent-zinc-900" /> Show cancelled</label>
        {loading && <Spinner className="size-4 text-zinc-400" />}
      </div>
      <Card padded={false}>
        <ListSummary<{ purchaseOrders: PurchaseOrderSummary[] }>
          total={data?.total} noun="purchase order" file="Purchase orders" url={url} range={range} amountKey="net" note={withCancelled || status === "cancelled" ? "Cancelled ones aren't counted" : undefined}
          columns={[
            { header: "Number", key: "number", width: 16 }, { header: "Supplier", key: "supplier" }, { header: "Date", key: "date", width: 14 }, { header: "Expected", key: "expected", width: 14 },
            { header: "Lines", key: "lines", width: 8 }, { header: "Status", key: "status", width: 16 }, ...(showCost ? [{ header: "Amount", key: "net", money: true }] : []),
          ]}
          rowsOf={(r) => r.purchaseOrders.map((p) => ({
            number: p.number, supplier: p.supplierName ?? "Not chosen yet", date: shownDate(p), expected: p.expectedDate ? formatDate(`${p.expectedDate}T00:00:00Z`) : null,
            lines: p.lineCount, status: STATUS_LABELS[p.status] ?? p.status, net: p.netFils,
          }))} />
        <Table
          rows={data?.purchaseOrders ?? []}
          rowKey={(p) => p.id}
          onRowClick={(p) => navigate(`/purchase-orders/${p.id}`)}
          empty={!loading && <Empty icon={<ShoppingCart className="size-10" />} title="No purchase orders">Parts requested on job cards come here; or start a purchase order.</Empty>}
          columns={[
            { header: "Number", cell: (p) => <span className="flex items-center gap-2"><span className="font-mono font-medium">{p.number}</span>{p.usedPart && <Badge>Used part</Badge>}</span> },
            { header: "Supplier", cell: (p) => p.supplierName ?? <span className="text-amber-700">Not chosen yet</span> },
            { header: "Date", cell: shownDate },
            { header: "Lines", cell: (p) => p.lineCount, align: "right" },
            { header: "Status", cell: (p) => <span className="flex items-center gap-2"><StatusBadge status={p.status} />{p.changedSinceSent && <span className="text-xs text-amber-700">Changed</span>}</span> },
            ...(showCost ? [{ header: "Amount", align: "right" as const, cell: (p: PurchaseOrderSummary) => formatAED(p.netFils ?? 0) }] : []),
          ]}
        />
        <ShowMore more={data?.more} loading={loading} shown={data?.purchaseOrders.length ?? 0} onMore={showMore} />
      </Card>
    </>
  );
}
