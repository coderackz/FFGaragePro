import { useRef, useState, type FormEvent } from "react";
import type { ApprovalInput } from "@ffgp/shared";
import { ApiError } from "../lib/api";
import { Button, Field, Input, Modal } from "./ui";
import { PasswordField } from "./fields";

/**
 * Approval box: when a save is refused because a discount or credit is over what the user may do, asks for an
 * approver's username and password on the spot and retries with them. `withApproval(send)` runs `send()` and, on a
 * discount_approval refusal, asks and calls `send(approval)` until it works or the person cancels.
 */
export function useOwnerApproval() {
  const [ask, setAsk] = useState<{ message: string; resolve: (a: ApprovalInput | null) => void } | null>(null);
  const [form, setForm] = useState({ username: "", password: "" });
  const resolved = useRef(false);

  const request = (message: string) =>
    new Promise<ApprovalInput | null>((resolve) => {
      resolved.current = false;
      setForm((f) => ({ username: f.username, password: "" }));
      setAsk({ message, resolve });
    });
  const finish = (a: ApprovalInput | null) => {
    if (resolved.current) return;
    resolved.current = true;
    ask?.resolve(a);
    setAsk(null);
  };

  async function withApproval<T>(send: (approval?: ApprovalInput) => Promise<T>): Promise<T> {
    let approval: ApprovalInput | undefined;
    let message: string | null = null;
    for (;;) {
      try {
        return await send(approval);
      } catch (err) {
        // Any "…_approval" refusal: a discount over the limit, going over a credit limit.
        if (!(err instanceof ApiError) || !err.code?.endsWith("_approval")) throw err;
        message = !approval || err.code === "not_allowed_approval" ? err.message : "That username or password isn't right. Ask the person approving to try again.";
        const given = await request(message);
        if (!given) throw new Error("Not done: it needs approval.");
        approval = given;
      }
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    finish({ username: form.username.trim(), password: form.password });
  };

  const dialog = (
    <Modal
      open={!!ask}
      title="Approval"
      onClose={() => finish(null)}
      footer={<><Button onClick={() => finish(null)}>Cancel</Button><Button variant="primary" type="submit" form="approval">Approve</Button></>}
    >
      <form id="approval" onSubmit={submit} className="space-y-3">
        <p className="text-sm text-zinc-700">{ask?.message.replace(/\.?$/, ".")} Someone allowed to approve: username and password.</p>
        <Field label="Username"><Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" autoFocus required /></Field>
        <PasswordField label="Password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="off" required />
      </form>
    </Modal>
  );
  return { withApproval, dialog };
}
