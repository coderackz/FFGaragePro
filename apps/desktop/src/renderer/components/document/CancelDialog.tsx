import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { DEFAULT_SETTINGS, DOC_LABELS, dubaiDate, PAYMENT_METHODS } from "@ffgp/shared";
import { toast } from "sonner";
import { get, post } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatAED, PAYMENT_LABELS } from "../../lib/format";
import type { CancelCheck, DocumentFull, Receipt } from "../../lib/types";
import { printRefundVoucher } from "../../print/print";
import { Button, Field, Input, Modal, MoneyInput, Select, Spinner, Textarea } from "../ui";

type Money = "refund" | "credit" | "reissue";

/**
 * Cancelling an estimate, job card or invoice: a remark, and what happens to the records around it (parts back on the
 * shelf, orders left open, the credit note an issued invoice gets). An issued invoice with money paid on it also asks
 * what happens to that money — refund it now, keep it as credit, or move it to a corrected invoice — all in one action.
 * A corrected draft holding money says it becomes the customer's credit; a walk-in is refunded it instead. A choice that
 * can't be made says why. Refusals come back as toasts and the window stays.
 */
export function CancelDialog({ doc, open, onClose, onDone }: { doc: DocumentFull; open: boolean; onClose: () => void; onDone: (doc: DocumentFull) => void }) {
  const { can, garage, settings } = useAuth();
  const navigate = useNavigate();
  const [check, setCheck] = useState<CancelCheck | null>(null);
  const [remark, setRemark] = useState("");
  const [kept, setKept] = useState<Set<string>>(new Set()); // a job card's lines left on the job as used
  const [stays, setStays] = useState<Set<string>>(new Set()); // an invoice's parts that stay on the car
  const [money, setMoney] = useState<Money | null>(null);
  const [amount, setAmount] = useState(0);
  const [method, setMethod] = useState<string>("cash");
  const today = dubaiDate(new Date().toISOString());
  const [day, setDay] = useState(today);
  const [busy, setBusy] = useState<"cancel" | "reissue" | null>(null);
  const canRefund = can("payments.record");
  const canReissue = can("invoices.edit");
  useEffect(() => {
    if (!open) return;
    setCheck(null);
    setRemark("");
    setKept(new Set());
    setStays(new Set());
    setMoney(null);
    setDay(dubaiDate(new Date().toISOString()));
    get<CancelCheck>(`/api/documents/${doc.id}/cancel-check`).then((c) => {
      setCheck(c);
      const m = c.creditNote;
      if (m && m.paidFils > 0) {
        setAmount(m.refundableFils);
        setMethod(m.lastMethod ?? "cash");
        // Refund first; a walk-in is never left with credit.
        setMoney(canRefund && m.refundableFils > 0 ? "refund" : !m.walkIn ? "credit" : canReissue ? "reissue" : null);
      }
      if (c.held) {
        setAmount(c.held.refundableFils);
        setMethod(c.held.lastMethod ?? "cash");
      }
    }).catch((err: Error) => { toast.error(err.message); onClose(); });
  }, [open, doc.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const label = DOC_LABELS[doc.type].toLowerCase();
  const cn = check?.creditNote ?? null;
  const paid = !!cn && cn.paidFils > 0;
  const customer = doc.customer.name;
  // A corrected draft holding money; a walk-in's is refunded (never left as credit).
  const held = check?.held ?? null;
  const heldRefund = !!held && held.walkIn && held.refundableFils > 0;

  /** The refund's voucher, offered once the cancel is done. */
  const offerVoucher = async (refundId: string) => {
    const { receipt } = await get<{ receipt: Receipt }>(`/api/receipts/${refundId}`);
    toast.success(`${formatAED(-receipt.amountFils)} refunded (${receipt.number})`, {
      duration: 20_000,
      action: { label: "Print voucher", onClick: () => void printRefundVoucher(receipt, garage!, settings ?? DEFAULT_SETTINGS) },
    });
  };

  const submit = async (reissue: boolean) => {
    setBusy(reissue ? "reissue" : "cancel");
    try {
      const choice: Money | null = reissue ? "reissue" : paid ? money : heldRefund ? "refund" : null;
      const body = {
        remark: remark.trim(), keepLineIds: [...kept],
        ...(choice ? { money: choice } : {}),
        ...(choice === "refund" ? { refund: { amountFils: amount, method, date: day } } : {}),
        ...(cn && choice !== "reissue" ? { noReturnLineIds: [...stays] } : {}),
      };
      const res = await post<{ document: DocumentFull; correctedId?: string | null; refundId?: string | null }>(`/api/documents/${doc.id}/cancel`, body);
      onDone(res.document);
      onClose();
      if (res.correctedId) {
        toast.success(`${doc.number} cancelled — fix the corrected draft, then issue it`);
        navigate(`/documents/${res.correctedId}`);
      } else {
        toast.success(`${doc.number} cancelled`);
      }
      if (res.refundId) await offerVoucher(res.refundId);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const toggle = (set: typeof setKept, lineId: string) => set((k) => { const n = new Set(k); if (n.has(lineId)) n.delete(lineId); else n.add(lineId); return n; });

  const showParts = !!check && doc.type === "jobcard" && ["in_progress", "qc"].includes(doc.status) && check.parts.length > 0;
  const showInvoiceParts = !!cn && money !== "reissue" && (check?.invoiceParts.length ?? 0) > 0;
  const bought = check?.writeOff?.bought ?? [];
  const refundOk = !!cn && amount > 0 && amount <= cn.refundableFils && (!cn.walkIn || amount === cn.refundableFils)
    && !!day && day <= today && day >= cn.invoiceDate;
  const heldRefundOk = !!held && canRefund && amount === held.refundableFils && !!day && day <= today && day >= held.invoiceDate;
  const ready = !!check?.allowed && !!remark.trim() && (!heldRefund || heldRefundOk);
  const moneyOk = !paid || (money === "refund" ? refundOk : money !== null);
  // Why no choice of what happens to the money can be made here.
  const stuck = !!cn && paid && cn.walkIn && !canReissue && !(canRefund && cn.refundableFils > 0)
    ? !canRefund
      ? "A walk-in customer can't be left with credit, and you can't record payments or make corrected invoices: ask someone who can to cancel it."
      : "Nothing can be refunded and a walk-in customer can't be left with credit: ask someone who can make corrected invoices to cancel it."
    : null;
  const rest = cn && money === "refund" && amount < cn.refundableFils ? cn.refundableFils - amount : 0;

  const footer = !cn ? (
    <><Button onClick={onClose}>Keep it</Button><Button variant="danger" busy={busy === "cancel"} disabled={!ready} onClick={() => void submit(false)}>Cancel {label}</Button></>
  ) : paid ? (
    <><Button onClick={onClose}>Keep it</Button>
      <Button variant="danger" busy={busy !== null} disabled={!ready || !moneyOk} onClick={() => void submit(money === "reissue")}>
        {money === "reissue" ? "Cancel and re-issue" : "Cancel invoice"}
      </Button></>
  ) : (
    <><Button onClick={onClose}>Keep it</Button>
      {canReissue && <Button busy={busy === "reissue"} disabled={!ready || busy !== null} onClick={() => void submit(true)}>Cancel and re-issue</Button>}
      <Button variant="danger" busy={busy === "cancel"} disabled={!ready || busy !== null} onClick={() => void submit(false)}>Cancel invoice</Button></>
  );

  return (
    <Modal open={open} onClose={onClose} title={`Cancel ${doc.number}`} width="max-w-xl" footer={footer}>
      {!check ? <div className="p-4"><Spinner /></div> : (
        <div className="space-y-4 text-sm">
          {!check.allowed && <p className="text-red-700">{check.reason}</p>}
          <Field label="Remark" hint="Why is it being cancelled?">
            <Textarea rows={2} value={remark} onChange={(e) => setRemark(e.target.value)} aria-label="Remark" />
          </Field>
          {cn && <p>This issues credit note for {formatAED(cn.creditFils)}.</p>}
          {cn && paid && (
            <fieldset className="space-y-2" data-testid="money-choice">
              <legend className="mb-1 font-medium text-zinc-800">What happens to the {formatAED(cn.paidFils)} paid?</legend>
              <div>
                <label className="flex items-center gap-2">
                  <input type="radio" name="money" checked={money === "refund"} disabled={!canRefund || cn.refundableFils <= 0} onChange={() => setMoney("refund")} />
                  <span>Refund it now</span>
                  {!canRefund && <span className="text-xs text-zinc-500">You can't record payments</span>}
                  {canRefund && cn.refundableFils <= 0 && <span className="text-xs text-zinc-500">Nothing to refund: none of it is left as {customer}'s credit</span>}
                </label>
                {money === "refund" && (
                  <div className="mt-2 ml-6 space-y-2">
                    <RefundFields amount={amount} onAmount={setAmount} method={method} onMethod={setMethod} day={day} onDay={setDay} min={cn.invoiceDate} max={today}
                      fixed={cn.walkIn} hint={cn.walkIn ? "A walk-in customer is refunded in full" : cn.refundableFils < cn.paidFils ? `Up to ${formatAED(cn.refundableFils)}` : undefined} />
                    {amount > cn.refundableFils && <p className="text-red-700">You can refund up to {formatAED(cn.refundableFils)}.</p>}
                    {rest > 0 && amount > 0 && <p className="text-zinc-700">{formatAED(rest)} stays as credit for {customer}</p>}
                  </div>
                )}
              </div>
              {!cn.walkIn && (
                <label className="flex items-center gap-2">
                  <input type="radio" name="money" checked={money === "credit"} onChange={() => setMoney("credit")} />
                  <span>Keep as credit for {customer}</span>
                </label>
              )}
              {canReissue && (
                <label className="flex items-center gap-2">
                  <input type="radio" name="money" checked={money === "reissue"} onChange={() => setMoney("reissue")} />
                  <span>Move to a corrected invoice</span>
                </label>
              )}
              {money === "reissue" && (
                <p className="ml-6 text-zinc-600">A corrected draft copy is made and the money is held for it. Fix what was wrong, then issue it. The parts stay with the car.</p>
              )}
              {stuck && <p className="text-red-700" data-testid="money-stuck">{stuck}</p>}
            </fieldset>
          )}
          {held && !heldRefund && (
            <p data-testid="held-note">{formatAED(held.heldFils)} held for it becomes {held.customerName}'s credit.</p>
          )}
          {held && heldRefund && (
            <fieldset className="space-y-2" data-testid="held-refund">
              <legend className="mb-1 font-medium text-zinc-800">{formatAED(held.heldFils)} held for it: refund it now</legend>
              <p className="text-zinc-600">{held.customerName} is a walk-in customer: it is refunded, never left as credit.</p>
              {canRefund ? (
                <>
                  <RefundFields amount={amount} onAmount={setAmount} method={method} onMethod={setMethod} day={day} onDay={setDay} min={held.invoiceDate} max={today}
                    fixed hint="A walk-in customer is refunded in full" />
                  {held.refundableFils < held.heldFils && <p className="text-zinc-700">Only {formatAED(held.refundableFils)} of it is still {held.customerName}'s credit.</p>}
                </>
              ) : (
                <p className="text-red-700">You can't record payments, so it can't be cancelled here. Ask someone who can record payments to refund {formatAED(held.refundableFils)}.</p>
              )}
            </fieldset>
          )}
          {showInvoiceParts && (
            <div>
              <div className="mb-1 flex items-center justify-between font-medium text-zinc-800"><span>Parts on this invoice</span><span className="text-xs font-normal text-zinc-500">Back on the shelf</span></div>
              <ul className="space-y-1">
                {check.invoiceParts.map((p) => (
                  <li key={p.lineId}>
                    <label className="flex items-center gap-2">
                      <span>{p.description} <span className="text-zinc-500">× {p.qty}</span></span>
                      <input type="checkbox" checked={!stays.has(p.lineId)} onChange={() => toggle(setStays, p.lineId)} className="ml-auto size-4 accent-zinc-900" aria-label={`Back on the shelf: ${p.description}`} />
                    </label>
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-xs text-zinc-500">Untick parts that stay fitted on the car — they stay sold.</p>
            </div>
          )}
          {showParts && (
            <div>
              <div className="mb-1 font-medium text-zinc-800">Parts on this job</div>
              <ul className="space-y-1">
                {check.parts.map((p) => (
                  <li key={p.lineId}>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={!kept.has(p.lineId)} onChange={() => toggle(setKept, p.lineId)} className="size-4 accent-zinc-900" aria-label={`Return to shelf: ${p.description}`} />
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
        </div>
      )}
    </Modal>
  );
}

/** The refund's amount, method and date (one set for every refund the window can make). */
function RefundFields({ amount, onAmount, method, onMethod, day, onDay, min, max, fixed, hint }: {
  amount: number; onAmount: (fils: number) => void; method: string; onMethod: (m: string) => void; day: string; onDay: (d: string) => void;
  min: string; max: string; fixed: boolean; hint?: string;
}) {
  return (
    <div className="grid grid-cols-3 gap-3">
      <Field label="Amount (AED)" hint={hint}>
        <MoneyInput fils={amount} onChange={onAmount} disabled={fixed} aria-label="Refund amount" />
      </Field>
      <Field label="Method">
        <Select value={method} onChange={(e) => onMethod(e.target.value)} aria-label="Refund method">
          {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{PAYMENT_LABELS[m]}</option>)}
        </Select>
      </Field>
      <Field label="Date">
        <Input type="date" value={day} min={min} max={max} onChange={(e) => onDay(e.target.value)} aria-label="Refund date" />
      </Field>
    </div>
  );
}
