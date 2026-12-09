import { Copy, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button, Card, Table } from "../../components/ui";
import { del } from "../../lib/api";
import type { RoleRow } from "../../lib/types";
import { RoleEditor } from "./RoleEditor";
import { roleSummary } from "./summary";

export function RolesTab({ roles, reload }: { roles: RoleRow[]; reload: () => void }) {
  const [editing, setEditing] = useState<{ role: RoleRow | null; copy: boolean } | null>(null);

  const remove = async (role: RoleRow) => {
    if (!window.confirm(`Delete the role "${role.name}"?`)) return;
    try {
      await del(`/api/roles/${role.id}`);
      toast.success("Role deleted");
      reload();
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  return (
    <>
      <div className="mb-3 flex justify-end">
        <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEditing({ role: null, copy: false })}>New role</Button>
      </div>
      <Card padded={false}>
        <Table
          rows={roles}
          rowKey={(r) => r.id}
          columns={[
            { header: "Name", cell: (r) => (
              <div>
                <div className="font-medium">{r.name}</div>
                <div className="text-xs text-zinc-500">{r.owner ? "Everything — can't be changed" : roleSummary(r)}</div>
              </div>
            ) },
            { header: "Users", cell: (r) => r.userCount, className: "w-24" },
            { header: "Actions", className: "w-64", cell: (r) => r.owner ? null : (
              <div className="flex gap-2">
                <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setEditing({ role: r, copy: false })}>Edit</Button>
                <Button size="sm" icon={<Copy className="size-3.5" />} onClick={() => setEditing({ role: r, copy: true })}>Copy</Button>
                <span title={r.userCount > 0 ? `${r.userCount === 1 ? "1 user has" : `${r.userCount} users have`} this role — give them another role first` : undefined}>
                  <Button size="sm" icon={<Trash2 className="size-3.5" />} disabled={r.userCount > 0} onClick={() => void remove(r)}>Delete</Button>
                </span>
              </div>
            ) },
          ]}
        />
      </Card>
      <RoleEditor target={editing} onClose={() => setEditing(null)} onSaved={reload} />
    </>
  );
}
