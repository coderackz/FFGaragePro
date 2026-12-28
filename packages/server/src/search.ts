// Plates and VINs are found however they're typed: K48213, k-48213 and "K 48213" all find DXB K 48213.

const plain = (text: string) => text.replace(/[\s-]/g, "");
const escaped = (text: string) => text.replace(/[%_\\]/g, (m) => `\\${m}`);

/** SQL: the plate in `column` has the searched text (`:plate`, from plateSearch), spaces and dashes aside. */
export const plateHas = (column: string) => `(:plate IS NOT NULL AND replace(replace(${column}, ' ', ''), '-', '') LIKE :plate ESCAPE '\\')`;

/** The `:plate` for a search text (null: too short to look for). */
export function plateSearch(q: string | null | undefined): string | null {
  const p = plain(q ?? "");
  return p.length >= 2 ? `%${escaped(p)}%` : null;
}

/** SQL: the VIN in `column` has the searched text (`:vin`, from vinSearch). */
export const vinHas = (column: string) => `(:vin IS NOT NULL AND ${column} LIKE :vin ESCAPE '\\')`;

/** The `:vin` for a search text: 5 or more letters and digits with a digit among them, so names aren't looked for in VINs. */
export function vinSearch(q: string | null | undefined): string | null {
  const v = plain(q ?? "");
  return /^[a-z0-9]{5,17}$/i.test(v) && /\d/.test(v) ? `%${v}%` : null;
}
