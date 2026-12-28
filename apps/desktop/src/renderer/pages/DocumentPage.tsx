import { ArrowLeft, ArrowRight, Banknote, CircleCheck, ClipboardCheck, FileDown, FileMinus, FilePen, PackagePlus, Printer, Send } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import {
  type ApprovalInput, CANCELLABLE_FROM, cancelAction, CONVERTS_TO, DEFAULT_SETTINGS, docAction, defaultUnit, DOC_LABELS, DOC_STATUSES, PAYMENT_METHODS, STATUS_LABELS, docTotals, promoShares, type DocType, type LineKind, dubaiDate, timeForDay, formatDay, warrantyState,
} from "@ffgp/shared";
import { CustomerPicker } from "../components/CustomerPicker";
import { newCustomerFrom } from "../lib/newCustomer";
import { CustomerFormModal, VehicleFormModal } from "../components/forms";
import { BuyUsedPartDialog, type UsedPartRequest } from "../components/BuyUsedPartDialog";
import { AlreadyBoughtDialog } from "../components/AlreadyBoughtDialog";
import { Badge, Button, Card, Empty, Field, Input, Modal, MoneyInput, PageHeader, Select, Spinner, StatusBadge, Textarea } from "../components/ui";
import { OdometerField, PhoneField } from "../components/fields";
import { del, get, patch, post, put } from "../lib/api";
import { useAuth } from "../lib/auth";
import { PAYMENT_LABELS, formatAED, formatDate, formatDateTime } from "../lib/format";
import type { Customer, DocLine, DocumentFull, UnchargedPurchase, Vehicle } from "../lib/types";
import { useApi } from "../lib/useApi";
import { keepTyped, lineCounts, mergeSavedLines, sentLines } from "../lib/documentDraft";
import { clearLocalDraft, draftKey, readLocalDraft, readyToCreate, useAutosave, writeLocalDraft } from "../lib/autosave";
import { CreditNoteDialog } from "../components/CreditNoteDialog";
import { CancelDialog } from "../components/document/CancelDialog";
import { LinesTable } from "../components/document/LinesTable";
import { DiscountRow, type DiscountRequest } from "../components/document/DiscountRow";
import { ProgressCard } from "../components/document/ProgressCard";
import { APPROVAL_WAY_LABELS, RecordApprovalDialog } from "../components/document/RecordApprovalDialog";
import { QcDialog } from "../components/document/QcDialog";
import { canSignOnline, SigningLinkDialog, SigningLinkStatus } from "../components/document/SigningLinkDialog";
import { VehicleCard } from "../components/document/VehicleCard";
import { DocumentDates } from "../components/document/DocumentDates";
import { useOwnerApproval } from "../components/OwnerApproval";
import { printDocument, printProforma, printRefundVoucher } from "../print/print";
import { ReceivePaymentDialog } from "../components/ReceivePaymentDialog";
import { MessageLog } from "../components/MessageLog";
import { NoAccessPage } from "./NoAccessPage";
import { afterAction, askToSend, documentRequest, receiptRequest } from "../messages/triggers";
import type { MessageEvent } from "@ffgp/shared";
import type { Message, Receipt } from "../lib/types";

const LIST_PATH: Record<DocType, string> = { estimate: "/estimates", jobcard: "/jobcards", invoice: "/invoices", credit_note: "/credit-notes" };
// Approving an estimate is recorded (Record approval), not chosen here.
// A job card moves by its steps (Record approval, Start work, Ready for QC, QC passed/failed, Reopen).
const MANUAL: Record<DocType, readonly string[]> = { estimate: ["draft", "sent"], jobcard: [], invoice: [], credit_note: [] };

interface Draft {
  customer: { id: string; name: string } | null;
  vehicleId: string | null;
  odometer: number | null;
  notes: string;
  lines: DocLine[];
  /** Invoices: the customer's LPO number. */
  lpoNumber: string;
  /** Job cards: the driver who gets "vehicle received/ready" messages. */
  driverName: string;
  driverPhone: string;
  /** YYYY-MM-DD or "": a job card's date in, an estimate's date, an invoice's date ("" = the day it's issued). */
  docDate: string;
  /** Job cards: when the car is promised back. Estimates: how long the prices stand. */
  promisedDate: string;
  validUntil: string;
}

/** The Vehicle list's "+ New vehicle". */
const NEW_VEHICLE = "new";

/** This PC's copy of unsaved changes, and the version (updatedAt) they were made on top of. */
interface LocalCopy { draft: Draft; base: string | null }

/** The vehicle to choose with a customer: the one whose plate was searched, or their only one. */
const vehicleFor = (vehicles: Vehicle[], plate?: string) => (plate ? vehicles.find((v) => v.plate === plate) : vehicles.length === 1 ? vehicles[0] : undefined);

/** A new empty line; labour starts at the garage's labour rate (Settings → Pricing). */
const blankLine = (kind: LineKind, labourRateFils?: number | null): DocLine => ({
  kind, description: "", qty: 1, unitPriceFils: kind === "labour" ? labourRateFils ?? 0 : 0, discountPct: 0, unit: defaultUnit(kind),
});

/**
 * Each document opened gets a screen of its own, so a save still on its way belongs to the document it was typed in.
 * A new document that was just created keeps its screen: the person is still typing in it.
 */
export function DocumentPage() {
  const { id, type } = useParams();
  const { state } = useLocation() as { state: { createdHere?: string } | null };
  const here = id ?? `new-${type}`;
  const screen = useRef({ here, n: 0 });
  if (screen.current.here !== here) screen.current = { here, n: id && state?.createdHere === id ? screen.current.n : screen.current.n + 1 };
  return <DocumentScreen key={screen.current.n} />;
}

function DocumentScreen() {
  const params = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const { garage, settings, can, canSee } = useAuth();
  const isNew = !params.id;
  const docQuery = useApi<{ document: DocumentFull }>(isNew ? null : `/api/documents/${params.id}`);
  const doc = docQuery.data?.document ?? null;
  const type = (doc?.type ?? params.type) as DocType;
  const label = DOC_LABELS[type] ?? "Document";

  const [draft, setDraft] = useState<Draft>({ customer: null, vehicleId: null, odometer: null, notes: "", lines: [blankLine("labour", settings?.pricing.labourRateFils)], lpoNumber: "", driverName: "", driverPhone: "",
    docDate: params.type === "invoice" ? "" : dubaiDate(new Date().toISOString()), promisedDate: "", validUntil: "" });
  const [crediting, setCrediting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const approval = useOwnerApproval();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // Auto-save: what's been typed since the last save, the document being saved to, and the version it started from.
  const [revision, setRevision] = useState(0);
  const [restored, setRestored] = useState(false);
  const dirtyRef = useRef(false);
  const revisionRef = useRef(0);
  const loadedId = useRef<string | null>(null);
  const docIdRef = useRef<string | null>(params.id ?? null);
  const updatedAtRef = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const garageKey = garage?.trn || garage?.name || "garage";
  const keyFor = (id: string | null) => draftKey(garageKey, id, type);
  const markDirty = (v: boolean) => {
    dirtyRef.current = v;
    setDirty(v);
  };
  const bump = () => {
    revisionRef.current += 1;
    setRevision(revisionRef.current);
  };
  const [newCustomer, setNewCustomer] = useState<{ name: string; phone: string } | null>(null);
  const [addingVehicle, setAddingVehicle] = useState<{ customer: { id: string; name: string }; skip: boolean } | null>(null);
  // What was there when the document was opened: auto-save storing a half-typed phone doesn't make it right.
  const driverPhoneBefore = useRef("");
  const picked = useRef<{ customerId: string; plate?: string } | null>(null);
  const [paying, setPaying] = useState(false);
  const [refunding, setRefunding] = useState(false);
  // Issuing a corrected draft: what it moves on the shelf, then what's left over from the money held for it.
  const [stockAsk, setStockAsk] = useState<StockAsk | null>(null);
  const [leftAsk, setLeftAsk] = useState<LeftAsk | null>(null);
  // A corrected draft's customer can be changed (its held money follows at issue).
  const correctedRef = useRef(false);
  correctedRef.current = !!doc?.reissueOf && doc.status === "draft" && !doc.cancelled;
  const [buyingUsed, setBuyingUsed] = useState<UsedPartRequest | null>(null);
  const [requesting, setRequesting] = useState<{ documentId: string; position: number; line: DocLine } | null>(null);

  const fromDoc = (d: DocumentFull): Draft => ({
    customer: { id: d.customer.id, name: d.customer.name },
    vehicleId: d.vehicle?.id ?? null,
    odometer: d.odometer,
    notes: d.notes ?? "",
    lines: d.lines.length ? d.lines : d.editable ? [blankLine("labour", settings?.pricing.labourRateFils)] : [],
    lpoNumber: d.lpoNumber ?? "",
    driverName: d.driverName ?? "",
    driverPhone: d.driverPhone ?? "",
    docDate: d.docDate ?? "",
    promisedDate: d.promisedDate ?? "",
    validUntil: d.validUntil ?? "",
  });
  // Initialise from the loaded document — but never over what's being typed — or restore this PC's unsaved copy
  // when it was made on top of this very version (a crash or power cut, not someone else's change).
  useEffect(() => {
    if (!doc) return;
    updatedAtRef.current = doc.updatedAt;
    docIdRef.current = doc.id;
    if (doc.id === loadedId.current && dirtyRef.current) return;
    const first = doc.id !== loadedId.current;
    loadedId.current = doc.id;
    if (first) driverPhoneBefore.current = doc.driverPhone ?? "";
    const local = first && doc.editable && can(docAction(doc.type, "edit")) ? readLocalDraft<LocalCopy>(keyFor(doc.id)) : null;
    if (local && local.draft.base === doc.updatedAt) {
      setDraft(local.draft.draft);
      markDirty(true);
      bump();
      setRestored(true);
    } else {
      const saved = fromDoc(doc);
      // The same document saved again: what's being typed keeps its spaces and new lines.
      const lines = !first && doc.editable ? mergeSavedLines(draftRef.current.lines, doc.lines) : null;
      const typed = draftRef.current;
      setDraft(lines ? {
        ...saved, lines, notes: keepTyped(typed.notes, saved.notes), lpoNumber: keepTyped(typed.lpoNumber, saved.lpoNumber),
        driverName: keepTyped(typed.driverName, saved.driverName), driverPhone: keepTyped(typed.driverPhone, saved.driverPhone),
      } : saved);
      markDirty(false);
    }
  }, [doc]);
  // A new document: this PC's unsaved one of this type, if any.
  useEffect(() => {
    if (!isNew || !can(docAction(type, "edit"))) return;
    const local = readLocalDraft<LocalCopy>(keyFor(null));
    if (local) {
      setDraft(local.draft.draft);
      markDirty(true);
      bump();
      setRestored(true);
    }
  }, [isNew, type]);
  const presetCustomer = useApi<{ customer: Customer; vehicles: Vehicle[] }>(isNew && search.get("customerId") ? `/api/customers/${search.get("customerId")}` : null);
  useEffect(() => {
    if (isNew && presetCustomer.data) {
      const vehicles = presetCustomer.data.vehicles.filter((v) => !v.archivedAt);
      setDraft((d) => (d.customer ? d : { ...d, customer: presetCustomer.data!.customer, vehicleId: vehicles.length === 1 ? vehicles[0]!.id : null, odometer: vehicles.length === 1 ? vehicles[0]!.odometer : null }));
    }
  }, [isNew, presetCustomer.data]);

  // Re-read when this document's money changes (issued, paid, credited) so the account balance shown is current.
  const moneyKey = doc ? `${doc.id}:${doc.status}:${doc.paidFils}:${doc.creditedFils ?? 0}` : "new";
  const customerDetail = useApi<{ customer: Customer; vehicles: Vehicle[] }>(draft.customer ? `/api/customers/${draft.customer.id}?v=${encodeURIComponent(moneyKey)}` : null);
  // The customer's vehicles that can take work (archived ones can't), and the one this document already has: it keeps
  // it even once archived or moved to a new owner.
  const vehicles = useMemo(() => {
    const live = (customerDetail.data?.vehicles ?? []).filter((v) => !v.archivedAt || v.id === doc?.vehicle?.id);
    return doc?.vehicle && !live.some((v) => v.id === doc.vehicle!.id) ? [...live, doc.vehicle] : live;
  }, [customerDetail.data, doc?.vehicle]);
  // A customer just chosen: their vehicle found by its plate, or their only one, is chosen with them.
  useEffect(() => {
    const d = customerDetail.data;
    if (!picked.current || d?.customer.id !== picked.current.customerId) return;
    const { plate } = picked.current;
    picked.current = null;
    const v = vehicleFor(d.vehicles.filter((x) => !x.archivedAt), plate);
    if (v && !draftRef.current.vehicleId) update({ vehicleId: v.id, odometer: draftRef.current.odometer ?? v.odometer });
  }, [customerDetail.data]);

  // The user's role may change this kind of document, now (a read-only garage changes nothing).
  const editable = can(docAction(type, "edit")) && (isNew || (doc?.editable ?? false));
  const vatRate = garage?.vatRateBp ?? 500;
  // A saved document keeps the VAT choice it was created with; a new one follows Settings → Tax.
  const includeVat = doc ? doc.pricesIncludeVat : (settings?.tax.pricesIncludeVat ?? false);
  // A promo code on the document: its discount spread over the lines it applies to, before VAT (as the server does).
  const promo = doc?.promo ?? null;
  // Or the overall discount, spread the same way over every line (not while a promo code is on the document).
  const shareTerms = useMemo(
    () => promo ?? (doc?.discount?.applied ? { kind: doc.discount.kind, value: doc.discount.value, appliesTo: "all" as const } : null),
    [promo, doc?.discount],
  );
  // The lines before any promo or discount share (saved lines arrive with their share already in them).
  // Fleet Fix parts and lines the client declined count nothing.
  const chargedLines = useMemo(() => draft.lines.map((l) => (l.suppliedBy === "fleetfix" || l.declined ? { ...l, unitPriceFils: 0, discountPct: 0, promoFils: 0 } : { ...l, promoFils: 0 })), [draft.lines]);
  const promoLines = useMemo(() => {
    if (!shareTerms || type === "credit_note") return draft.lines.map((l) => (l.declined ? { ...l, unitPriceFils: 0, discountPct: 0 } : l));
    const { shares } = promoShares(chargedLines, shareTerms, includeVat);
    return chargedLines.map((l, i) => ({ ...l, promoFils: shares[i] ?? 0 }));
  }, [draft.lines, chargedLines, shareTerms, includeVat, type]);
  // The overall discount (not a promo): what it takes off before VAT, so the subtotal can show the bill before it.
  const manualShare = !promo && !!doc?.discount?.applied && type !== "credit_note";
  const manualShareNet = useMemo(
    () => (manualShare ? docTotals(chargedLines, vatRate, includeVat).netFils - docTotals(promoLines, vatRate, includeVat).netFils : 0),
    [manualShare, chargedLines, promoLines, vatRate, includeVat],
  );
  // The bill an overall discount applies to: every charged line after its own discount.
  const discountBase = useMemo(() => promoShares(chargedLines, { kind: "amount", value: 0, appliesTo: "all" }, includeVat).baseFils, [chargedLines, includeVat]);
  const promoFils = promo ? promoLines.reduce((s, l) => s + (l.promoFils ?? 0), 0) : 0;
  // A credit note's lines keep the amounts they were credited at (a promo line's discounted ones): the server's totals.
  const totals = useMemo(
    () => (doc && type === "credit_note" ? doc.totals : docTotals(promoLines, vatRate, includeVat)),
    [doc, type, promoLines, vatRate, includeVat],
  );
  const [promoCode, setPromoCode] = useState("");

  const update = (patchDraft: Partial<Draft>) => {
    setDraft((d) => {
      const next = { ...d, ...patchDraft };
      writeLocalDraft<LocalCopy>(keyFor(docIdRef.current), { draft: next, base: updatedAtRef.current });
      return next;
    });
    markDirty(true);
    bump();
  };
  const updateLine = (i: number, patchLine: Partial<DocLine>) => update({ lines: draft.lines.map((l, j) => (j === i ? { ...l, ...patchLine } : l)) });

  const cleanLines = () => draft.lines.filter(lineCounts);

  const validate = (): string | null => {
    if (!draft.customer) return "Choose a customer";
    const bad = cleanLines().find((l) => l.description.trim() === "");
    if (bad) return "Every charged line needs a description";
    return null;
  };

  // A line with a price but no title yet can't be saved: auto-save waits for its title.
  const untitledCharged = draft.lines.some((l) => lineCounts(l) && l.description.trim() === "");
  // Only creating needs a customer and a titled line; a saved document saves any change.
  // A new document waits while its customer or vehicle is being added, so it's made (and its message sent) with them.
  const adding = newCustomer !== null || addingVehicle !== null;
  const canAutoSave = editable && (!!docIdRef.current || (readyToCreate(draft) && !adding)) && !untitledCharged;

  /** One save at a time, in order: a change typed while a new document is being created goes to that document. */
  const pending = useRef<Promise<string> | null>(null);
  const persist = (withApproval: boolean): Promise<string> => {
    const next = (pending.current ?? Promise.resolve("")).catch(() => "").then(() => writeDoc(withApproval));
    pending.current = next;
    return next;
  };

  /** Writes what's on screen now; returns the document id (creating it if new). */
  const writeDoc = async (withApproval: boolean): Promise<string> => {
    const d = draftRef.current;
    const rev = revisionRef.current;
    const lines = sentLines(d.lines);
    let id = docIdRef.current;
    const body = { vehicleId: d.vehicleId, odometer: d.odometer, notes: d.notes, lines, ...(type === "invoice" && id ? { lpoNumber: d.lpoNumber } : {}),
      ...(id && correctedRef.current && d.customer ? { customerId: d.customer.id } : {}),
      ...(type === "jobcard" ? { driverName: d.driverName, driverPhone: d.driverPhone, promisedDate: d.promisedDate || null } : {}),
      ...(type === "estimate" ? { validUntil: d.validUntil || null } : {}),
      // A job card or estimate always has a date (left blank, it keeps the one it had); an invoice's blank is the issue day.
      ...(d.docDate || type === "invoice" ? { docDate: d.docDate || null } : {}) };
    // Auto-save never opens the Owner's approval: it stops and the header asks for it.
    const send = <T,>(fn: (a?: ApprovalInput) => Promise<T>) => (withApproval ? approval.withApproval(fn) : fn(undefined));
    const settle = (savedId: string, updatedAt: string) => {
      const changedSince = revisionRef.current !== rev;
      if (changedSince) writeLocalDraft<LocalCopy>(keyFor(savedId), { draft: draftRef.current, base: updatedAt });
      else clearLocalDraft(keyFor(savedId));
      markDirty(changedSince);
    };
    if (!id) {
      const res = await send((a) => post<{ document: DocumentFull; warning?: string }>("/api/documents", { type, customerId: d.customer!.id, ...body, approval: a }));
      if (res.warning) toast.warning(res.warning);
      id = res.document.id;
      docIdRef.current = id;
      loadedId.current = id;
      updatedAtRef.current = res.document.updatedAt;
      clearLocalDraft(keyFor(null));
      settle(id, res.document.updatedAt);
      // Shown straight away (no spinner between), so the box being typed in keeps the cursor.
      docQuery.setData({ document: res.document });
      // Gone to another screen meanwhile: it's saved, and they stay where they are.
      if (mounted.current) navigate(`/documents/${id}`, { replace: true, state: { createdHere: id } });
      if (res.document.type === "jobcard") message("vehicle_received", res.document);
      return id;
    }
    const res = await send((a) => patch<{ document: DocumentFull }>(`/api/documents/${id}`, { ...body, approval: a, baseUpdatedAt: updatedAtRef.current ?? undefined }));
    updatedAtRef.current = res.document.updatedAt;
    settle(id, res.document.updatedAt);
    docQuery.setData(res);
    return id;
  };

  const autosave = useAutosave({ dirty, canSave: canAutoSave, revision, save: async () => { await persist(false); } });
  useEffect(() => {
    if (autosave.state === "saved") setRestored(false);
  }, [autosave.state]);

  /** Before an action that needs the document saved: saves what's waiting (asking for approval if needed). */
  const saveFirst = async (): Promise<string | null> => {
    if (!dirtyRef.current && docIdRef.current) {
      if (pending.current) await pending.current.catch(() => "");
      return docIdRef.current;
    }
    const problem = validate();
    if (problem) {
      toast.error(problem);
      return null;
    }
    const id = await persist(true);
    autosave.resume();
    return id;
  };

  /** Someone else changed it: show their version (this PC's copy stays kept, but isn't restored over theirs). */
  const reloadFromServer = () => {
    markDirty(false);
    autosave.resume();
    docQuery.reload();
  };
  const discardLocal = () => {
    clearLocalDraft(keyFor(docIdRef.current));
    setRestored(false);
    markDirty(false);
    setDraft(doc ? fromDoc(doc) : { ...draftRef.current, lines: [blankLine("labour", settings?.pricing.labourRateFils)], notes: "" });
  };

  /** The header's word on saving: no Save button, the screen saves itself. */
  const saveState = (
    <span className="flex items-center gap-2 text-sm font-normal text-zinc-500" data-testid="save-state">
      {autosave.state === "approval" ? (
        <>
          <span className="text-amber-700">Needs the owner's approval</span>
          <Button size="sm" busy={busy === "save"} onClick={() => run("save", async () => { await saveFirst(); })}>Approve and save</Button>
        </>
      ) : autosave.state === "conflict" ? (
        <>
          <span className="text-red-700">{autosave.message}</span>
          <Button size="sm" onClick={reloadFromServer}>Reload</Button>
        </>
      ) : autosave.state === "error" ? (
        <span className="text-amber-700">Not saved — retrying</span>
      ) : dirty ? (
        untitledCharged ? "Not saved — every charged line needs a title" : !canAutoSave ? "Not saved yet — choose a customer and add a line" : "Saving…"
      ) : isNew ? "Not saved yet" : "Saved"}
    </span>
  );

  /** The event's message, if it's on (Settings → Messages): sent automatically or the Send dialog opens. */
  const message = (event: MessageEvent, d: DocumentFull) => {
    if (garage) void afterAction(documentRequest(event, d, garage, settings ?? DEFAULT_SETTINGS), settings ?? DEFAULT_SETTINGS, can("messages.send"));
  };

  /** A payment was just recorded: its receipt's message. */
  const paymentMessage = async (d: DocumentFull) => {
    const receiptId = d.payments.at(-1)?.receiptId;
    if (!receiptId || !garage || !can("messages.send")) return;
    const { receipt } = await get<{ receipt: Receipt }>(`/api/receipts/${receiptId}`);
    await afterAction(receiptRequest(receipt, garage, settings ?? DEFAULT_SETTINGS), settings ?? DEFAULT_SETTINGS, true);
  };

  /** Send on the page: the message that fits the document now (an estimate sent before becomes "extra work"). */
  const onSend = () => run("send", async () => {
    const id = await saveFirst();
    if (!id || !garage) return;
    const { document } = await get<{ document: DocumentFull }>(`/api/documents/${id}`);
    docQuery.setData({ document });
    let event: MessageEvent = "invoice_issued";
    if (document.type === "estimate") {
      const { messages } = await get<{ messages: Message[] }>(`/api/messages?documentId=${id}`);
      const before = messages.some((m) => (m.event === "estimate_ready" || m.event === "estimate_resent") && m.status !== "failed");
      event = before ? "estimate_resent" : "estimate_ready";
    } else if (document.type === "jobcard") {
      event = document.status === "completed" ? "vehicle_ready" : "vehicle_received";
    }
    askToSend(documentRequest(event, document, garage, settings ?? DEFAULT_SETTINGS, true));
  });

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    try {
      await fn();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const onStatus = (status: string) => run("status", async () => {
    if (!(await saveFirst())) return;
    const res = await patch<{ document: DocumentFull }>(`/api/documents/${doc!.id}`, { status });
    docQuery.setData(res);
    toast.success(`Marked as ${STATUS_LABELS[status]}`);
    if (res.document.type === "jobcard" && status === "completed" && doc!.status !== "completed") message("vehicle_ready", res.document);
  });

  const onConvert = () => run("convert", async () => {
    const id = await saveFirst();
    if (!id) return;
    const unbought = type === "jobcard" ? draftRef.current.lines.find((l) => lineCounts(l) && l.kind === "part" && l.condition === "used" && !l.poLineId) : undefined;
    if (unbought && !window.confirm(`${unbought.description.trim()} is marked used but its purchase isn't recorded. After converting it can't be bought here, and its cost stays pending. Convert anyway?`)) return;
    if (type === "jobcard" && doc && doc.status !== "completed" && !window.confirm(`${doc.number} hasn't passed QC. Invoice anyway?`)) return;
    const res = await approval.withApproval((a) => post<{ document: DocumentFull; warning?: string }>(`/api/documents/${id}/convert`, { approval: a }));
    toast.success(`${res.document.number} created`);
    if (res.warning) toast.warning(res.warning);
    navigate(`/documents/${res.document.id}`);
    if (res.document.type === "jobcard") message("vehicle_received", res.document);
  });

  /** A refund just recorded: its voucher, to print for the customer to sign. */
  const offerVoucher = async (refundId: string) => {
    const { receipt } = await get<{ receipt: Receipt }>(`/api/receipts/${refundId}`);
    toast.success(`${formatAED(-receipt.amountFils)} refunded (${receipt.number})`, {
      duration: 20_000,
      action: { label: "Print voucher", onClick: () => void printRefundVoucher(receipt, garage!, settings ?? DEFAULT_SETTINGS) },
    });
  };

  const onIssue = () => run("issue", async () => {
    const id = await saveFirst();
    if (!id) return;
    // A corrected draft, as saved now: what issuing it moves on the shelf, the money held for it, its customer.
    const corrected = doc?.reissueOf ? (await get<{ document: DocumentFull }>(`/api/documents/${id}`)).document : null;
    if (corrected) docQuery.setData({ document: corrected });
    const old = corrected?.reissueOf ?? null;
    const held = corrected?.heldFils ?? 0;
    const move = corrected && old && corrected.customer.id !== old.customerId && held > 0
      // Moving credit is for Accounts and Admin: anyone else is asked for their approval when it's issued.
      ? `${formatAED(held)} of credit will move from ${old.customerName} to ${corrected.customer.name}${can("credit.move") ? "" : ". Needs approval from Accounts or Admin"}` : null;
    const chosen = draftRef.current.docDate;
    const dated = chosen && chosen !== dubaiDate(new Date().toISOString()) ? ` dated ${formatDay(chosen)}` : "";
    let asked = false;
    if (corrected?.stockChanges?.length) {
      const ok = await new Promise<boolean>((resolve) => setStockAsk({ number: corrected.number, changes: corrected.stockChanges!, notice: move, dated, resolve }));
      setStockAsk(null);
      if (!ok) return;
      asked = true;
    }
    const ended = draftRef.current.lines.filter((l) => l.condition === "used" && warrantyState(l.warrantyUntil ?? null, dubaiDate(new Date().toISOString())) === "ended");
    for (const l of ended) {
      if (!window.confirm(`Warranty on ${l.description.trim()} ended on ${formatDay(l.warrantyUntil!)}. The invoice will print no warranty remaining.`)) return;
    }
    // Less to pay than the money held for it: refund the difference or keep it as credit (a walk-in is refunded).
    let difference: Difference | null = null;
    const left = corrected && old ? held - corrected.totals.grossFils : 0;
    if (corrected && old && left > 0) {
      const { customer } = await get<{ customer: Customer }>(`/api/customers/${corrected.customer.id}`);
      difference = await new Promise<Difference | null>((resolve) => setLeftAsk({
        leftFils: left, oldNumber: old.number, customerName: corrected.customer.name, walkIn: !!customer.walkIn, notice: asked ? null : move,
        minDate: chosen || dubaiDate(new Date().toISOString()), resolve,
      }));
      setLeftAsk(null);
      if (!difference) return;
      asked = true;
    }
    if (!asked && !window.confirm(`${move ? `${move}. ` : ""}Issue this tax invoice${dated}? After issuing, it can no longer be edited.`)) return;
    // Over the customer's credit limit: a warning, a refusal, or the Owner's approval (Settings → Customers & credit).
    const issue = (a: unknown, promoOverride?: boolean) =>
      post<{ document: DocumentFull; warning?: string; refundId?: string }>(`/api/documents/${id}/issue`, { approval: a, promoOverride, ...(difference ?? {}) });
    // Asked once: the credit-limit approval may run this again, with the answer kept.
    let promoOverride = false;
    const res = await approval.withApproval(async (a) => {
      if (promoOverride) return issue(a, true);
      try {
        return await issue(a);
      } catch (err) {
        // The promo code expired or was used up since it was applied: the Owner can issue it anyway (it's logged).
        const msg = (err as Error).message;
        if (!msg.startsWith("Promo ") || !can("credit.override") || !window.confirm(`${msg}. Issue it with the discount anyway? This is recorded in the activity log.`)) throw err;
        promoOverride = true;
        return issue(a, true);
      }
    });
    docQuery.setData({ document: res.document });
    toast.success(`${res.document.number} issued`);
    if (res.warning) toast.warning(res.warning);
    if (res.refundId) await offerVoucher(res.refundId);
    message("invoice_issued", res.document);
  });

  /** A cancelled invoice with no live corrected one (none made, or its corrected draft cancelled): a new corrected draft of it. */
  const onReissue = () => run("reissue", async () => {
    const { id } = await post<{ id: string }>(`/api/documents/${doc!.id}/reissue`, {});
    toast.success(`Corrected draft of ${doc!.number} made: fix it, then issue it`);
    navigate(`/documents/${id}`);
  });

  const onApplyPromo = () => run("promo", async () => {
    const id = await saveFirst();
    if (!id || !promoCode.trim()) return;
    const { document } = await post<{ document: DocumentFull }>(`/api/documents/${id}/promo`, { code: promoCode.trim() });
    docQuery.setData({ document });
    setPromoCode("");
    toast.success(`Promo ${document.promo?.code} applied`);
  });
  const onApplyDiscount = async (d: DiscountRequest): Promise<boolean> => {
    let ok = false;
    await run("discount", async () => {
      const id = await saveFirst();
      if (!id) return;
      const { document } = await put<{ document: DocumentFull }>(`/api/documents/${id}/discount`, d);
      docQuery.setData({ document });
      ok = true;
    });
    return ok;
  };
  const onRemoveDiscount = () => run("discount", async () => {
    const id = await saveFirst();
    if (!id) return;
    const { document } = await del<{ document: DocumentFull }>(`/api/documents/${id}/discount`);
    docQuery.setData({ document });
  });
  const onRemovePromo = () => run("promo", async () => {
    const id = await saveFirst();
    if (!id) return;
    const { document } = await del<{ document: DocumentFull }>(`/api/documents/${id}/promo`);
    docQuery.setData({ document });
  });

  /** A payment put against this invoice by mistake: taken back off, so it becomes the customer's credit again. */
  const onUndo = (receiptId: string, amountFils: number, key: string) => run(`undo-${key}`, async () => {
    if (!window.confirm(`Take ${formatAED(amountFils)} back off ${doc!.number}? It becomes the customer's credit, to use on another invoice or refund.`)) return;
    await post(`/api/receipts/${receiptId}/allocations`, { allocations: [{ documentId: doc!.id, amountFils: -amountFils }] });
    const { document } = await get<{ document: DocumentFull }>(`/api/documents/${doc!.id}`);
    docQuery.setData({ document });
    toast.success("Payment taken back off — it's now the customer's credit");
  });

  /**
   * Saves first if needed, then requests the line: it goes on this job card's request, which the buyer prices with
   * vendors (positions are counted after blank lines are dropped).
   */
  const onRequest = (i: number) => run("request", async () => {
    const line = draft.lines[i]!;
    const position = cleanLines().indexOf(line);
    const id = await saveFirst();
    if (!id || position < 0) return;
    const res = await post<{ document: DocumentFull }>("/api/purchase-requests", { documentId: id, position, description: line.description.trim(), qty: line.qty || 1 });
    docQuery.setData(res);
    toast.success(`Requested on ${res.document.lines[position]?.purchaseOrderNumber ?? "a purchase order"}`);
  });

  /** Every part line still to request (not shelf stock), at once. */
  const toRequest = draft.lines.filter((l) => l.kind === "part" && l.suppliedBy !== "fleetfix" && l.condition !== "used" && !l.poLineId && l.description.trim() !== "" && !l.partStocked && !l.partIsKit);
  const onRequestAll = () => run("request-all", async () => {
    const id = await saveFirst();
    if (!id) return;
    const res = await post<{ document: DocumentFull }>("/api/purchase-requests/all", { documentId: id });
    docQuery.setData(res);
    const number = res.document.lines.find((l) => l.orderStatus === "requested")?.purchaseOrderNumber;
    toast.success(`${toRequest.length === 1 ? "1 part" : `${toRequest.length} parts`} requested${number ? ` on ${number}` : ""}`);
  });

  /** Owner/Accountant: a part already bought at a shop. */
  const onAlreadyBought = (i: number) => run("bought", async () => {
    const line = draft.lines[i]!;
    const position = cleanLines().indexOf(line);
    const id = await saveFirst();
    if (!id || position < 0) return;
    setRequesting({ documentId: id, position, line });
  });

  /** The same for "Buy used part". */
  const onBuyUsed = (i: number) => run("buy-used", async () => {
    const line = draft.lines[i]!;
    const position = cleanLines().indexOf(line);
    const id = await saveFirst();
    if (!id || position < 0) return;
    setBuyingUsed({ documentId: id, position, line: { description: line.description, qty: line.qty } });
  });

  /** A part bought for this job and not shelf stock: taking it off doesn't undo its purchase. */
  const onRemoveLine = (i: number) => {
    const line = draft.lines[i]!;
    const delivered = line.orderStatus === "received" || (line.receivedQty ?? 0) > 0;
    if (delivered && !line.partStocked && !window.confirm("This part was bought for this job. Its cost stays on the job.")) return false;
    update({ lines: draft.lines.filter((_, j) => j !== i) });
    return true;
  };

  /** What was bought and isn't charged: back on its line (more of it), or on a line of its own at no price yet. */
  const onPutBack = (u: UnchargedPurchase) => {
    const at = draft.lines.findIndex((l) => l.poLineId === u.poLineId);
    update({
      lines: at >= 0
        ? draft.lines.map((l, j) => (j === at ? { ...l, qty: Math.round((l.qty + u.qty) * 1000) / 1000 } : l))
        : [...draft.lines, { ...blankLine("part"), description: u.description, qty: u.qty, unitPriceFils: 0, poLineId: u.poLineId, partId: u.partId, condition: u.condition }],
    });
  };

  /** Job card: its estimate made, brought up to date with the job card's lines, or re-estimated once approved. */
  const onEstimate = () => run("estimate", async () => {
    const id = await saveFirst();
    if (!id) return;
    const res = await post<{ document: DocumentFull }>(`/api/documents/${id}/estimate`, {});
    toast.success(`${res.document.number} for ${doc?.number ?? "this job card"}`);
    navigate(`/documents/${res.document.id}`);
  });
  /** Estimate: the next version (EST-00012-1), keeping this one as it is. */
  const onRevise = () => run("revise", async () => {
    if (!(await saveFirst())) return;
    const res = await post<{ document: DocumentFull }>(`/api/documents/${doc!.id}/revise`, {});
    docQuery.setData(res);
    toast.success(`Now ${res.document.number}: change it and send it again`);
  });
  /** An earlier version of the estimate, printed as it was. */
  const onPrintVersion = (revision: number) => run(`version:${revision}`, async () => {
    const { document } = await get<{ document: DocumentFull }>(`/api/documents/${doc!.id}/versions/${revision}`);
    if (garage) await printDocument(document, garage, settings ?? DEFAULT_SETTINGS, "pdf");
  });
  const [approving, setApproving] = useState(false);
  /** A job card's next step; QC passed tells the customer the vehicle is ready (as Completed did). */
  const onStep = (step: "start" | "ready_for_qc" | "qc_passed" | "qc_failed" | "reopen", note?: string) => run(`step:${step}`, async () => {
    if (!(await saveFirst())) return;
    const res = await post<{ document: DocumentFull }>(`/api/documents/${doc!.id}/step`, { step, ...(note ? { note } : {}) });
    docQuery.setData(res);
    setQc(null);
    toast.success({ start: "Work started", ready_for_qc: "Ready for QC", qc_passed: "QC passed: completed", qc_failed: "Back to work", reopen: "Reopened" }[step]);
    if (step === "qc_passed") message("vehicle_ready", res.document);
  });
  const [qc, setQc] = useState<"passed" | "failed" | null>(null);
  const [linking, setLinking] = useState(false);

  const [proformaOpen, setProformaOpen] = useState(false);
  /** The estimate or job card as a proforma invoice: printed, saved as PDF, or sent with its PDF. Nothing is recorded. */
  const onProforma = (action: "pdf" | "print" | "send") => run(`proforma:${action}`, async () => {
    const id = await saveFirst();
    if (!id || !garage) return;
    const { document } = await get<{ document: DocumentFull }>(`/api/documents/${id}`);
    docQuery.setData({ document });
    setProformaOpen(false);
    if (action === "send") askToSend(documentRequest("proforma", document, garage, settings ?? DEFAULT_SETTINGS, true));
    else await printProforma(document, garage, settings ?? DEFAULT_SETTINGS, action);
  });

  const onPrint = (mode: "pdf" | "print") => run(mode, async () => {
    const id = await saveFirst();
    if (!id || !garage) return;
    const { document } = await get<{ document: DocumentFull }>(`/api/documents/${id}`);
    docQuery.setData({ document });
    await printDocument(document, garage, settings ?? DEFAULT_SETTINGS, mode);
  });

  if (!isNew && docQuery.status === 403) return <NoAccessPage />;
  if (!isNew && docQuery.error) return <Empty title="Document not found">{docQuery.error}</Empty>;
  if (!isNew && !doc) return <Spinner />;
  if (!DOC_LABELS[type]) return <Empty title="Unknown document type" />;
  if (isNew && type === "credit_note") return <Empty title="Credit notes are made from an invoice">Open the issued invoice and choose “Credit note”.</Empty>;
  if (isNew && !canSee(docAction(type, "edit"))) return <NoAccessPage />;

  const next = CONVERTS_TO[type];
  const isInvoice = type === "invoice";

  return (
    <>
      {approval.dialog}
      <PageHeader
        back={<Link to={LIST_PATH[type]} className="mb-1 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-800"><ArrowLeft className="size-3.5" /> {label}s</Link>}
        title={
          <span className="flex items-center gap-3">
            {doc ? <span className="font-mono">{doc.number}</span> : `New ${label.toLowerCase()}`}
            {doc && <StatusBadge status={doc.status} cancelled={!!doc.cancelled} />}
            {editable && saveState}
          </span>
        }
        subtitle={
          doc && (
            <span className="flex items-center gap-3">
              <span>Created {formatDateTime(doc.createdAt)}{doc.createdBy ? ` by ${doc.createdBy}` : ""}</span>
              {doc.source && <Link className="text-brand-700 hover:underline" to={`/documents/${doc.source.id}`}>{type === "credit_note" ? "credit for" : "from"} {doc.source.number}</Link>}
              {doc.derived && <Link className="inline-flex items-center gap-1 font-medium text-brand-700 hover:underline" to={`/documents/${doc.derived.id}`}>converted to {doc.derived.number} <ArrowRight className="size-3.5" /></Link>}
              {doc.reissueOf && <Link className="text-brand-700 hover:underline" to={`/documents/${doc.reissueOf.id}`}>Corrects {doc.reissueOf.number}</Link>}
              {doc.reissuedAs && (
                <Link className="font-medium text-brand-700 hover:underline" to={`/documents/${doc.reissuedAs.id}`}>
                  Re-issued as {doc.reissuedAs.number}{doc.reissuedAs.cancelled ? " (cancelled)" : ""}
                </Link>
              )}
              {doc.forJob && <Link className="text-brand-700 hover:underline" to={`/documents/${doc.forJob.id}`}>for {doc.forJob.number}</Link>}
              {doc.estimate && (
                <Link className="inline-flex items-center gap-1.5 text-brand-700 hover:underline" to={`/documents/${doc.estimate.id}`} data-testid="job-estimate">
                  estimate {doc.estimate.number} <StatusBadge status={doc.estimate.status} />
                </Link>
              )}
            </span>
          )
        }
        actions={
          <>
            {doc && (
              <>
                <Button icon={<Printer className="size-4" />} busy={busy === "print"} onClick={() => onPrint("print")}>Print</Button>
                <Button icon={<FileDown className="size-4" />} busy={busy === "pdf"} onClick={() => onPrint("pdf")}>PDF</Button>
                {(type === "estimate" || type === "jobcard") && !doc.cancelled && <Button onClick={() => setProformaOpen(true)}>Proforma</Button>}
                {type !== "credit_note" && !(isInvoice && doc.status === "draft") && can("messages.send") && (
                  <Button icon={<Send className="size-4" />} busy={busy === "send"} onClick={onSend}>Send</Button>
                )}
              </>
            )}
            {doc?.canReissue && <Button busy={busy === "reissue"} onClick={onReissue}>Re-issue</Button>}
            {doc && type === "credit_note" && (doc.refundableFils ?? 0) > 0 && can("payments.record") && (
              <Button variant={customerDetail.data?.customer.walkIn ? "primary" : "secondary"} disabled={!customerDetail.data} onClick={() => setRefunding(true)}>Refund</Button>
            )}
            {doc && !doc.cancelled && (<>
            {doc && MANUAL[type].includes(doc.status) && can(docAction(type, "edit")) && (
              <Select value={doc.status} onChange={(e) => onStatus(e.target.value)} className="w-40" disabled={busy !== null} aria-label="Status">
                {MANUAL[type].map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
              </Select>
            )}
            {doc && type === "jobcard" && doc.status !== "converted" && can(docAction(type, "edit")) && (
              <Button icon={<FilePen className="size-4" />} busy={busy === "estimate"} onClick={onEstimate}>
                {!doc.estimate ? "Create estimate" : ["approved", "converted"].includes(doc.estimate.status) ? "Re-estimate" : `Update ${doc.estimate.number}`}
              </Button>
            )}
            {doc && type === "jobcard" && can(docAction(type, "edit")) && (
              <>
                {doc.status === "open" && (!doc.estimate || doc.estimate.status === "converted") && (
                  <Button onClick={() => run("approve", async () => { if (await saveFirst()) setApproving(true); })}>Record approval</Button>
                )}
                {doc.status === "approved" && <Button variant="primary" busy={busy === "step:start"} onClick={() => onStep("start")}>Start work</Button>}
                {doc.status === "in_progress" && <Button variant="primary" busy={busy === "step:ready_for_qc"} onClick={() => onStep("ready_for_qc")}>Ready for QC</Button>}
                {doc.status === "qc" && (
                  <>
                    <Button onClick={() => setQc("failed")}>QC failed</Button>
                    <Button variant="primary" onClick={() => setQc("passed")}>QC passed</Button>
                  </>
                )}
                {doc.status === "completed" && <Button busy={busy === "step:reopen"} onClick={() => onStep("reopen")}>Reopen</Button>}
              </>
            )}
            {doc && type === "estimate" && ["draft", "sent"].includes(doc.status) && can(docAction(type, "edit")) && canSignOnline() && (
              <Button onClick={() => run("link", async () => { if (await saveFirst()) setLinking(true); })}>Signing link</Button>
            )}
            {doc && type === "estimate" && ["draft", "sent"].includes(doc.status) && can(docAction(type, "edit")) && (
              <Button icon={<ClipboardCheck className="size-4" />} onClick={() => run("approve", async () => { if (await saveFirst()) setApproving(true); })}>Record approval</Button>
            )}
            {doc && type === "estimate" && doc.status !== "draft" && can(docAction(type, "edit")) && (doc.status !== "converted" || doc.derived) && (
              <Button icon={<FilePen className="size-4" />} busy={busy === "revise"} onClick={onRevise}>Re-estimate</Button>
            )}
            {doc && next && doc.status !== "converted" && !doc.forJob && !(type === "estimate" && doc.derived) && can(docAction(next, "edit")) && (
              <Button variant="primary" icon={<ArrowRight className="size-4" />} busy={busy === "convert"} onClick={onConvert}>
                {next === "jobcard" ? "Convert to job card" : "Create invoice"}
              </Button>
            )}
            {doc && isInvoice && doc.status === "draft" && can("invoices.issue") && (
              <Button variant="primary" icon={<CircleCheck className="size-4" />} busy={busy === "issue"} onClick={onIssue}>Issue invoice</Button>
            )}
            {doc && isInvoice && doc.status !== "draft" && can("credit_notes.issue") && (
              <Button icon={<FileMinus className="size-4" />} onClick={() => setCrediting(true)}>Credit note</Button>
            )}
            {doc && isInvoice && ["issued", "part_paid"].includes(doc.status) && can("payments.record") && (
              <Button variant="primary" icon={<Banknote className="size-4" />} onClick={() => setPaying(true)}>Record payment</Button>
            )}
            {doc && CANCELLABLE_FROM[type].includes(doc.status) && can(cancelAction(type, doc.status)) && (
              <Button onClick={() => setCancelling(true)}>Cancel {label.toLowerCase()}</Button>
            )}
            </>)}
          </>
        }
      />

      {doc?.cancelled && (
        <div className="mb-4 rounded-md border border-zinc-300 bg-zinc-100 px-3 py-2 text-sm text-zinc-800" data-testid="cancelled-banner">
          <div className="font-medium">
            Cancelled by {doc.cancelled.byName ?? "someone"} on {formatDateTime(doc.cancelled.at)} — {doc.cancelled.remark}
            {doc.cancelledBy && <> · credited by {doc.cancelledBy.creditNote}</>}
          </div>
          {doc.linkedCancelled && <div className="mt-0.5 text-xs text-zinc-500">{doc.linkedCancelled}</div>}
        </div>
      )}
      {restored && editable && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="restored">
          <span>Unsaved changes restored — they were kept on this computer.</span>
          <button type="button" onClick={discardLocal} className="font-medium underline hover:text-amber-950">Discard them</button>
        </div>
      )}
      <div className="grid gap-5 min-[1440px]:grid-cols-[1fr_300px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card title="Customer & vehicle">
            <div className="grid grid-cols-3 gap-4">
              <Field label="Customer">
                <CustomerPicker
                  value={draft.customer}
                  disabled={!isNew && !(correctedRef.current && editable)}
                  onChange={(c, plate) => {
                    // The same customer again: nothing to load, and the vehicle stays unless a plate picked another.
                    if (c && c.id === draft.customer?.id && customerDetail.data?.customer.id === c.id) {
                      const v = plate || !draft.vehicleId ? vehicleFor(vehicles, plate) : undefined;
                      if (v && v.id !== draft.vehicleId) update({ vehicleId: v.id, odometer: v.odometer });
                      return;
                    }
                    update({ customer: c, vehicleId: null, odometer: null });
                    picked.current = c ? { customerId: c.id, plate } : null;
                  }}
                  onCreate={(typed) => setNewCustomer(newCustomerFrom(typed))}
                />
              </Field>
              <Field label="Vehicle">
                <Select
                  value={draft.vehicleId ?? ""}
                  disabled={!editable || !draft.customer}
                  onChange={(e) => {
                    if (e.target.value === NEW_VEHICLE) return setAddingVehicle({ customer: draft.customer!, skip: false });
                    const v = vehicles.find((x) => x.id === e.target.value);
                    update({ vehicleId: e.target.value || null, odometer: v?.odometer ?? draft.odometer });
                  }}
                >
                  <option value="">{draft.customer ? (vehicles.length ? "Choose vehicle…" : "No vehicles on file") : "Choose a customer first"}</option>
                  {vehicles.map((v) => <option key={v.id} value={v.id}>{v.plate} — {[v.make, v.model].filter(Boolean).join(" ")}</option>)}
                  {editable && draft.customer && can("customers.edit") && <option value={NEW_VEHICLE}>+ New vehicle</option>}
                </Select>
              </Field>
              <OdometerField label="Odometer (km)" disabled={!editable} value={draft.odometer?.toString() ?? ""}
                onChange={(v) => {
                  const n = Number.parseInt(v.replace(/[,\s]/g, ""), 10);
                  update({ odometer: Number.isFinite(n) ? n : null });
                }} />
              {type === "jobcard" && (
                <>
                  <Field label="Driver name" hint="Gets the vehicle received / ready messages">
                    <Input value={draft.driverName} disabled={!editable} onChange={(e) => update({ driverName: e.target.value })} aria-label="Driver name" />
                  </Field>
                  <PhoneField label="Driver phone" before={driverPhoneBefore.current} value={draft.driverPhone} disabled={!editable} onChange={(v) => update({ driverPhone: v })} />
                </>
              )}
              <DocumentDates type={type} draft={draft} editable={editable} issued={!!doc?.issuedAt} onChange={update} />
              {isInvoice && (doc || isNew) && (
                <Field label="LPO number" hint={customerDetail.data?.customer.lpoRequired ? "This customer needs one before the invoice is issued" : "The customer's purchase order, if any"}>
                  <Input value={draft.lpoNumber} disabled={!editable || isNew} onChange={(e) => update({ lpoNumber: e.target.value })} placeholder={isNew ? "Save first" : ""} aria-label="LPO number" />
                </Field>
              )}
              {customerDetail.data && !!customerDetail.data.customer.balanceFils && (
                <div className="col-span-3 flex items-center gap-2 text-sm text-zinc-700" data-testid="customer-balance">
                  Account balance <b className="tabular">{formatAED(customerDetail.data.customer.balanceFils)}</b>
                  {customerDetail.data.customer.overLimit && <Badge tone="red">Over the credit limit</Badge>}
                  {!!customerDetail.data.customer.overdueFils && <span className="text-red-700">· {formatAED(customerDetail.data.customer.overdueFils)} overdue</span>}
                </div>
              )}
            </div>
          </Card>

          <Card title={type === "jobcard" ? "Work & parts" : "Items"} padded={false}
            actions={type === "jobcard" && !isNew && editable && can(docAction(type, "edit")) && toRequest.length > 0 && (
              <Button size="sm" icon={<PackagePlus className="size-3.5" />} busy={busy === "request-all"} onClick={onRequestAll}>Request parts ({toRequest.length})</Button>
            )}>
            <LinesTable
              type={type} vehicleId={draft.vehicleId} lines={draft.lines} editable={editable} vatRate={vatRate} includeVat={includeVat} onChange={updateLine}
              promoFils={shareTerms && type !== "credit_note" ? promoLines.map((l) => l.promoFils ?? 0) : undefined}
              onRemove={onRemoveLine}
              onAdd={(k) => update({ lines: [...draft.lines, { ...blankLine(k, settings?.pricing.labourRateFils), discountPct: customerDetail.data?.customer.discountPct ?? 0 }] })}
              onRequest={type === "jobcard" && !isNew && editable && can(docAction(type, "edit")) ? onRequest : undefined}
              onAlreadyBought={type === "jobcard" && !isNew && editable && can("purchases.manage") ? onAlreadyBought : undefined}
              onBuyUsed={type === "jobcard" && !isNew && editable && can("purchases.manage") ? onBuyUsed : undefined}
              showCost={can("costs.view")}
            />
          </Card>

          {!!doc?.uncharged?.length && (
            <div data-testid="uncharged">
              <Card title="Bought for this job, not charged">
                <ul className="flex flex-col gap-2 text-sm">
                  {doc.uncharged.map((u) => (
                    <li key={u.poLineId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="min-w-0 flex-1">{u.description}{u.qty !== 1 && ` × ${u.qty}`}{u.condition === "used" && <span className="ml-2"><Badge>Used</Badge></span>}</span>
                      {u.costFils !== undefined && <span className="tabular text-zinc-600">{formatAED(u.costFils)}</span>}
                      {editable && <Button size="sm" disabled={dirty} onClick={() => onPutBack(u)}>Put back on the job</Button>}
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          )}

          {(editable || draft.notes) && <Card title="Notes">
            <Textarea
              value={draft.notes}
              disabled={!editable}
              onChange={(e) => update({ notes: e.target.value })}
              placeholder={type === "jobcard" ? "Customer complaint, findings, technician notes…" : "Shown on the printed document"}
              rows={3}
            />
          </Card>}
        </div>

        {/* Beside the items on wide screens; below them, in two columns, on small garage screens. */}
        <div className="grid content-start gap-5 md:max-[1439px]:grid-cols-2">
          <Card title="Summary">
            <dl className="flex flex-col gap-2 text-sm" data-testid="doc-summary">
              {promo && promoFils > 0 && (
                <div className="flex items-baseline justify-between gap-3 text-emerald-700">
                  <dt className="min-w-0">
                    Promo <span className="font-mono">{promo.code}</span>
                    {editable && <button type="button" className="ml-2 text-xs text-zinc-500 underline hover:text-zinc-800 disabled:opacity-50" disabled={busy === "promo"} onClick={onRemovePromo}>Remove</button>}
                  </dt>
                  <dd className="whitespace-nowrap tabular">−{formatAED(promoFils)}</dd>
                </div>
              )}
              {/* The overall discount sits between the subtotal before it and the VAT worked out after it. */}
              <Row label="Subtotal" value={formatAED(manualShare ? totals.netFils + manualShareNet : totals.netFils)} />
              {type !== "credit_note" && (
                <DiscountRow doc={doc} editable={editable && !isNew} baseFils={discountBase} takesOffFils={manualShareNet} limitPct={settings?.pricing.discountConfirmAbovePct ?? 25}
                  busy={busy === "discount"} onApply={onApplyDiscount} onRemove={onRemoveDiscount} />
              )}
              <Row label={`VAT ${vatRate / 100}%`} value={formatAED(totals.vatFils)} />
              <div className="my-1 border-t border-dashed border-zinc-200" />
              <Row label={type === "credit_note" ? "Total credit" : "Total"} value={formatAED(totals.grossFils)} strong />
              {doc && doc.type !== "credit_note" && doc.partsCostFils !== undefined && !dirty && (
                <div className="mt-1 flex flex-col gap-1.5 border-t border-zinc-100 pt-2" data-testid="job-cost">
                  <Row label="Parts cost" value={formatAED(doc.partsCostFils)} />
                  <Row label="Margin (before VAT)" value={formatAED(doc.marginFils ?? 0)} />
                  {doc.costPending && <div className="text-xs text-amber-700">Some parts' cost isn't known yet (not received, used parts not bought yet, or used before a delivery was entered), so it isn't counted.</div>}
                  {!!doc.uncostedLines && <div className="text-xs text-amber-700">{doc.uncostedLines} typed-in part {doc.uncostedLines === 1 ? "line has" : "lines have"} no cost — pick parts from the list so margin is right.</div>}
                </div>
              )}
              {isInvoice && doc && doc.status !== "draft" && (
                <>
                  {doc.dueDate && <Row label="Due" value={formatDate(`${doc.dueDate}T00:00:00.000Z`)} />}
                  {!!doc.creditedFils && <Row label="Credited" value={formatAED(doc.creditedFils)} />}
                  <Row label="Paid" value={formatAED(doc.paidFils)} />
                  <div className="mt-1 flex items-center justify-between rounded-md bg-zinc-50 px-3 py-2">
                    <dt className="font-medium">Balance due</dt>
                    <dd className={`tabular text-base font-semibold ${doc.balanceFils > 0 ? "text-red-700" : "text-emerald-700"}`}>{formatAED(doc.balanceFils)}</dd>
                  </div>
                </>
              )}
            </dl>
            {editable && !isNew && type !== "credit_note" && !promo && !doc?.discount && (
              <div className="mt-3 flex items-center gap-2 border-t border-zinc-100 pt-3">
                <Input className="font-mono uppercase" value={promoCode} onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                  onKeyDown={(e) => { if (e.key === "Enter") onApplyPromo(); }} placeholder="Promo code" aria-label="Promo code" />
                <Button size="sm" busy={busy === "promo"} disabled={!promoCode.trim()} onClick={onApplyPromo}>Apply</Button>
              </div>
            )}
          </Card>
          {doc && !doc.cancelled && <ProgressCard type={doc.type} status={doc.status} />}
          {doc?.approval && (
            <Card title="Approval">
              <div className="space-y-1 text-sm" data-testid="approval">
                <div><b>{APPROVAL_WAY_LABELS[doc.approval.via as keyof typeof APPROVAL_WAY_LABELS] ?? doc.approval.via}</b>{doc.approval.byName ? ` · ${doc.approval.byName}` : ""}</div>
                <div className="text-zinc-600">{formatDateTime(doc.approval.at)}{doc.approval.recordedBy ? ` · recorded by ${doc.approval.recordedBy}` : ""}</div>
                {doc.approval.note && <div className="text-zinc-600">{doc.approval.note}</div>}
                {doc.approval.signature && <img src={doc.approval.signature} alt={`Signature of ${doc.approval.byName ?? "the client"}`} className="mt-1 h-16 rounded border border-zinc-200 bg-white" />}
                {doc.lines.some((l) => l.declined) && <div className="text-zinc-600">{doc.lines.filter((l) => l.declined).length} declined</div>}
              </div>
            </Card>
          )}
          {doc?.signingLink && doc.signingLink.state !== "signed" && (
            <Card title="Signing link"><SigningLinkStatus link={doc.signingLink} /></Card>
          )}
          {doc?.qc && (
            <Card title="QC">
              <div className="space-y-1 text-sm" data-testid="qc">
                <div><b>{doc.qc.result === "passed" ? "Passed" : "Failed"}</b>{doc.qc.by ? ` · ${doc.qc.by}` : ""}</div>
                {doc.qc.at && <div className="text-zinc-600">{formatDateTime(doc.qc.at)}</div>}
                {doc.qc.note && <div className="text-zinc-600">{doc.qc.note}</div>}
              </div>
            </Card>
          )}
          {!!doc?.versions?.length && (
            <Card title="Earlier versions" padded={false}>
              <ul className="divide-y divide-zinc-100 text-sm" data-testid="versions">
                {doc.versions.map((v) => (
                  <li key={v.revision} className="flex items-center justify-between gap-2 px-4 py-2">
                    <span><span className="font-mono">{v.number}</span>{v.approvedVia ? <span className="text-zinc-500"> · approved {APPROVAL_WAY_LABELS[v.approvedVia as keyof typeof APPROVAL_WAY_LABELS]?.toLowerCase() ?? v.approvedVia}</span> : null}</span>
                    <Button size="sm" icon={<FileDown className="size-3.5" />} busy={busy === `version:${v.revision}`} onClick={() => onPrintVersion(v.revision)}>PDF</Button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {doc?.vehicle && <VehicleCard vehicle={doc.vehicle} odometer={draft.odometer} />}
          {isInvoice && doc && doc.status !== "draft" && (
            <Card title="Payments" padded={false}>
              {doc.payments.length === 0 ? (
                <div className="px-4 py-3 text-sm text-zinc-500">No payments yet</div>
              ) : (
                <ul className="divide-y divide-zinc-100">
                  {doc.payments.map((p) => {
                    // What this receipt still has on this invoice (after any earlier undo).
                    const onIt = doc.payments.filter((x) => x.receiptId === p.receiptId).reduce((s, x) => s + x.amountFils, 0);
                    return (
                      <li key={p.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                        <div className="min-w-0">
                          <div className="font-medium">{p.receiptNumber ? `${p.receiptNumber} · ` : ""}{PAYMENT_LABELS[p.method] ?? p.method}{p.reference ? ` · ${p.reference}` : ""}</div>
                          <div className="text-xs text-zinc-500">{formatDate(p.paidAt)}{p.createdBy ? ` · ${p.createdBy}` : ""}{p.amountFils < 0 ? " · taken back off" : ""}</div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="tabular font-medium">{formatAED(p.amountFils)}</span>
                          {p.amountFils > 0 && onIt > 0 && p.receiptId && can("payments.record") && (
                            <Button size="sm" variant="ghost" busy={busy === `undo-${p.id}`} onClick={() => onUndo(p.receiptId!, Math.min(p.amountFils, onIt), p.id)} aria-label={`Undo ${p.receiptNumber ?? "payment"}`}>Undo</Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>
          )}
          {type === "credit_note" && doc && (
            <Card title="Reason">
              <div className="text-sm whitespace-pre-line text-zinc-800" data-testid="credit-reason">{doc.reason}</div>
              <div className="mt-2 text-xs text-zinc-600">A credit note can't be changed. It reduces what {doc.customer.name} owes.</div>
            </Card>
          )}
          {isInvoice && doc && !!doc.creditNotes?.length && (
            <Card title="Credit notes" padded={false}>
              <ul className="divide-y divide-zinc-100">
                {doc.creditNotes.map((c) => (
                  <li key={c.id} className="flex items-center justify-between px-4 py-2.5 text-sm">
                    <Link to={`/documents/${c.id}`} className="font-mono font-medium text-brand-700 hover:underline">{c.number}</Link>
                    <span className="tabular">{formatAED(c.grossFils)}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {(type === "credit_note" || isInvoice) && doc && !!doc.refunds?.length && (
            <Card title="Refunds" padded={false}>
              <ul className="divide-y divide-zinc-100" data-testid="refunds">
                {doc.refunds.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                    <span className="min-w-0"><span className="font-mono font-medium">{r.number}</span> · {PAYMENT_LABELS[r.method] ?? r.method}</span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="tabular font-medium whitespace-nowrap">{formatAED(-r.amountFils)}</span>
                      <Button size="sm" variant="ghost" busy={busy === `voucher-${r.id}`} onClick={() => run(`voucher-${r.id}`, async () => {
                        const { receipt } = await get<{ receipt: Receipt }>(`/api/receipts/${r.id}`);
                        await printRefundVoucher(receipt, garage!, settings ?? DEFAULT_SETTINGS);
                      })}>Voucher</Button>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {isInvoice && doc?.status === "draft" && doc.reissueOf && !!doc.heldFils && !doc.cancelled && (
            <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-800" data-testid="held-credit">
              {formatAED(doc.heldFils)} paid on {doc.reissueOf.number} is held for this invoice. It goes against it when it's issued.
            </div>
          )}
          {isInvoice && doc?.status === "draft" && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              This invoice is a <b>draft</b>. Issue it to give it to the customer and take payments. Issued invoices can't be edited.
            </div>
          )}
        </div>
      </div>

      <CustomerFormModal
        open={newCustomer !== null}
        initialName={newCustomer?.name} initialPhone={newCustomer?.phone}
        onClose={() => setNewCustomer(null)}
        onSaved={(c) => {
          update({ customer: c, vehicleId: null, odometer: null });
          // A new customer has no vehicles: theirs is added here, without leaving the document.
          setAddingVehicle({ customer: c, skip: true });
        }}
      />
      <VehicleFormModal
        open={addingVehicle !== null} customerId={addingVehicle?.customer.id} skip={addingVehicle?.skip}
        title={addingVehicle ? `New vehicle for ${addingVehicle.customer.name}` : undefined}
        onClose={() => setAddingVehicle(null)}
        onSaved={(v) => {
          // A reading already typed stays, unless it was another vehicle's.
          const d = draftRef.current;
          update({ vehicleId: v.id, odometer: d.vehicleId ? v.odometer : d.odometer ?? v.odometer });
          void customerDetail.reload();
        }}
      />
      <BuyUsedPartDialog request={buyingUsed} onClose={() => setBuyingUsed(null)} onDone={(d) => docQuery.setData({ document: d })} />
      <AlreadyBoughtDialog request={requesting} onClose={() => setRequesting(null)} onDone={(d) => docQuery.setData({ document: d })} />
      {doc && (
        <Card title="Messages" className="mt-5" padded={false}>
          <MessageLog documentId={doc.id} />
        </Card>
      )}
      <Modal open={proformaOpen} onClose={() => setProformaOpen(false)} title="Proforma invoice"
        footer={<>
          <Button onClick={() => setProformaOpen(false)}>Close</Button>
          <Button icon={<Printer className="size-4" />} busy={busy === "proforma:print"} onClick={() => onProforma("print")}>Print</Button>
          <Button icon={<FileDown className="size-4" />} busy={busy === "proforma:pdf"} onClick={() => onProforma("pdf")}>PDF</Button>
          {can("messages.send") && <Button variant="primary" icon={<Send className="size-4" />} busy={busy === "proforma:send"} onClick={() => onProforma("send")}>Send</Button>}
        </>}>
        <p className="text-sm text-zinc-600">
          This {type === "jobcard" ? "job card" : "estimate"} printed as a proforma invoice, with your bank details, for the customer to approve or pay against.
          It isn't a tax invoice, and it changes nothing in the books.
        </p>
      </Modal>
      {doc && <PaymentModal open={paying} doc={doc} onClose={() => setPaying(false)} onPaid={(d) => { docQuery.setData({ document: d }); void paymentMessage(d); }} />}
      {doc && (type === "estimate" || type === "jobcard") && <RecordApprovalDialog doc={doc} open={approving} onClose={() => setApproving(false)} onDone={(d) => docQuery.setData({ document: d })} />}
      {doc && type === "estimate" && <SigningLinkDialog doc={doc} garage={garage} settings={settings ?? DEFAULT_SETTINGS} open={linking} onClose={() => setLinking(false)} onDone={(d) => docQuery.setData({ document: d })} />}
      {doc && type === "jobcard" && <QcDialog number={doc.number} result={qc} busy={busy === "step:qc_passed" || busy === "step:qc_failed"} onClose={() => setQc(null)} onSave={(note) => onStep(qc === "failed" ? "qc_failed" : "qc_passed", note)} />}
      {doc && <CancelDialog doc={doc} open={cancelling} onClose={() => setCancelling(false)} onDone={() => void docQuery.reload()} />}
      {doc && type === "credit_note" && customerDetail.data && (
        <ReceivePaymentDialog customer={customerDetail.data.customer} mode={refunding ? "refund" : null} onClose={() => setRefunding(false)}
          forDocument={{ id: doc.id, number: doc.number, refundableFils: doc.refundableFils ?? 0, reason: doc.reason, minDate: doc.docDate ?? (doc.issuedAt ? dubaiDate(doc.issuedAt) : undefined) }}
          onDone={() => { void docQuery.reload(); void customerDetail.reload(); }} />
      )}
      <StockChangesDialog ask={stockAsk} />
      <LeftOverDialog ask={leftAsk} canRefund={can("payments.record")} />
      {doc && isInvoice && <CreditNoteDialog invoice={doc} open={crediting} onClose={() => setCrediting(false)} onDone={(cn) => navigate(`/documents/${cn.id}`)} />}
    </>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <dt className={strong ? "font-semibold" : "text-zinc-600"}>{label}</dt>
      <dd className={`tabular ${strong ? "text-lg font-semibold" : ""}`}>{value}</dd>
    </div>
  );
}

function PaymentModal({ open, doc, onClose, onPaid }: { open: boolean; doc: DocumentFull; onClose: () => void; onPaid: (d: DocumentFull) => void }) {
  const [amount, setAmount] = useState(doc.balanceFils);
  const [method, setMethod] = useState<string>("cash");
  const [reference, setReference] = useState("");
  const today = dubaiDate(new Date().toISOString());
  const [day, setDay] = useState(today);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setAmount(doc.balanceFils);
      setMethod("cash");
      setReference("");
      setDay(dubaiDate(new Date().toISOString()));
    }
  }, [open, doc.balanceFils]);

  const submit = async () => {
    setBusy(true);
    try {
      const res = await post<{ document: DocumentFull }>(`/api/documents/${doc.id}/payments`, {
        amountFils: amount, method, reference, paidAt: timeForDay(day || today, new Date().toISOString()),
      });
      toast.success(res.document.status === "paid" ? `${doc.number} fully paid` : "Payment recorded");
      onPaid(res.document);
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Record payment — ${doc.number}`}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={amount <= 0 || amount > doc.balanceFils} onClick={() => void submit()}>Record {formatAED(amount)}</Button>
        </>
      }
    >
      <div className="mb-4 flex items-center justify-between rounded-md bg-zinc-50 px-3 py-2 text-sm">
        <span className="text-zinc-600">Balance due</span>
        <span className="tabular font-semibold">{formatAED(doc.balanceFils)}</span>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Amount (AED)">
          <MoneyInput fils={amount} onChange={setAmount} autoFocus />
        </Field>
        <Field label="Method">
          <Select value={method} onChange={(e) => setMethod(e.target.value)}>
            {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{PAYMENT_LABELS[m]}</option>)}
          </Select>
        </Field>
        <Field label="Received on">
          <Input type="date" value={day} max={today} onChange={(e) => setDay(e.target.value)} aria-label="Received on" />
        </Field>
        <Field label="Reference" hint="Card slip, transfer or cheque number">
          <Input value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
      </div>
      {amount > doc.balanceFils && <div className="mt-3 text-sm text-red-700">That's more than the balance due.</div>}
    </Modal>
  );
}

/** Issuing a corrected draft moves only the difference on the shelf: asked first. */
interface StockAsk { number: string; changes: { partId: string; name: string; qty: number }[]; notice: string | null; dated: string; resolve: (ok: boolean) => void }
/** What happens to the money held for a corrected draft beyond its total. */
type Difference = { difference: "credit" } | { difference: "refund"; refund: { amountFils: number; method: string; date: string } };
interface LeftAsk {
  leftFils: number; oldNumber: string; customerName: string; walkIn: boolean; notice: string | null; minDate: string; resolve: (d: Difference | null) => void;
}

function StockChangesDialog({ ask }: { ask: StockAsk | null }) {
  const off = ask?.changes.filter((c) => c.qty > 0) ?? [];
  const back = ask?.changes.filter((c) => c.qty < 0) ?? [];
  return (
    <Modal open={!!ask} onClose={() => ask?.resolve(false)} title={ask ? `Issuing ${ask.number} will` : ""} width="max-w-md"
      footer={<><Button onClick={() => ask?.resolve(false)}>Go back</Button><Button variant="primary" onClick={() => ask?.resolve(true)}>Issue</Button></>}>
      {ask && (
        <div className="space-y-3 text-sm">
          {ask.notice && <p className="font-medium text-zinc-900">{ask.notice}.</p>}
          <ul className="space-y-1" data-testid="stock-changes">
            {off.map((c) => <li key={`off-${c.partId}`}>Take off the shelf: {c.name} ×{c.qty}</li>)}
            {back.map((c) => <li key={`back-${c.partId}`}>Put back on the shelf: {c.name} ×{-c.qty}</li>)}
          </ul>
          <p className="text-zinc-600">Only what changed from the cancelled invoice moves. It's a tax invoice{ask.dated} once issued, and can't be edited.</p>
        </div>
      )}
    </Modal>
  );
}

function LeftOverDialog({ ask, canRefund }: { ask: LeftAsk | null; canRefund: boolean }) {
  const today = dubaiDate(new Date().toISOString());
  const [amount, setAmount] = useState(0);
  const [method, setMethod] = useState<string>("cash");
  const [day, setDay] = useState(today);
  useEffect(() => {
    if (!ask) return;
    setAmount(ask.leftFils);
    setMethod("cash");
    setDay(dubaiDate(new Date().toISOString()));
  }, [ask]);
  const dayOk = !!day && day <= today && !!ask && day >= ask.minDate;
  // A walk-in is refunded all of it; anyone else may refund part, the rest staying as credit.
  const amountOk = !!ask && amount > 0 && amount <= ask.leftFils && (!ask.walkIn || amount === ask.leftFils);
  const rest = ask && amount > 0 && amount < ask.leftFils ? ask.leftFils - amount : 0;
  const refund = () => ask?.resolve({ difference: "refund", refund: { amountFils: amount, method, date: day } });
  return (
    <Modal open={!!ask} onClose={() => ask?.resolve(null)} title={ask ? `${formatAED(ask.leftFils)} is left over from ${ask.oldNumber}` : ""} width="max-w-md"
      footer={ask && (
        <>
          <Button onClick={() => ask.resolve(null)}>Go back</Button>
          {!ask.walkIn && <Button onClick={() => ask.resolve({ difference: "credit" })}>Keep as credit</Button>}
          {canRefund && <Button variant="primary" disabled={!dayOk || !amountOk} onClick={refund}>Refund it</Button>}
        </>
      )}>
      {ask && (
        <div className="space-y-3 text-sm">
          {ask.notice && <p className="font-medium text-zinc-900">{ask.notice}.</p>}
          <p className="text-zinc-700">
            The corrected invoice comes to less than what was paid on {ask.oldNumber}. Refund the difference now, or keep it as credit for {ask.customerName}.
          </p>
          {canRefund ? (
            <div className="space-y-2">
            <div className="grid grid-cols-3 gap-3">
              <Field label="Amount (AED)" hint={ask.walkIn ? "A walk-in customer is refunded in full" : undefined}>
                <MoneyInput fils={amount} onChange={setAmount} disabled={ask.walkIn} aria-label="Refund amount" />
              </Field>
              <Field label="Method">
                <Select value={method} onChange={(e) => setMethod(e.target.value)} aria-label="Refund method">
                  {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{PAYMENT_LABELS[m]}</option>)}
                </Select>
              </Field>
              <Field label="Date">
                <Input type="date" value={day} min={ask.minDate} max={today} onChange={(e) => setDay(e.target.value)} aria-label="Refund date" />
              </Field>
            </div>
            {amount > ask.leftFils && <p className="text-red-700">You can refund up to {formatAED(ask.leftFils)}.</p>}
            {rest > 0 && <p className="text-zinc-700">{formatAED(rest)} stays as credit for {ask.customerName}</p>}
            </div>
          ) : (
            <p className="text-zinc-600">You can't record payments{ask.walkIn ? ": a walk-in customer is refunded, so ask someone who can to issue it" : ", so it stays as credit"}.</p>
          )}
        </div>
      )}
    </Modal>
  );
}
