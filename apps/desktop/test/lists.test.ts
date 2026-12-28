import { describe, expect, it } from "vitest";
import { findSuppliers } from "../src/renderer/lib/suppliers";
import { newCustomerFrom } from "../src/renderer/lib/newCustomer";
import { oldestFirst, splitOf } from "../src/renderer/payables/split";
import { listSheet } from "../src/renderer/lib/listSheet";

const s = (name: string, more = {}) => ({ id: name, name, phone: null, email: null, trn: null, ...more });

describe("finding a supplier", () => {
  const list = [s("Fleet Fix"), s("Al Futtaim Parts", { phone: "+971 4 222 3333", email: "parts@futtaim.ae", trn: "100200300400003" }), s("Dubai Futtaim")];
  const found = (q: string) => findSuppliers(list, q).map((x) => x.name);
  it("nothing typed lists everyone in the list's order", () => expect(found("  ")).toEqual(["Fleet Fix", "Al Futtaim Parts", "Dubai Futtaim"]));
  it("by any part of the name, whatever the case", () => expect(found("FUTT")).toEqual(["Al Futtaim Parts", "Dubai Futtaim"]));
  it("by words in any order", () => expect(found("parts al")).toEqual(["Al Futtaim Parts"]));
  it("by phone however it's written", () => {
    expect(found("042223333")).toEqual(["Al Futtaim Parts"]);
    expect(found("+971 4 222")).toEqual(["Al Futtaim Parts"]);
  });
  it("by email and TRN", () => {
    expect(found("parts@fut")).toEqual(["Al Futtaim Parts"]);
    expect(found("1002003")).toEqual(["Al Futtaim Parts"]);
  });
  it("nobody", () => expect(found("zzz")).toEqual([]));
});

describe("a new customer from what was typed", () => {
  it("a phone number goes in Phone", () => {
    expect(newCustomerFrom("0501234567")).toEqual({ name: "", phone: "0501234567" });
    expect(newCustomerFrom(" +971 50 123-4567 ")).toEqual({ name: "", phone: "+971 50 123-4567" });
  });
  it("anything else is the name", () => {
    expect(newCustomerFrom("Ahmed")).toEqual({ name: "Ahmed", phone: "" });
    expect(newCustomerFrom("7 Days LLC 0501234567")).toEqual({ name: "7 Days LLC 0501234567", phone: "" });
    expect(newCustomerFrom("48213")).toEqual({ name: "48213", phone: "" });
    expect(newCustomerFrom("")).toEqual({ name: "", phone: "" });
  });
});

describe("splitting a supplier payment", () => {
  const items = [{ target: "opening" as const, id: "o", owedFils: 500 }, { target: "goods_receipt" as const, id: "g", owedFils: 1000 }, { target: "bill" as const, id: "b", owedFils: 2000 }];
  it("oldest first fills each in turn until the money runs out", () => {
    expect(oldestFirst(items, 1200)).toEqual({ "opening:o": 500, "goods_receipt:g": 700 });
    expect(oldestFirst(items, 9999)).toEqual({ "opening:o": 500, "goods_receipt:g": 1000, "bill:b": 2000 });
    expect(oldestFirst(items, 0)).toEqual({});
  });
  it("what's left over is an advance", () => {
    expect(splitOf(items, { "bill:b": 2000 }, 2500)).toEqual({
      allocations: [{ target: "bill", id: "b", amountFils: 2000 }], putFils: 2000, advanceFils: 500, problem: null,
    });
  });
  it("leaves out empty amounts", () => expect(splitOf(items, { "bill:b": 0, "goods_receipt:g": 10 }, 10).allocations).toEqual([{ target: "goods_receipt", id: "g", amountFils: 10 }]));
  it("refuses more than is owed, and more than is paid", () => {
    expect(splitOf(items, { "goods_receipt:g": 1001 }, 5000).problem).toMatch(/more than/i);
    expect(splitOf(items, { "bill:b": 2000 }, 1500).problem).toMatch(/more than/i);
  });
});

describe("a list as an Excel sheet", () => {
  const columns = [{ header: "Number", key: "number" }, { header: "Total", key: "gross", money: true }];
  const rows = [{ number: "EST-1", gross: 100 }];
  const sheet = (range: { from: string; to: string }, total?: { count: number; amountFils?: number }) => listSheet({ title: "Estimates", range, columns, rows, total, amountKey: "gross" });
  it("ends with the total of everything that matched", () => expect(sheet({ from: "", to: "" }, { count: 2, amountFils: 300 }).rows).toEqual([...rows, { number: "Total", gross: 300 }]));
  it("has no total row when the total isn't given (someone who can't see costs)", () => expect(sheet({ from: "", to: "" }, { count: 2 }).rows).toEqual(rows));
  it("says which dates it covers", () => {
    expect(sheet({ from: "2026-12-01", to: "2026-12-31" }).subtitle).toBe("01 Dec 2026 to 31 Dec 2026");
    expect(sheet({ from: "2026-12-01", to: "" }).subtitle).toBe("from 01 Dec 2026");
    expect(sheet({ from: "", to: "" })).not.toHaveProperty("subtitle");
  });
});
