import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { normalizePermissions, OWNER_ROLE_ID, roleInputSchema, type RolePermissions } from "@ffgp/shared";
import { audit } from "../audit";
import { readPermissions, requireAction, sessionUser } from "../auth";
import { now, type Db } from "../db";
import { HttpError, conflict, notFound } from "../errors";

interface RoleRow { id: string; name: string; permissions: string; max_discount_pct: number; built_in: string | null; user_count: number }

const SELECT = "SELECT r.id, r.name, r.permissions, r.max_discount_pct, r.built_in, (SELECT COUNT(*) FROM users u WHERE u.role = r.id) AS user_count FROM roles r";

const out = (r: RoleRow) => ({
  id: r.id,
  name: r.name,
  permissions: normalizePermissions(readPermissions(r.permissions) ?? ({ areas: {}, rights: [] } as RolePermissions)),
  maxDiscountPct: r.max_discount_pct,
  builtIn: r.built_in,
  owner: r.id === OWNER_ROLE_ID,
  userCount: r.user_count,
});

const OWNER_LOCKED = "The Owner role can't be changed";

/** Role names are unique ignoring case and surrounding spaces (the table's index says so too). */
function checkName(db: Db, name: string, exceptId: string | null): void {
  if (db.get("SELECT 1 FROM roles WHERE lower(trim(name)) = lower(trim(?)) AND id IS NOT ?", [name, exceptId])) {
    throw conflict("A role with that name already exists");
  }
}

export function roleRoutes(app: FastifyInstance, db: Db): void {
  const load = (id: string) => db.get<RoleRow>(`${SELECT} WHERE r.id = ?`, [id]);

  app.get("/api/roles", async (req) => {
    requireAction(sessionUser(db, req), "users.manage");
    const rows = db.all<RoleRow>(`${SELECT} ORDER BY r.id = ? DESC, lower(r.name)`, [OWNER_ROLE_ID]);
    return { roles: rows.map(out) };
  });

  app.post("/api/roles", async (req) => {
    const me = sessionUser(db, req);
    requireAction(me, "users.manage");
    const input = roleInputSchema.parse(req.body);
    const name = input.name.trim();
    const permissions = normalizePermissions(input.permissions);
    const id = randomUUID();
    return db.tx(() => {
      checkName(db, name, null);
      const t = now();
      db.run("INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)", [
        id, name, JSON.stringify(permissions), input.maxDiscountPct, t, t,
      ]);
      audit(db, { action: "role.create", entity: "role", entityId: id, after: { name, permissions, maxDiscountPct: input.maxDiscountPct }, userId: me.id });
      return { role: out(load(id)!) };
    });
  });

  app.patch<{ Params: { id: string } }>("/api/roles/:id", async (req) => {
    const me = sessionUser(db, req);
    requireAction(me, "users.manage");
    const input = roleInputSchema.partial().parse(req.body);
    return db.tx(() => {
      const role = load(req.params.id);
      if (!role) throw notFound("Role not found");
      if (role.id === OWNER_ROLE_ID) throw conflict(OWNER_LOCKED);
      const name = input.name?.trim();
      if (name !== undefined) checkName(db, name, role.id);
      const permissions = input.permissions ? normalizePermissions(input.permissions) : undefined;
      db.run("UPDATE roles SET name = ?, permissions = ?, max_discount_pct = ?, updated_at = ? WHERE id = ?", [
        name ?? role.name, permissions ? JSON.stringify(permissions) : role.permissions, input.maxDiscountPct ?? role.max_discount_pct, now(), role.id,
      ]);
      const before = out(role);
      const after = out(load(role.id)!);
      audit(db, {
        action: "role.update", entity: "role", entityId: role.id,
        before: { name: before.name, permissions: before.permissions, maxDiscountPct: before.maxDiscountPct },
        after: { name: after.name, permissions: after.permissions, maxDiscountPct: after.maxDiscountPct },
        userId: me.id,
      });
      return { role: after };
    });
  });

  app.delete<{ Params: { id: string } }>("/api/roles/:id", async (req) => {
    const me = sessionUser(db, req);
    requireAction(me, "users.manage");
    return db.tx(() => {
      const role = load(req.params.id);
      if (!role) throw notFound("Role not found");
      if (role.id === OWNER_ROLE_ID) throw conflict(OWNER_LOCKED);
      if (role.user_count > 0) {
        const n = role.user_count;
        throw new HttpError(409, `${n} ${n === 1 ? "user has" : "users have"} this role — give them another role first`, "role_in_use");
      }
      db.run("DELETE FROM roles WHERE id = ?", [role.id]);
      const before = out(role);
      audit(db, { action: "role.delete", entity: "role", entityId: role.id, before: { name: before.name, permissions: before.permissions, maxDiscountPct: before.maxDiscountPct }, userId: me.id });
      return { ok: true };
    });
  });
}
