import { addDays, billTotals, dubaiDate, filsToInput, type BillVat } from "@ffgp/shared";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Attachments, PendingFiles, uploadPending } from "../../components/Attachments";
import { Button, Card, Field, Input, PageHeader, Select, Spinner, Textarea } from "../../components/ui";
import type { Account } from "../../books/types";
import { toFils } from "../../books/types";
import { post, put } from "../../lib/api";
import { formatAED } from "../../lib/format";
import type { Supplier } from "../../lib/types";
import { useApi } from "../../lib/useApi";
import type { Bill } from "../../payables/types";
import { BillStatus, lineAccounts } from "./BillsPage";

interface Line { accountId: string; description: string; net: string; vat: BillVat }
const blank = (): Line => ({ accountId: "", description: "", net: "", vat: "standard" });
const today = () => dubaiDate(new Date().toISOString());

/**
 * A bill, new or changed: supplier, their bill number, dates (due from the supplier's terms unless set), lines, notes and
 * files. A new one is saved as a draft (owes nothing, not in the books) or open; an open one is saved as it stands.
 */
export function BillEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const existing = useApi<{ bill: Bill }>(id ? `/api/bills/${id}` : null);
  const suppliers = useApi<{ suppliers: Supplier[] }>("/api/suppliers");
  const accounts = useApi<{ accounts: Account[] }>("/api/books/accounts");
  const [v, setV] = useState({ supplierId: params.get("supplierId") ?? "", invoiceNo: "", billDate: today(), dueDate: "", notes: "" });
  const [dueSet, setDueSet] = useState(false);
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState<"draft" | "posted" | null>(null);
  const bill = existing.data?.bill;

  useEffect(() => {
    if (!bill) return;
    setV({ supplierId: bill.supplierId, invoiceNo: bill.supplierInvoiceNo, billDate: bill.billDate, dueDate: bill.dueDate ?? "", notes: bill.notes ?? "" });
    setDueSet(!!bill.dueDate);
    setLines(bill.lines.map((l) => ({ accountId: l.accountId, description: l.description, net: filsToInput(l.netFils), vat: l.vat })));
  }, [bill]);

  // The due date follows the supplier's terms until it's set by hand.
  const terms = suppliers.data?.suppliers.find((s) => s.id === v.supplierId)?.termsDays;
  useEffect(() => {
    if (!dueSet && terms !== undefined && v.billDate) setV((x) => ({ ...x, dueDate: addDays(x.billDate, terms) }));
  }, [terms, v.billDate, dueSet]);

  const setLine = (i: number, p: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const totals = billTotals(lines.map((l) => ({ netFils: toFils(l.net), vat: l.vat })));
  const isOpen = bill?.status === "posted";

  const save = async (status: "draft" | "posted") => {
    setBusy(status);
    try {
      const body = {
        status, supplierId: v.supplierId, supplierInvoiceNo: v.invoiceNo, billDate: v.billDate, dueDate: v.dueDate || null, notes: v.notes || null,
        lines: lines.filter((l) => l.accountId || l.description || l.net).map((l) => ({ accountId: l.accountId, description: l.description, netFils: toFils(l.net), vat: l.vat })),
      };
      const saved = (id ? await put<{ bill: Bill }>(`/api/bills/${id}`, body) : await post<{ bill: Bill }>("/api/bills", body)).bill;
      if (files.length) await uploadPending("supplier_bill", saved.id, files);
      toast.success(status === "draft" ? "Draft saved" : "Bill saved");
      navigate(`/bills?id=${saved.id}`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (id && !bill) return existing.error ? <p className="text-sm text-red-700">{existing.error}</p> : <Spinner />;
  const ready = !!v.supplierId && !!v.invoiceNo && totals.grossFils > 0;
  return (
    <>
      <PageHeader title={id ? `Bill ${bill!.supplierInvoiceNo}` : "New bill"} back={<Link to={id ? `/bills?id=${id}` : "/bills"} className="text-zinc-500 hover:text-zinc-800"><ArrowLeft className="size-4" /></Link>}
        subtitle={bill && <BillStatus status={bill.displayStatus} />}
        actions={<>
          <Button onClick={() => navigate(id ? `/bills?id=${id}` : "/bills")}>Cancel</Button>
          {!isOpen && <Button busy={busy === "draft"} disabled={!v.supplierId || !v.invoiceNo} onClick={() => void save("draft")}>Save as draft</Button>}
          <Button variant="primary" busy={busy === "posted"} disabled={!ready} onClick={() => void save("posted")}>{isOpen ? "Save" : "Save as open"}</Button>
        </>} />
      <Card>
        <div className="mb-4 grid grid-cols-4 gap-3">
          <Field label="Supplier" className="col-span-2">
            <Select value={v.supplierId} onChange={(e) => setV({ ...v, supplierId: e.target.value })} aria-label="Supplier">
              <option value="">Choose…</option>
              {suppliers.data?.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="Bill # (their invoice number)" className="col-span-2"><Input value={v.invoiceNo} onChange={(e) => setV({ ...v, invoiceNo: e.target.value })} aria-label="Supplier's invoice number" /></Field>
          <Field label="Bill date"><Input type="date" value={v.billDate} onChange={(e) => setV({ ...v, billDate: e.target.value })} aria-label="Bill date" /></Field>
          <Field label="Due date" hint={terms !== undefined && !dueSet ? `${terms} days, the supplier's terms` : undefined}>
            <Input type="date" value={v.dueDate} onChange={(e) => { setDueSet(true); setV({ ...v, dueDate: e.target.value }); }} aria-label="Due date" />
          </Field>
        </div>
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-zinc-500"><th className="pb-1 pr-2">Account</th><th className="pb-1 pr-2">Description</th><th className="w-28 pb-1 pr-2 text-right">Net (AED)</th><th className="w-32 pb-1 pr-2">VAT</th><th className="w-8" /></tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                <td className="py-1 pr-2">
                  <Select value={l.accountId} onChange={(e) => setLine(i, { accountId: e.target.value })} aria-label={`Account, line ${i + 1}`}>
                    <option value="">Choose…</option>
                    {lineAccounts(accounts.data?.accounts ?? [], lines).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                  </Select>
                </td>
                <td className="py-1 pr-2"><Input value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} aria-label={`Description, line ${i + 1}`} /></td>
                <td className="py-1 pr-2"><Input inputMode="decimal" className="text-right" value={l.net} onChange={(e) => setLine(i, { net: e.target.value })} aria-label={`Net, line ${i + 1}`} /></td>
                <td className="py-1 pr-2">
                  <Select value={l.vat} onChange={(e) => setLine(i, { vat: e.target.value as BillVat })} aria-label={`VAT, line ${i + 1}`}>
                    <option value="standard">5% VAT</option>
                    <option value="none">No VAT</option>
                  </Select>
                </td>
                <td>{lines.length > 1 && <button type="button" aria-label={`Remove line ${i + 1}`} className="text-zinc-400 hover:text-red-700" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}><Trash2 className="size-4" /></button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-2 flex items-start justify-between gap-6">
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setLines((ls) => [...ls, blank()])}>Add line</Button>
          <div className="text-right text-sm">
            <div className="text-zinc-600">Net {formatAED(totals.netFils)} · VAT {formatAED(totals.vatFils)}</div>
            <div className="font-semibold" data-testid="bill-total">{formatAED(totals.grossFils)}</div>
            {bill && bill.paidFils > 0 && <div className="text-xs text-zinc-500">Paid so far {formatAED(bill.paidFils)}: the total can't go below it</div>}
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-6">
          <Field label="Notes"><Textarea rows={3} value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} aria-label="Notes" /></Field>
          <div>
            <div className="mb-1 text-xs font-medium text-zinc-600">Files</div>
            {id ? <Attachments ownerType="supplier_bill" ownerId={id} canEdit /> : <PendingFiles files={files} onChange={setFiles} />}
          </div>
        </div>
      </Card>
    </>
  );
}
