import { dubaiDate } from "@ffgp/shared";
import { ArrowLeft, Banknote, Pencil, Plus, Sheet } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { exportXlsx } from "../../books/export";
import { SupplierFormModal } from "../../components/inventoryForms";
import { Button, Card, Empty, Field, Input, Modal, MoneyInput, PageHeader, Select, Spinner, Table } from "../../components/ui";
import { get, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED, formatAmount, formatDate } from "../../lib/format";
import type { Supplier } from "../../lib/types";
import { useApi } from "../../lib/useApi";
import { itemKey, oldestFirst, splitOf, type Split } from "../../payables/split";
import { METHOD_LABELS, type MoneyAccount, type OpenItem, type SupplierPayment } from "../../payables/types";

const day = (ymd: string) => formatDate(`${ymd}T00:00:00.000Z`);
const today = () => dubaiDate(new Date().toISOString());

/** One supplier's money: what we owe and what's due, bills and parts received, payments, statement, and Pay. */
export function SupplierPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const supplier = useApi<{ supplier: Supplier }>(`/api/suppliers/${id}`);
  const items = useApi<{ items: OpenItem[] }>(`/api/suppliers/${id}/open-items`);
  const payments = useApi<{ payments: SupplierPayment[] }>(`/api/supplier-payments?supplierId=${id}`);
  const [paying, setPaying] = useState(false);
  const [editing, setEditing] = useState(false);
  const reload = () => { void supplier.reload(); void items.reload(); void payments.reload(); };
  if (!supplier.data) return <Spinner />;
  const s = supplier.data.supplier;
  const balance = s.balanceFils ?? 0;

  const statement = async () => {
    try {
      const from = `${today().slice(0, 4)}-01-01`;
      const res = await fetchStatement(s.id, from, today());
      await exportXlsx(`Statement ${s.name} ${from} to ${today()}`, {
        title: `Statement: ${s.name}`, subtitle: `${day(from)} to ${day(today())}`,
        columns: [{ header: "Date", key: "date", width: 12 }, { header: "Details", key: "description", width: 40 }, { header: "Number", key: "number", width: 16 },
          { header: "Paid", key: "debitFils", money: true }, { header: "Billed", key: "creditFils", money: true }, { header: "Owed", key: "balanceFils", money: true }],
        rows: [{ description: "Opening balance", balanceFils: res.openingFils }, ...res.rows.map((r) => ({ ...r, debitFils: r.debitFils || null, creditFils: r.creditFils || null })),
          { description: "Closing balance", balanceFils: res.closingFils }],
      });
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  return (
    <>
      <PageHeader
        back={<Link to="/suppliers" className="mb-1 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-800"><ArrowLeft className="size-3.5" /> Suppliers</Link>}
        title={s.name}
        subtitle={`Pays in ${s.termsDays ?? 30} days${s.trn ? ` · TRN ${s.trn}` : ""}`}
        actions={<>
          {/* The supplier's details are Purchases'; bills and payments are Bills, expenses & bank. */}
          {can("purchases.manage") && <Button icon={<Pencil className="size-4" />} onClick={() => setEditing(true)}>Edit</Button>}
          <Button icon={<Sheet className="size-4" />} onClick={() => void statement()}>Statement</Button>
          {can("payables.manage") && <Button icon={<Plus className="size-4" />} onClick={() => navigate(`/bills/new?supplierId=${s.id}`)}>New bill</Button>}
          {can("payables.manage") && <Button variant="primary" icon={<Banknote className="size-4" />} onClick={() => setPaying(true)}>Pay supplier</Button>}
        </>}
      />
      <div className="mb-5 grid grid-cols-3 gap-4 max-md:grid-cols-1">
        <Card><div className="text-sm text-zinc-600">{balance < 0 ? "Advance paid" : "We owe"}</div><div className="text-xl font-semibold tabular" data-testid="supplier-balance">{formatAED(Math.abs(balance))}</div></Card>
        <Card><div className="text-sm text-zinc-600">Overdue</div><div className="text-xl font-semibold tabular">{formatAED(s.overdueFils ?? 0)}</div></Card>
        <Card><div className="text-sm text-zinc-600">Advance to use</div><div className="text-xl font-semibold tabular">{formatAED(s.advanceFils ?? 0)}</div></Card>
      </div>
      <Card title="Still owed" className="mb-5" padded={false}>
        <Table rows={items.data?.items ?? []} rowKey={(i) => `${i.target}:${i.id}`} empty={<div className="px-4 py-3 text-sm text-zinc-600">Nothing owed</div>}
          columns={[
            { header: "Their invoice", cell: (i) => <span className="font-mono text-[13px]">{i.number}</span> },
            { header: "Kind", cell: (i) => (i.target === "bill" ? "Bill" : "Parts received") },
            { header: "Date", cell: (i) => day(i.date) },
            { header: "Due", cell: (i) => <span className={i.dueDate < today() ? "text-red-700" : ""}>{day(i.dueDate)}</span> },
            { header: "Owed", cell: (i) => formatAED(i.owedFils), align: "right" },
          ]} />
      </Card>
      <Card title="Payments" padded={false}>
        <Table rows={payments.data?.payments ?? []} rowKey={(p) => p.id} onRowClick={(p) => navigate(`/payments-made?id=${p.id}`)} empty={<div className="px-4 py-3 text-sm text-zinc-600">No payments yet</div>}
          columns={[
            { header: "Number", cell: (p) => <span className="font-mono text-[13px]">{p.number}</span> },
            { header: "Date", cell: (p) => day(p.paidAt) },
            { header: "How", cell: (p) => `${METHOD_LABELS[p.method] ?? p.method}${p.chequeNo ? ` ${p.chequeNo}${p.clearedAt ? " (cleared)" : ""}` : ""}${p.reference ? ` · ${p.reference}` : ""}` },
            { header: "Advance left", cell: (p) => (p.unallocatedFils ? formatAED(p.unallocatedFils) : ""), align: "right" },
            { header: "Amount", cell: (p) => formatAED(p.amountFils), align: "right" },
          ]} />
      </Card>
      <PaySupplierDialog open={paying} supplier={s} owedFils={Math.max(balance, 0)} onClose={() => setPaying(false)} onDone={reload} />
      <SupplierFormModal open={editing} supplier={s} onClose={() => setEditing(false)} onSaved={reload} />
    </>
  );
}

async function fetchStatement(id: string, from: string, to: string) {
  const { statement } = await get<{ statement: { openingFils: number; closingFils: number; rows: { date: string; description: string; number: string; debitFils: number; creditFils: number; balanceFils: number }[] } }>(
    `/api/suppliers/${id}/statement?from=${from}&to=${to}`);
  return statement;
}

/**
 * Pay a supplier: tick what's being paid (and type less to pay part of it), or have the amount split oldest due first.
 * What isn't put against anything is kept as an advance, said before it's paid.
 */
export function PaySupplierDialog({ open, supplier, owedFils, bill, onClose, onDone }: {
  open: boolean; supplier: Pick<Supplier, "id" | "name">; owedFils: number; onClose: () => void; onDone: () => void;
  /** Paying one bill ("Record payment" on it): the payment goes against it; anything over is kept as an advance. */
  bill?: { id: string; number: string };
}) {
  const accounts = useApi<{ accounts: MoneyAccount[] }>(open ? "/api/money-accounts" : null);
  const owed = useApi<{ items: OpenItem[] }>(open && !bill ? `/api/suppliers/${supplier.id}/open-items` : null);
  const items = owed.data?.items ?? [];
  const [split, setSplit] = useState<Split>({});
  // The payment follows what's ticked; an amount typed over it afterwards is more (an advance) or to be split.
  const put = (next: Split) => { setSplit(next); setAmount(Object.values(next).reduce((s, n) => s + n, 0)); };
  const [amount, setAmount] = useState(0);
  const { allocations, advanceFils, problem } = splitOf(items, split, amount);
  const [method, setMethod] = useState("bank_transfer");
  const [from, setFrom] = useState("");
  const [reference, setReference] = useState("");
  const [chequeNo, setChequeNo] = useState("");
  const [chequeDate, setChequeDate] = useState("");
  const [paidAt, setPaidAt] = useState(today());
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setAmount(bill ? owedFils : 0); setSplit({}); setReference(""); setChequeNo(""); setChequeDate(""); setPaidAt(today()); } }, [open, owedFils, !!bill]); // eslint-disable-line react-hooks/exhaustive-deps
  const usable = (accounts.data?.accounts ?? []).filter((a) => (method === "cash" ? a.moneyKind === "cash" : method === "card" ? a.moneyKind !== "cheques_in_hand" : a.moneyKind === "bank"));
  useEffect(() => { if (usable.length && !usable.some((a) => a.id === from)) setFrom(usable[0]!.id); }, [usable, from]);

  const pay = async () => {
    setBusy(true);
    try {
      const { payment } = await post<{ payment: SupplierPayment }>("/api/supplier-payments", {
        supplierId: supplier.id, amountFils: amount, method, paidFromAccountId: from, reference: reference || null, paidAt,
        chequeNo: method === "cheque" ? chequeNo || null : null, chequeDate: method === "cheque" && chequeDate ? chequeDate : null,
        allocations: bill ? [{ target: "bill", id: bill.id, amountFils: Math.min(amount, owedFils) }] : allocations,
      });
      toast.success(`${payment.number} saved${payment.unallocatedFils ? `: ${formatAED(payment.unallocatedFils)} kept as an advance` : ""}`);
      onDone();
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={bill ? `Pay bill ${bill.number}` : `Pay ${supplier.name}`} width={bill ? undefined : "max-w-2xl"}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={amount <= 0 || !from || (!bill && (!owed.data || !!problem))} onClick={() => void pay()}>Pay {formatAED(amount)}</Button></>}>
      {!bill && (owed.error ? <p className="mb-4 text-sm text-red-700">{owed.error}</p> : !owed.data ? <Spinner /> : items.length > 0 && (
        <div className="mb-4">
          <div className="mb-1 flex items-center justify-between gap-3">
            <span className="text-[13px] font-medium text-zinc-700">What are you paying?</span>
            <Button size="sm" onClick={() => (amount > 0 ? setSplit(oldestFirst(items, amount)) : put(oldestFirst(items, Infinity)))}>Pay oldest first</Button>
          </div>
          <div className="max-h-72 overflow-y-auto rounded-md border border-zinc-200">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-zinc-200 bg-zinc-50 text-left text-xs text-zinc-500">
                <th className="w-8 px-3 py-2" /><th className="py-2 pr-3 font-medium">Their invoice</th><th className="py-2 pr-3 font-medium">Due</th>
                <th className="py-2 pr-3 text-right font-medium">Owed (AED)</th><th className="w-36 py-2 pr-3 text-right font-medium">Pay (AED)</th>
              </tr></thead>
              <tbody className="divide-y divide-zinc-100">
                {items.map((i) => {
                  const key = itemKey(i);
                  const paying = split[key] ?? 0;
                  return (
                    <tr key={key}>
                      <td className="px-3 py-1.5"><input type="checkbox" className="size-4 accent-zinc-900" aria-label={`Pay ${i.number}`} checked={paying > 0} onChange={(e) => put({ ...split, [key]: e.target.checked ? i.owedFils : 0 })} /></td>
                      <td className="py-1.5 pr-3"><span className="font-mono text-[13px]">{i.number}</span>{i.target === "goods_receipt" && i.number !== "Parts received" && <span className="ml-2 text-xs text-zinc-500">Parts</span>}</td>
                      <td className={i.dueDate < today() ? "py-1.5 pr-3 whitespace-nowrap text-red-700" : "py-1.5 pr-3 whitespace-nowrap"}>{day(i.dueDate)}</td>
                      <td className="py-1.5 pr-3 text-right tabular">{formatAmount(i.owedFils)}</td>
                      <td className="py-1.5 pr-3"><MoneyInput fils={paying} onChange={(n) => put({ ...split, [key]: n })} aria-label={`Amount for ${i.number}`} className="!h-8" /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {(problem || (advanceFils > 0 && amount > 0)) && (
            <p className={problem ? "mt-2 text-sm text-red-700" : "mt-2 text-sm text-amber-800"} data-testid="split-note">
              {problem ?? `${formatAED(advanceFils)} isn't put against anything: it's kept as an advance.`}
            </p>
          )}
        </div>
      ))}
      <div className="grid grid-cols-2 gap-4">
        <Field label="Amount (AED)" hint={owedFils ? `Owed: ${formatAED(owedFils)}` : "Nothing owed: this is an advance"}><MoneyInput fils={amount} onChange={setAmount} aria-label="Amount" /></Field>
        <Field label="Date"><Input type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} aria-label="Date" /></Field>
        <Field label="How">
          <Select value={method} onChange={(e) => setMethod(e.target.value)} aria-label="How">
            {Object.entries(METHOD_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Paid from">
          <Select value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Paid from">
            {usable.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </Select>
        </Field>
        {method === "cheque" && (
          <>
            <Field label="Cheque number"><Input value={chequeNo} onChange={(e) => setChequeNo(e.target.value)} aria-label="Cheque number" /></Field>
            <Field label="Cheque date"><Input type="date" value={chequeDate} onChange={(e) => setChequeDate(e.target.value)} aria-label="Cheque date" /></Field>
          </>
        )}
        <Field label="Reference" className="col-span-2"><Input value={reference} onChange={(e) => setReference(e.target.value)} aria-label="Reference" /></Field>
      </div>
      {!usable.length && accounts.data && <Empty title="No account to pay from">Add a bank or cash account in Books → Chart of accounts.</Empty>}
    </Modal>
  );
}
