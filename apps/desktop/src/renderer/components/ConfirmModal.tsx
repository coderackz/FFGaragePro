import type { ReactNode } from "react";
import { Button, Modal } from "./ui";

/** A plain "are you sure" that says what will happen. */
export function ConfirmModal({ open, title, confirmLabel, danger, busy, onConfirm, onClose, children }: {
  open: boolean; title: string; confirmLabel: string; danger?: boolean; busy?: boolean;
  onConfirm: () => void; onClose: () => void; children: ReactNode;
}) {
  return (
    <Modal open={open} onClose={onClose} title={title}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant={danger ? "danger" : "primary"} busy={busy} onClick={onConfirm}>{confirmLabel}</Button></>}>
      <div className="space-y-2 text-sm text-zinc-700">{children}</div>
    </Modal>
  );
}
