import type { PayableTarget } from "@ffgp/shared";

/** What a supplier payment is put against, by item (`target:id`), in fils. */
export type Split = Record<string, number>;
type Owed = Pick<PayableTarget, "target" | "id"> & { owedFils: number };
export const itemKey = (i: Pick<PayableTarget, "target" | "id">) => `${i.target}:${i.id}`;

/** `amount` put against the items in their order (oldest due first), each in full until it runs out. */
export function oldestFirst(items: Owed[], amount: number): Split {
  const split: Split = {};
  let left = amount;
  for (const i of items) {
    if (left <= 0) break;
    split[itemKey(i)] = Math.min(left, i.owedFils);
    left -= split[itemKey(i)]!;
  }
  return split;
}

/** What a payment of `amount` does: what goes against each item, what's left as an advance, and what's wrong (or null). */
export function splitOf(items: Owed[], split: Split, amount: number) {
  const allocations: PayableTarget[] = items
    .filter((i) => (split[itemKey(i)] ?? 0) > 0)
    .map((i) => ({ target: i.target, id: i.id, amountFils: split[itemKey(i)]! }));
  const putFils = allocations.reduce((s, a) => s + a.amountFils, 0);
  const over = items.some((i) => (split[itemKey(i)] ?? 0) > i.owedFils);
  const problem = over ? "An amount is more than is owed on it" : putFils > amount ? "The amounts below come to more than the payment" : null;
  return { allocations, putFils, advanceFils: Math.max(amount - putFils, 0), problem };
}
