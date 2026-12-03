import "server-only"

import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { SESSION_COOKIE, readSession, type Session } from "@/lib/auth"
import { AUDITOR_HOME, homeFor, isRestricted } from "@/lib/bridal/auditor"
import type { Driver } from "@/lib/bridal/types"
import { getAdmin, type AdminView } from "@/lib/server/admins"
import { getDriver } from "@/lib/server/repo"

// Reusable authorization for server pages, server actions and route handlers.
// Every protected operation calls one of these first; hiding buttons in the UI
// is never the only protection.

export class Forbidden extends Error {
  constructor() {
    super("You don't have permission to do that.")
  }
}

export async function currentSession(): Promise<Session | null> {
  return readSession((await cookies()).get(SESSION_COOKIE)?.value)
}

// The signed-in driver, re-checked against the database on every request so
// a deactivated account loses access straight away.
async function activeDriver(session: Session | null): Promise<Driver | null> {
  if (session?.role !== "driver") return null
  const d = await getDriver(session.sub)
  return d && d.status === "active" ? d : null
}

// The signed-in admin, re-checked against the database on every request so
// a suspended or removed admin loses access straight away.
export async function activeAdmin(session: Session | null): Promise<AdminView | null> {
  if (session?.role !== "admin") return null
  const a = await getAdmin(session.sub)
  return a && a.status === "active" ? a : null
}

// ---- For actions and API routes: throw, the caller turns it into an error. ----

// An admin or super admin. Managers and auditors (restricted admin accounts)
// are refused here, so every existing admin action and API route stays
// closed to them; the few things a manager may do use requireStaff() instead.
export async function requireAdmin(): Promise<AdminView> {
  const a = await activeAdmin(await currentSession())
  if (!a || isRestricted(a.role)) throw new Forbidden()
  return a
}

// Any active admin account that may change things, managers included. Only
// for the actions a manager is allowed (see lib/bridal/manager.ts); the
// action itself applies the manager's limits. Auditors are view-only and are
// refused here, so they can never write.
export async function requireStaff(): Promise<AdminView> {
  const a = await activeAdmin(await currentSession())
  if (!a || a.role === "auditor") throw new Forbidden()
  return a
}

// Any active admin account, auditors included. Only for reads (the
// dashboard's data snapshot); never for an action that changes data.
export async function requireViewer(): Promise<AdminView> {
  const a = await activeAdmin(await currentSession())
  if (!a) throw new Forbidden()
  return a
}

export async function requireSuperAdmin(): Promise<AdminView> {
  const a = await requireAdmin()
  if (a.role !== "super_admin") throw new Forbidden()
  return a
}

export async function requireDriver(): Promise<Driver> {
  const d = await activeDriver(await currentSession())
  if (!d) throw new Forbidden()
  return d
}

// ---- For server pages/layouts: redirect to the right login instead. ----

// Admin and super admin pages. A manager or auditor is sent to their home page.
export async function adminPage(): Promise<AdminView> {
  const a = await viewerPage()
  if (isRestricted(a.role)) redirect(homeFor(a.role))
  return a
}

// Pages a manager may also open (New booking, inquiries). Auditors go home.
export async function staffPage(): Promise<AdminView> {
  const a = await viewerPage()
  if (a.role === "auditor") redirect(AUDITOR_HOME)
  return a
}

// Pages every admin account may open, auditors included (List Hires,
// Income & Expenses), and the dashboard layout.
export async function viewerPage(): Promise<AdminView> {
  const s = await currentSession()
  if (s?.role === "driver") redirect("/driver/dashboard")
  const a = await activeAdmin(s)
  // An admin cookie for a suspended/removed account (or from before admin
  // accounts existed): clear it, or the login page would bounce back here.
  if (!a) redirect(s?.role === "admin" ? "/api/auth/signout?to=/admin/login" : "/admin/login")
  return a
}

export async function driverPage(): Promise<Driver> {
  const s = await currentSession()
  if (s?.role === "admin") redirect("/admin/dashboard")
  const d = await activeDriver(s)
  // A driver cookie for a switched-off or deleted account: clear it on the way
  // out, or the login page would send them straight back here.
  if (!d) redirect(s?.role === "driver" ? "/api/auth/signout?to=/driver/login" : "/driver/login")
  return d
}
