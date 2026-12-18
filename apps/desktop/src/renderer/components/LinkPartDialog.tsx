import { useEffect, useState } from "react";
import { toast } from "sonner";
import { get } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { Part } from "../lib/types";
import { PartFormModal } from "./inventoryForms";
import { Button, Input, Modal } from "./ui";

/** The longest word (3+ letters) of a typed line: a second try when the whole text finds nothing. */
const longestWord = (text: string) => text.split(/[^\p{L}\p{N}-]+/u).filter((w) => w.length >= 3).sort((a, b) => b.length - a.length)[0] ?? "";

async function search(q: string): Promise<Part[]> {
  if (!q.trim()) return [];
  // A kit isn't bought as one part (its parts are), so it isn't offered.
  return (await get<{ parts: Part[] }>(`/api/parts?active=1&limit=6&q=${encodeURIComponent(q.trim())}`)).parts.filter((p) => !p.isKit).slice(0, 5);
}

/**
 * "Add to catalogue" for a typed purchase order line: a part that looks like it ("Did you mean"), any other part found
 * by searching, or a new part filled in from the line. The part chosen goes to `onPicked`.
 */
export function LinkPartDialog({ open, description, supplierId, onClose, onPicked }: {
  open: boolean; description: string; supplierId: string | null; onClose: () => void; onPicked: (part: Part) => void | Promise<void>;
}) {
  const { can } = useAuth();
  const [query, setQuery] = useState("");
  const [parts, setParts] = useState<Part[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCreating(false);
    setParts(null);
    let live = true;
    void (async () => {
      let found = await search(description).catch(() => []);
      if (!found.length) found = await search(longestWord(description)).catch(() => []);
      if (live) setParts(found);
    })();
    return () => { live = false; };
  }, [open, description]);

  useEffect(() => {
    if (!open || !query.trim()) return;
    let live = true;
    const t = setTimeout(() => void search(query).then((p) => live && setParts(p), () => undefined), 250);
    return () => { live = false; clearTimeout(t); };
  }, [open, query]);

  const pick = async (part: Part) => {
    setBusy(part.id);
    try {
      await onPicked(part);
      onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Modal open={open && !creating} onClose={onClose} title="Add to the catalogue"
        footer={<>
          <Button onClick={onClose}>Cancel</Button>
          {can("inventory.edit") && <Button variant="primary" onClick={() => setCreating(true)}>New part</Button>}
        </>}>
        <p className="mb-3 text-sm text-zinc-600">“{description}” isn’t a catalogue part yet. Use one that’s already there, or make a new one.</p>
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Part number or name" aria-label="Search parts" className="mb-3" />
        <div className="text-xs font-medium text-zinc-500">{query.trim() ? "Found" : "Did you mean"}</div>
        {parts === null ? <div className="py-3 text-sm text-zinc-400">Looking…</div> : parts.length === 0 ? (
          <div className="py-3 text-sm text-zinc-500">No part like it in the catalogue.</div>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {parts.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span><span className="font-mono text-[13px]">{p.partNo}</span> · {p.name}{p.brand ? ` · ${p.brand}` : ""}</span>
                <Button size="sm" busy={busy === p.id} onClick={() => void pick(p)}>Use this</Button>
              </li>
            ))}
          </ul>
        )}
      </Modal>
      <PartFormModal open={open && creating} prefill={{ name: description, preferredSupplierId: supplierId }}
        onClose={() => setCreating(false)} onSaved={(p) => void pick(p)} />
    </>
  );
}
