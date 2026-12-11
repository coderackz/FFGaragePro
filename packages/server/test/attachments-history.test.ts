import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { addDays } from "../src/books/post";
import { postPending } from "../src/books/pending";
import { addUser, call, makeApp, setUp } from "./helpers";

const A = SYSTEM_ACCOUNTS;
const RENT = "00000000-0000-4000-8000-0000000a6010";
const CHARGES = "00000000-0000-4000-8000-0000000a6030";
const today = () => dubaiDate(new Date().toISOString());
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64")}`;
const EXE = `data:application/x-msdownload;base64,${Buffer.from("MZ").toString("base64")}`;

async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -60) });
  const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Al Quoz Properties" })).body.supplier;
  const bill = (await call(app, "POST", "/api/bills", owner, {
    supplierId: supplier.id, supplierInvoiceNo: "R-1", billDate: today(), lines: [{ accountId: RENT, description: "Bay rent", netFils: 10000 }],
  })).body.bill;
  const attach = (dataUrl: string, fileName = "file.png", ownerId = bill.id, ownerType = "supplier_bill") =>
    call(app, "POST", "/api/attachments", owner, { ownerType, ownerId, fileName, dataUrl });
  return { app, owner, supplier, bill, attach };
}

describe("attachments", () => {
  it("attach and list", async () => {
    const { app, owner, bill, attach } = await garage();
    const res = await attach(PNG, "invoice.png");
    expect(res.status).toBe(200);
    const list = (await call(app, "GET", `/api/attachments?ownerType=supplier_bill&ownerId=${bill.id}`, owner)).body.attachments;
    expect(list).toEqual([{ id: res.body.attachment.id, fileName: "invoice.png", mime: "image/png", size: 70, createdAt: expect.any(String) }]);
    const file = (await call(app, "GET", `/api/attachments/${list[0].id}`, owner)).body;
    expect(file).toMatchObject({ fileName: "invoice.png", mime: "image/png", dataUrl: PNG });
    expect((await call(app, "GET", `/api/bills/${bill.id}`, owner)).body.bill.attachmentCount).toBe(1);
    expect((await call(app, "DELETE", `/api/attachments/${list[0].id}`, owner)).status).toBe(200);
    expect((await call(app, "GET", `/api/attachments?ownerType=supplier_bill&ownerId=${bill.id}`, owner)).body.attachments).toEqual([]);
  });

  it("pdf allowed, exe refused", async () => {
    const { attach } = await garage();
    expect((await attach(PDF, "invoice.pdf")).status).toBe(200);
    const bad = await attach(EXE, "run.exe");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("Attach a photo or a PDF");
  });

  it("11th file refused", async () => {
    const { attach } = await garage();
    for (let i = 0; i < 10; i++) expect((await attach(PNG, `p${i}.png`)).status).toBe(200);
    const res = await attach(PNG, "p10.png");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Up to 10 files can be attached");
  });

  it("an unknown item refused", async () => {
    const { attach } = await garage();
    expect((await attach(PNG, "x.png", "nope")).status).toBe(404);
  });

  it("an advisor can't attach to a bill", async () => {
    const { app, owner, bill } = await garage();
    const advisor = await addUser(app, owner, "advisor");
    expect((await call(app, "POST", "/api/attachments", advisor, { ownerType: "supplier_bill", ownerId: bill.id, fileName: "x.png", dataUrl: PNG })).status).toBe(403);
    expect((await call(app, "GET", `/api/attachments?ownerType=supplier_bill&ownerId=${bill.id}`, advisor)).status).toBe(403);
  });

  it("old expense photo route still works", async () => {
    const { app, owner } = await garage();
    const x = (await call(app, "POST", "/api/expenses", owner, {
      date: today(), accountId: CHARGES, description: "Fuel", netFils: 1000, paidFromAccountId: A.cash.id, photo: PNG,
    })).body.expense;
    expect(x.hasPhoto).toBe(true);
    expect((await call(app, "GET", `/api/expenses/${x.id}/photo`, owner)).body.photo).toBe(PNG);
    expect((await call(app, "GET", `/api/attachments?ownerType=expense&ownerId=${x.id}`, owner)).body.attachments).toHaveLength(1);
  });
});

describe("edit history", () => {
  async function edited() {
    const g = await garage();
    postPending(g.app.db);
    await call(g.app, "PUT", `/api/bills/${g.bill.id}`, g.owner, {
      supplierId: g.supplier.id, supplierInvoiceNo: "R-1", billDate: today(), lines: [{ accountId: RENT, description: "Bay rent", netFils: 12000 }],
    });
    return g;
  }

  it("ledger hides same-date edit pairs by default and shows them with history=1", async () => {
    const { app, owner } = await edited();
    const rent = (q = "") => call(app, "GET", `/api/books/ledger?accountId=${RENT}${q}`, owner);
    const plain = (await rent()).body;
    expect(plain.rows.map((r: { debitFils: number; creditFils: number }) => [r.debitFils, r.creditFils])).toEqual([[12000, 0]]);
    const all = (await rent("&history=1")).body;
    expect(all.rows.map((r: { debitFils: number; creditFils: number }) => [r.debitFils, r.creditFils])).toEqual([[10000, 0], [0, 10000], [12000, 0]]);
    expect(all.closingFils).toBe(plain.closingFils);
    const list = async (q = "") => (await call(app, "GET", `/api/books/journals?sourceType=supplier_bill${q}`, owner)).body.journals.length;
    expect(await list()).toBe(1);
    expect((await call(app, "GET", "/api/books/journals?history=1", owner)).body.journals.length).toBe(3);
  });

  it("ledger with a date range, as the screen asks for it, either way", async () => {
    const { app, owner } = await edited();
    for (const h of ["", "&history=1"]) {
      const res = await call(app, "GET", `/api/books/ledger?accountId=${RENT}&from=${today()}&to=${today()}${h}`, owner);
      expect(res.body.error).toBeUndefined();
      expect(res.status).toBe(200);
      expect(res.body.closingFils).toBe(12000);
    }
  });

  it("trial balance unchanged either way", async () => {
    const { app, owner } = await edited();
    const tb = (await call(app, "GET", "/api/books/trial-balance", owner)).body;
    const row = tb.rows.find((r: { accountId: string }) => r.accountId === RENT) ?? tb.rows.find((r: { code: string }) => r.code === "6010");
    expect(row.debitFils - (row.creditFils ?? 0)).toBe(12000);
  });

  it("audit lists an item's edits", async () => {
    const { app, owner, bill } = await edited();
    const accountant = await addUser(app, owner, "accountant");
    const h = (await call(app, "GET", `/api/history/supplier_bill/${bill.id}`, accountant)).body.entries;
    expect(h.map((e: { action: string }) => e.action)).toEqual(["item.edit", "item.create"]);
    expect(h[0].before.lines[0].netFils).toBe(10000);
    expect(h[0].after.lines[0].netFils).toBe(12000);
    const all = (await call(app, "GET", `/api/audit?entity=supplier_bill&entityId=${bill.id}`, owner)).body.entries;
    expect(all).toHaveLength(2);
  });
});
