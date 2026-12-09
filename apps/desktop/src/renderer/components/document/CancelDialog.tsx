import { useEffect, useState } from "react";
import { DOC_LABELS } from "@ffgp/shared";
import { toast } from "sonner";
import { get, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED } from "../../lib/format";
import type { CancelCheck, DocumentFull } from "../../lib/types";
import { Button, Field, Modal, Spinner, Textarea } from "../ui";

/**
 * Cancelling an estimate, job card or invoice: a remark, and what happens to the records around it (parts back on the
 * shelf, orders left open, the credit note an issued invoice gets). Refusals come back as toasts and the window stays.
 */
export function CancelDialog({ doc, open, onClose, onDone }: { doc: DocumentFull; open: boolean; onClose: () => void; onDone: (doc: DocumentFull) => void }) {
  const { can } = useAuth();
  const [check, setCheck] = useState<CancelCheck | null>(null);
  const [remark, setRemark] = useState("");
  const [kept, setKept] = useState<Set<string>>(new Set()); // the lines left on the job as used
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setCheck(null);
    setRemark("");
    setKept(new Set());
    get<CancelCheck>(`/api/documents/${doc.id}/cancel-check`).then(setCheck).catch((err: Error) => { toast.error(err.message); onClose(); });
  }, [open, doc.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const label = DOC_LABELS[doc.type].toLowerCase();
  const submit = async () => {
    setBusy(true);
    try {
      const { document } = await post<{ document: DocumentFull }>(`/api/documents/${doc.id}/cancel`, { remark: remark.trim(), keepLineIds: [...kept] });
      toast.success(`${doc.number} cancelled`);
      onDone(document);
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (lineId: string) => setKept((k) => { const n = new Set(k); if (n.has(lineId)) n.delete(lineId); else n.add(lineId); return n; });

  const showParts = !!check && doc.type === "jobcard" && ["in_progress", "qc"].includes(doc.status) && check.parts.length > 0;
  const bought = check?.writeOff?.bought ?? [];
  return (
    <Modal open={open} onClose={onClose} title={`Cancel ${doc.number}`} width="max-w-xl"
      footer={<><Button onClick={onClose}>Keep it</Button><Button variant="danger" busy={busy} disabled={!check?.allowed || !remark.trim()} onClick={() => void submit()}>Cancel {label}</Button></>}>
      {!check ? <div className="p-4"><Spinner /></div> : (
        <div className="space-y-4 text-sm">
          {!check.allowed && <p className="text-red-700">{check.reason}</p>}
          <Field label="Remark" hint="Why is it being cancelled?">
            <Textarea rows={2} value={remark} onChange={(e) => setRemark(e.target.value)} aria-label="Remark" />
          </Field>
          {showParts && (
            <div>
              <div className="mb-1 font-medium text-zinc-800">Parts on this job</div>
              <ul className="space-y-1">
                {check.parts.map((p) => (
                  <li key={p.lineId}>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={!kept.has(p.lineId)} onChange={() => toggle(p.lineId)} className="size-4 accent-zinc-900" aria-label={`Return to shelf: ${p.description}`} />
                      <span>{p.description} <span className="text-zinc-500">× {p.qty}</span></span>
                      <span className="ml-auto text-xs text-zinc-500">Return to shelf</span>
                    </label>
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-xs text-zinc-500">Untick parts that were fitted or used — they stay on this job as used.</p>
            </div>
          )}
          {check.ordered.length > 0 && (
            <div>
              <div className="mb-1 font-medium text-zinc-800">Parts already ordered for this job (the orders stay open):</div>
              <ul className="list-disc space-y-0.5 pl-5 text-zinc-700">
                {check.ordered.map((o, i) => <li key={i}>{o.description} × {o.qty} — {o.poNumber}, {o.supplier}</li>)}
              </ul>
            </div>
          )}
          {check.requestsToCancel > 0 && <p>{check.requestsToCancel} parts request{check.requestsToCancel === 1 ? "" : "s"} will be cancelled.</p>}
          {(bought.length > 0 || kept.size > 0) && (
            <div className="rounded-md bg-amber-50 px-3 py-2 text-amber-900" data-testid="write-off">
              {bought.length > 0 && (
                <p>Parts bought for this job stay as a cost: {bought.map((b) => `${b.description} × ${b.qty}`).join(", ")}{can("costs.view") && check.writeOff && check.writeOff.fils > 0 ? ` (${formatAED(check.writeOff.fils)})` : ""}</p>
              )}
              {kept.size > 0 && <p>Unticked parts stay as used on this job (their cost is written off).</p>}
            </div>
          )}
          {check.linked && <p className="text-zinc-600">{check.linked}.</p>}
          {check.creditNote && (
            <div>
              <p>This issues credit note for {formatAED(check.creditNote.creditFils)}.</p>
              {check.creditNote.leavesCreditFils > 0 && <p className="mt-1">The customer has paid {formatAED(check.creditNote.paidFils)}, so they will be left with {formatAED(check.creditNote.leavesCreditFils)} in credit.</p>}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
