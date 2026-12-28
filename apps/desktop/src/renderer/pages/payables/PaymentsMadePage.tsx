import clsx from "clsx";
import { Pencil } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmModal } from "../../components/ConfirmModal";
import { DetailPane, Facts, ItemList, type MenuItem } from "../../components/ItemList";
import { ListSummary } from "../../components/ListTools";
import { ShowMore, usePageLimit } from "../../components/ShowMore";
import type { ListTotal } from "../../lib/listSheet";
import { Button, Empty, Field, Input, Modal, MoneyInput, PageHeader, Select, Spinner } from "../../components/ui";
import { del, put } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED, formatAmount } from "../../lib/format";
import { useApi, useDebounced } from "../../lib/useApi";
import { METHOD_LABELS, type MoneyAccount, type OpenItem, type SupplierPayment } from "../../payables/types";
import { day } from "./BillsPage";

/** Payments made to suppliers, everyone's: change one, what it paid, or delete it (Zoho's "Payments made"). */
export function PaymentsMadePage() {
  const { can } = useAuth();
  const manage = can("payables.manage");
  const canDelete = manage && can("books.delete");
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [range, setRange] = useState({ from: "", to: "" });
  const q = useDebounced(search);
  const url = `/api/supplier-payments?q=${encodeURIComponent(q)}&from=${range.from}&to=${range.to}`;
  const [limit, showMore] = usePageLimit(url);
  const { data, loading, reload } = useApi<{ payments: SupplierPayment[]; more?: boolean; total?: ListTotal }>(`${url}&limit=${limit}`);
  const selectedId = params.get("id");
  const select = (id: string | null) => setParams(id ? { id } : {}, { replace: true });
  const [editing, setEditing] = useState<SupplierPayment | null>(null);
  const [deleting, setDeleting] = useState<SupplierPayment | null>(null);

  const detail = (p: SupplierPayment) => {
    const menu: MenuItem[] = canDelete ? [{ label: "Delete", danger: true, onClick: () => setDeleting(p) }] : [];
    return (
      <DetailPane title={p.number} owner={{ type: "supplier_payment", id: p.id }} canAttach={manage} onClose={() => select(null)} menu={menu}
        actions={manage && <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setEditing(p)}>Edit</Button>}>
        <div className="space-y-4 text-sm">
          <Facts>
            <dt>Supplier</dt><dd><Link className="text-brand-800 hover:underline" to={`/suppliers/${p.supplierId}`}>{p.supplierName}</Link></dd>
            <dt>Date</dt><dd>{day(p.paidAt)}</dd>
            <dt>How</dt><dd>{METHOD_LABELS[p.method] ?? p.method}{p.chequeNo ? ` ${p.chequeNo}` : ""}{p.chequeDate ? `, dated ${day(p.chequeDate)}` : ""}</dd>
            {p.clearedAt && <><dt>Cleared</dt><dd>{day(p.clearedAt)}</dd></>}
            {p.reference && <><dt>Reference</dt><dd>{p.reference}</dd></>}
            <dt>Amount</dt><dd className="font-semibold tabular">{formatAED(p.amountFils)}</dd>
          </Facts>
          <Allocations payment={p} canEdit={manage} onSaved={() => void reload()} />
        </div>
      </DetailPane>
    );
  };

  return (
    <>
      <PageHeader title="Payments made" subtitle="What was paid to suppliers, and which bills each payment settled" />
      <ItemList<SupplierPayment>
        tabs={[{ key: "all", label: "All" }]} tab="all" onTab={() => undefined} search={search} onSearch={setSearch} searchPlaceholder="Number, supplier, reference or cheque"
        range={range} onRange={setRange} rows={data?.payments ?? null} rowKey={(p) => p.id} selectedId={selectedId} onSelect={select} detail={detail}
        empty={<Empty title={q ? "No payments found" : "No payments yet"} />}
        summary={<ListSummary<{ payments: SupplierPayment[] }> total={data?.total} noun="payment" file="Payments made" url={url} range={range} amountKey="gross"
          columns={[{ header: "Number", key: "number", width: 14 }, { header: "Date", key: "date", width: 14 }, { header: "Supplier", key: "supplier" }, { header: "How", key: "how", width: 16 }, { header: "Cheque number", key: "cheque", width: 16 }, { header: "Reference", key: "reference", width: 18 },
            { header: "Bills paid", key: "bills" }, { header: "Amount", key: "gross", money: true }, { header: "Unused", key: "unused", money: true }]}
          rowsOf={(r) => r.payments.map((p) => ({ number: p.number, date: day(p.paidAt), supplier: p.supplierName, how: METHOD_LABELS[p.method] ?? p.method, cheque: p.chequeNo, reference: p.reference, bills: p.allocations.map((a) => a.number).join(", "), gross: p.amountFils, unused: p.unallocatedFils }))} />}
        more={<ShowMore more={data?.more} loading={loading} shown={data?.payments.length ?? 0} onMore={showMore} />}
        columns={[
          { header: "Number", cell: (p) => <span className="tabular">{p.number}</span>, compact: true },
          { header: "Date", cell: (p) => day(p.paidAt) },
          { header: "Supplier", cell: (p) => p.supplierName, compact: true, grow: true },
          { header: "How", cell: (p) => METHOD_LABELS[p.method] ?? p.method },
          { header: "Reference", cell: (p) => p.reference ?? (p.chequeNo ? `Cheque ${p.chequeNo}` : "") },
          { header: "Amount (AED)", cell: (p) => formatAmount(p.amountFils), align: "right", compact: true },
          { header: "Unused (AED)", cell: (p) => (p.unallocatedFils ? formatAmount(p.unallocatedFils) : ""), align: "right" },
        ]} />
      {editing && <EditPayment payment={editing} onClose={() => setEditing(null)} onDone={() => void reload()} />}
      <ConfirmModal open={!!deleting} title={`Delete ${deleting?.number ?? ""}`} confirmLabel="Delete payment" danger onClose={() => setDeleting(null)}
        onConfirm={() => {
          const p = deleting!;
          setDeleting(null);
          del(`/api/supplier-payments/${p.id}`).then(() => { toast.success("Payment deleted"); select(null); void reload(); }, (err: Error) => toast.error(err.message));
        }}>
        <p>The bills it paid are owed again, and its entry in the books is reversed.</p>
      </ConfirmModal>
    </>
  );
}

/** What a payment is put against: change the amounts, remove one, or put the unused part against another bill. */
function Allocations({ payment: p, canEdit, onSaved }: { payment: SupplierPayment; canEdit: boolean; onSaved: () => void }) {
  const open = useApi<{ items: OpenItem[] }>(canEdit ? `/api/suppliers/${p.supplierId}/open-items` : null);
  const key = (t: string, id: string) => `${t}:${id}`;
  const [amounts, setAmounts] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const reset = () => setAmounts(Object.fromEntries(p.allocations.map((a) => [key(a.target, a.id), a.amountFils])));
  useEffect(reset, [p]); // eslint-disable-line react-hooks/exhaustive-deps
  // This payment's own items, then other items still owed.
  const openOwed = (t: string, id: string) => (open.data ? open.data.items.find((i) => key(i.target, i.id) === key(t, id))?.owedFils ?? 0 : null);
  const rows = [
    ...p.allocations.map((a) => ({ target: a.target, id: a.id, number: a.number, owedFils: openOwed(a.target, a.id) })),
    ...(open.data?.items ?? []).filter((i) => !p.allocations.some((a) => key(a.target, a.id) === key(i.target, i.id)))
      .map((i) => ({ target: i.target, id: i.id, number: i.number, owedFils: i.owedFils })),
  ];
  const total = Object.values(amounts).reduce((s, n) => s + n, 0);
  const changed = JSON.stringify(Object.entries(amounts).filter(([, n]) => n > 0).sort()) !==
    JSON.stringify(p.allocations.map((a) => [key(a.target, a.id), a.amountFils]).sort());
  const save = async () => {
    setBusy(true);
    try {
      await put(`/api/supplier-payments/${p.id}/allocations`, {
        allocations: Object.entries(amounts).filter(([, n]) => n > 0).map(([k, n]) => {
          const [target, id] = k.split(":") as [string, string];
          return { target, id, amountFils: n };
        }),
      });
      toast.success("Saved");
      onSaved();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (canEdit && !open.data) return <Spinner />;
  return (
    <div>
      <div className="mb-1 text-sm font-medium text-zinc-900">Bills paid</div>
      {rows.length === 0 ? <p className="text-zinc-600">Nothing owed to put it against: it's kept as an advance.</p> : (
        <table className="w-full">
          <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-500"><th className="py-1 font-medium">Bill</th><th className="py-1 pr-3 text-right font-medium">Still owed (AED)</th><th className="w-36 py-1 text-right font-medium">Paid by this (AED)</th><th className="w-20" /></tr></thead>
          <tbody className="divide-y divide-zinc-100">
            {rows.map((r) => {
              const k = key(r.target, r.id);
              return (
                <tr key={k}>
                  <td className="py-1.5 tabular">{r.number}</td>
                  <td className="py-1.5 pr-3 text-right tabular text-zinc-600">{r.owedFils === null ? "" : formatAmount(r.owedFils)}</td>
                  <td className="py-1.5 text-right">
                    {canEdit ? <MoneyInput fils={amounts[k] ?? 0} onChange={(n) => setAmounts((a) => ({ ...a, [k]: n }))} aria-label={`Paid to ${r.number}`} className="text-right" />
                      : <span className="tabular">{formatAmount(amounts[k] ?? 0)}</span>}
                  </td>
                  <td className="py-1.5 text-right">
                    {canEdit && (amounts[k] ?? 0) > 0 && <Button size="sm" variant="ghost" onClick={() => setAmounts((a) => ({ ...a, [k]: 0 }))}>Remove</Button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="mt-2 flex items-center justify-between">
        <span className={clsx("tabular", total > p.amountFils ? "text-red-700" : "text-zinc-600")}>{total !== p.amountFils || changed ? `Unused ${formatAED(p.amountFils - total)}` : ""}</span>
        {canEdit && changed && (
          <span className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={reset}>Undo</Button>
            <Button size="sm" variant="primary" busy={busy} disabled={total > p.amountFils} onClick={() => void save()}>Save what it paid</Button>
          </span>
        )}
      </div>
    </div>
  );
}

function EditPayment({ payment: p, onClose, onDone }: { payment: SupplierPayment; onClose: () => void; onDone: () => void }) {
  const accounts = useApi<{ accounts: MoneyAccount[] }>("/api/money-accounts");
  const [v, setV] = useState({ amount: p.amountFils, method: p.method, from: p.paidFromAccountId, reference: p.reference ?? "", chequeNo: p.chequeNo ?? "", chequeDate: p.chequeDate ?? "", paidAt: p.paidAt });
  const [busy, setBusy] = useState(false);
  const usable = (accounts.data?.accounts ?? []).filter((a) => (v.method === "cash" ? a.moneyKind === "cash" : v.method === "card" ? a.moneyKind !== "cheques_in_hand" : a.moneyKind === "bank"));
  const save = async () => {
    setBusy(true);
    try {
      await put(`/api/supplier-payments/${p.id}`, {
        amountFils: v.amount, method: v.method, paidFromAccountId: v.from, reference: v.reference || null, paidAt: v.paidAt,
        chequeNo: v.method === "cheque" ? v.chequeNo || null : null, chequeDate: v.method === "cheque" && v.chequeDate ? v.chequeDate : null,
      });
      toast.success("Payment saved");
      onDone();
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Edit ${p.number}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={v.amount <= 0 || !v.from} onClick={() => void save()}>Save</Button></>}>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Amount (AED)" hint={p.amountFils - p.unallocatedFils > 0 ? `${formatAED(p.amountFils - p.unallocatedFils)} is paid to bills` : undefined}>
          <MoneyInput fils={v.amount} onChange={(amount) => setV({ ...v, amount })} aria-label="Amount" />
        </Field>
        <Field label="Date"><Input type="date" value={v.paidAt} onChange={(e) => setV({ ...v, paidAt: e.target.value })} aria-label="Date" /></Field>
        <Field label="How">
          <Select value={v.method} onChange={(e) => setV({ ...v, method: e.target.value })} aria-label="How">
            {Object.entries(METHOD_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Paid from">
          <Select value={v.from} onChange={(e) => setV({ ...v, from: e.target.value })} aria-label="Paid from">
            <option value="">Choose…</option>
            {usable.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </Select>
        </Field>
        {v.method === "cheque" && (
          <>
            <Field label="Cheque number"><Input value={v.chequeNo} onChange={(e) => setV({ ...v, chequeNo: e.target.value })} aria-label="Cheque number" /></Field>
            <Field label="Cheque date"><Input type="date" value={v.chequeDate} onChange={(e) => setV({ ...v, chequeDate: e.target.value })} aria-label="Cheque date" /></Field>
          </>
        )}
        <Field label="Reference" className="col-span-2"><Input value={v.reference} onChange={(e) => setV({ ...v, reference: e.target.value })} aria-label="Reference" /></Field>
      </div>
    </Modal>
  );
}
