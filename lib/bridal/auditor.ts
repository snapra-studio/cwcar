import { MANAGER_HOME, managerMayOpen } from "@/lib/bridal/manager"
import type { FileMeta } from "@/lib/bridal/types"

// The Auditor role: a view-only admin account. It may look at every hire
// (past, upcoming, cancelled) and all income & expenses, and change nothing:
// no new bookings, edits, cancellations, entries, uploads or deletes.
// It signs in with the username "auditor" and a password the super admin
// sets on the Admins page (stored hashed), because it can't change anything.
// Shared by the server (guards) and the browser (navigation). Every write is
// refused on the server whatever the UI shows: requireAdmin() and
// requireStaff() in lib/server/guard.ts both turn auditors away.

// Where an auditor lands after signing in, and is sent back to from anywhere
// they may not go.
export const AUDITOR_HOME = "/admin/dashboard/history"

// The only admin pages an auditor may open.
export const AUDITOR_PATHS = ["/admin/dashboard/history", "/admin/dashboard/finance"] as const

export const auditorMayOpen = (pathname: string) => (AUDITOR_PATHS as readonly string[]).includes(pathname)

// The uploaded files an auditor may open: expense receipts only.
export const AUDITOR_FILES: readonly FileMeta["ownerType"][] = ["ledger", "indirect"]

// The fixed admins.email value of the auditor's account row. Not an email
// address, so it can never clash with a real admin (those must be valid emails).
export const AUDITOR_ACCOUNT = "auditor"

// ---- Per-role page access, for the restricted roles ----

type Role = "super_admin" | "admin" | "manager" | "auditor"

// Where each role starts.
export const homeFor = (role: Role | undefined) =>
  role === "manager" ? MANAGER_HOME : role === "auditor" ? AUDITOR_HOME : "/admin/dashboard"

// Whether this role may open an admin page.
export const mayOpen = (role: Role | undefined, pathname: string) =>
  role === "manager" ? managerMayOpen(pathname) : role === "auditor" ? auditorMayOpen(pathname) : true

// Roles that get their own short menu and no account page.
export const isRestricted = (role: Role | undefined) => role === "manager" || role === "auditor"
