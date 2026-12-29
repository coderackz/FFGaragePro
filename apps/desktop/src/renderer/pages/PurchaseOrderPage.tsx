import { ArrowLeft, Ban, FileDown, MessageCircle, PackageCheck, Plus, Printer, Save, Send, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { DEFAULT_SETTINGS, poLineNetFils } from "@ffgp/shared";
import { PartLink, PartPicker } from "../components/PartPicker";
import { LinkPartDialog } from "../components/LinkPartDialog";
import { ReceiveDialog } from "../components/ReceiveDialog";
import { SendToVendorDialog } from "../components/SendToVendorDialog";
import { SupplierPicker } from "../components/SupplierPicker";
import { PartsRequestView, VendorMessages } from "./PartsRequestView";
import { Badge, Button, Card, Empty, Field, Input, MoneyInput, NumberInput, PageHeader, Select, Spinner, StatusBadge, Table, Textarea } from "../components/ui";
import { get, patch, post } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatAED, formatDate, formatDateTime } from "../lib/format";
import type { DocLine, Part, PoLine, PurchaseOrder, Supplier } from "../lib/types";
import { useApi } from "../lib/useApi";
import { printPurchaseOrder } from "../print/print";

const blankLine = (): PoLine => ({ partId: null, description: "", qty: 1, unitCostFils: 0, jobDocumentId: null });

export function PurchaseOrderPage() {
  const { id } = useParams();
  const isNew = !id;
  const navigate = useNavigate();
  const { can, garage, settings } = useAuth();
  const poQuery = useApi<{ purchaseOrder: PurchaseOrder }>(isNew ? null : `/api/purchase-orders/${id}`);
  const po = poQuery.data?.purchaseOrder ?? null;
  // Nobody is preselected: the supplier is chosen every time.
  const [supplierId, setSupplierId] = useState("");
  const [notes, setNotes] = useState("");
  // YYYY-MM-DD or "": the order date (blank on a draft: the day it's sent) and when the parts are expected.
  const [orderDate, setOrderDate] = useState("");
  const [expectedDate, setExpectedDate] = useState("");
  const [lines, setLines] = useState<PoLine[]>([blankLine()]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [receiving, setReceiving] = useState(false);
  // "Add to catalogue": the line (by its place) being linked to a catalogue part.
  const [linking, setLinking] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  // After ordering a request: each vendor's order offered for sending in turn.
  const [toSend, setToSend] = useState<PurchaseOrder[]>([]);
  const manage = can("purchases.manage");
  const showCost = can("costs.view");
  const editable = manage && (isNew || (po?.editable ?? false));
  const suppliers = useApi<{ suppliers: Supplier[] }>(editable && !po?.request ? "/api/suppliers" : null);

  useEffect(() => {
    if (po) {
      setSupplierId(po.supplier?.id ?? "");
      setNotes(po.notes ?? "");
      setOrderDate(po.orderDate ?? "");
      setExpectedDate(po.expectedDate ?? "");
      setLines(po.lines.length ? po.lines : po.editable ? [blankLine()] : []);
      setDirty(false);
    }
  }, [po]);

  const change = (i: number, p: Partial<PoLine>) => { setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l))); setDirty(true); };
  const clean = () => lines.filter((l) => l.description.trim() !== "");
  const lineNet = (l: PoLine) => poLineNetFils({ qty: l.qty, unitCostFils: l.unitCostFils ?? 0, packSize: l.packSize, packCostFils: l.packCostFils });
  const net = clean().reduce((s, l) => s + lineNet(l), 0);

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    try { await fn(); } catch (error) { toast.error((error as Error).message); } finally { setBusy(null); }
  };

  /** Saves and returns the PO (creating it if new). Sends the loaded version so a stale screen can't overwrite. */
  const save = async (): Promise<PurchaseOrder> => {
    const body = {
      version: po?.version,
      notes,
      ...(orderDate ? { orderDate } : {}),
      expectedDate: expectedDate || null,
      lines: clean().map((l) => ({
        id: l.id, partId: l.partId, description: l.description.trim(), qty: l.qty, unitCostFils: l.unitCostFils ?? 0, jobDocumentId: l.jobDocumentId,
        packName: l.partId ? l.packName ?? null : null, packSize: l.partId ? l.packSize ?? null : null,
        packCostFils: l.partId && l.packSize ? l.packCostFils ?? null : null,
      })),
    };
    if (isNew) {
      if (!supplierId) throw new Error("Choose the supplier");
      const res = await post<{ purchaseOrder: PurchaseOrder }>("/api/purchase-orders", {
        supplierId, notes, ...(orderDate ? { orderDate } : {}), expectedDate: expectedDate || null, lines: body.lines.map(({ id: _, ...l }) => l),
      });
      setDirty(false);
      navigate(`/purchase-orders/${res.purchaseOrder.id}`, { replace: true });
      return res.purchaseOrder;
    }
    if (!dirty || !editable) return po!;
    const from = po!.supplier;
    const res = await patch<{ purchaseOrder: PurchaseOrder }>(`/api/purchase-orders/${po!.id}`, { ...body, ...(supplierId && supplierId !== from?.id ? { supplierId } : {}) });
    poQuery.setData(res);
    setDirty(false);
    const to = res.purchaseOrder.supplier;
    if (from && to && from.id !== to.id && po!.status === "sent") toast.warning(`Now with ${to.name}. Tell ${from.name} their order is off.`, { duration: 10_000 });
    return res.purchaseOrder;
  };

  const setStatus = (status: "sent" | "cancelled") => run(status, async () => {
    if (status === "cancelled" && !window.confirm(`Cancel ${po!.number}? Job cards waiting on it can request the parts again.`)) return;
    const saved = await save();
    poQuery.setData(await patch<{ purchaseOrder: PurchaseOrder }>(`/api/purchase-orders/${saved.id}`, { status, version: saved.version }));
    toast.success(status === "sent" ? (po!.status === "sent" ? "Up to date with the vendor" : "Marked as sent") : "Purchase order cancelled");
  });

  /**
   * A date changed: on a new or draft order, or with other changes unsaved, it's saved with the rest; on an order
   * already sent it's saved straight away.
   */
  const changeDate = (p: { orderDate?: string; expectedDate?: string }) => {
    if (p.orderDate !== undefined) setOrderDate(p.orderDate);
    if (p.expectedDate !== undefined) setExpectedDate(p.expectedDate);
    if (isNew || dirty || po?.status === "draft") return setDirty(true);
    if (!po || !manage || p.orderDate === "") return;
    void run("dates", async () => {
      const body = { version: po.version, ...(p.orderDate ? { orderDate: p.orderDate } : {}), ...(p.expectedDate !== undefined ? { expectedDate: p.expectedDate || null } : {}) };
      poQuery.setData(await patch<{ purchaseOrder: PurchaseOrder }>(`/api/purchase-orders/${po.id}`, body));
    });
  };

  const onPrint = (mode: "pdf" | "print") => run(mode, async () => {
    const poId = dirty ? (await save()).id : po?.id;
    if (!poId || !garage) return;
    const { purchaseOrder } = await get<{ purchaseOrder: PurchaseOrder }>(`/api/purchase-orders/${poId}`);
    poQuery.setData({ purchaseOrder });
    await printPurchaseOrder(purchaseOrder, garage, settings ?? DEFAULT_SETTINGS, mode);
  });

  /** A typed line becomes a catalogue part: on a draft, in the editor (saved with it); once sent, straight away. */
  const linkLine = async (i: number, part: Part) => {
    const l = lines[i]!;
    if (editable) return change(i, { partId: part.id, partNo: part.partNo, stocked: part.stocked, partOnHand: part.onHand, packName: null, packSize: null, packCostFils: null });
    poQuery.setData(await post<{ purchaseOrder: PurchaseOrder }>(`/api/purchase-orders/${po!.id}/lines/${l.id}/link`, { partId: part.id }));
    toast.success(`${l.description} is now ${part.partNo}`);
  };
  const canLink = (l: PoLine) => manage && !l.partId && l.condition !== "used" && l.description.trim() !== "" && (editable || !!l.linkable);

  if (!isNew && poQuery.error) return <Empty title="Purchase order not found">{poQuery.error}</Empty>;
  if (!isNew && !po) return <Spinner />;
  if (po?.request) {
    return (
      <PartsRequestView po={po} onChange={(p) => poQuery.setData({ purchaseOrder: p })}
        onOrdered={(pos) => {
          poQuery.setData({ purchaseOrder: pos[0]! });
          const ordered = pos.filter((p) => p.supplier);
          toast.success(`Ordered: ${ordered.map((p) => `${p.number} from ${p.supplier!.name}`).join(", ")}. Send each to its vendor.`, { duration: 10_000 });
          setToSend(ordered);
        }} />
    );
  }
  const canReceive = manage && po && ["draft", "sent", "part_received"].includes(po.status) && po.lines.length > 0;
  const nothingReceived = po?.lines.every((l) => (l.receivedQty ?? 0) === 0);

  return (
    <>
      <PageHeader
        back={<Link to="/purchase-orders" className="mb-1 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-800"><ArrowLeft className="size-3.5" /> Purchase orders</Link>}
        title={<span className="flex items-center gap-3">{po ? <span className="font-mono">{po.number}</span> : "New purchase order"}{po && <StatusBadge status={po.status} />}{po?.usedPart && <Badge>Used part</Badge>}{dirty && <span className="text-sm font-normal text-amber-700">Unsaved changes</span>}</span>}
        subtitle={po && `${po.supplier?.name ?? "Vendor not chosen yet"} · created ${formatDateTime(po.createdAt)}${po.createdBy ? ` by ${po.createdBy}` : ""}`}
        actions={
          <>
            {po && <Button icon={<Printer className="size-4" />} busy={busy === "print"} onClick={() => onPrint("print")}>Print</Button>}
            {po && <Button icon={<FileDown className="size-4" />} busy={busy === "pdf"} onClick={() => onPrint("pdf")}>PDF</Button>}
            {po && manage && nothingReceived && po.status !== "cancelled" && <Button variant="danger" icon={<Ban className="size-4" />} busy={busy === "cancelled"} onClick={() => setStatus("cancelled")}>Cancel order</Button>}
            {editable && <Button icon={<Save className="size-4" />} busy={busy === "save"} onClick={() => run("save", async () => { await save(); toast.success("Saved"); })}>Save</Button>}
            {po?.supplier && manage && po.status !== "cancelled" && <Button icon={<MessageCircle className="size-4" />} onClick={() => run("send", async () => { await save(); setSending(true); })}>Send to vendor</Button>}
            {po?.status === "draft" && manage && <Button icon={<Send className="size-4" />} busy={busy === "sent"} onClick={() => setStatus("sent")}>Mark as sent</Button>}
            {canReceive && <Button variant="primary" icon={<PackageCheck className="size-4" />} onClick={() => run("receive", async () => { await save(); setReceiving(true); })}>Receive delivery</Button>}
          </>
        }
      />
      {po?.changedSinceSent && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="changed-since-sent">
          <span>Changed since it was sent. {po.supplier?.name ?? "The vendor"} hasn't been told.</span>
          {manage && (
            <span className="flex gap-2">
              <Button size="sm" busy={busy === "sent"} onClick={() => setStatus("sent")}>They've been told</Button>
              <Button size="sm" icon={<MessageCircle className="size-3.5" />} onClick={() => run("send", async () => { await save(); setSending(true); })}>Send to vendor</Button>
            </span>
          )}
        </div>
      )}
      <div className="flex flex-col gap-5">
        {(isNew || (editable && po?.supplier)) && (
          <Card title="Supplier">
            <Field label="Supplier" className="max-w-sm">
              <SupplierPicker suppliers={suppliers.data?.suppliers ?? []} value={supplierId} onChange={(v) => { setSupplierId(v); setDirty(true); }} label="Supplier" none="Choose the supplier…" />
            </Field>
          </Card>
        )}
        <Card title="Dates">
          <div className="grid max-w-xl grid-cols-2 gap-4">
            <Field label="Order date" hint={po && po.status !== "draft" ? undefined : "Leave blank for the day it's sent"}>
              <Input type="date" value={orderDate} disabled={!manage || po?.status === "cancelled"} onChange={(e) => changeDate({ orderDate: e.target.value })} aria-label="Order date" />
            </Field>
            <Field label="Expected" hint="When the parts should arrive">
              <Input type="date" value={expectedDate} min={orderDate || undefined} disabled={!manage || po?.status === "cancelled" || po?.status === "received"}
                onChange={(e) => changeDate({ expectedDate: e.target.value })} aria-label="Expected date" />
            </Field>
          </div>
        </Card>
        <Card title="Items" padded={false} actions={editable && <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => { setLines((ls) => [...ls, blankLine()]); setDirty(true); }}>Line</Button>}>
          {lines.length === 0 ? <Empty title="No items" /> : (
            <table className="w-full table-fixed text-sm">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50/80 text-left text-xs font-medium tracking-wide text-zinc-500 uppercase">
                  <th className="px-4 py-2 font-medium">Part</th>
                  <th className="w-28 px-2 py-2 font-medium">For job</th>
                  <th className="w-24 px-2 py-2 text-right font-medium">{editable ? "Qty" : "Received"}</th>
                  {showCost && <th className="w-28 px-2 py-2 text-right font-medium">Cost each</th>}
                  {showCost && <th className="w-32 px-4 py-2 text-right font-medium">Amount</th>}
                  {editable && <th className="w-10" />}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {lines.map((l, i) => {
                  const asDocLine: DocLine = { kind: "part", description: l.description, qty: l.qty, unitPriceFils: 0, discountPct: 0, partId: l.partId, partNo: l.partNo, partStocked: l.stocked, partOnHand: l.partOnHand };
                  return (
                    <tr key={l.id ?? `new-${i}`} className="align-top">
                      <td className="px-4 py-1.5">
                        {editable ? (
                          <PartPicker line={asDocLine}
                            onChange={(p) => change(i, { description: p.description ?? l.description, ...(p.partId !== undefined ? { partId: p.partId, partNo: p.partNo, stocked: p.partStocked, partOnHand: p.partOnHand, ...(p.partId !== l.partId ? { packName: null, packSize: null, packCostFils: null } : {}) } : {}) })}
                            onPick={(part) => !l.unitCostFils && part.avgCostFils && change(i, { unitCostFils: part.avgCostFils })} />
                        ) : <div className="py-1">{l.description}</div>}
                        {l.late && manage && (
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-amber-800">
                            Added after this was ordered: {po?.supplier?.name ?? "the vendor"} wasn't asked for it.
                            <button type="button" className="font-medium text-brand-700 hover:underline"
                              onClick={() => void run(`again:${l.id}`, async () => { poQuery.setData(await post<{ purchaseOrder: PurchaseOrder }>(`/api/purchase-orders/${po!.id}/lines/${l.id}/request-again`, {})); toast.success("Back on a request"); })}>
                              Request again
                            </button>
                          </div>
                        )}
                        {canLink(l) && (
                          <button type="button" className="mt-1 text-xs font-medium text-brand-700 hover:underline" onClick={() => setLinking(i)}>Add to catalogue</button>
                        )}
                        {l.partId && <div className="mt-1"><PartLink line={asDocLine} editable={editable} onUnlink={() => change(i, { partId: null, partNo: null, stocked: null, partOnHand: null, packName: null, packSize: null, packCostFils: null })} /></div>}
                        {l.partId && editable && <PackChooser line={l} showCost={showCost} onChange={(p) => change(i, p)} />}
                        {l.packName && l.packSize && !editable && <div className="mt-1 text-xs text-zinc-500">{Math.round(l.qty / l.packSize)} × {l.packName}</div>}
                      </td>
                      <td className="px-2 py-2.5">{l.jobDocumentId ? <Link className="font-mono text-[13px] text-brand-700 hover:underline" to={`/documents/${l.jobDocumentId}`}>{l.jobDocumentNumber}</Link> : <span className="text-zinc-400">—</span>}</td>
                      <td className="px-2 py-1.5 text-right tabular">
                        {editable ? <NumberInput value={l.qty} onChange={(qty) => change(i, { qty })} className="h-8" aria-label="Order quantity" /> : <div className="py-1">{l.receivedQty ?? 0} / {l.qty}</div>}
                      </td>
                      {showCost && <td className="px-2 py-1.5 text-right tabular">{editable ? <MoneyInput fils={l.unitCostFils ?? 0} onChange={(unitCostFils) => change(i, { unitCostFils, packCostFils: null })} className="h-8" aria-label="Unit cost" /> : <div className="py-1">{formatAED(l.unitCostFils ?? 0)}</div>}</td>}
                      {showCost && <td className="px-4 py-2.5 text-right font-medium whitespace-nowrap tabular">{formatAED(lineNet(l))}</td>}
                      {editable && (
                        <td className="pt-1.5 pr-2">
                          <button type="button" onClick={() => { setLines((ls) => ls.filter((_, j) => j !== i)); setDirty(true); }} className="rounded p-1.5 text-zinc-400 hover:bg-red-50 hover:text-red-600" aria-label="Remove line"><Trash2 className="size-4" /></button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {showCost && <div className="flex justify-end border-t border-zinc-100 px-4 py-2.5 text-sm"><span className="mr-6 text-zinc-500">Total before VAT</span><span className="font-semibold tabular" data-testid="po-net">{formatAED(net)}</span></div>}
        </Card>
        {(editable || notes) && (
          <Card title="Notes"><Textarea value={notes} disabled={!editable} onChange={(e) => { setNotes(e.target.value); setDirty(true); }} rows={2} placeholder="Shown on the printed purchase order" /></Card>
        )}
        {po?.receipts && po.receipts.length > 0 && (
          <Card title="Deliveries" padded={false}>
            <Table rows={po.receipts} rowKey={(r) => r.id}
              columns={[
                { header: "Received", cell: (r) => (r.receivedDate ? formatDate(r.receivedDate) : formatDateTime(r.createdAt)) },
                { header: "By", cell: (r) => r.createdBy ?? "—" },
                { header: "Supplier invoice", cell: (r) => `${r.supplierInvoiceNo ?? "—"}${r.supplierInvoiceDate ? ` · ${formatDate(r.supplierInvoiceDate)}` : ""}` },
                { header: "Net", cell: (r) => formatAED(r.netFils), align: "right" },
                { header: "VAT", cell: (r) => formatAED(r.vatFils), align: "right" },
                { header: "Total", cell: (r) => formatAED(r.grossFils), align: "right" },
              ]} />
          </Card>
        )}
      </div>
      {po && !!po.messages?.length && <div className="mt-5"><VendorMessages po={po} /></div>}
      {po && <SendToVendorDialog po={po} open={sending} onClose={() => setSending(false)} onSent={(p) => poQuery.setData({ purchaseOrder: p })} />}
      {toSend[0] && (
        <SendToVendorDialog key={toSend[0].id} po={toSend[0]} open onClose={() => setToSend((q) => q.slice(1))}
          onSent={(p) => { if (p.id === po?.id) poQuery.setData({ purchaseOrder: p }); }} />
      )}
      <LinkPartDialog open={linking !== null} description={linking !== null ? lines[linking]?.description ?? "" : ""}
        supplierId={po?.supplier?.id ?? (supplierId || null)} onClose={() => setLinking(null)} onPicked={(part) => linkLine(linking!, part)} />
      {po && <ReceiveDialog po={po} open={receiving} onClose={() => setReceiving(false)} onDone={(p) => poQuery.setData({ purchaseOrder: p })} onLinked={(p) => poQuery.setData({ purchaseOrder: p })} />}
    </>
  );
}

/**
 * Buying a part in its packs: pick the pack, then the number of packs and the price per pack. The line still holds
 * the quantity and cost in the part's own unit (what receiving and stock use).
 */
function PackChooser({ line, showCost, onChange }: { line: PoLine; showCost: boolean; onChange: (p: Partial<PoLine>) => void }) {
  const part = useApi<{ part: Part }>(line.partId ? `/api/parts/${line.partId}` : null);
  const packs = part.data?.part.packs ?? [];
  if (!packs.length) return null;
  const size = line.packSize ?? null;
  const count = size ? Math.round(line.qty / size) : 0;
  const choose = (name: string) => {
    const p = packs.find((x) => x.name === name);
    if (!p) return onChange({ packName: null, packSize: null, packCostFils: null });
    const n = Math.max(1, Math.round(line.qty / p.size) || 1);
    onChange({ packName: p.name, packSize: p.size, qty: n * p.size, packCostFils: Math.round((line.unitCostFils ?? 0) * p.size) });
  };
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-600">
      <label className="inline-flex items-center gap-1.5 whitespace-nowrap">Buy in
        <span className="w-36 shrink-0">
          <Select value={line.packName ?? ""} onChange={(e) => choose(e.target.value)} className="!h-7 text-xs" aria-label="Buy in">
            <option value="">{part.data?.part.unit ?? "units"}</option>
            {packs.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
          </Select>
        </span>
      </label>
      {size && (
        <>
          <label className="inline-flex items-center gap-1.5 whitespace-nowrap">Packs
            <span className="w-16 shrink-0"><NumberInput value={count} min={1} onChange={(n) => onChange({ qty: Math.max(1, Math.round(n)) * size })} className="!h-7 text-xs" aria-label="Packs" /></span>
          </label>
          {showCost && (
            <label className="inline-flex items-center gap-1.5 whitespace-nowrap">Cost per pack
              <span className="w-24 shrink-0"><MoneyInput fils={line.packCostFils ?? Math.round((line.unitCostFils ?? 0) * size)} onChange={(c) => onChange({ packCostFils: c, unitCostFils: Math.round(c / size) })} className="!h-7 text-xs" aria-label="Cost per pack" /></span>
            </label>
          )}
          <span className="whitespace-nowrap">= {line.qty} {part.data?.part.unit}</span>
        </>
      )}
    </div>
  );
}
