import { DEFAULT_SETTINGS, type Settings } from "@ffgp/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The garage server and the notifications are stand-ins: what matters is whether anything is asked or offered.
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock("../src/renderer/lib/api", () => api);
vi.mock("sonner", () => ({ toast }));
vi.mock("../src/renderer/messages/pdf", () => ({ makePdf: vi.fn(async () => "") }));

const { afterAction } = await import("../src/renderer/messages/triggers");
type SendRequest = Parameters<typeof afterAction>[0];

const issued: SendRequest = { event: "invoice_issued", customerId: "c1", documentId: "d1", values: { customerName: "Omar", garageName: "Al Quoz Auto Care" } };
const withMode = (mode: "ask" | "auto"): Settings => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.messages.invoice_issued = { ...s.messages.invoice_issued, on: true, mode, channel: "email" };
  return s;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation(async (path: string) =>
    path.endsWith("/contacts") ? { contacts: [] } : { customer: { id: "c1", kind: "individual", name: "Omar", phone: "0501234567", email: "omar@example.com", balanceFils: 0 } });
  api.post.mockResolvedValue({ message: { id: "m1" } });
});

describe("a message after issuing or a payment follows the role (a Cashier can't send)", () => {
  it("can't send: nothing is loaded, offered or sent, whether the garage asks first or sends by itself", async () => {
    for (const mode of ["ask", "auto"] as const) {
      await afterAction(issued, withMode(mode), false);
    }
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
  it("may send: asking first offers the message", async () => {
    await afterAction(issued, withMode("ask"), true);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("Send a message?"), expect.anything());
  });
  it("may send: automatic emails go", async () => {
    await afterAction(issued, withMode("auto"), true);
    expect(api.post).toHaveBeenCalledWith("/api/messages", expect.objectContaining({ channel: "email", recipient: "omar@example.com" }));
  });
});
