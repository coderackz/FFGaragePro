import { formatAED } from "@ffgp/shared";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

interface SignLine {
  kind: string; description: string; details: string | null; qty: number; unit: string | null; unitPriceFils: number; discountPct: number;
  grossFils: number; declined: boolean; used: boolean; suppliedByFleetFix: boolean;
}
interface SignView {
  state: "open" | "signed" | "voided" | "expired" | "changed";
  garage: { name: string; phone: string | null; email: string | null; address: string | null } | null;
  signed?: { name: string; at: string } | null;
  estimate?: {
    number: string; date: string; customerName: string | null; notes: string | null; pricesIncludeVat: boolean;
    vehicle: { plate: string | null; make: string | null; model: string | null; year: number | null } | null;
    lines: SignLine[]; totals: { netFils: number; vatFils: number; grossFils: number };
  };
}

/** /sign/<garage code>/<token> → the API address for it. */
function apiPath(): string | null {
  const m = /^\/sign\/([^/]+)\/([^/?#]+)/.exec(window.location.pathname);
  return m ? `/api/sign/${m[1]}/${m[2]}` : null;
}

const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Dubai" }).format(new Date(iso));
const dayTime = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Dubai" }).format(new Date(iso));

const STOPPED: Record<string, { title: string; text: string }> = {
  expired: { title: "This link has expired", text: "Ask the garage for a new link." },
  voided: { title: "This link no longer works", text: "The garage has sent a newer link, or stopped this one." },
  changed: { title: "This estimate has changed", text: "Ask the garage for a new link to see the latest estimate." },
};

/** The client's page: the estimate, a tick for each piece of work, their name and signature, and Approve. */
export function SignPage() {
  const path = apiPath();
  const [view, setView] = useState<SignView | null>(null);
  const [error, setError] = useState<string | null>(path ? null : "This link isn't valid. Ask the garage for a new one.");
  const [declined, setDeclined] = useState<Set<number>>(new Set());
  const [name, setName] = useState("");
  const [agree, setAgree] = useState(false);
  const [hasInk, setHasInk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef(false);

  useEffect(() => {
    if (!path) return;
    void fetch(path).then(async (res) => {
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "This link isn't valid. Ask the garage for a new one.");
      setView(body);
      setName(body.estimate?.customerName ?? "");
    }).catch((e: Error) => setError(e.message));
  }, [path]);

  const point = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height };
  };
  const down = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    const p = point(e);
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#111827";
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + 0.1, p.y + 0.1);
    ctx.stroke();
    setHasInk(true);
  };
  const move = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const p = point(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  };
  const up = () => { drawing.current = false; };
  const clear = () => {
    const c = canvas.current;
    c?.getContext("2d")?.clearRect(0, 0, c.width, c.height);
    setHasInk(false);
  };

  const approve = async () => {
    if (!path || !canvas.current) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(path, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), signature: canvas.current.toDataURL("image/png"), declined: [...declined], agree }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Something went wrong. Please try again.");
      setView(body);
      window.scrollTo({ top: 0 });
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const g = view?.garage;
  const header = (
    <header className="bg-ink px-4 py-4 text-white">
      <div className="mx-auto max-w-2xl">
        <div className="text-lg font-semibold">{g?.name ?? "Your garage"}</div>
        {(g?.phone || g?.address) && <div className="mt-0.5 text-sm text-zinc-400">{[g?.phone, g?.address].filter(Boolean).join(" · ")}</div>}
      </div>
    </header>
  );
  const shell = (body: React.ReactNode) => (
    <div className="min-h-full bg-zinc-100 text-[16px]">
      {header}
      <main className="mx-auto max-w-2xl px-4 py-5">{body}</main>
      <footer className="pb-6 text-center text-xs text-zinc-400">Fleetfix Garage Pro</footer>
    </div>
  );

  if (error) return shell(<Notice title="Can't open this link" text={error} />);
  if (!view) return shell(<div className="py-10 text-center text-zinc-500">Loading…</div>);
  const stopped = STOPPED[view.state];
  if (stopped) return shell(<Notice title={stopped.title} text={`${stopped.text}${g?.phone ? ` Call ${g.phone}.` : ""}`} />);
  const e = view.estimate!;
  const signed = view.state === "signed";
  const shownDeclined = (i: number) => (signed ? e.lines[i]!.declined : declined.has(i));
  const approvedFils = e.lines.reduce((s, l, i) => s + (shownDeclined(i) ? 0 : l.grossFils), 0);
  const vehicle = e.vehicle ? [e.vehicle.plate, [e.vehicle.make, e.vehicle.model, e.vehicle.year].filter(Boolean).join(" ")].filter(Boolean).join(" · ") : null;

  return shell(
    <div className="space-y-4">
      {signed && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-emerald-900" role="status" data-testid="signed">
          <div className="font-semibold">Approved — thank you</div>
          <div className="text-sm">Signed by {view.signed?.name}{view.signed?.at ? ` on ${dayTime(view.signed.at)}` : ""}. The garage has your approval.</div>
        </div>
      )}
      <section className="rounded-lg border border-zinc-200 bg-white">
        <div className="border-b border-zinc-100 px-4 py-3">
          <div className="flex items-baseline justify-between gap-3">
            <h1 className="text-xl font-semibold">Estimate {e.number}</h1>
            <span className="text-sm text-zinc-500">{day(e.date)}</span>
          </div>
          {e.customerName && <div className="mt-1 text-sm text-zinc-600">For {e.customerName}</div>}
          {vehicle && <div className="text-sm text-zinc-600">{vehicle}</div>}
        </div>
        {!signed && <p className="px-4 pt-3 text-sm text-zinc-600">Untick any work you don't want done.</p>}
        <ul className="divide-y divide-zinc-100">
          {e.lines.map((l, i) => {
            const off = shownDeclined(i);
            return (
              <li key={i} className="flex items-start gap-3 px-4 py-3">
                {signed
                  ? <span className={`mt-0.5 text-sm font-medium ${off ? "text-zinc-400" : "text-emerald-700"}`}>{off ? "No" : "Yes"}</span>
                  : <input type="checkbox" className="mt-1 size-5 shrink-0 accent-[#7b940a]" checked={!off} aria-label={`Approve: ${l.description}`}
                      onChange={(ev) => setDeclined((d) => { const n = new Set(d); if (ev.target.checked) n.delete(i); else n.add(i); return n; })} />}
                <div className={`min-w-0 flex-1 ${off ? "text-zinc-400 line-through" : ""}`}>
                  <div className="font-medium">{l.description}{l.used ? " (used part)" : ""}</div>
                  {l.details && <div className="text-sm text-zinc-500">{l.details}</div>}
                  <div className="text-sm text-zinc-500">{l.qty}{l.unit ? ` ${l.unit}` : ""} × {formatAED(l.unitPriceFils)}{l.discountPct ? ` − ${l.discountPct}%` : ""}</div>
                </div>
                <div className={`shrink-0 tabular-nums ${off ? "text-zinc-400 line-through" : "font-medium"}`}>{formatAED(l.grossFils)}</div>
              </li>
            );
          })}
        </ul>
        <div className="space-y-1 border-t border-zinc-200 px-4 py-3 text-sm">
          <div className="flex justify-between text-zinc-600"><span>Estimate total (incl. VAT)</span><span className="tabular-nums">{formatAED(e.totals.grossFils)}</span></div>
          <div className="flex justify-between text-base font-semibold"><span>{signed ? "Approved" : "You approve"} (incl. VAT)</span><span className="tabular-nums" data-testid="approved-total">{formatAED(approvedFils)}</span></div>
        </div>
        {e.notes && <div className="border-t border-zinc-100 px-4 py-3 text-sm text-zinc-600 whitespace-pre-line">{e.notes}</div>}
      </section>

      {!signed && (
        <section className="space-y-4 rounded-lg border border-zinc-200 bg-white px-4 py-4">
          <label className="block">
            <span className="mb-1 block text-sm font-medium">Your name</span>
            <input className="w-full rounded-md border border-zinc-300 px-3 py-2 text-base" value={name} onChange={(ev) => setName(ev.target.value)} autoComplete="name" maxLength={120} />
          </label>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-sm font-medium">Sign here</span>
              <button type="button" className="text-sm text-brand-700 underline" onClick={clear}>Clear</button>
            </div>
            <canvas ref={canvas} width={600} height={200} aria-label="Signature"
              className="h-40 w-full touch-none rounded-md border border-dashed border-zinc-400 bg-white"
              onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={up} />
          </div>
          <label className="flex items-start gap-3">
            <input type="checkbox" className="mt-1 size-5 shrink-0 accent-[#7b940a]" checked={agree} onChange={(ev) => setAgree(ev.target.checked)} />
            <span>I approve the work ticked above, {formatAED(approvedFils)} including VAT.</span>
          </label>
          {problem && <div className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">{problem}</div>}
          <button type="button" className="w-full rounded-md bg-brand px-4 py-3 text-base font-semibold text-ink disabled:opacity-50"
            disabled={busy || !agree || !hasInk || !name.trim() || declined.size === e.lines.length} onClick={() => void approve()}>
            {busy ? "Sending…" : "Approve"}
          </button>
          {declined.size === e.lines.length && <p className="text-sm text-zinc-500">Tick at least one piece of work to approve.</p>}
        </section>
      )}
    </div>,
  );
}

function Notice({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white px-4 py-6 text-center" role="status">
      <div className="text-lg font-semibold">{title}</div>
      <div className="mt-1 text-zinc-600">{text}</div>
    </div>
  );
}
