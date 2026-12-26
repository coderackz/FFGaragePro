import { dubaiDate, VAT_TAG_INFO } from "@ffgp/shared";
import { Pencil, Plus, Undo2 } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmModal } from "../../components/ConfirmModal";
import { DetailPane, ItemList, Totals, type BulkAction, type MenuItem } from "../../components/ItemList";
import { Segmented } from "../../components/Segmented";
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, Spinner, Table } from "../../components/ui";
import { amount, money, SOURCE_LABELS, type Draft, type Entry, type EntrySummary, type ManualJournal } from "../../books/types";
import { del, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatDate, formatDateTime } from "../../lib/format";
import { useApi, useDebounced } from "../../lib/useApi";
import type { BulkResult } from "../../payables/types";
import { reportBulk } from "../payables/BillsPage";
import { BackToBooks } from "./ReportPage";

const day = (ymd: string) => formatDate(`${ymd}T00:00:00.000Z`);

/**
 * Journals: the manual journals people write (listed like Zoho's: drafts and published, edited, reversed, deleted), and
 * every entry in the books ("All entries"), with the edit history left out unless asked for.
 */
export function JournalsPage() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "all" ? "all" : "manual";
  return (
    <>
      <PageHeader back={<BackToBooks />} title="Journals"
        actions={can("books.post") && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate("/books/journals/new")}>New journal</Button>} />
      <div className="mb-3">
        <Segmented label="Journals" value={view} onChange={(v) => setParams(v === "all" ? { view: "all" } : {}, { replace: true })}
          options={[["manual", "Manual journals"], ["all", "All entries"]] as const} />
      </div>
      {view === "manual" ? <ManualJournals /> : <AllEntries />}
    </>
  );
}

const MJ_TABS = [{ key: "all", label: "All" }, { key: "draft", label: "Draft" }, { key: "published", label: "Published" }];

function ManualJournals() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const poster = can("books.post");
  const canDelete = poster && can("books.delete");
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState("all");
  const [search, setSearch] = useState("");
  const [range, setRange] = useState({ from: "", to: "" });
  const q = useDebounced(search);
  const { data, reload } = useApi<{ journals: ManualJournal[] }>(`/api/manual-journals?status=${tab}&q=${encodeURIComponent(q)}&from=${range.from}&to=${range.to}`);
  const selectedId = params.get("id");
  const select = (id: string | null) => setParams(id ? { id } : {}, { replace: true });
  const [deleting, setDeleting] = useState<ManualJournal | null>(null);
  const [reversing, setReversing] = useState<ManualJournal | null>(null);

  const bulkActions: BulkAction[] = canDelete ? [{
    label: "Delete", danger: true,
    run: async (ids) => {
      try { reportBulk(await post<BulkResult>("/api/manual-journals/bulk", { action: "delete", ids }), "deleted"); } catch (err) { toast.error((err as Error).message); }
      void reload();
    },
  }] : [];
  const clone = async (j: ManualJournal) => {
    try {
      const { journal } = await post<{ journal: ManualJournal }>(`/api/manual-journals/${j.id}/clone`);
      toast.success("Copied as a draft");
      navigate(`/books/manual/${journal.id}/edit`);
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const detail = (j: ManualJournal) => {
    const menu: MenuItem[] = [];
    if (poster) menu.push({ label: "Clone", onClick: () => void clone(j) });
    if (poster && j.status === "published" && !j.reversedBy.length) menu.push({ label: "Reverse", onClick: () => setReversing(j) });
    if (j.status === "draft" ? poster : canDelete) menu.push({ label: "Delete", danger: true, onClick: () => setDeleting(j) });
    const debits = j.lines.reduce((s, l) => s + l.debitFils, 0);
    return (
      <DetailPane title={j.number ?? "Draft"} badge={j.status === "draft" ? <Badge>Draft</Badge> : undefined}
        owner={{ type: "manual_journal", id: j.id }} canAttach={poster} onClose={() => select(null)} menu={menu}
        actions={poster && <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => navigate(`/books/manual/${j.id}/edit`)}>Edit</Button>}>
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-zinc-700">
            <span>{day(j.date)}</span><span>·</span><span>{j.narration || "—"}</span>
            {j.reversesJournalId && <button type="button" className="text-brand-800 hover:underline" onClick={() => select(j.reversesJournalId)}>reverses a journal</button>}
            {j.reversedBy.map((r) => <button key={r.id} type="button" className="text-brand-800 hover:underline" onClick={() => select(r.id)}>reversed by {r.number}</button>)}
          </div>
          <table className="w-full">
            <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-500"><th className="py-1 pr-3 font-medium">Account</th><th className="py-1 pr-3 font-medium">Memo</th><th className="py-1 pr-3 font-medium">VAT box</th><th className="whitespace-nowrap py-1 pl-3 text-right font-medium">Debit (AED)</th><th className="whitespace-nowrap py-1 pl-3 text-right font-medium">Credit (AED)</th></tr></thead>
            <tbody className="divide-y divide-zinc-100">
              {j.lines.map((l, i) => (
                <tr key={i}>
                  <td className="py-2 pr-3"><Link to={`/books/ledger?accountId=${l.accountId}`} className="hover:underline">{l.code} {l.name}</Link></td>
                  <td className="py-2 pr-3">{l.memo ?? ""}</td>
                  <td className="py-2 pr-3">{l.vatBox ? VAT_TAG_INFO[l.vatBox].label : ""}</td>
                  <td className="py-2 pl-3 text-right tabular">{amount(l.debitFils)}</td>
                  <td className="py-2 pl-3 text-right tabular">{amount(l.creditFils)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Totals rows={[{ label: "Total", fils: debits }]} />
          <p className="text-xs text-zinc-500">{j.createdBy ? `By ${j.createdBy}. ` : ""}Last changed {formatDateTime(j.updatedAt)}.</p>
        </div>
      </DetailPane>
    );
  };

  return (
    <>
      <ItemList<ManualJournal>
        tabs={MJ_TABS} tab={tab} onTab={setTab} search={search} onSearch={setSearch} searchPlaceholder="Number or narration"
        range={range} onRange={setRange} rows={data?.journals ?? null} rowKey={(j) => j.id} selectedId={selectedId} onSelect={select}
        bulkActions={bulkActions} detail={detail} empty={<Empty title={q || tab !== "all" ? "No journals here" : "No manual journals yet"} />}
        columns={[
          { header: "Date", cell: (j) => day(j.date), compact: true },
          { header: "Number", cell: (j) => (j.number ? <span className="tabular">{j.number}</span> : <span className="text-zinc-500">Draft</span>), compact: true },
          { header: "Narration", cell: (j) => j.narration || "—", compact: true, grow: true },
          { header: "Status", cell: (j) => (j.status === "draft" ? <Badge>Draft</Badge> : <Badge tone="brand">Published</Badge>) },
          { header: "Amount (AED)", cell: (j) => money(j.totalFils), align: "right" },
        ]} />
      <ConfirmModal open={!!deleting} title={`Delete ${deleting?.number ?? "draft"}`} confirmLabel="Delete journal" danger onClose={() => setDeleting(null)}
        onConfirm={() => {
          const j = deleting!;
          setDeleting(null);
          del(`/api/manual-journals/${j.id}`).then(() => { toast.success("Journal deleted"); select(null); void reload(); }, (err: Error) => toast.error(err.message));
        }}>
        {deleting?.status === "draft" ? <p>The draft is removed.</p> : <p>The journal leaves the list and its entry in the books is reversed. Its number isn't used again.</p>}
      </ConfirmModal>
      {reversing && <ReverseJournal journal={reversing} onClose={() => setReversing(null)} onDone={(id) => { void reload(); select(id); }} />}
    </>
  );
}

function ReverseJournal({ journal, onClose, onDone }: { journal: ManualJournal; onClose: () => void; onDone: (id: string) => void }) {
  const [date, setDate] = useState(dubaiDate(new Date().toISOString()));
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const { journal: r } = await post<{ journal: ManualJournal }>(`/api/manual-journals/${journal.id}/reverse`, { date });
      toast.success(`${r.number} reverses ${journal.number}`);
      onClose();
      onDone(r.id);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title={`Reverse ${journal.number}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void run()}>Reverse</Button></>}>
      <p className="mb-3 text-sm text-zinc-700">A new journal with the debits and credits swapped is published on this date. {journal.number} stays as it is.</p>
      <Field label="Date of the reversal"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date of the reversal" /></Field>
    </Modal>
  );
}

/** Every entry in the books, newest first; the opening balances draft; edit history only when ticked. */
function AllEntries() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const [q, setQ] = useState("");
  const [history, setHistory] = useState(false);
  const list = useApi<{ journals: EntrySummary[] }>(`/api/books/journals?q=${encodeURIComponent(q)}${history ? "&history=1" : ""}`);
  const drafts = useApi<{ drafts: Draft[] }>("/api/books/drafts");
  const opening = drafts.data?.drafts.filter((d) => d.kind === "opening") ?? [];
  return (
    <>
      {!!opening.length && (
        <Card title="Drafts" className="mb-5" padded={false}>
          <Table rows={opening} rowKey={(d) => d.id} onRowClick={can("books.post") ? (d) => navigate(`/books/drafts/${d.id}`) : undefined}
            columns={[
              { header: "Date", cell: (d) => day(d.date) },
              { header: "Narration", cell: (d) => d.narration || "—" },
              { header: "Kind", cell: () => "Opening balances" },
              { header: "Saved", cell: (d) => formatDateTime(d.updatedAt) },
            ]} />
        </Card>
      )}
      <div className="mb-3 flex items-center gap-4">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number or narration" aria-label="Search journals" className="max-w-sm" />
        <label className="flex items-center gap-2 text-sm text-zinc-700">
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} /> Show edit history
        </label>
      </div>
      <Card padded={false}>
        {!list.data ? <Spinner /> : (
          <Table rows={list.data.journals} rowKey={(j) => j.id} onRowClick={(j) => navigate(`/books/journals/${j.id}`)}
            empty={<Empty title="Nothing posted yet" />}
            columns={[
              { header: "Date", cell: (j) => day(j.date) },
              { header: "Number", cell: (j) => <span className="tabular">{j.number}</span> },
              { header: "Narration", cell: (j) => j.narration },
              { header: "Kind", cell: (j) => SOURCE_LABELS[j.sourceType] ?? j.sourceType },
              { header: "Amount (AED)", cell: (j) => money(j.totalFils), align: "right" },
            ]} />
        )}
      </Card>
    </>
  );
}

/** One journal: its lines, where it came from, and Reverse for journals people posted. */
export function JournalView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const { data, error } = useApi<{ entry: Entry }>(`/api/books/journals/${id}`);
  const [busy, setBusy] = useState(false);
  if (error) return <Empty title="Journal not found">{error}</Empty>;
  if (!data) return <Spinner />;
  const e = data.entry;
  // A manual journal is reversed (and edited) as a journal; the opening balances and a stock revaluation here.
  const reversible = ["opening", "revaluation"].includes(e.sourceType) && !e.reversedBy;
  const reverse = async () => {
    if (!window.confirm(`Reverse ${e.number}? A mirror journal is posted today; ${e.number} stays in the books.`)) return;
    setBusy(true);
    try {
      const { entry } = await post<{ entry: Entry }>(`/api/books/journals/${e.id}/reverse`, {});
      toast.success(`${entry.number} posted`);
      navigate(`/books/journals/${entry.id}`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const debits = e.lines.reduce((s, l) => s + l.debitFils, 0);
  const source = e.sourceId && ["invoice", "credit_note", "cogs"].includes(e.sourceType) ? `/documents/${e.sourceId}` : null;
  return (
    <>
      <PageHeader
        back={<Link to="/books/journals" className="mb-1 inline-block text-sm text-zinc-500 hover:text-zinc-800">← Journals</Link>}
        title={`${e.number} · ${e.narration}`}
        subtitle={<span className="flex flex-wrap items-center gap-2">
          {day(e.date)}{e.originalDate && <Badge tone="red">dated {day(e.originalDate)}, posted after the lock</Badge>}
          <Badge>{SOURCE_LABELS[e.sourceType] ?? e.sourceType}</Badge>
          {source && <Link to={source} className="text-brand-800 hover:underline">{e.sourceNumber ?? "source document"}</Link>}
          {e.customerId && ["receipt", "credit_transfer"].includes(e.sourceType) && (
            <Link to={`/customers/${e.customerId}`} className="text-brand-800 hover:underline">{e.sourceNumber ?? e.customerName ?? "customer"}</Link>
          )}
          {e.linkedDocumentId && <Link to={`/documents/${e.linkedDocumentId}`} className="text-brand-800 hover:underline">{e.linkedDocumentNumber}</Link>}
          {e.reversesId && <Link to={`/books/journals/${e.reversesId}`} className="text-brand-800 hover:underline">reverses a journal</Link>}
          {e.reversedBy && <Link to={`/books/journals/${e.reversedBy}`} className="text-brand-800 hover:underline">reversed</Link>}
          {e.sourceType === "manual" && e.sourceId && <Link to={`/books/journals?id=${e.sourceId}`} className="text-brand-800 hover:underline">open {e.sourceNumber ?? "the journal"}</Link>}
        </span>}
        actions={reversible && can("books.post") && <Button icon={<Undo2 className="size-4" />} busy={busy} onClick={() => void reverse()}>Reverse</Button>}
      />
      <Card padded={false}>
        <Table rows={e.lines} rowKey={(l) => l.id}
          columns={[
            { header: "Account", cell: (l) => <Link to={`/books/ledger?accountId=${l.accountId}`} className="hover:underline">{l.code} {l.name}</Link> },
            { header: "Memo", cell: (l) => l.memo ?? "" },
            ...(e.lines.some((l) => l.vatBox) ? [{ header: "VAT box", cell: (l: Entry["lines"][number]) => (l.vatBox ? VAT_TAG_INFO[l.vatBox].label : "") }] : []),
            { header: "Debit", cell: (l) => amount(l.debitFils), align: "right" },
            { header: "Credit", cell: (l) => amount(l.creditFils), align: "right" },
          ]} />
        <div className="flex justify-between border-t border-zinc-200 px-4 py-2 text-sm font-medium"><span>Total</span><span className="tabular">{money(debits)}</span></div>
      </Card>
      <p className="mt-3 text-xs text-zinc-500">Posted {formatDateTime(e.createdAt)}{e.createdBy ? ` by ${e.createdBy}` : " automatically"}.</p>
    </>
  );
}
