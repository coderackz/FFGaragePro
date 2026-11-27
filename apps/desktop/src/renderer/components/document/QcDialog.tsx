import { useEffect, useState } from "react";
import { Button, Field, Modal, Textarea } from "../ui";

/** QC on a job card: passed (a note if wanted) or failed (what needs fixing — it goes back to In progress). */
export function QcDialog({ number, result, busy, onClose, onSave }: {
  number: string; result: "passed" | "failed" | null; busy: boolean; onClose: () => void; onSave: (note: string) => void;
}) {
  const [note, setNote] = useState("");
  useEffect(() => setNote(""), [result]);
  const failed = result === "failed";
  return (
    <Modal open={result !== null} onClose={onClose} title={`${failed ? "QC failed" : "QC passed"} — ${number}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={failed && !note.trim()} onClick={() => onSave(note.trim())}>{failed ? "Back to work" : "QC passed"}</Button></>}>
      <Field label={failed ? "What needs fixing" : "Note (optional)"}>
        <Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} aria-label="QC note"
          placeholder={failed ? "e.g. Oil drain plug weeping, retighten" : "e.g. Road test OK, no warning lights"} />
      </Field>
      <p className="mt-2 text-sm text-zinc-600">{failed ? "The job card goes back to In progress." : "The job card is Completed and the customer can be told it's ready."}</p>
    </Modal>
  );
}
