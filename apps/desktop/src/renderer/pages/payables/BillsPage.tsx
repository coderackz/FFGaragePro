import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmModal } from "../../components/ConfirmModal";
import { DetailPane, ItemList, type BulkAction, type MenuItem } from "../../components/ItemList";
import { Badge, Button, Empty, Field, Input, Modal, PageHeader } from "../../components/ui";
import type { Account } from "../../books/types";
import { del, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED, formatDate } from "../../lib/format";
import { useApi, useDebounced } from "../../lib/useApi";
import { BILL_STATUS_LABELS, type Bill, type BillDisplayStatus, type BulkResult } from "../../payables/types";
import { PaySupplierDialog } from "./SupplierPage";

export const day = (ymd: string | null) => (ymd ? formatDate(`${ymd}T00:00:00.000Z`) : "—");
/** Accounts a bill can be for: expenses, costs and assets that aren't kept by the app. */
export const billAccounts = (accounts: Account[]) =>
  accounts.filter((a) => a.active && !a.systemKey && !a.moneyKind && ["expense", "cost_of_sales", "asset"].includes(a.type));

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
  const { data, reload } = useApi<{ bills: Bill[] }>(
    `/api/bills?status=${tab}&q=${encodeURIComponent(q)}&from=${range.from}&to=${range.to}`);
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
        title={<span className="font-mono">{b.supplierInvoiceNo}</span>} badge={<BillStatus status={b.displayStatus} />}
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
        columns={[
          { header: "Bill #", cell: (b) => <span className="font-mono text-[13px]">{b.supplierInvoiceNo}</span>, compact: true },
          { header: "Supplier", cell: (b) => b.supplierName, compact: true },
          { header: "Amount", cell: (b) => formatAED(b.grossFils), align: "right", compact: true },
          { header: "Date", cell: (b) => day(b.billDate) },
          { header: "Due", cell: (b) => day(b.effectiveDueDate) },
          { header: "Balance due", cell: (b) => formatAED(b.owedFils), align: "right" },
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
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1">
        <dt className="text-zinc-500">Supplier</dt><dd><Link className="text-brand-700 hover:underline" to={`/suppliers/${b.supplierId}`}>{b.supplierName}</Link></dd>
        <dt className="text-zinc-500">Bill date</dt><dd>{day(b.billDate)}</dd>
        <dt className="text-zinc-500">Due</dt><dd>{day(b.effectiveDueDate)}</dd>
        {b.status === "cancelled" && <><dt className="text-zinc-500">Voided</dt><dd>{day(b.cancelledAt)} · {b.cancelReason}</dd></>}
      </dl>
      <table className="w-full">
        <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-500"><th className="py-1">Account</th><th className="py-1">Description</th><th className="py-1 text-right">Net</th><th className="py-1 text-right">VAT</th></tr></thead>
        <tbody className="divide-y divide-zinc-100">
          {b.lines.map((l) => (
            <tr key={l.id}><td className="py-1.5">{l.code} {l.name}</td><td className="py-1.5">{l.description}</td><td className="py-1.5 text-right tabular">{formatAED(l.netFils)}</td><td className="py-1.5 text-right tabular">{formatAED(l.vatFils)}</td></tr>
          ))}
        </tbody>
      </table>
      <div className="ml-auto w-64 space-y-0.5 text-right">
        <div className="text-zinc-600">Net {formatAED(b.netFils)} · VAT {formatAED(b.vatFils)}</div>
        <div className="font-semibold">Total {formatAED(b.grossFils)}</div>
        {b.paidFils > 0 && <div className="text-zinc-600">Paid {formatAED(b.paidFils)}</div>}
        {b.status === "posted" && <div className="font-semibold" data-testid="bill-balance">Balance due {formatAED(b.owedFils)}</div>}
      </div>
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
