import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Segmented } from "../components/Segmented";
import { Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Table } from "../components/ui";
import { PasswordField, passwordsMatch } from "../components/fields";
import { patch, post } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatDate } from "../lib/format";
import type { RoleRow, UserRow } from "../lib/types";
import { useApi } from "../lib/useApi";
import { RolesTab } from "./roles/RolesTab";
import { roleSummary } from "./roles/summary";

export function UsersPage({ back }: { back?: ReactNode } = {}) {
  const { user: me } = useAuth();
  const { data, reload } = useApi<{ users: UserRow[] }>("/api/users");
  const { data: roleData, reload: reloadRoles } = useApi<{ roles: RoleRow[] }>("/api/roles");
  const [editing, setEditing] = useState<UserRow | "new" | null>(null);
  const [tab, setTab] = useState<"users" | "roles">("users");
  const roles = roleData?.roles ?? [];
  const roleName = (id: string) => roles.find((r) => r.id === id)?.name ?? (roleData ? "Role removed" : "");

  return (
    <>
      <PageHeader title="Users & roles" subtitle="Everyone who signs in to this garage" back={back} actions={tab === "users" ? <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEditing("new")}>Add user</Button> : undefined} />
      <div className="mb-3"><Segmented label="Users or roles" value={tab} onChange={setTab} options={[["users", "Users"], ["roles", "Roles"]]} /></div>
      {tab === "roles" ? <RolesTab roles={roles} reload={() => { void reloadRoles(); void reload(); }} /> : (
      <Card padded={false}>
        <Table
          rows={data?.users ?? []}
          rowKey={(u) => u.id}
          onRowClick={(u) => setEditing(u)}
          columns={[
            { header: "Name", cell: (u) => <span className="font-medium">{u.name}{u.id === me?.id && <span className="ml-2 text-xs text-zinc-400">(you)</span>}</span> },
            { header: "Username", cell: (u) => <span className="font-mono text-[13px]">{u.username}</span> },
            { header: "Role", cell: (u) => <Badge tone={u.role === "owner" ? "brand" : "zinc"}>{roleName(u.role)}</Badge> },
            { header: "Status", cell: (u) => (u.active ? "Active" : <Badge tone="red">Disabled</Badge>) },
            { header: "Added", cell: (u) => formatDate(u.createdAt) },
          ]}
        />
      </Card>
      )}
      <UserModal user={editing} roles={roles} onClose={() => setEditing(null)} onSaved={() => { void reload(); void reloadRoles(); }} />
    </>
  );
}

function UserModal({ user, roles, onClose, onSaved }: { user: UserRow | "new" | null; roles: RoleRow[]; onClose: () => void; onSaved: () => void }) {
  const isNew = user === "new";
  const existing = user && user !== "new" ? user : null;
  const [form, setForm] = useState({ name: "", username: "", role: "advisor" as string, password: "", confirm: "", active: true });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (user) setForm(existing ? { name: existing.name, username: existing.username, role: existing.role, password: "", confirm: "", active: existing.active } : { name: "", username: "", role: roles.some((r) => r.id === "advisor") ? "advisor" : (roles.find((r) => !r.owner)?.id ?? "advisor"), password: "", confirm: "", active: true });
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if ((isNew || form.password) && form.password !== form.confirm) {
      return void toast.error(form.confirm ? "The passwords don't match" : "Type the password again to confirm it");
    }
    setBusy(true);
    try {
      if (isNew) await post("/api/users", { name: form.name, username: form.username, role: form.role, password: form.password });
      else await patch(`/api/users/${existing!.id}`, { name: form.name, ...(form.role !== existing!.role ? { role: form.role } : {}), active: form.active, ...(form.password ? { password: form.password } : {}) });
      toast.success(isNew ? "User added" : "User updated");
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
      open={user !== null}
      onClose={onClose}
      title={isNew ? "Add user" : `Edit ${existing?.name}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void save()}>Save</Button></>}
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></Field>
        <Field label="Username"><Input value={form.username} disabled={!isNew} onChange={(e) => setForm({ ...form, username: e.target.value })} /></Field>
        <Field label="Role" hint={roleSummary(roles.find((r) => r.id === form.role))} className="col-span-2">
          <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            {!roles.some((r) => r.id === form.role) && <option value={form.role}>Role removed — choose one</option>}
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Select>
        </Field>
        <PasswordField label={isNew ? "Password" : "New password"} hint={isNew ? "At least 8 characters." : "Leave blank to keep the current password."}
          value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
        {(isNew || form.password) && (
          <PasswordField label="Confirm password" {...passwordsMatch(form.password, form.confirm)} value={form.confirm}
            onChange={(e) => setForm({ ...form, confirm: e.target.value })} autoComplete="new-password" />
        )}
        {!isNew && (
          <Field label="Access">
            <Select value={form.active ? "1" : "0"} onChange={(e) => setForm({ ...form, active: e.target.value === "1" })}>
              <option value="1">Can sign in</option>
              <option value="0">Disabled</option>
            </Select>
          </Field>
        )}
      </div>
    </Modal>
  );
}
