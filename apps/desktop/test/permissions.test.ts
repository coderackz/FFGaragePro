import { actionsFor, BUILT_IN_ROLES } from "@ffgp/shared";
import { describe, expect, it } from "vitest";
import { allowed, visible } from "../src/renderer/lib/permissions";

/** A signed-in user as `/api/me` gives them: the role's permissions listed. */
const user = (role: string) => ({ permissions: [...actionsFor(role, BUILT_IN_ROLES.find((r) => r.id === role)?.permissions ?? null)] });
const owner = user("owner");
const advisor = user("advisor");

describe("read-only permissions in the browser app (review #6)", () => {
  it("a read-only owner still sees Users and Settings but can't change them", () => {
    expect(visible(owner, "users.manage")).toBe(true);
    expect(visible(owner, "settings.manage")).toBe(true);
    expect(allowed(owner, "users.manage", true)).toBe(false);
    expect(allowed(owner, "reports.view", true)).toBe(true);
    expect(allowed(owner, "users.manage", false)).toBe(true);
  });
  it("roles still limit what is visible", () => {
    expect(visible(advisor, "users.manage")).toBe(false);
    expect(visible(advisor, "jobs.edit")).toBe(true);
  });
  it("a user whose role is missing (no permissions listed) may do nothing", () => {
    expect(visible({ permissions: [] }, "customers.view")).toBe(false);
    expect(allowed({}, "customers.view", false)).toBe(false);
  });
});
