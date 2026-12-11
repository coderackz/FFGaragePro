import { dubaiDate, filsToInput, lineVat, type BillVat } from "@ffgp/shared";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Attachments, PendingFiles, uploadPending } from "../../components/Attachments";
import { Button, Card, Field, Input, PageHeader, Select, Spinner } from "../../components/ui";
import { toFils, type Account } from "../../books/types";
import { post, put } from "../../lib/api";
import { formatAED } from "../../lib/format";
import { useApi } from "../../lib/useApi";
import type { Expense, MoneyAccount } from "../../payables/types";
import { lineAccounts } from "./BillsPage";

interface Line { accountId: string; description: string; net: string; vat: BillVat }
const blank = (): Line => ({ accountId: "", description: "", net: "", vat: "standard" });

/** An expense, new or changed: one line as before, or itemised ("Itemise") across several accounts; with its receipt. */
export function ExpenseEditorPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  // Editing one, or a new one copied from another ("Clone": filled in, dated today, saved only on Save).
  const copyOf = useSearchParams()[0].get("from");
  const existing = useApi<{ expense: Expense }>(id ? `/api/expenses/${id}` : copyOf ? `/api/expenses/${copyOf}` : null);
  const accounts = useApi<{ accounts: Account[] }>("/api/books/accounts");
  const money = useApi<{ accounts: MoneyAccount[] }>("/api/money-accounts");
  const [v, setV] = useState({ date: dubaiDate(new Date().toISOString()), paidFrom: "", payee: "", reference: "" });
  const [itemise, setItemise] = useState(false);
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const source = existing.data?.expense;
  /** The expense being changed (none for a new one, copied or not). */
  const expense = id ? source : undefined;

  useEffect(() => {
    const expense = source;
    if (!expense) return;
    setV({ date: id ? expense.date : dubaiDate(new Date().toISOString()), paidFrom: expense.paidFromAccountId, payee: expense.payee ?? "", reference: id ? expense.reference ?? "" : "" });
    setLines(expense.lines.map((l) => ({ accountId: l.accountId, description: l.description, net: filsToInput(l.netFils), vat: l.vat })));
    setItemise(expense.lines.length > 1);
  }, [source, id]);

  const setLine = (i: number, p: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const used = itemise ? lines : lines.slice(0, 1);
  const net = used.reduce((s, l) => s + toFils(l.net), 0);
  const vat = used.reduce((s, l) => s + lineVat({ netFils: toFils(l.net), vat: l.vat }), 0);
  const ready = !!v.paidFrom && used.every((l) => l.accountId && l.description.trim() && toFils(l.net) > 0);
  const accountOptions = lineAccounts(accounts.data?.accounts ?? [], lines).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>);

  const save = async () => {
    setBusy(true);
    try {
      const body = {
        date: v.date, paidFromAccountId: v.paidFrom, payee: v.payee || null, reference: v.reference || null,
        lines: used.map((l) => ({ accountId: l.accountId, description: l.description, netFils: toFils(l.net), vat: l.vat })),
      };
      const saved = (id ? await put<{ expense: Expense }>(`/api/expenses/${id}`, body) : await post<{ expense: Expense }>("/api/expenses", body)).expense;
      if (files.length) await uploadPending("expense", saved.id, files);
      toast.success("Expense saved");
      navigate(`/expenses?id=${saved.id}`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (id && !expense) return existing.error ? <p className="text-sm text-red-700">{existing.error}</p> : <Spinner />;
  return (
    <>
      <PageHeader title={expense ? `Expense ${expense.number}` : "New expense"}
        back={<Link to={id ? `/expenses?id=${id}` : "/expenses"} className="text-zinc-500 hover:text-zinc-800"><ArrowLeft className="size-4" /></Link>}
        actions={<>
          <Button onClick={() => navigate(id ? `/expenses?id=${id}` : "/expenses")}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void save()}>Save expense</Button>
        </>} />
      <Card>
        <div className="mb-4 grid grid-cols-4 gap-3">
          <Field label="Date"><Input type="date" value={v.date} onChange={(e) => setV({ ...v, date: e.target.value })} aria-label="Date" /></Field>
          <Field label="Paid from">
            <Select value={v.paidFrom} onChange={(e) => setV({ ...v, paidFrom: e.target.value })} aria-label="Paid from">
              <option value="">Choose…</option>
              {money.data?.accounts.filter((a) => a.moneyKind !== "cheques_in_hand").map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </Select>
          </Field>
          <Field label="Paid to"><Input value={v.payee} onChange={(e) => setV({ ...v, payee: e.target.value })} aria-label="Paid to" placeholder="e.g. ENOC Al Quoz" /></Field>
          <Field label="Reference"><Input value={v.reference} onChange={(e) => setV({ ...v, reference: e.target.value })} aria-label="Reference" /></Field>
        </div>
        <label className="mb-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={itemise} onChange={(e) => { setItemise(e.target.checked); if (e.target.checked && lines.length < 2) setLines((ls) => [...ls, blank()]); }} aria-label="Itemise" />
          Itemise: split it across several accounts
        </label>
        {!itemise ? (
          <div className="grid grid-cols-4 gap-3">
            <Field label="Account">
              <Select value={lines[0]!.accountId} onChange={(e) => setLine(0, { accountId: e.target.value })} aria-label="Account"><option value="">Choose…</option>{accountOptions}</Select>
            </Field>
            <Field label="Description" className="col-span-2"><Input value={lines[0]!.description} onChange={(e) => setLine(0, { description: e.target.value })} aria-label="Description" /></Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Net"><Input inputMode="decimal" value={lines[0]!.net} onChange={(e) => setLine(0, { net: e.target.value })} aria-label="Net" /></Field>
              <Field label="VAT">
                <Select value={lines[0]!.vat} onChange={(e) => setLine(0, { vat: e.target.value as BillVat })} aria-label="VAT"><option value="standard">5%</option><option value="none">None</option></Select>
              </Field>
            </div>
          </div>
        ) : (
          <>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-zinc-500"><th className="pb-1 pr-2">Account</th><th className="pb-1 pr-2">Description</th><th className="w-28 pb-1 pr-2 text-right">Net (AED)</th><th className="w-32 pb-1 pr-2">VAT</th><th className="w-8" /></tr></thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={i}>
                    <td className="py-1 pr-2"><Select value={l.accountId} onChange={(e) => setLine(i, { accountId: e.target.value })} aria-label={`Account, line ${i + 1}`}><option value="">Choose…</option>{accountOptions}</Select></td>
                    <td className="py-1 pr-2"><Input value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} aria-label={`Description, line ${i + 1}`} /></td>
                    <td className="py-1 pr-2"><Input inputMode="decimal" className="text-right" value={l.net} onChange={(e) => setLine(i, { net: e.target.value })} aria-label={`Net, line ${i + 1}`} /></td>
                    <td className="py-1 pr-2">
                      <Select value={l.vat} onChange={(e) => setLine(i, { vat: e.target.value as BillVat })} aria-label={`VAT, line ${i + 1}`}><option value="standard">5% VAT</option><option value="none">No VAT</option></Select>
                    </td>
                    <td>{lines.length > 1 && <button type="button" aria-label={`Remove line ${i + 1}`} className="text-zinc-400 hover:text-red-700" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}><Trash2 className="size-4" /></button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setLines((ls) => [...ls, blank()])}>Add line</Button>
          </>
        )}
        <div className="mt-2 text-right text-sm">
          <div className="text-zinc-600">Net {formatAED(net)} · VAT {formatAED(vat)}</div>
          <div className="font-semibold" data-testid="expense-total">{formatAED(net + vat)}</div>
        </div>
        <div className="mt-4">
          <div className="mb-1 text-xs font-medium text-zinc-600">Receipt and other files</div>
          {id ? <Attachments ownerType="expense" ownerId={id} canEdit /> : <PendingFiles files={files} onChange={setFiles} />}
        </div>
      </Card>
    </>
  );
}
