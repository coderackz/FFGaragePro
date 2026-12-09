import { Plus, Users } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { CustomerFormModal } from "../components/forms";
import { ShowMore, usePageLimit } from "../components/ShowMore";
import { Badge, Button, Card, Empty, PageHeader, SearchInput, Spinner, Table } from "../components/ui";
import { useAuth } from "../lib/auth";
import type { Customer } from "../lib/types";
import { useApi, useDebounced } from "../lib/useApi";

export function CustomersPage() {
  const [q, setQ] = useState("");
  const query = useDebounced(q);
  const [limit, showMore] = usePageLimit(query);
  const [showArchived, setShowArchived] = useState(false);
  const { data, loading } = useApi<{ customers: Customer[]; more: boolean }>(`/api/customers?q=${encodeURIComponent(query)}&limit=${limit}&archived=${showArchived ? "show" : "hide"}`);
  const [creating, setCreating] = useState(false);
  const { can } = useAuth();
  const navigate = useNavigate();

  return (
    <>
      <PageHeader title="Customers" subtitle="People and companies you work for" actions={can("customers.edit") && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>New customer</Button>} />
      <div className="mb-3 flex items-center gap-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search name, phone or plate" />
        {loading && <Spinner className="size-4 text-zinc-400" />}
        <label className="flex items-center gap-2 text-[13px] text-zinc-600"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} className="size-4 accent-zinc-900" /> Show archived</label>
      </div>
      <Card padded={false}>
        <Table
          rows={data?.customers ?? []}
          rowKey={(c) => c.id}
          onRowClick={(c) => navigate(`/customers/${c.id}`)}
          empty={!loading && <Empty icon={<Users className="size-10" />} title={q ? "No matching customers" : "No customers yet"}>{q ? "Try a phone number or plate." : "Add your first customer to start an estimate or job card."}</Empty>}
          columns={[
            { header: "Name", cell: (c) => <span className="inline-flex items-center gap-2"><span className="font-medium">{c.name}</span>{c.archivedAt && <Badge>Archived</Badge>}</span> },
            { header: "Type", cell: (c) => <Badge>{c.kind === "company" ? "Company" : "Individual"}</Badge> },
            { header: "Phone", cell: (c) => c.phone ?? "—" },
            { header: "Vehicles", cell: (c) => <span className="font-mono text-[13px]">{c.plates?.join(", ") || "—"}</span> },
          ]}
        />
        <ShowMore more={data?.more} loading={loading} shown={data?.customers.length ?? 0} onMore={showMore} />
      </Card>
      <CustomerFormModal open={creating} onClose={() => setCreating(false)} onSaved={(c) => navigate(`/customers/${c.id}`)} />
    </>
  );
}
