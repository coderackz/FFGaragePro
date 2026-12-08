import { dubaiDate, type DocType } from "@ffgp/shared";
import { Field, Input } from "../ui";

interface Dates { docDate: string; promisedDate: string; validUntil: string }

/**
 * The dates the garage chooses on a document: a job card's date in and promised date, an estimate's date and
 * valid-until, an invoice's date (blank on the draft: the day it's issued), a credit note's date (shown only).
 */
export function DocumentDates({ type, draft, editable, issued, onChange }: {
  type: DocType; draft: Dates; editable: boolean; issued: boolean; onChange: (patch: Partial<Dates>) => void;
}) {
  const today = dubaiDate(new Date().toISOString());
  if (type === "jobcard") {
    return (
      <>
        <Field label="Date in" hint="The day the vehicle came in">
          <Input type="date" value={draft.docDate} disabled={!editable} onChange={(e) => onChange({ docDate: e.target.value })} aria-label="Date in" />
        </Field>
        <Field label="Promised by" hint="When the vehicle is promised back, if agreed">
          <Input type="date" value={draft.promisedDate} min={draft.docDate || undefined} disabled={!editable}
            onChange={(e) => onChange({ promisedDate: e.target.value })} aria-label="Promised by" />
        </Field>
      </>
    );
  }
  if (type === "estimate") {
    return (
      <>
        <Field label="Estimate date">
          <Input type="date" value={draft.docDate} disabled={!editable} onChange={(e) => onChange({ docDate: e.target.value })} aria-label="Estimate date" />
        </Field>
        <Field label="Valid until" hint="How long these prices stand, if limited">
          <Input type="date" value={draft.validUntil} min={draft.docDate || undefined} disabled={!editable}
            onChange={(e) => onChange({ validUntil: e.target.value })} aria-label="Valid until" />
        </Field>
      </>
    );
  }
  if (type === "invoice") {
    return (
      <Field label="Invoice date" hint={issued ? undefined : "Leave blank for the day it's issued; an earlier day can't be in a locked month"}>
        <Input type="date" value={draft.docDate} max={today} disabled={!editable || issued} onChange={(e) => onChange({ docDate: e.target.value })} aria-label="Invoice date" />
      </Field>
    );
  }
  return (
    <Field label="Date">
      <Input type="date" value={draft.docDate} disabled aria-label="Credit note date" />
    </Field>
  );
}
