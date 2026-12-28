import { Plus, Truck } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { SupplierFormModal } from "../components/inventoryForms";
import { Badge, Button, Card, Empty, PageHeader, SearchInput, Table } from "../components/ui";
import { useAuth } from "../lib/auth";
import { findSuppliers } from "../lib/suppliers";
import type { Supplier } from "../lib/types";
import { useApi } from "../lib/useApi";

export function SuppliersPage() {
  const { can, canSee } = useAuth();
  const { data, loading, reload } = useApi<{ suppliers: Supplier[] }>("/api/suppliers");
  const [editing, setEditing] = useState<{ supplier: Supplier | null } | null>(null);
  const canEdit = can("purchases.manage");
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const suppliers = findSuppliers(data?.suppliers ?? [], q);

  return (
    <>
      <PageHeader title="Suppliers" subtitle="Where you buy parts"
        actions={canEdit && <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEditing({ supplier: null })}>New supplier</Button>} />
      <div className="mb-3"><SearchInput value={q} onChange={setQ} placeholder="Search name, phone, email or TRN" /></div>
      <Card padded={false}>
        <Table
          rows={suppliers}
          rowKey={(s) => s.id}
          // Those who pay suppliers open the supplier's page (balance, bills, payments); others edit the details.
          onRowClick={canSee("payables.view") ? (s) => navigate(`/suppliers/${s.id}`) : canEdit ? (s) => setEditing({ supplier: s }) : undefined}
          empty={!loading && <Empty icon={<Truck className="size-10" />} title={q.trim() ? "No matching suppliers" : "No suppliers yet"} />}
          columns={[
            { header: "Name", cell: (s) => <span className="flex items-center gap-2 font-medium">{s.name}{s.isFleetfix && <Badge tone="brand">Fleet Fix</Badge>}</span> },
            { header: "Phone", cell: (s) => s.phone ?? "—" },
            { header: "Email", cell: (s) => s.email ?? "—" },
            { header: "TRN", cell: (s) => <span className="font-mono text-[13px]">{s.trn ?? "—"}</span> },
          ]}
        />
      </Card>
      <SupplierFormModal open={editing !== null} supplier={editing?.supplier} onClose={() => setEditing(null)} onSaved={() => void reload()} />
    </>
  );
}
