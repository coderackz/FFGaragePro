import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmModal } from "../../components/ConfirmModal";
import { DetailPane, Facts, ItemList, Totals, type BulkAction, type MenuItem, type TotalRow } from "../../components/ItemList";
import { ListSummary } from "../../components/ListTools";
import { ShowMore, usePageLimit } from "../../components/ShowMore";
import type { ListTotal } from "../../lib/listSheet";
import { Badge, Button, Empty, Field, Input, Modal, PageHeader } from "../../components/ui";
import type { Account } from "../../books/types";
import { del, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED, formatAmount, formatDate } from "../../lib/format";
import { useApi, useDebounced } from "../../lib/useApi";
import { BILL_STATUS_LABELS, type Bill, type BillDisplayStatus, type BulkResult } from "../../payables/types";
import { PaySupplierDialog } from "./SupplierPage";

export const day = (ymd: string | null) => (ymd ? formatDate(`${ymd}T00:00:00.000Z`) : "—");
/** Accounts a bill can be for: expenses, costs and assets that aren't kept by the app. */
export const billAccounts = (accounts: Account[]) =>
  accounts.filter((a) => a.active && !a.systemKey && !a.moneyKind && ["expense", "cost_of_sales", "asset"].includes(a.type));
/** The accounts a line can choose, plus any a saved line already uses (an older bill's), so it never shows as "Choose…". */
export const lineAccounts = (accounts: Account[], lines: { accountId: string }[]) => {
  const usable = billAccounts(accounts);
  return [...usable, ...accounts.filter((a) => !usable.includes(a) && lines.some((l) => l.accountId === a.id))];
};

const TABS: { key: "all" | BillDisplayStatus; label: string }[] = [
  { key: "all", label: "All" }, { key: "draft", label: "Draft" }, { key: "open", label: "Open" }, { key: "overdue", label: "Overdue" },
  { key: "partially_paid", label: "Partly paid" }, { key: "paid", label: "Paid" }, { key: "void", label: "Void" },
];
const TONES: Record<BillDisplayStatus, "zinc" | "brand" | "red" | "amber"> = { draft: "zinc", open: "brand", overdue: "red", partially_paid: "amber", paid: "zinc", void: "red" };
export const BillStatus = ({ status }: { status: BillDisplayStatus }) => <Badge tone={TONES[status]}>{BILL_STATUS_LABELS[status]}</Badge>;

/** Tells what a bulk action did: how many, and each one that couldn't be done with why. */
export function reportBulk(r: BulkResult, verb: string) {
  if (r.done.length) toast.success(`${r.done.length} ${verb}`);
  for (const f of r.failed) toast.error(`${f.number}: ${f.reason}`);
}

/** Supplier bills for anything that isn't parts on a purchase order (rent, utilities, outside work, tools), the way Zoho lists them. */
export function BillsPage() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const manage = can("payables.manage");
  const canDelete = manage && can("books.delete");
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState("all");
  const [search, setSearch] = useState("");
  const [range, setRange] = useState({ from: "", to: "" });
  const q = useDebounced(search);
  const url = `/api/bills?status=${tab}&q=${encodeURIComponent(q)}&from=${range.from}&to=${range.to}`;
  const [limit, showMore] = usePageLimit(url);
  const { data, loading, reload } = useApi<{ bills: Bill[]; more?: boolean; total?: ListTotal }>(`${url}&limit=${limit}`);
  const selectedId = params.get("id");
  const select = (id: string | null) => setParams(id ? { id } : {}, { replace: true });
  const [voiding, setVoiding] = useState<Bill | null>(null);
  const [deleting, setDeleting] = useState<Bill | null>(null);
  const [paying, setPaying] = useState<Bill | null>(null);

  const bulk = async (action: "delete" | "void", ids: string[]) => {
    try {
      reportBulk(await post<BulkResult>("/api/bills/bulk", { action, ids, reason: action === "void" ? "Voided with others" : undefined }), action === "delete" ? "deleted" : "voided");
    } catch (err) {
      toast.error((err as Error).message);
    }
    void reload();
  };
  const bulkActions: BulkAction[] = canDelete ? [{ label: "Void", run: (ids) => bulk("void", ids) }, { label: "Delete", danger: true, run: (ids) => bulk("delete", ids) }] : [];

  const clone = async (b: Bill) => {
    try {
      const { bill } = await post<{ bill: Bill }>(`/api/bills/${b.id}/clone`);
      toast.success("Copied as a draft");
      navigate(`/bills/${bill.id}/edit`);
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const detail = (b: Bill) => {
    const menu: MenuItem[] = [];
    if (manage) menu.push({ label: "Clone", onClick: () => void clone(b) });
    if (canDelete && b.status === "posted") menu.push({ label: "Void", danger: true, onClick: () => setVoiding(b) });
    if (canDelete) menu.push({ label: "Delete", danger: true, onClick: () => setDeleting(b) });
    const payable = ["open", "overdue", "partially_paid"].includes(b.displayStatus);
    return (
      <DetailPane
        title={b.supplierInvoiceNo} badge={<BillStatus status={b.displayStatus} />}
        owner={{ type: "supplier_bill", id: b.id }} canAttach={manage && b.status !== "cancelled"} onClose={() => select(null)} menu={menu}
        actions={<>
          {manage && b.status !== "cancelled" && <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => navigate(`/bills/${b.id}/edit`)}>Edit</Button>}
          {manage && payable && <Button size="sm" variant="primary" onClick={() => setPaying(b)}>Record payment</Button>}
        </>}>
        <BillDetails bill={b} />
      </DetailPane>
    );
  };

  return (
    <>
      <PageHeader title="Bills" subtitle="Suppliers' bills for rent, utilities, outside work and other costs (parts bills come from Purchases)"
        actions={manage && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate("/bills/new")}>New bill</Button>} />
      <ItemList<Bill>
        tabs={TABS} tab={tab} onTab={setTab} search={search} onSearch={setSearch} searchPlaceholder="Bill number, supplier or notes"
        range={range} onRange={setRange} rows={data?.bills ?? null} rowKey={(b) => b.id} selectedId={selectedId} onSelect={select}
        bulkActions={bulkActions} detail={detail}
        empty={<Empty title={tab === "all" && !q ? "No bills yet" : "No bills here"} />}
        summary={<ListSummary<{ bills: Bill[] }> total={data?.total} noun="bill" file="Bills" url={url} range={range} amountKey="gross"
          balanceLabel="Still owed" balanceKey="balance" note={tab === "all" || tab === "void" ? "Void bills aren't counted" : undefined}
          columns={[{ header: "Bill #", key: "no", width: 18 }, { header: "Supplier", key: "supplier" }, { header: "Date", key: "date", width: 14 }, { header: "Due", key: "due", width: 14 }, { header: "Status", key: "status", width: 14 },
            { header: "Net", key: "net", money: true }, { header: "VAT", key: "vat", money: true }, { header: "Total", key: "gross", money: true }, { header: "Balance", key: "balance", money: true }]}
          rowsOf={(r) => r.bills.map((b) => ({ no: b.supplierInvoiceNo, supplier: b.supplierName, date: day(b.billDate), due: day(b.effectiveDueDate), status: BILL_STATUS_LABELS[b.displayStatus], net: b.netFils, vat: b.vatFils, gross: b.grossFils, balance: b.owedFils }))} />}
        more={<ShowMore more={data?.more} loading={loading} shown={data?.bills.length ?? 0} onMore={showMore} />}
        columns={[
          { header: "Bill #", cell: (b) => <span className="tabular">{b.supplierInvoiceNo}</span>, compact: true },
          { header: "Supplier", cell: (b) => b.supplierName, compact: true, grow: true },
          { header: "Amount (AED)", cell: (b) => formatAmount(b.grossFils), align: "right", compact: true },
          { header: "Date", cell: (b) => day(b.billDate) },
          { header: "Due", cell: (b) => day(b.effectiveDueDate) },
          { header: "Balance (AED)", cell: (b) => formatAmount(b.owedFils), align: "right" },
          { header: "Status", cell: (b) => <BillStatus status={b.displayStatus} />, compact: true },
        ]} />
      <VoidBill bill={voiding} onClose={() => setVoiding(null)} onDone={() => void reload()} />
      <ConfirmModal open={!!deleting} title={`Delete bill ${deleting?.supplierInvoiceNo ?? ""}`} confirmLabel="Delete bill" danger
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          const b = deleting!;
          setDeleting(null);
          del(`/api/bills/${b.id}`).then(() => { toast.success("Bill deleted"); select(null); void reload(); }, (err: Error) => toast.error(err.message));
        }}>
        {deleting?.status === "draft" ? <p>The draft is removed.</p> : <p>The bill leaves the lists and its entry in the books is reversed. Its history is kept.</p>}
      </ConfirmModal>
      {paying && (
        <PaySupplierDialog open supplier={{ id: paying.supplierId, name: paying.supplierName }} owedFils={paying.owedFils}
          bill={{ id: paying.id, number: paying.supplierInvoiceNo }} onClose={() => setPaying(null)} onDone={() => void reload()} />
      )}
    </>
  );
}

function BillDetails({ bill: b }: { bill: Bill }) {
  return (
    <div className="space-y-4 text-sm">
      <Facts>
        <dt>Supplier</dt><dd><Link className="text-brand-800 hover:underline" to={`/suppliers/${b.supplierId}`}>{b.supplierName}</Link></dd>
        <dt>Bill date</dt><dd>{day(b.billDate)}</dd>
        <dt>Due</dt><dd>{day(b.effectiveDueDate)}</dd>
        {b.status === "cancelled" && <><dt>Voided</dt><dd>{day(b.cancelledAt)} · {b.cancelReason}</dd></>}
      </Facts>
      <LinesTable lines={b.lines} />
      <Totals rows={[
        { label: "Net", fils: b.netFils, muted: true },
        { label: "VAT", fils: b.vatFils, muted: true },
        { label: "Total", fils: b.grossFils },
        ...(b.paidFils > 0 ? [{ label: "Paid", fils: b.paidFils, muted: true }] : []),
        ...(b.status === "posted" ? [{ label: "Balance due", fils: b.owedFils, testId: "bill-balance" }] : []),
      ] satisfies TotalRow[]} />
      {b.notes && <p className="whitespace-pre-wrap text-zinc-700">{b.notes}</p>}
    </div>
  );
}

function VoidBill({ bill, onClose, onDone }: { bill: Bill | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!bill) return;
    setBusy(true);
    try {
      await post(`/api/bills/${bill.id}/void`, { reason });
      toast.success("Bill voided");
      setReason("");
      onClose();
      onDone();
    } catch (err) { toast.error((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal open={!!bill} title={`Void bill ${bill?.supplierInvoiceNo ?? ""}`} onClose={onClose}
      footer={<><Button variant="ghost" onClick={onClose}>Keep it</Button><Button variant="danger" busy={busy} disabled={!reason.trim()} onClick={() => void submit()}>Void bill</Button></>}>
      <p className="mb-3 text-sm text-zinc-700">{bill?.supplierName} · {bill ? formatAED(bill.grossFils) : ""}. It stays in the list as Void and its entry in the books is reversed on the bill's date.</p>
      <Field label="Why"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Entered twice" /></Field>
    </Modal>
  );
}

/** A bill's or an expense's lines: amounts in AED, named once in the headers. */
export function LinesTable({ lines }: { lines: { code: string; name: string; description: string; netFils: number; vatFils: number }[] }) {
  return (
    <table className="w-full">
      <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-500"><th className="py-1 pr-3 font-medium">Account</th><th className="py-1 pr-3 font-medium">Description</th><th className="whitespace-nowrap py-1 pl-3 text-right font-medium">Net (AED)</th><th className="whitespace-nowrap py-1 pl-3 text-right font-medium">VAT (AED)</th></tr></thead>
      <tbody className="divide-y divide-zinc-100">
        {lines.map((l, i) => (
          <tr key={i}><td className="py-2 pr-3">{l.code} {l.name}</td><td className="py-2 pr-3">{l.description}</td><td className="py-2 pl-3 text-right tabular">{formatAmount(l.netFils)}</td><td className="py-2 pl-3 text-right tabular">{formatAmount(l.vatFils)}</td></tr>
        ))}
      </tbody>
    </table>
  );
}
