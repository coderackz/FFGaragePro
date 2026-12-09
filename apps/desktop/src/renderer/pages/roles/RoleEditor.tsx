import { AREAS, RIGHTS, normalizePermissions, type Access, type AreaKey, type Right, type RolePermissions } from "@ffgp/shared";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button, Field, Input, Modal, NumberInput } from "../../components/ui";
import { patch, post } from "../../lib/api";
import type { RoleRow } from "../../lib/types";
import { LEVEL_LABEL } from "./summary";

interface Draft { name: string; permissions: RolePermissions; maxDiscountPct: number }

const blank: Draft = { name: "", permissions: { areas: {}, rights: [] }, maxDiscountPct: 0 };

/** New role (target.role null), Edit (target.role) or Copy (target.role with copy: true, named "Copy of …"). */
export function RoleEditor({ target, onClose, onSaved }: { target: { role: RoleRow | null; copy: boolean } | null; onClose: () => void; onSaved: () => void }) {
  const [draft, setDraft] = useState<Draft>(blank);
  const [busy, setBusy] = useState(false);
  const role = target?.role ?? null;
  const editingExisting = role !== null && !target?.copy;

  useEffect(() => {
    if (!target) return;
    setDraft(role ? { name: target.copy ? `Copy of ${role.name}` : role.name, permissions: normalizePermissions(role.permissions), maxDiscountPct: role.maxDiscountPct } : blank);
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps

  const setArea = (key: AreaKey, level: Access) =>
    setDraft((d) => ({
      ...d,
      permissions: {
        areas: { ...d.permissions.areas, [key]: level },
        // An area with no access can't keep the rights that need it.
        rights: level === "none" ? d.permissions.rights.filter((r) => RIGHTS.find((x) => x.key === r)?.needs !== key) : d.permissions.rights,
      },
    }));
  const setRight = (key: Right, on: boolean) =>
    setDraft((d) => ({
      ...d,
      permissions: normalizePermissions({ areas: d.permissions.areas, rights: on ? [...d.permissions.rights, key] : d.permissions.rights.filter((r) => r !== key) }),
    }));

  const save = async () => {
    setBusy(true);
    try {
      const body = { name: draft.name, permissions: draft.permissions, maxDiscountPct: draft.maxDiscountPct };
      if (editingExisting) await patch(`/api/roles/${role!.id}`, body);
      else await post("/api/roles", body);
      toast.success(editingExisting ? "Role updated" : "Role added");
      onSaved();
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      width="max-w-2xl"
      title={editingExisting ? `Edit ${role!.name}` : "New role"}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void save()}>Save</Button></>}
    >
      <div className="flex flex-col gap-5">
        <Field label="Name"><Input value={draft.name} maxLength={40} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus /></Field>

        <div>
          <h3 className="mb-1 text-[13px] font-medium text-zinc-700">What this role can open</h3>
          <div className="divide-y divide-zinc-100 rounded-md border border-zinc-200">
            {AREAS.map((a) => (
              <div key={a.key} className="flex items-start justify-between gap-4 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-sm font-medium">{a.label}</div>
                  <div className="text-xs text-zinc-500">{a.covers}</div>
                </div>
                <div role="radiogroup" aria-label={a.label} className="flex shrink-0 gap-3 pt-0.5 text-sm">
                  {a.levels.map((level) => (
                    <label key={level} className="flex items-center gap-1.5">
                      <input type="radio" name={`area-${a.key}`} checked={(draft.permissions.areas[a.key] ?? "none") === level} onChange={() => setArea(a.key, level)} />
                      {LEVEL_LABEL[level]}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div>
          <h3 className="mb-1 text-[13px] font-medium text-zinc-700">Also allowed to</h3>
          <div className="grid grid-cols-1 gap-1.5">
            {RIGHTS.map((r) => (
              <label key={r.key} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.permissions.rights.includes(r.key)} onChange={(e) => setRight(r.key, e.target.checked)} />
                {r.label}
              </label>
            ))}
          </div>
        </div>

        <Field label="Maximum discount (%)" hint="Anything above this needs approval from someone allowed to give it." className="w-56">
          <NumberInput value={draft.maxDiscountPct} min={0} step={1} onChange={(n) => setDraft({ ...draft, maxDiscountPct: Math.min(100, n) })} />
        </Field>
      </div>
    </Modal>
  );
}
