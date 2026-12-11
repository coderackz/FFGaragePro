import { dubaiDate, formatNumberOf, LOCAL_SETTING_PREFIXES, NUMBER_KINDS, prefixOf, readSettings, sectionRows, startOf, type NumberKind, type Settings, type SettingsSection, vatPeriods } from "@ffgp/shared";
import { audit } from "./audit";
import type { Db } from "./db";
import { badRequest } from "./errors";
import { numberInUse, previewNumber } from "./numbering";

const notLocal = LOCAL_SETTING_PREFIXES.map((p) => `key NOT LIKE '${p}%'`).join(" AND ");

/** The garage's settings, with defaults for anything not stored (or stored by a newer app version). */
export function getSettings(db: Db): Settings {
  return readSettings(db.all<{ key: string; value: string }>(`SELECT key, value FROM settings WHERE ${notLocal}`));
}

/** Image values are logged as "(image)": the log says that it changed, not the picture itself. */
const forLog = (v: unknown) => (typeof v === "string" && v.startsWith("data:image/") ? "(image)" : v);

/** Only the fields that differ, as {before, after}; null when nothing changed. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of Object.keys(after)) {
    if (JSON.stringify(before[k] ?? null) === JSON.stringify(after[k] ?? null)) continue;
    b[k] = forLog(before[k] ?? null);
    a[k] = forLog(after[k] ?? null);
  }
  return Object.keys(a).length ? { before: b, after: a } : null;
}

/** Hook for sections with rules beyond their schema (numbering can't go backwards). */
type SectionCheck = (db: Db, next: Settings[SettingsSection]) => void;
const checks: Partial<Record<SettingsSection, SectionCheck>> = {};
export function registerSectionCheck<S extends SettingsSection>(section: S, check: (db: Db, next: Settings[S]) => void): void {
  checks[section] = check as SectionCheck;
}

/** Saves one section's fields (and nothing else), logging what changed. */
export function saveSection(db: Db, userId: string, section: SettingsSection, input: unknown): Settings {
  const rows = sectionRows(section, input);
  return db.tx(() => {
    const current = getSettings(db);
    const next = readSettings(rows)[section];
    checks[section]?.(db, next);
    for (const r of rows) {
      db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [r.key, r.value]);
    }
    const changed = diff(current[section] as Record<string, unknown>, next as Record<string, unknown>);
    if (changed) audit(db, { action: "settings.change", entity: "settings", entityId: section, ...changed, userId });
    return getSettings(db);
  });
}

/** What the next main-series number of each kind will look like, e.g. "INV-00143". */
export function nextNumbers(db: Db): Record<NumberKind, string> {
  const s = getSettings(db);
  return Object.fromEntries(
    NUMBER_KINDS.map((k) => {
      const n = previewNumber(db, k);
      return [k, formatNumberOf(k, n, "", prefixOf(s, k))];
    }),
  ) as Record<NumberKind, string>;
}

/**
 * Numbering may only move forward: a changed "next number" below what the series would hand out next is refused,
 * so an invoice number never goes backwards. (The cloud also never goes below a start, see takeNumber.)
 */
export function checkNumbering(db: Db, next: Settings["numbering"]): void {
  const current = getSettings(db);
  const proposed: Settings = { ...current, numbering: next };
  // A prefix already printed on another type's documents would give two documents the same number.
  const PLURAL: Record<NumberKind, string> = {
    estimate: "estimates", jobcard: "job cards", invoice: "invoices", purchase_order: "purchase orders", credit_note: "credit notes", receipt: "receipts",
    journal: "journals", supplier_payment: "supplier payments", expense: "expenses", supplier_return: "returns to suppliers",
    warranty_claim: "warranty claims", manual_journal: "manual journals",
  };
  const usedBy = (prefix: string, kind: NumberKind): NumberKind | null => {
    for (const other of NUMBER_KINDS) {
      if (other !== kind && numberInUse(db, other, prefix)) return other;
    }
    return null;
  };
  for (const kind of NUMBER_KINDS) {
    const prefix = prefixOf(proposed, kind);
    if (prefix === prefixOf(current, kind)) continue;
    const other = usedBy(prefix, kind);
    if (other) throw badRequest(`${prefix} is already on ${PLURAL[other]}. Choose another prefix for ${PLURAL[kind]}.`);
  }
  for (const kind of NUMBER_KINDS) {
    if (startOf(proposed, kind) === startOf(current, kind)) continue;
    const upcoming = previewNumber(db, kind);
    if (startOf(proposed, kind) < upcoming) {
      const prefix = prefixOf(proposed, kind);
      const shown = formatNumberOf(kind, upcoming, "", prefix);
      throw badRequest(`${prefix} can't go back: the next number is ${shown}`);
    }
  }
}
registerSectionCheck("numbering", checkNumbering);

const dayLabel = (ymd: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${ymd}T00:00:00Z`));

/** The books: the lock date is always before today; the start date can't move once anything is posted. */
registerSectionCheck("books", (db, next) => {
  const current = getSettings(db).books;
  if (next.lockDate && next.lockDate >= dubaiDate(new Date().toISOString())) throw badRequest("Lock the books up to a date before today");
  // A filed VAT return keeps its period locked: anything posted there now would be in no return.
  const filedTo = db.get<{ t: string | null }>("SELECT MAX(period_to) AS t FROM vat_returns")!.t;
  if (filedTo && (!next.lockDate || next.lockDate < filedTo)) {
    throw badRequest(`A VAT return is filed up to ${dayLabel(filedTo)}: the books stay locked up to that day at least`);
  }
  for (const [method, id] of Object.entries(next.methodAccounts)) {
    const a = db.get<{ type: string; active: number }>("SELECT type, active FROM accounts WHERE id = ?", [id]);
    if (!a || a.type !== "asset" || !a.active) throw badRequest(`Payments by ${method.replace("_", " ")} must go to an asset account in use (cash, bank, card or cheques)`);
  }
  if (next.startDate !== current.startDate && current.startDate && db.get("SELECT 1 FROM journal_entries LIMIT 1")) {
    throw badRequest(`The books have started on ${dayLabel(current.startDate)}: the start date can't change`);
  }
});

/**
 * VAT periods: once returns are filed, a new schedule may not cut across them (that would leave VAT undeclared or
 * settle it twice). It can match the filed periods exactly, or start after the last one.
 */
registerSectionCheck("tax", (db, next) => {
  const filed = db.all<{ period_from: string; period_to: string }>("SELECT period_from, period_to FROM vat_returns ORDER BY period_to");
  if (!filed.length) return;
  const last = filed[filed.length - 1]!.period_to;
  const restart = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  if (!next.firstPeriodStart) throw badRequest(`VAT returns are filed: start the new VAT periods on ${dayLabel(restart)}`);
  const until = [last, dubaiDate(new Date().toISOString())].sort()[1]!;
  for (const p of vatPeriods(next, until)) {
    const clash = filed.find((f) => f.period_from <= p.to && f.period_to >= p.from && (f.period_from !== p.from || f.period_to !== p.to));
    if (clash) {
      throw badRequest(`The VAT periods would cut across the return filed for ${dayLabel(clash.period_from)} – ${dayLabel(clash.period_to)}: start the new VAT periods on ${dayLabel(restart)}`);
    }
  }
});

/**
 * Secrets (the SMTP password) live in the settings table as `secret.<name>`, so they sync to the cloud that sends the
 * mail, but `getSettings` never reads them and no route returns them.
 */
export type SecretName = "smtp.password" | `integration.${"whatsapp" | "zoho" | "quickbooks"}`;

export function getSecret(db: Db, name: SecretName): string | null {
  const row = db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [`secret.${name}`]);
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as unknown;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/** Saves or removes a secret; the activity log says only that it changed. */
export function setSecret(db: Db, userId: string, name: SecretName, value: string | null, o: { silent?: boolean } = {}): void {
  db.tx(() => {
    const had = getSecret(db, name) !== null;
    if (value) db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [`secret.${name}`, JSON.stringify(value)]);
    else db.run("DELETE FROM settings WHERE key = ?", [`secret.${name}`]);
    if (!o.silent && (value || had)) {
      audit(db, { action: "settings.change", entity: "settings", entityId: "messages.password", before: null, after: { smtpPassword: value ? "(changed)" : "(removed)" }, userId });
    }
  });
}

/** Email can go out: a mail server, a from address and a password are all set. */
export function emailReady(db: Db): boolean {
  const m = getSettings(db).messages;
  return !!(m.smtpHost && m.fromAddress && getSecret(db, "smtp.password"));
}

