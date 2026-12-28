import clsx from "clsx";
import { ChevronsUpDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { findSuppliers } from "../lib/suppliers";
import type { Supplier } from "../lib/types";

/**
 * Searchable supplier select (name, phone, email or TRN). `none`: what's shown with nobody chosen; `canClear` also
 * offers it in the list ("All suppliers"), to go back to nobody.
 */
export function SupplierPicker({ suppliers, value, onChange, label, none = "Choose…", canClear, disabled, className }: {
  suppliers: Supplier[]; value: string; onChange: (id: string) => void; label: string; none?: string; canClear?: boolean; disabled?: boolean; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const found: { id: string; name: string; phone?: string | null }[] = [...(canClear && !q.trim() ? [{ id: "", name: none }] : []), ...findSuppliers(suppliers, q)];
  const chosen = suppliers.find((s) => s.id === value);

  useEffect(() => {
    const onDown = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);
  useEffect(() => list.current?.children[active]?.scrollIntoView({ block: "nearest" }), [active]);

  const show = () => { setQ(""); setActive(0); setOpen(true); };
  // Back to the field, so the keyboard carries on from here.
  const close = () => { setOpen(false); setTimeout(() => button.current?.focus()); };
  const choose = (id: string) => { onChange(id); close(); };

  return (
    <div ref={box} className={clsx("relative", className)}>
      {open ? (
        <input autoFocus value={q} role="combobox" aria-expanded aria-controls={listId} aria-label="Search suppliers" placeholder="Search name, phone or TRN…"
          aria-activedescendant={found[active] ? `${listId}-${active}` : undefined}
          onChange={(e) => { setQ(e.target.value); setActive(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.max(Math.min(a + 1, found.length - 1), 0)));
            if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(a - 1, 0)));
            if (e.key === "Enter") { e.preventDefault(); if (found[active]) choose(found[active].id); }
            // Only the list closes, not the window it's in.
            if (e.key === "Escape") (e.stopPropagation(), close());
            if (e.key === "Tab") setOpen(false);
          }}
          className="h-9 w-full rounded-md border border-brand-700 bg-white px-2.5 text-sm ring-2 ring-brand/40 outline-none" />
      ) : (
        <button ref={button} type="button" disabled={disabled} aria-label={label} aria-haspopup="listbox" onClick={show}
          className="flex h-9 w-full items-center justify-between rounded-md border border-zinc-300 bg-white px-2.5 text-left text-sm shadow-xs hover:border-zinc-400 focus:border-brand-700 focus:ring-2 focus:ring-brand/40 focus:outline-none disabled:bg-zinc-50 disabled:text-zinc-500">
          <span className={clsx("truncate", !chosen && "text-zinc-500")}>{chosen?.name ?? none}</span>
          <ChevronsUpDown className="size-4 shrink-0 text-zinc-400" />
        </button>
      )}
      {open && (
        <ul ref={list} id={listId} role="listbox" aria-label="Suppliers" className="absolute z-40 mt-1 max-h-72 w-full min-w-56 overflow-y-auto rounded-md border border-zinc-200 bg-white py-1 shadow-lg">
          {found.map((s, i) => (
            <li key={s.id || "none"} id={`${listId}-${i}`} role="option" aria-selected={s.id === value} onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => { e.preventDefault(); choose(s.id); }}
              className={clsx("flex cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-sm", i === active && "bg-brand-50")}>
              <span className={clsx("truncate", s.id ? "font-medium" : "text-zinc-600")}>{s.name}</span>
              {s.phone && <span className="shrink-0 text-xs text-zinc-500">{s.phone}</span>}
            </li>
          ))}
          {found.length === 0 && <li className="px-3 py-2 text-sm text-zinc-500">No suppliers found</li>}
        </ul>
      )}
    </div>
  );
}
