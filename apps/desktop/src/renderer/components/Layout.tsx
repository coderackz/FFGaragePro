import clsx from "clsx";
import { ChevronRight, LogOut } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { matchPath, NavLink, useLocation } from "react-router";
import logo from "../assets/fleetfix-logo.png";
import { useAuth } from "../lib/auth";
import { UnsavedProvider, useUnsaved } from "../lib/unsaved";
import { IdleLock } from "./IdleLock";
import { SendDialogHost } from "../messages/SendDialog";
import { navGroups, type NavGroup, type NavItem } from "./nav";

export function Layout({ children }: { children: ReactNode }) {
  return (
    <UnsavedProvider>
      <Frame>{children}</Frame>
    </UnsavedProvider>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const { confirmLeave } = useUnsaved();
  const { user, garage, settings, canSee: can, roleless, signOut, licence } = useAuth();
  const groups = navGroups(can, roleless);
  const { pathname } = useLocation();
  // The section holding the page you're on (the deepest menu link that matches it).
  const here = groups.find((g) => g.section && g.items.some((i) => matchPath({ path: i.to, end: false }, pathname) && i.to !== "/"))?.section ?? null;
  const first = groups.find((g) => g.section)?.section ?? null;
  // One section open at a time: the first to start with, or the one holding the page you're on.
  const [open, setOpen] = useState<string | null>(here ?? first);
  useEffect(() => { if (here) setOpen(here); }, [here]);

  return (
    <div className="flex h-full">
      <IdleLock minutes={settings?.security.idleLockMinutes ?? 0} />
      <SendDialogHost />
      {/* Tablets (< 1024 px): icons only, so the work area keeps its width. */}
      <aside className="flex w-60 shrink-0 flex-col bg-ink text-zinc-300 max-lg:w-16">
        <div className="px-5 pt-5 pb-4 max-lg:px-2">
          <img src={logo} alt="Fleet Fix" className="h-9 w-auto max-lg:h-auto max-lg:w-full" />
          <div className="mt-2 text-[11px] font-semibold tracking-[0.18em] text-brand uppercase max-lg:hidden">Garage Pro</div>
        </div>
        <div className="mx-3 mb-3 truncate rounded-md bg-white/5 px-3 py-2 text-[13px] text-zinc-200 max-lg:hidden" title={garage?.name}>
          {garage?.name}
        </div>
        <nav className="flex-1 overflow-y-auto px-3 pb-3 max-lg:px-2">
          {groups.map((g, i) => (
            <MenuGroup key={g.section ?? `g${i}`} group={g} open={!g.section || open === g.section}
              onToggle={() => setOpen((o) => (o === g.section ? null : g.section))} onLeave={confirmLeave} />
          ))}
        </nav>
        <div className="flex items-center gap-2.5 border-t border-white/10 px-4 py-3 max-lg:flex-col max-lg:px-2">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand text-sm font-bold text-ink">{user?.name.slice(0, 1).toUpperCase()}</div>
          <div className="min-w-0 flex-1 max-lg:hidden">
            <div className="truncate text-sm text-white">{user?.name}</div>
            <div className="truncate text-xs text-zinc-500">{user && (user.roleName ?? "No role")}</div>
          </div>
          <button type="button" onClick={() => void signOut()} className="rounded p-1.5 text-zinc-500 hover:bg-white/10 hover:text-white" title="Sign out">
            <LogOut className="size-4" />
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto">
        <LicenceBanner licence={licence} />
        <div className="mx-auto max-w-[1280px] px-8 py-6 max-lg:px-5">{children}</div>
      </main>
    </div>
  );
}

/** Fleetfix Cloud and cloud-linked PCs: trial ending, grace period, or read-only. Nothing for active subscriptions or standalone PCs. */
function LicenceBanner({ licence }: { licence: ReturnType<typeof useAuth>["licence"] }) {
  if (!licence) return null;
  const days = `${licence.daysLeft} day${licence.daysLeft === 1 ? "" : "s"}`;
  if (licence.state === "trial" && licence.daysLeft <= 14) {
    return <div className="bg-sky-50 px-8 py-2 text-sm text-sky-900" data-testid="licence-banner">Free trial ends in {days}. Contact Fleet Fix to keep using Garage Pro.</div>;
  }
  if (licence.state === "grace") {
    return <div className="bg-amber-50 px-8 py-2 text-sm text-amber-900" data-testid="licence-banner"><b>Subscription ended</b> — {days} left to renew before the garage becomes read-only. Contact Fleet Fix.</div>;
  }
  if (licence.state === "read_only" && licence.reason === "not_checked") {
    return <div className="bg-red-50 px-8 py-2 text-sm text-red-800" data-testid="licence-banner"><b>Read-only:</b> this PC hasn't reached Fleetfix cloud for 30 days. Connect to the internet to keep working. You can still view and print.</div>;
  }
  if (licence.state === "read_only") {
    return <div className="bg-red-50 px-8 py-2 text-sm text-red-800" data-testid="licence-banner"><b>Read-only:</b> the subscription has ended. You can still view and print. Contact Fleet Fix to renew.</div>;
  }
  return null;
}

/**
 * A menu section: its heading opens and closes it (one section open at a time). On tablets the menu is icons only,
 * with no headings to click, so every item shows there.
 */
function MenuGroup({ group: g, open, onToggle, onLeave }: { group: NavGroup; open: boolean; onToggle: () => void; onLeave: () => boolean }) {
  return (
    <div data-menu-group={g.section ?? ""}>
      {g.section && (
        <button type="button" onClick={onToggle} aria-expanded={open}
          className="group mt-2 flex w-full items-center justify-between rounded-md px-3 py-2 text-[13px] font-medium text-zinc-400 transition-colors hover:bg-white/5 hover:text-white max-lg:pointer-events-none max-lg:mt-3 max-lg:mb-1 max-lg:block max-lg:h-px max-lg:p-0 max-lg:mx-auto max-lg:w-6 max-lg:bg-white/10">
          <span className="max-lg:hidden">{g.section}</span>
          <ChevronRight className={clsx("size-3.5 text-zinc-500 transition-transform duration-150 max-lg:hidden", open && "rotate-90")} />
        </button>
      )}
      <div className={clsx(!open && "lg:hidden")}>
        {g.items.map((item) => <MenuLink key={item.to} item={item} onLeave={onLeave} />)}
      </div>
    </div>
  );
}

function MenuLink({ item, onLeave }: { item: NavItem; onLeave: () => boolean }) {
  return (
    <NavLink
      to={item.to}
      end={item.end ?? false}
      data-menu-label={item.label}
      onClick={(e) => !onLeave() && e.preventDefault()}
      className={({ isActive }) =>
        clsx(
          "relative mb-0.5 flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors max-lg:justify-center max-lg:px-0",
          isActive ? "bg-white/10 font-medium text-white" : "hover:bg-white/5 hover:text-white",
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && <span className="absolute top-1.5 bottom-1.5 left-0 w-[3px] rounded-r bg-brand" />}
          <item.icon className={clsx("size-4 shrink-0", isActive ? "text-brand" : "text-zinc-500")} />
          <span className="max-lg:hidden">{item.label}</span>
        </>
      )}
    </NavLink>
  );
}
