import { ArrowLeft, Car, FileText, Pencil, Plus, Wrench } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Link, useNavigate, useParams } from "react-router";
import { DOC_LABELS } from "@ffgp/shared";
import { AccountCard } from "../components/AccountCard";
import { ContactsPanel } from "../components/ContactsPanel";
import { MessageLog } from "../components/MessageLog";
import { ConfirmModal } from "../components/ConfirmModal";
import { CustomerFormModal, VehicleFormModal } from "../components/forms";
import { VehicleHistoryModal } from "../components/VehicleHistoryModal";
import { Badge, Button, Card, Empty, PageHeader, Spinner, StatusBadge, Table } from "../components/ui";
import { formatAED, formatDate, formatKm, vehicleLabel } from "../lib/format";
import type { Customer, DocumentSummary, Vehicle } from "../lib/types";
import { useAuth } from "../lib/auth";
import { del, post } from "../lib/api";
import { useApi } from "../lib/useApi";

export function CustomerPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can, canSee } = useAuth();
  const { data, reload, error } = useApi<{ customer: Customer; vehicles: Vehicle[] }>(`/api/customers/${id}`);
  // The customer's estimates, job cards and invoices: the kinds the user's role opens (the server lists only those).
  const seesDocs = canSee("jobs.view") || canSee("invoices.view") || canSee("payments.view");
  const docs = useApi<{ documents: DocumentSummary[] }>(seesDocs ? `/api/documents?customerId=${id}&cancelled=show` : null);
  const editsCustomer = can("customers.edit");
  const [editing, setEditing] = useState(false);
  const [vehicleModal, setVehicleModal] = useState<{ vehicle: Vehicle | null } | null>(null);
  const [tab, setTab] = useState<Tab>("history");
  const [history, setHistory] = useState<Vehicle | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "customer" | "vehicle"; vehicle?: Vehicle; action: "archive" | "delete" } | null>(null);
  const [busy, setBusy] = useState(false);

  if (error) return <Empty title="Customer not found">{error}</Empty>;
  if (!data) return <Spinner />;
  const { customer, vehicles } = data;
  const archived = !!customer.archivedAt;
  const liveVehicles = vehicles.filter((v) => !v.archivedAt);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  /** Archive, restore or delete; a refusal ("Finish or cancel JC-00007 first") is shown as it is. */
  const run = async (what: () => Promise<unknown>, done: string, then?: () => void) => {
    setBusy(true);
    try {
      await what();
      toast.success(done);
      then ? then() : await reload();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };
  const restoreVehicle = (v: Vehicle) => void run(() => post(`/api/vehicles/${v.id}/restore`), `${v.plate} restored`);
  const confirmed = () => {
    if (!confirm) return;
    const v = confirm.vehicle;
    if (confirm.kind === "vehicle" && v) return void run(() => (confirm.action === "archive" ? post(`/api/vehicles/${v.id}/archive`) : del(`/api/vehicles/${v.id}`)), confirm.action === "archive" ? `${v.plate} archived` : `${v.plate} deleted`);
    if (confirm.action === "archive") return void run(() => post(`/api/customers/${customer.id}/archive`), `${customer.name} archived`);
    void run(() => del(`/api/customers/${customer.id}`), `${customer.name} deleted`, () => navigate("/customers"));
  };
  const owes = customer.balanceFils ?? 0;

  return (
    <>
      <PageHeader
        back={<Link to="/customers" className="mb-1 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-800"><ArrowLeft className="size-3.5" /> Customers</Link>}
        title={customer.name}
        subtitle={<span className="flex items-center gap-2"><Badge>{customer.kind === "company" ? "Company" : "Individual"}</Badge>{archived && <Badge>Archived</Badge>}{customer.phone}</span>}
        actions={
          <>
            {editsCustomer && <Button icon={<Pencil className="size-4" />} onClick={() => setEditing(true)}>Edit</Button>}
            {editsCustomer && (archived
              ? <Button busy={busy} onClick={() => void run(() => post(`/api/customers/${customer.id}/restore`), `${customer.name} restored`)}>Restore</Button>
              : <Button onClick={() => setConfirm({ kind: "customer", action: customer.hasHistory ? "archive" : "delete" })}>{customer.hasHistory ? "Archive" : "Delete"}</Button>)}
            {can("jobs.edit") && !archived && (
              <>
                <Button icon={<FileText className="size-4" />} onClick={() => navigate(`/documents/new/estimate?customerId=${customer.id}`)}>New estimate</Button>
                <Button variant="primary" icon={<Wrench className="size-4" />} onClick={() => navigate(`/documents/new/jobcard?customerId=${customer.id}`)}>New job card</Button>
              </>
            )}
          </>
        }
      />
      <div className="grid grid-cols-3 gap-5">
        <Card title="Details" className="col-span-1">
          <dl className="grid grid-cols-[90px_1fr] gap-y-2 text-sm">
            <dt className="text-zinc-500">Phone</dt><dd>{customer.phone ?? "—"}</dd>
            <dt className="text-zinc-500">Email</dt><dd className="truncate">{customer.email ?? "—"}</dd>
            {customer.kind === "company" && (<><dt className="text-zinc-500">TRN</dt><dd className="font-mono text-[13px]">{customer.trn ?? "—"}</dd></>)}
            <dt className="text-zinc-500">Address</dt><dd className="whitespace-pre-line">{customer.address ?? "—"}</dd>
            {customer.notes && (<><dt className="text-zinc-500">Notes</dt><dd className="whitespace-pre-line">{customer.notes}</dd></>)}
            <dt className="text-zinc-500">Since</dt><dd>{formatDate(customer.createdAt)}</dd>
          </dl>
        </Card>
        <Card title={`Vehicles (${vehicles.length})`} className="col-span-2" padded={false} actions={editsCustomer && !archived && <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setVehicleModal({ vehicle: null })}>Add vehicle</Button>}>
          <Table
            rows={vehicles}
            rowKey={(v) => v.id}
            onRowClick={editsCustomer ? (v) => setVehicleModal({ vehicle: v }) : undefined}
            empty={<Empty icon={<Car className="size-9" />} title="No vehicles yet" />}
            columns={[
              { header: "Plate", cell: (v) => <span className="inline-flex items-center gap-2"><span className="font-mono font-medium">{v.plate}</span>{v.archivedAt && <Badge>Archived</Badge>}</span> },
              { header: "Vehicle", cell: vehicleLabel },
              { header: "Colour", cell: (v) => v.colour ?? "—" },
              { header: "Odometer", cell: (v) => formatKm(v.odometer), align: "right" },
              { header: "", className: "w-px whitespace-nowrap", cell: (v) => (
                <span className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                  <Button size="sm" aria-label={`History ${v.plate}`} onClick={() => setHistory(v)}>History</Button>
                  {editsCustomer && <Button size="sm" aria-label={`Edit ${v.plate}`} onClick={() => setVehicleModal({ vehicle: v })}>Edit</Button>}
                  {editsCustomer && (v.archivedAt
                    ? <Button size="sm" aria-label={`Restore ${v.plate}`} disabled={busy} onClick={() => restoreVehicle(v)}>Restore</Button>
                    : <Button size="sm" aria-label={`${v.hasHistory ? "Archive" : "Delete"} ${v.plate}`} onClick={() => setConfirm({ kind: "vehicle", vehicle: v, action: v.hasHistory ? "archive" : "delete" })}>{v.hasHistory ? "Archive" : "Delete"}</Button>)}
                </span>
              ) },
            ]}
          />
        </Card>
        {/* Receipts and statements are Customer payments. */}
        {canSee("payments.view") && <AccountCard customer={customer} onChanged={() => { void reload(); void docs.reload(); }} />}
        <Card title={<Tabs value={tab} onChange={setTab} />} className="col-span-3" padded={false}>
          {tab === "contacts" && <ContactsPanel customerId={customer.id} canEdit={editsCustomer} />}
          {tab === "messages" && <MessageLog customerId={customer.id} />}
          {tab === "history" && <Table
            rows={docs.data?.documents ?? []}
            rowKey={(d) => d.id}
            onRowClick={(d) => navigate(`/documents/${d.id}`)}
            empty={<Empty title="No estimates, job cards or invoices yet" />}
            columns={[
              { header: "Number", cell: (d) => <span className="font-mono font-medium">{d.number}</span> },
              { header: "Type", cell: (d) => DOC_LABELS[d.type] },
              { header: "Date", cell: (d) => formatDate(d.createdAt) },
              { header: "Vehicle", cell: (d) => <span className="font-mono text-[13px]">{d.plate ?? "—"}</span> },
              { header: "Status", cell: (d) => <StatusBadge status={d.status} cancelled={!!d.cancelled} /> },
              { header: "Total", cell: (d) => formatAED(d.grossFils), align: "right" },
            ]}
          />}
        </Card>
      </div>
      <CustomerFormModal open={editing} customer={customer} onClose={() => setEditing(false)} onSaved={() => void reload()} />
      <VehicleFormModal open={vehicleModal !== null} vehicle={vehicleModal?.vehicle} customerId={customer.id} ownerName={customer.name} onClose={() => setVehicleModal(null)} onSaved={() => void reload()} />
      <VehicleHistoryModal vehicle={history} onClose={() => setHistory(null)} />
      <ConfirmModal
        open={confirm !== null}
        title={confirm?.action === "delete" ? `Delete ${confirm.vehicle?.plate ?? customer.name}` : `Archive ${confirm?.vehicle?.plate ?? customer.name}`}
        confirmLabel={confirm?.action === "delete" ? "Delete" : "Archive"}
        danger={confirm?.action === "delete"}
        busy={busy}
        onConfirm={confirmed}
        onClose={() => setConfirm(null)}
      >
        {confirm?.kind === "customer" && confirm.action === "archive" && (
          <>
            <p>Archiving {customer.name} {liveVehicles.length ? `also archives ${plural(liveVehicles.length, "vehicle")}. Their history stays.` : "hides them from lists and pickers. Their history stays."}</p>
            {owes > 0 && <p className="font-medium text-amber-800">{customer.name} still owes {formatAED(owes)}.</p>}
          </>
        )}
        {confirm?.kind === "customer" && confirm.action === "delete" && <p>{customer.name} has no history, so {liveVehicles.length ? `they and ${plural(liveVehicles.length, "vehicle")}` : "they"} will be deleted for good.</p>}
        {confirm?.kind === "vehicle" && confirm.action === "archive" && <p>Archiving {confirm.vehicle?.plate} hides it from lists and pickers. Its history stays.</p>}
        {confirm?.kind === "vehicle" && confirm.action === "delete" && <p>{confirm.vehicle?.plate} has no history, so it will be deleted for good.</p>}
      </ConfirmModal>
    </>
  );
}

type Tab = "history" | "contacts" | "messages";
const TABS: { value: Tab; label: string }[] = [
  { value: "history", label: "History" },
  { value: "contacts", label: "Contacts" },
  { value: "messages", label: "Messages" },
];

function Tabs({ value, onChange }: { value: Tab; onChange: (t: Tab) => void }) {
  return (
    <div role="tablist" aria-label="Customer" className="-my-1 flex gap-1">
      {TABS.map((t) => (
        <button
          key={t.value}
          type="button"
          role="tab"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={value === t.value ? "rounded-md bg-zinc-100 px-2.5 py-1 text-sm font-medium text-zinc-900" : "rounded-md px-2.5 py-1 text-sm text-zinc-600 hover:text-zinc-900"}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
