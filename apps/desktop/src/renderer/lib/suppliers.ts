import { phoneDigits } from "@ffgp/shared";

type Findable = { name: string; phone: string | null; email: string | null; trn: string | null };

/** The suppliers a typed text finds, in the list's order: every word in the name, or part of the phone, email or TRN. */
export function findSuppliers<T extends Findable>(suppliers: T[], q: string): T[] {
  const text = q.trim().toLowerCase();
  if (!text) return suppliers;
  const words = text.split(/\s+/);
  const digits = phoneDigits(text);
  return suppliers.filter((s) => {
    const name = s.name.toLowerCase();
    return words.every((w) => name.includes(w))
      || !!s.email?.toLowerCase().includes(text)
      || !!s.trn?.includes(text)
      || (digits.length >= 4 && phoneDigits(s.phone ?? "").includes(digits));
  });
}
