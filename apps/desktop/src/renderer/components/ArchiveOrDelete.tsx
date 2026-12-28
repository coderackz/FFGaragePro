import { useState } from "react";
import { toast } from "sonner";
import { del, post } from "../lib/api";
import { formatAED } from "../lib/format";
import type { Customer, Vehicle } from "../lib/types";
import { useApi } from "../lib/useApi";
import { ConfirmModal } from "./ConfirmModal";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Takes a customer, or one of their vehicles, off the lists: deleted for good with no history, archived with any
 * (the server decides the same way). A refusal ("Finish or cancel JC-00007 first") is shown as it is.
 */
export function ArchiveOrDelete({ target, onClose, onDone }: {
  target: { customerId: string; vehicleId?: string } | null; onClose: () => void; onDone: (did: "archive" | "delete") => void;
}) {
  const { data, error } = useApi<{ customer: Customer; vehicles: Vehicle[] }>(target ? `/api/customers/${target.customerId}` : null);
  const [busy, setBusy] = useState(false);
  // What was loaded for the one asked about before isn't this one's.
  if (!target || (!error && data?.customer.id !== target.customerId)) return null;
  const vehicle = target.vehicleId ? data?.vehicles.find((v) => v.id === target.vehicleId) : undefined;
  if (error || !data || (target.vehicleId && !vehicle)) {
    return <ConfirmModal open title="Not found" confirmLabel="OK" onConfirm={onClose} onClose={onClose}><p>{error ?? "It may have been removed on another PC."}</p></ConfirmModal>;
  }
  const { customer } = data;
  const name = vehicle?.plate ?? customer.name;
  const action = (vehicle ?? customer).hasHistory ? "archive" : "delete";
  const url = vehicle ? `/api/vehicles/${vehicle.id}` : `/api/customers/${customer.id}`;
  const theirs = data.vehicles.filter((v) => !v.archivedAt).length;
  const owes = customer.balanceFils ?? 0;

  const confirm = async () => {
    setBusy(true);
    try {
      await (action === "archive" ? post(`${url}/archive`) : del(url));
      toast.success(`${name} ${action === "archive" ? "archived" : "deleted"}`);
      onDone(action);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
      onClose();
    }
  };
  return (
    <ConfirmModal open title={`${action === "archive" ? "Archive" : "Delete"} ${name}`} confirmLabel={action === "archive" ? "Archive" : "Delete"}
      danger={action === "delete"} busy={busy} onConfirm={() => void confirm()} onClose={onClose}>
      {!vehicle && action === "archive" && (
        <>
          <p>{name} has history, so they can't be deleted.</p>
          <p>Archiving {name} {theirs ? `also archives ${plural(theirs, "vehicle")}. Their history stays.` : "hides them from lists and pickers. Their history stays."}</p>
          {owes > 0 && <p className="font-medium text-amber-800">{name} still owes {formatAED(owes)}.</p>}
        </>
      )}
      {!vehicle && action === "delete" && <p>{name} has no history, so {theirs ? `they and ${plural(theirs, "vehicle")}` : "they"} will be deleted for good.</p>}
      {vehicle && action === "archive" && <><p>{name} has history, so it can't be deleted.</p><p>Archiving {name} hides it from lists and pickers. Its history stays.</p></>}
      {vehicle && action === "delete" && <p>{name} has no history, so it will be deleted for good.</p>}
    </ConfirmModal>
  );
}
