import type { Settings } from "@ffgp/shared";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { getGarageCode, isCloud, post } from "../../lib/api";
import { formatDate, formatDateTime } from "../../lib/format";
import type { DocumentFull, Garage, SigningLink } from "../../lib/types";
import { askToSend, documentRequest } from "../../messages/triggers";
import { Button, Input, Modal } from "../ui";

/** Where signing links point: this cloud (the browser app), or the cloud this PC is linked to; null if neither. */
export async function signingBase(): Promise<{ url: string; garageCode: string } | null> {
  if (isCloud) {
    const code = getGarageCode();
    return code ? { url: window.location.origin, garageCode: code } : null;
  }
  if (!window.ffgp?.cloudLinked) return null;
  const s = await window.ffgp.cloudStatus();
  return s.linked ? { url: s.url, garageCode: s.garageCode } : null;
}

/** Whether this computer can make signing links (the cloud, or a PC linked to it). */
export const canSignOnline = () => isCloud || !!window.ffgp?.cloudLinked;

const STATE_TEXT: Record<SigningLink["state"], string> = {
  open: "Waiting for the client",
  signed: "Signed",
  voided: "No longer works (replaced or voided)",
  expired: "Expired",
  changed: "No longer works (the estimate changed)",
};

/** What the estimate's latest link is doing, in one or two lines. */
export function SigningLinkStatus({ link }: { link: SigningLink }) {
  return (
    <div className="space-y-1 text-sm" data-testid="signing-link">
      <div><b>{STATE_TEXT[link.state]}</b></div>
      {link.state === "signed"
        ? <div className="text-zinc-600">{link.signedName} · {link.signedAt ? formatDateTime(link.signedAt) : ""}</div>
        : <div className="text-zinc-600">Made {formatDateTime(link.createdAt)}{link.createdBy ? ` by ${link.createdBy}` : ""}{link.state === "open" ? ` · works until ${formatDate(link.expiresAt)}` : ""}</div>}
    </div>
  );
}

/**
 * "Signing link": makes a link the client opens on their phone to tick the work, sign and approve. The link is shown
 * once (only a fingerprint of it is kept); a lost link is replaced with a new one.
 */
export function SigningLinkDialog({ doc, garage, settings, open, onClose, onDone }: {
  doc: DocumentFull; garage: Garage | null; settings: Settings; open: boolean; onClose: () => void; onDone: (d: DocumentFull) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { if (open) setUrl(null); }, [open]);
  const active = doc.signingLink?.state === "open" ? doc.signingLink : null;

  const make = async () => {
    setBusy("make");
    try {
      const base = await signingBase();
      if (!base) throw new Error("Connect to Fleetfix Cloud to send signing links");
      const res = await post<{ token: string; document: DocumentFull }>(`/api/documents/${doc.id}/signing-link`, {});
      setUrl(`${base.url.replace(/\/+$/, "")}/sign/${encodeURIComponent(base.garageCode)}/${res.token}`);
      onDone(res.document);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const voidLink = async () => {
    setBusy("void");
    try {
      const res = await post<{ document: DocumentFull }>(`/api/documents/${doc.id}/signing-link/void`, {});
      onDone(res.document);
      toast.success("The link no longer works");
      onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy: select the link and copy it");
    }
  };
  const send = () => {
    if (!url || !garage) return;
    onClose();
    askToSend({ ...documentRequest("estimate_ready", doc, garage, settings, true), extraText: `Approve and sign here: ${url}` });
  };

  return (
    <Modal open={open} onClose={onClose} title={`Signing link — ${doc.number}`} width="max-w-xl"
      footer={url
        ? <><Button onClick={onClose}>Done</Button><Button onClick={() => void copy()}>Copy link</Button><Button variant="primary" onClick={send} disabled={!garage}>Send to the client</Button></>
        : <><Button onClick={onClose}>Cancel</Button>{active && <Button busy={busy === "void"} onClick={() => void voidLink()}>Void link</Button>}<Button variant="primary" busy={busy === "make"} onClick={() => void make()}>{active ? "New link" : "Make link"}</Button></>}>
      {url ? (
        <div className="space-y-3 text-sm">
          <Input readOnly value={url} aria-label="Signing link" onFocus={(e) => e.currentTarget.select()} />
          <p className="text-zinc-600">The client opens it on their phone, ticks the work, signs and approves. It works until {doc.signingLink ? formatDate(doc.signingLink.expiresAt) : "14 days from now"}.</p>
          {!isCloud && <p className="text-zinc-600">It works once this computer has synced with Fleetfix Cloud (usually within a minute).</p>}
          <p className="text-zinc-500">The link is shown only now. If it's lost, make a new one (this one then stops working).</p>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          {active
            ? <p>A link was made {formatDateTime(active.createdAt)}{active.createdBy ? ` by ${active.createdBy}` : ""} and works until {formatDate(active.expiresAt)}. A new link replaces it.</p>
            : <p>Make a link for the client to approve {doc.number} on their phone: they tick the work they want, sign with a finger and press Approve. It works for 14 days.</p>}
          {doc.status === "draft" && <p className="text-zinc-600">The estimate is marked Sent.</p>}
        </div>
      )}
    </Modal>
  );
}
