import clsx from "clsx";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { checkEmail, checkOdometer, checkPhone, checkPlate, checkTrn, checkYear, EMPTY_ADDRESS, filsToInput, isWalkInName, parseAED, type VehicleFileKind } from "@ffgp/shared";
import { patch, post, put } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { Customer, Vehicle } from "../lib/types";
import { CustomerPicker } from "./CustomerPicker";
import { forgetGarageNames, MakeModelFields } from "./MakeModelFields";
import { MulkiyaPhotos, type Photo } from "./MulkiyaPhotos";
import { Button, Field, Input, Modal, MoneyInput, Select, Textarea } from "./ui";
import { AddressFields, EmailField, firstProblem, OdometerField, PhoneField, PlateField, TrnField, VinField, YearField } from "./fields";

const emptyCustomer = {
  kind: "individual" as Customer["kind"], name: "", phone: "", email: "", trn: "", addressParts: EMPTY_ADDRESS, notes: "",
};
const emptyCredit = { creditAllowed: false, creditLimitFils: 0, termsDays: "", discountPct: "", lpoRequired: false, openingBalance: "", openingBalanceDate: "" };
const creditOf = (c: Customer) => ({
  creditAllowed: !!c.creditAllowed, creditLimitFils: c.creditLimitFils ?? 0, termsDays: c.termsDays == null ? "" : String(c.termsDays),
  discountPct: c.discountPct ? String(c.discountPct) : "", lpoRequired: !!c.lpoRequired,
  openingBalance: c.openingBalanceFils ? filsToInput(c.openingBalanceFils) : "", openingBalanceDate: c.openingBalanceDate ?? "",
});

export function CustomerFormModal({ open, customer, initialName, initialPhone, onClose, onSaved }: { open: boolean; customer?: Customer | null; initialName?: string; initialPhone?: string; onClose: () => void; onSaved: (c: Customer) => void }) {
  const { can } = useAuth();
  // Credit terms are the Owner's or an Accountant's to set (the server checks too).
  const canCredit = can("payments.record");
  const [form, setForm] = useState(emptyCustomer);
  const [credit, setCredit] = useState(emptyCredit);
  // A walk-in (counter) customer: a new one named Cash, Walk-in… starts ticked, until the tick is changed by hand.
  const [walkIn, setWalkIn] = useState(false);
  const [walkInTouched, setWalkInTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setWalkIn(customer ? !!customer.walkIn : isWalkInName(initialName ?? ""));
    setWalkInTouched(false);
    setForm(customer
      ? {
          kind: customer.kind, name: customer.name, phone: customer.phone ?? "", email: customer.email ?? "", trn: customer.trn ?? "", addressParts: customer.addressParts ?? EMPTY_ADDRESS,
          notes: customer.notes ?? "",
        }
      : { ...emptyCustomer, name: initialName ?? "", phone: initialPhone ?? "" });
    setCredit(customer ? creditOf(customer) : emptyCredit);
  }, [open, customer, initialName, initialPhone]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const opening = credit.openingBalance.trim() ? parseAED(credit.openingBalance) : 0;
    if (opening === null) return void toast.error("The opening balance isn't a number");
    const problem = firstProblem([
      [customer?.phone, form.phone, checkPhone], [customer?.email, form.email, checkEmail], [customer?.trn, form.kind === "company" ? form.trn : customer?.trn, checkTrn],
    ]);
    if (problem) return void toast.error(problem);
    const body = canCredit
      ? {
          ...form, walkIn, creditAllowed: credit.creditAllowed, creditLimitFils: credit.creditLimitFils,
          termsDays: credit.termsDays.trim() ? Number(credit.termsDays) : null, discountPct: credit.discountPct.trim() ? Number(credit.discountPct) : 0,
          lpoRequired: credit.lpoRequired, openingBalanceFils: opening, openingBalanceDate: opening ? credit.openingBalanceDate || null : null,
        }
      : { ...form, walkIn };
    setBusy(true);
    try {
      const res = customer ? await patch<{ customer: Customer }>(`/api/customers/${customer.id}`, body) : await post<{ customer: Customer }>("/api/customers", body);
      toast.success(customer ? "Customer updated" : "Customer added");
      onSaved(res.customer);
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const f = (k: Exclude<keyof typeof form, "addressParts">) => ({ value: form[k], onChange: (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value }) });
  const box = (k: "phone" | "email" | "trn") => ({ value: form[k], onChange: (v: string) => setForm((x) => ({ ...x, [k]: v })) });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={customer ? "Edit customer" : "New customer"}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="customer-form" busy={busy}>Save customer</Button>
        </>
      }
    >
      <form id="customer-form" onSubmit={submit} className="grid grid-cols-2 gap-4">
        <Field label="Type">
          <Select {...f("kind")}>
            <option value="individual">Individual</option>
            <option value="company">Company</option>
          </Select>
        </Field>
        <Field label={form.kind === "company" ? "Company name" : "Full name"}>
          <Input value={form.name} required autoFocus onChange={(e) => {
            const name = e.target.value;
            setForm((x) => ({ ...x, name }));
            if (!customer && !walkInTouched) setWalkIn(isWalkInName(name));
          }} />
        </Field>
        <PhoneField label="Mobile / phone" before={customer?.phone} {...box("phone")} />
        <EmailField label="Email" before={customer?.email} {...box("email")} />
        {form.kind === "company" && (
          <TrnField label="Customer TRN" hint="Shown on tax invoices." className="col-span-2" before={customer?.trn} {...box("trn")} />
        )}
        <AddressFields className="col-span-2" value={form.addressParts} onChange={(addressParts) => setForm((x) => ({ ...x, addressParts }))} />
        <Field label="Notes" className="col-span-2">
          <Textarea {...f("notes")} rows={2} className="min-h-0" />
        </Field>
        <label className="col-span-2 flex items-start gap-2 text-sm">
          <input type="checkbox" checked={walkIn} onChange={(e) => { setWalkIn(e.target.checked); setWalkInTouched(true); }} className="mt-0.5 size-4 accent-zinc-900" aria-label="Walk-in (counter) customer" />
          <span>
            <span className="block font-medium text-zinc-900">Walk-in (counter) customer</span>
            <span className="block text-zinc-600">Pays at the counter. A cancelled invoice is refunded, never left as credit.</span>
          </span>
        </label>
        {canCredit && (
          <div className="col-span-2 rounded-lg border border-zinc-200 p-3" data-testid="credit-terms">
            <button
              type="button" role="switch" aria-checked={credit.creditAllowed}
              onClick={() => setCredit({ ...credit, creditAllowed: !credit.creditAllowed })}
              className="flex w-full items-center justify-between gap-3 text-left text-sm"
            >
              <span>
                <span className="block font-semibold text-zinc-900">Credit customer</span>
                <span className="block text-zinc-600">Pays later, by its payment terms</span>
              </span>
              <span className={clsx("relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors", credit.creditAllowed ? "bg-brand-700" : "bg-zinc-300")}>
                <span className={clsx("absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow transition-transform", credit.creditAllowed && "translate-x-5")} />
              </span>
            </button>
            {credit.creditAllowed && (
            <div className="mt-3 grid grid-cols-2 gap-3">
              <Field label="Credit limit (AED)" hint="0 = no limit">
                <MoneyInput fils={credit.creditLimitFils} onChange={(v) => setCredit({ ...credit, creditLimitFils: v })} aria-label="Credit limit" />
              </Field>
              <Field label="Payment terms (days)" hint="Blank = the garage's default">
                <Input inputMode="numeric" value={credit.termsDays} onChange={(e) => setCredit({ ...credit, termsDays: e.target.value.replace(/\D/g, "").slice(0, 3) })} aria-label="Payment terms" />
              </Field>
              <Field label="Standing discount (%)">
                <Input inputMode="decimal" value={credit.discountPct} onChange={(e) => setCredit({ ...credit, discountPct: e.target.value.replace(/[^\d.]/g, "").slice(0, 5) })} aria-label="Standing discount" />
              </Field>
              <label className="flex items-end gap-2 pb-2 text-sm">
                <input type="checkbox" checked={credit.lpoRequired} onChange={(e) => setCredit({ ...credit, lpoRequired: e.target.checked })} className="size-4 accent-zinc-900" />
                Needs an LPO number on invoices
              </label>
              <Field label="Opening balance (AED)" hint="Owed before using the app; negative if in credit">
                <Input inputMode="decimal" value={credit.openingBalance} onChange={(e) => setCredit({ ...credit, openingBalance: e.target.value })} aria-label="Opening balance" />
              </Field>
              <Field label="As of">
                <Input type="date" value={credit.openingBalanceDate} onChange={(e) => setCredit({ ...credit, openingBalanceDate: e.target.value })} aria-label="Opening balance date" />
              </Field>
            </div>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}

const emptyVehicle = { plate: "", make: "", model: "", year: "", vin: "", engine: "", colour: "", odometer: "" };

export function VehicleFormModal({ open, vehicle, customerId, ownerName, title, skip, onClose, onSaved }: {
  open: boolean; vehicle?: Vehicle | null; customerId?: string; title?: string;
  /** Editing: the current owner's name (the vehicle row may not carry it). */
  ownerName?: string;
  /** Opened by itself (straight after a new customer): closing it is "Skip". */
  skip?: boolean;
  onClose: () => void; onSaved: (v: Vehicle) => void;
}) {
  const { settings } = useAuth();
  const [form, setForm] = useState(emptyVehicle);
  const [owner, setOwner] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // A new vehicle's Mulkiya photos, saved with it.
  const [mulkiya, setMulkiya] = useState<Partial<Record<VehicleFileKind, Photo>>>({});
  useEffect(() => {
    if (!open) return;
    setMulkiya({});
    setForm(vehicle ? { plate: vehicle.plate, make: vehicle.make ?? "", model: vehicle.model ?? "", year: vehicle.year?.toString() ?? "", vin: vehicle.vin ?? "", engine: vehicle.engine ?? "", colour: vehicle.colour ?? "", odometer: vehicle.odometer?.toString() ?? "" } : emptyVehicle);
    setOwner(vehicle ? { id: vehicle.customerId, name: ownerName ?? vehicle.customerName ?? "" } : null);
  }, [open, vehicle, ownerName]);

  const ownerId = vehicle ? owner?.id ?? vehicle.customerId : customerId ?? owner?.id;
  const moved = !!vehicle && !!owner && owner.id !== vehicle.customerId;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ownerId) return toast.error("Choose the customer this vehicle belongs to");
    const problem = firstProblem([
      [vehicle?.plate, form.plate, checkPlate], [vehicle?.year?.toString(), form.year, checkYear], [vehicle?.odometer?.toString(), form.odometer, checkOdometer],
    ]);
    if (problem) return void toast.error(problem);
    const toInt = (s: string) => (s.trim() === "" ? null : Number.parseInt(s.replace(/[,\s]/g, ""), 10));
    const body = { customerId: ownerId, plate: form.plate, make: form.make, model: form.model, year: toInt(form.year), vin: form.vin, engine: form.engine, colour: form.colour, odometer: toInt(form.odometer) };
    setBusy(true);
    try {
      const send = (b: object) => (vehicle ? patch<{ vehicle: Vehicle }>(`/api/vehicles/${vehicle.id}`, b) : post<{ vehicle: Vehicle }>("/api/vehicles", b));
      // A plate that only looks like one already here (an old record without its emirate): the person says.
      const res = await send({ ...body, checkSimilar: true }).catch((err: Error & { code?: string }) => {
        if (err.code !== "plate_similar") throw err;
        return window.confirm(`${err.message}. Is ${form.plate} a different car?`) ? send(body) : null;
      });
      if (!res) return;
      for (const [kind, photo] of Object.entries(mulkiya)) if (photo) await put(`/api/vehicles/${res.vehicle.id}/files/${kind}`, photo);
      forgetGarageNames();
      toast.success(moved ? `${form.plate.trim() || vehicle!.plate} moved to ${owner!.name}` : vehicle ? "Vehicle updated" : "Vehicle added");
      onSaved(res.vehicle);
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const f = (k: keyof typeof form) => ({ value: form[k], onChange: (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value }) });
  const box = (k: keyof typeof form) => ({ value: form[k], onChange: (v: string) => setForm((x) => ({ ...x, [k]: v })) });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title ?? (vehicle ? `Edit ${vehicle.plate}` : "New vehicle")}
      footer={
        <>
          <Button onClick={onClose}>{skip ? "Skip" : "Cancel"}</Button>
          <Button variant="primary" type="submit" form="vehicle-form" busy={busy}>Save vehicle</Button>
        </>
      }
    >
      <form id="vehicle-form" onSubmit={submit} className="grid grid-cols-2 gap-4">
        {!vehicle && !customerId && (
          <Field label="Customer" className="col-span-2">
            <CustomerPicker value={owner} onChange={setOwner} />
          </Field>
        )}
        {vehicle && (
          <Field label="Owner (customer)" className="col-span-2"
            hint={moved && vehicle.openWork?.length ? `${vehicle.openWork.length} open estimate/job card(s) stay with ${ownerName ?? vehicle.customerName}: ${vehicle.openWork.join(", ")}` : undefined}>
            <CustomerPicker value={owner} onChange={(c) => c && setOwner({ id: c.id, name: c.name })} />
          </Field>
        )}
        <PlateField label="Plate number" className="col-span-2" before={vehicle?.plate} {...box("plate")} required autoFocus defaultEmirate={settings?.garage.emirate} />
        <OdometerField label="Odometer (km)" before={vehicle?.odometer?.toString()} {...box("odometer")} />
        <MakeModelFields make={form.make} model={form.model} vin={form.vin} onChange={(p) => setForm((x) => ({ ...x, ...p }))} />
        <YearField label="Year" before={vehicle?.year?.toString()} {...box("year")} />
        <Field label="Colour">
          <Input {...f("colour")} />
        </Field>
        <Field label="Engine" hint="e.g. 1GR-FE or 2.7L: parts that fit it are offered first">
          <Input {...f("engine")} aria-label="Engine" />
        </Field>
        <VinField label="VIN / chassis number" className="col-span-2" {...box("vin")} />
        <MulkiyaPhotos vehicleId={vehicle?.id ?? null} pending={mulkiya} onPending={setMulkiya} />
      </form>
    </Modal>
  );
}
