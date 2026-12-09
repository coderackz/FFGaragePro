import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { actionsFor, can, OWNER_ROLE_ID, type Action, type RolePermissions } from "@ffgp/shared";
import type { Db } from "./db";
import { forbidden, unauthorized } from "./errors";

const SESSION_DAYS = 30;

export interface SessionUser {
  id: string;
  name: string;
  username: string;
  /** The role id held in users.role. */
  role: string;
  /** The role's name; null when the role can't be found (e.g. deleted on another PC). */
  roleName: string | null;
  owner: boolean;
  perms: ReadonlySet<Action>;
  maxDiscountPct: number;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltB64, hashB64] = stored.split("$");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const actual = scryptSync(password, Buffer.from(saltB64, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function createSession(db: Db, userId: string): string {
  const token = randomBytes(32).toString("base64url");
  const created = new Date();
  const expires = new Date(created.getTime() + SESSION_DAYS * 86_400_000);
  db.run("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
    tokenHash(token),
    userId,
    created.toISOString(),
    expires.toISOString(),
  ]);
  return token;
}

export function endSession(db: Db, token: string): void {
  db.run("DELETE FROM sessions WHERE token_hash = ?", [tokenHash(token)]);
}

export function bearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A role's stored permissions, or null when they can't be read (treated like a missing role): not JSON, not an object,
 * or `areas` / `rights` present in the wrong shape.
 */
export function readPermissions(json: string | null): RolePermissions | null {
  if (json === null) return null;
  let p: unknown;
  try {
    p = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(p)) return null;
  if (p.areas !== undefined && !isObject(p.areas)) return null;
  if (p.rights !== undefined && !Array.isArray(p.rights)) return null;
  return p as unknown as RolePermissions;
}

/** The user's role as it stands now: read on every request, so a change applies to the next one. */
function withRole(db: Db, u: { id: string; name: string; username: string; role: string }): SessionUser {
  const r = db.get<{ name: string; permissions: string; max_discount_pct: number }>("SELECT name, permissions, max_discount_pct FROM roles WHERE id = ?", [u.role]);
  const base = { id: u.id, name: u.name, username: u.username, role: u.role };
  if (u.role === OWNER_ROLE_ID) return { ...base, roleName: r?.name ?? "Owner", owner: true, perms: actionsFor(OWNER_ROLE_ID, null), maxDiscountPct: 100 };
  const p = r ? readPermissions(r.permissions) : null;
  if (!r || !p) return { ...base, roleName: null, owner: false, perms: new Set(), maxDiscountPct: 0 };
  return { ...base, roleName: r.name, owner: false, perms: actionsFor(u.role, p), maxDiscountPct: r.max_discount_pct };
}

/**
 * The signed-in user with their role's permissions. A user whose role is missing gets no access at all (403) unless
 * the route lets them in to learn that (`/api/me`, the settings every screen loads).
 */
/** Any active user by id, with their role as it stands now (a missing role means no permissions, so they never qualify). */
export function userById(db: Db, id: string): SessionUser | null {
  const row = db.get<{ id: string; name: string; username: string; role: string; active: number }>(
    "SELECT id, name, username, role, active FROM users WHERE id = ?", [id],
  );
  return row && row.active ? withRole(db, row) : null;
}

export function sessionUser(db: Db, req: FastifyRequest, opts: { roleless?: boolean } = {}): SessionUser {
  const token = bearer(req);
  if (!token) throw unauthorized();
  const row = db.get<{ id: string; name: string; username: string; role: string; active: number }>(
    `SELECT u.id, u.name, u.username, u.role, u.active FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    [tokenHash(token), new Date().toISOString()],
  );
  if (!row || !row.active) throw unauthorized();
  const user = withRole(db, row);
  if (!user.owner && user.roleName === null && !opts.roleless) throw forbidden("Your role was removed — ask the Owner");
  return user;
}

export function requireAction(user: SessionUser, action: Action): void {
  if (!can(user, action)) throw forbidden();
}

/** Any one of these actions will do (a screen of another area that needs this read). */
export function requireAnyAction(user: SessionUser, actions: readonly Action[]): void {
  if (!actions.some((a) => can(user, a))) throw forbidden();
}

const LOCK_AFTER = 5;
const LOCK_MINUTES = 5;

/** Locks a username for 5 minutes after 5 wrong passwords in a row. In memory: a restart clears it. */
export class LoginThrottle {
  private readonly state = new Map<string, { fails: number; lockedUntil: number }>();

  /** Minutes left on the lock, or 0 when the username may try. */
  lockedMinutes(username: string, now: number): number {
    const s = this.state.get(username.toLowerCase());
    return s && now < s.lockedUntil ? Math.ceil((s.lockedUntil - now) / 60_000) : 0;
  }

  failed(username: string, now: number): void {
    const key = username.toLowerCase();
    const s = this.state.get(key) ?? { fails: 0, lockedUntil: 0 };
    s.fails += 1;
    if (s.fails >= LOCK_AFTER) {
      s.fails = 0;
      s.lockedUntil = now + LOCK_MINUTES * 60_000;
    }
    this.state.set(key, s);
  }

  succeeded(username: string): void {
    this.state.delete(username.toLowerCase());
  }
}
