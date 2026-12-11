import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmModal } from "../../components/ConfirmModal";
import { DetailPane, ItemList, type BulkAction, type MenuItem } from "../../components/ItemList";
import { Button, Empty, PageHeader } from "../../components/ui";
import { del, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED } from "../../lib/format";
import { useApi, useDebounced } from "../../lib/useApi";
import type { BulkResult, Expense } from "../../payables/types";
import { day, reportBulk } from "./BillsPage";

/** Expenses paid there and then (fuel, petty cash), one line or itemised, with the receipt attached. */
export function ExpensesPage() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const manage = can("payables.manage");
  const canDelete = manage && can("books.delete");
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [range, setRange] = useState({ from: "", to: "" });
  const q = useDebounced(search);
  const { data, reload } = useApi<{ expenses: Expense[] }>(`/api/expenses?q=${encodeURIComponent(q)}&from=${range.from}&to=${range.to}`);
  const selectedId = params.get("id");
  const select = (id: string | null) => setParams(id ? { id } : {}, { replace: true });
  const [deleting, setDeleting] = useState<Expense | null>(null);

  const bulkActions: BulkAction[] = canDelete ? [{
    label: "Delete", danger: true,
    run: async (ids) => {
      try { reportBulk(await post<BulkResult>("/api/expenses/bulk", { action: "delete", ids }), "deleted"); } catch (err) { toast.error((err as Error).message); }
      void reload();
    },
  }] : [];
  const clone = async (x: Expense) => {
    try {
      const { expense } = await post<{ expense: Expense }>(`/api/expenses/${x.id}/clone`);
      toast.success(`Copied as ${expense.number}`);
      navigate(`/expenses/${expense.id}/edit`);
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const detail = (x: Expense) => {
    const menu: MenuItem[] = [];
    if (manage) menu.push({ label: "Clone", onClick: () => void clone(x) });
    if (canDelete) menu.push({ label: "Delete", danger: true, onClick: () => setDeleting(x) });
    return (
      <DetailPane title={<span className="font-mono">{x.number}</span>} owner={{ type: "expense", id: x.id }} canAttach={manage} onClose={() => select(null)} menu={menu}
        actions={manage && <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => navigate(`/expenses/${x.id}/edit`)}>Edit</Button>}>
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1">
            <dt className="text-zinc-500">Date</dt><dd>{day(x.date)}</dd>
            <dt className="text-zinc-500">Paid from</dt><dd>{x.paidFromName}</dd>
            {x.payee && <><dt className="text-zinc-500">Paid to</dt><dd>{x.payee}</dd></>}
            {x.reference && <><dt className="text-zinc-500">Reference</dt><dd>{x.reference}</dd></>}
          </dl>
          <table className="w-full">
            <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-500"><th className="py-1">Account</th><th className="py-1">Description</th><th className="py-1 text-right">Net</th><th className="py-1 text-right">VAT</th></tr></thead>
            <tbody className="divide-y divide-zinc-100">
              {x.lines.map((l, i) => (
                <tr key={i}><td className="py-1.5">{l.code} {l.name}</td><td className="py-1.5">{l.description}</td><td className="py-1.5 text-right tabular">{formatAED(l.netFils)}</td><td className="py-1.5 text-right tabular">{formatAED(l.vatFils)}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="text-right">
            <div className="text-zinc-600">Net {formatAED(x.netFils)} · VAT {formatAED(x.vatFils)}</div>
            <div className="font-semibold">Total {formatAED(x.grossFils)}</div>
          </div>
        </div>
      </DetailPane>
    );
  };

  return (
    <>
      <PageHeader title="Expenses" subtitle="Paid on the spot: fuel, petty cash, small purchases"
        actions={manage && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate("/expenses/new")}>New expense</Button>} />
      <ItemList<Expense>
        tabs={[{ key: "all", label: "All" }]} tab="all" onTab={() => undefined} search={search} onSearch={setSearch} searchPlaceholder="Number, description, paid to or reference"
        range={range} onRange={setRange} rows={data?.expenses ?? null} rowKey={(x) => x.id} selectedId={selectedId} onSelect={select} bulkActions={bulkActions}
        detail={detail} empty={<Empty title={q ? "No expenses found" : "No expenses yet"} />}
        columns={[
          { header: "Number", cell: (x) => <span className="font-mono text-[13px]">{x.number}</span>, compact: true },
          { header: "Date", cell: (x) => day(x.date) },
          { header: "For", cell: (x) => `${x.description}${x.lines.length > 1 ? ` +${x.lines.length - 1}` : ""}${x.payee ? ` · ${x.payee}` : ""}`, compact: true },
          { header: "Account", cell: (x) => (x.lines.length > 1 ? `Split, ${x.lines.length} lines` : x.accountName) },
          { header: "Paid from", cell: (x) => x.paidFromName },
          { header: "Total", cell: (x) => formatAED(x.grossFils).replace("AED ", ""), align: "right", compact: true },
        ]} />
      <ConfirmModal open={!!deleting} title={`Delete ${deleting?.number ?? ""}`} confirmLabel="Delete expense" danger onClose={() => setDeleting(null)}
        onConfirm={() => {
          const x = deleting!;
          setDeleting(null);
          del(`/api/expenses/${x.id}`).then(() => { toast.success("Expense deleted"); select(null); void reload(); }, (err: Error) => toast.error(err.message));
        }}>
        <p>The expense leaves the list and its entry in the books is reversed. Its number isn't used again.</p>
      </ConfirmModal>
    </>
  );
}
