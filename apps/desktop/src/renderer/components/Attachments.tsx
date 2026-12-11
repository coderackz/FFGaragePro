import { Paperclip, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { del, get, post } from "../lib/api";
import { formatDate } from "../lib/format";
import { useApi } from "../lib/useApi";
import { Button, Spinner } from "./ui";

export type OwnerType = "supplier_bill" | "expense" | "supplier_payment" | "manual_journal";
export interface AttachmentRow { id: string; fileName: string; mime: string; size: number; createdAt: string }

const MAX_FILES = 10;
const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Reads a chosen file as a data URL (what the server stores). */
export const readFile = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`Couldn't read ${f.name}`));
    r.readAsDataURL(f);
  });

/** Opens an attachment in a new window (a photo or a PDF), or saves it. */
async function openAttachment(id: string) {
  const a = await get<{ fileName: string; dataUrl: string }>(`/api/attachments/${id}`);
  const link = document.createElement("a");
  link.href = a.dataUrl;
  link.download = a.fileName;
  link.target = "_blank";
  link.click();
}

/** Saves files picked before the item existed, once it has an id. */
export async function uploadPending(ownerType: OwnerType, ownerId: string, files: File[]) {
  for (const f of files) await post("/api/attachments", { ownerType, ownerId, fileName: f.name, dataUrl: await readFile(f) });
}

/** An item's files: the supplier's invoice, a receipt photo. Photos and PDFs, up to 10. */
export function Attachments({ ownerType, ownerId, canEdit }: { ownerType: OwnerType; ownerId: string; canEdit: boolean }) {
  const { data, reload } = useApi<{ attachments: AttachmentRow[] }>(`/api/attachments?ownerType=${ownerType}&ownerId=${ownerId}`);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const add = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      await uploadPending(ownerType, ownerId, [...files]);
      toast.success(files.length === 1 ? "File attached" : `${files.length} files attached`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
      void reload();
    }
  };
  const remove = async (id: string) => {
    try {
      await del(`/api/attachments/${id}`);
      void reload();
    } catch (err) {
      toast.error((err as Error).message);
    }
  };
  if (!data) return <Spinner />;
  return (
    <div className="space-y-2">
      {data.attachments.length === 0 && <p className="text-sm text-zinc-500">No files attached</p>}
      {data.attachments.length > 0 && <ul className="divide-y divide-zinc-100">
        {data.attachments.map((a) => (
          <li key={a.id} className="flex items-center gap-2 py-2 text-sm">
            <Paperclip className="size-4 text-zinc-400" />
            <button type="button" className="truncate text-brand-800 hover:underline" onClick={() => void openAttachment(a.id).catch((e: Error) => toast.error(e.message))}>{a.fileName}</button>
            <span className="text-xs text-zinc-500">{kb(a.size)} · {formatDate(a.createdAt)}</span>
            {canEdit && (
              <button type="button" aria-label={`Remove ${a.fileName}`} className="ml-auto text-zinc-400 hover:text-red-700" onClick={() => void remove(a.id)}><Trash2 className="size-4" /></button>
            )}
          </li>
        ))}
      </ul>}
      {canEdit && data.attachments.length < MAX_FILES && (
        <>
          <input ref={input} type="file" accept="image/*,application/pdf" multiple hidden aria-label="Attach files" onChange={(e) => void add(e.target.files)} />
          <Button size="sm" icon={<Paperclip className="size-3.5" />} busy={busy} onClick={() => input.current?.click()}>Attach a file</Button>
        </>
      )}
    </div>
  );
}

/** Files picked in an editor before saving: kept here, sent once the item is saved. */
export function PendingFiles({ files, onChange }: { files: File[]; onChange: (f: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-1">
      {files.map((f, i) => (
        <div key={`${f.name}-${i}`} className="flex items-center gap-2 text-sm">
          <Paperclip className="size-4 text-zinc-400" /> {f.name} <span className="text-xs text-zinc-500">{kb(f.size)}</span>
          <button type="button" aria-label={`Remove ${f.name}`} className="ml-auto text-zinc-400 hover:text-red-700" onClick={() => onChange(files.filter((_, j) => j !== i))}><Trash2 className="size-4" /></button>
        </div>
      ))}
      <input ref={input} type="file" accept="image/*,application/pdf" multiple hidden aria-label="Attach files"
        onChange={(e) => { onChange([...files, ...(e.target.files ? [...e.target.files] : [])].slice(0, MAX_FILES)); e.target.value = ""; }} />
      {files.length < MAX_FILES && <Button size="sm" icon={<Paperclip className="size-3.5" />} onClick={() => input.current?.click()}>Attach a file</Button>}
    </div>
  );
}
