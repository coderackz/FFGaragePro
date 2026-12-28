import clsx from "clsx";
import { ArrowLeft, MoreHorizontal, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatAED } from "../lib/format";
import { Attachments, type OwnerType } from "./Attachments";
import { ItemHistory } from "./ItemHistory";
import { Button, Card, Input, Spinner } from "./ui";

/**
 * `compact`: still shown when the list is narrow beside a row's details (else the first three are).
 * `grow`: the one text column that takes the room left and is cut short with "…" (the others never wrap).
 */
export interface ItemColumn<T> { header: string; cell: (row: T) => ReactNode; align?: "right"; className?: string; compact?: boolean; grow?: boolean }
export interface BulkAction { label: string; danger?: boolean; run: (ids: string[]) => Promise<void> | void }

/** Wide enough for the list and a row's details side by side (below this, the details open full width). */
function useWide(): boolean {
  const query = "(min-width: 1280px)";
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia?.(query).matches);
  useEffect(() => {
    const m = window.matchMedia?.(query);
    if (!m) return;
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/**
 * A list of Books items the way Zoho shows them: status tabs, a search box and a date range above; a tick on each
 * row, with a bar of bulk actions once any are ticked; and, with a row chosen, its details in a pane on the right.
 */
export function ItemList<T>({
  tabs, tab, onTab, search, onSearch, searchPlaceholder, range, onRange, columns, rows, rowKey, selectedId, onSelect, bulkActions, detail, empty, summary, more,
}: {
  tabs: { key: string; label: string }[];
  tab: string;
  onTab: (key: string) => void;
  search: string;
  onSearch: (v: string) => void;
  searchPlaceholder: string;
  range?: { from: string; to: string };
  onRange?: (r: { from: string; to: string }) => void;
  columns: ItemColumn<T>[];
  rows: T[] | null;
  rowKey: (row: T) => string;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  bulkActions?: BulkAction[];
  detail: (row: T) => ReactNode;
  empty: ReactNode;
  /** What the list comes to, with its Excel download, above the rows; and "Show more" under them. */
  summary?: ReactNode;
  more?: ReactNode;
}) {
  const wide = useWide();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const ids = (rows ?? []).map(rowKey);
  // Ticks for rows no longer listed (deleted, or another tab) go.
  useEffect(() => setTicked((t) => new Set([...t].filter((id) => ids.includes(id)))), [ids.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  const selected = rows?.find((r) => rowKey(r) === selectedId) ?? null;
  const all = ids.length > 0 && ids.every((id) => ticked.has(id));
  const tick = (id: string) => setTicked((t) => {
    const n = new Set(t);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });
  const runBulk = async (a: BulkAction) => {
    setBusy(true);
    try {
      await a.run([...ticked]);
      setTicked(new Set());
    } finally {
      setBusy(false);
    }
  };
  const compact = wide && !!selected;
  const shown = compact ? (columns.some((c) => c.compact) ? columns.filter((c) => c.compact) : columns.slice(0, 3)) : columns;

  if (selected && !wide) {
    return (
      <div>
        <Button size="sm" variant="ghost" icon={<ArrowLeft className="size-4" />} onClick={() => onSelect(null)}>Back to the list</Button>
        <div className="mt-2">{detail(selected)}</div>
      </div>
    );
  }

  return (
    <div className={clsx(compact && "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4")}>
      <Card padded={false}>
        {tabs.length > 1 && <div className="flex items-center overflow-x-auto border-b border-zinc-200 px-2 pt-1" role="tablist" aria-label="Status">
          {tabs.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => onTab(t.key)}
              className={clsx("-mb-px shrink-0 whitespace-nowrap border-b-2 px-2.5 py-2 text-sm transition-colors", tab === t.key ? "border-brand-600 font-medium text-brand-800" : "border-transparent text-zinc-500 hover:text-zinc-800")}>
              {t.label}
            </button>
          ))}
        </div>}
        <div className="flex flex-wrap items-center gap-2 px-3 py-3">
          <Input value={search} onChange={(e) => onSearch(e.target.value)} placeholder={searchPlaceholder} aria-label="Search" className="min-w-64 flex-1" />
          {range && onRange && (
            <div className="flex min-w-72 flex-1 items-center gap-2">
              <Input type="date" value={range.from} onChange={(e) => onRange({ ...range, from: e.target.value })} aria-label="From" className="min-w-0 flex-1" />
              <span className="text-sm text-zinc-500">to</span>
              <Input type="date" value={range.to} onChange={(e) => onRange({ ...range, to: e.target.value })} aria-label="To" className="min-w-0 flex-1" />
            </div>
          )}
        </div>
        {summary}
        {ticked.size > 0 && bulkActions?.length ? (
          <div className="flex items-center gap-2 border-y border-brand-100 bg-brand-50/70 px-3 py-2 text-sm" data-testid="bulk-bar">
            <span className="font-medium">{ticked.size} selected</span>
            {bulkActions.map((a) => (
              <Button key={a.label} size="sm" variant={a.danger ? "danger" : "secondary"} busy={busy} onClick={() => void runBulk(a)}>{a.label}</Button>
            ))}
            <button type="button" className="ml-auto text-zinc-500 hover:text-zinc-800" aria-label="Clear selection" onClick={() => setTicked(new Set())}><X className="size-4" /></button>
          </div>
        ) : null}
        {!rows ? <Spinner /> : rows.length === 0 ? <div className="p-4">{empty}</div> : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-y border-zinc-200 bg-zinc-50 text-left text-xs font-medium text-zinc-500">
                {bulkActions?.length ? (
                  <th className="w-8 px-3 py-2">
                    <input type="checkbox" aria-label="Select all" checked={all} onChange={() => setTicked(all ? new Set() : new Set(ids))} />
                  </th>
                ) : null}
                {shown.map((c) => (
                  <th key={c.header} className={clsx("whitespace-nowrap px-3 py-2 font-medium", c.align === "right" && "text-right", c.grow && "w-full", c.className)}>{c.header}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {rows.map((row) => {
                const id = rowKey(row);
                return (
                  <tr key={id} onClick={() => onSelect(id === selectedId ? null : id)} aria-selected={id === selectedId}
                    className={clsx("cursor-pointer transition-colors", id === selectedId ? "bg-brand-50" : "hover:bg-zinc-50")}>
                    {bulkActions?.length ? (
                      <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" aria-label={`Select ${id}`} checked={ticked.has(id)} onChange={() => tick(id)} />
                      </td>
                    ) : null}
                    {shown.map((c) => (
                      <td key={c.header} className={clsx("px-3 py-2", c.grow ? "w-full max-w-0 truncate" : "whitespace-nowrap", c.align === "right" && "text-right tabular", c.className)}>{c.cell(row)}</td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {more}
      </Card>
      {compact && selected && <div>{detail(selected)}</div>}
    </div>
  );
}

export interface MenuItem { label: string; danger?: boolean; onClick: () => void }

/** The "⋯" menu: Clone, Void, Delete and the like. */
export function MoreMenu({ items }: { items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  if (!items.length) return null;
  return (
    <div className="relative" ref={ref}>
      <Button size="sm" aria-label="More" icon={<MoreHorizontal className="size-4" />} onClick={() => setOpen((o) => !o)} />
      {open && (
        <div role="menu" className="absolute right-0 z-20 mt-1 w-44 rounded-md border border-zinc-200 bg-white py-1 shadow-lg">
          {items.map((i) => (
            <button key={i.label} type="button" role="menuitem" onClick={() => { setOpen(false); i.onClick(); }}
              className={clsx("block w-full px-3 py-1.5 text-left text-sm hover:bg-zinc-50", i.danger ? "text-red-700" : "text-zinc-800")}>
              {i.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A chosen item's pane: its title and buttons, then Details · History · Attachments. */
export function DetailPane({ title, badge, actions, menu, onClose, owner, canAttach, children }: {
  title: ReactNode; badge?: ReactNode; actions?: ReactNode; menu?: MenuItem[]; onClose: () => void;
  owner: { type: OwnerType; id: string }; canAttach: boolean; children: ReactNode;
}) {
  const [tab, setTab] = useState<"details" | "history" | "attachments">("details");
  useEffect(() => setTab("details"), [owner.id]);
  return (
    <Card padded={false}>
      <div className="flex items-start gap-2 border-b border-zinc-200 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-base font-semibold tabular" data-testid="detail-title">{title}{badge}</div>
        </div>
        {actions}
        <MoreMenu items={menu ?? []} />
        <button type="button" aria-label="Close" className="ml-1 text-zinc-400 hover:text-zinc-700" onClick={onClose}><X className="size-4" /></button>
      </div>
      <div className="flex gap-1 border-b border-zinc-200 px-3" role="tablist" aria-label="Item">
        {(["details", "history", "attachments"] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
            className={clsx("-mb-px border-b-2 px-3 py-2 text-sm capitalize transition-colors", tab === t ? "border-brand-600 font-medium text-brand-800" : "border-transparent text-zinc-500 hover:text-zinc-800")}>
            {t}
          </button>
        ))}
      </div>
      <div className="p-4">
        {tab === "details" && children}
        {tab === "history" && <ItemHistory entity={owner.type} id={owner.id} />}
        {tab === "attachments" && <Attachments ownerType={owner.type} ownerId={owner.id} canEdit={canAttach} />}
      </div>
    </Card>
  );
}

/** The facts at the top of a chosen item: a narrow label column, values beside it. */
export function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-1 [&_dt]:text-zinc-500">{children}</dl>;
}

export interface TotalRow { label: string; fils: number; testId?: string; muted?: boolean }

/**
 * An item's figures, set like a ledger: labels left, amounts on one right-hand column, and the last figure (what's
 * owed, or the total) under a rule with the accountant's double underline.
 */
export function Totals({ rows }: { rows: TotalRow[] }) {
  return (
    <div className="ml-auto w-72 text-sm tabular">
      {rows.map((r, i) => {
        const last = i === rows.length - 1;
        return (
          <div key={r.label} data-testid={r.testId}
            className={clsx("flex items-baseline justify-between gap-4 py-0.5", r.muted && "text-zinc-500",
              last && rows.length > 1 && "mt-1 border-t border-zinc-200 pt-2", last && "font-semibold text-zinc-900")}>
            <span>{r.label}</span>{" "}
            <span className={clsx(last && "border-b-[3px] border-double border-zinc-900")}>{formatAED(r.fils)}</span>
          </div>
        );
      })}
    </div>
  );
}
