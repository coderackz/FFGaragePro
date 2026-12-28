import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmModal } from "../../components/ConfirmModal";
import { DetailPane, Facts, ItemList, Totals, type BulkAction, type MenuItem } from "../../components/ItemList";
import { ListSummary } from "../../components/ListTools";
import { ShowMore, usePageLimit } from "../../components/ShowMore";
import type { ListTotal } from "../../lib/listSheet";
import { Button, Empty, PageHeader } from "../../components/ui";
import { del, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAmount } from "../../lib/format";
import { useApi, useDebounced } from "../../lib/useApi";
import type { BulkResult, Expense } from "../../payables/types";
import { day, LinesTable, reportBulk } from "./BillsPage";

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
  const url = `/api/expenses?q=${encodeURIComponent(q)}&from=${range.from}&to=${range.to}`;
  const [limit, showMore] = usePageLimit(url);
  const { data, loading, reload } = useApi<{ expenses: Expense[]; more?: boolean; total?: ListTotal }>(`${url}&limit=${limit}`);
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
  // A copy to check and save, like Zoho: nothing is entered (or numbered) until Save.
  const clone = (x: Expense) => navigate(`/expenses/new?from=${x.id}`);

  const detail = (x: Expense) => {
    const menu: MenuItem[] = [];
    if (manage) menu.push({ label: "Clone", onClick: () => clone(x) });
    if (canDelete) menu.push({ label: "Delete", danger: true, onClick: () => setDeleting(x) });
    return (
      <DetailPane title={x.number} owner={{ type: "expense", id: x.id }} canAttach={manage} onClose={() => select(null)} menu={menu}
        actions={manage && <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => navigate(`/expenses/${x.id}/edit`)}>Edit</Button>}>
        <div className="space-y-4 text-sm">
          <Facts>
            <dt>Date</dt><dd>{day(x.date)}</dd>
            <dt>Paid from</dt><dd>{x.paidFromName}</dd>
            {x.payee && <><dt>Paid to</dt><dd>{x.payee}</dd></>}
            {x.reference && <><dt>Reference</dt><dd>{x.reference}</dd></>}
          </Facts>
          <LinesTable lines={x.lines} />
          <Totals rows={[{ label: "Net", fils: x.netFils, muted: true }, { label: "VAT", fils: x.vatFils, muted: true }, { label: "Total", fils: x.grossFils }]} />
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
        summary={<ListSummary<{ expenses: Expense[] }> total={data?.total} noun="expense" file="Expenses" url={url} range={range} amountKey="gross"
          columns={[{ header: "Number", key: "number", width: 14 }, { header: "Date", key: "date", width: 14 }, { header: "For", key: "for" }, { header: "Account", key: "account" }, { header: "Paid to", key: "payee" }, { header: "Paid from", key: "from" }, { header: "Reference", key: "reference", width: 18 },
            { header: "Net", key: "net", money: true }, { header: "VAT", key: "vat", money: true }, { header: "Total", key: "gross", money: true }]}
          rowsOf={(r) => r.expenses.map((x) => ({ number: x.number, date: day(x.date), for: x.description, account: x.lines.length > 1 ? x.lines.map((l) => l.name).join(", ") : x.accountName, payee: x.payee, from: x.paidFromName, reference: x.reference, net: x.netFils, vat: x.vatFils, gross: x.grossFils }))} />}
        more={<ShowMore more={data?.more} loading={loading} shown={data?.expenses.length ?? 0} onMore={showMore} />}
        columns={[
          { header: "Number", cell: (x) => <span className="tabular">{x.number}</span>, compact: true },
          { header: "Date", cell: (x) => day(x.date) },
          { header: "For", cell: (x) => `${x.description}${x.lines.length > 1 ? ` +${x.lines.length - 1}` : ""}${x.payee ? ` · ${x.payee}` : ""}`, compact: true, grow: true },
          { header: "Account", cell: (x) => (x.lines.length > 1 ? `Split, ${x.lines.length} lines` : x.accountName) },
          { header: "Paid from", cell: (x) => x.paidFromName },
          { header: "Total (AED)", cell: (x) => formatAmount(x.grossFils), align: "right", compact: true },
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
