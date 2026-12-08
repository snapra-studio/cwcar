"use client"

import * as React from "react"
import { CalendarIcon, SearchIcon } from "lucide-react"

import { BookingRow } from "@/components/bridal/booking-row"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { ItemGroup } from "@/components/ui/item"
import { MONTHS, todayIso } from "@/lib/bridal/format"
import { carNames, isActive, startTime, useBridal } from "@/lib/bridal/store"
import type { Booking } from "@/lib/bridal/types"
import { cn } from "@/lib/utils"

// The auditor's List Hires: every hire, so instead of one endless list it is
// split into Upcoming / Completed / Cancelled, searchable, grouped by month
// and shown 20 at a time. Built for a phone first.

type Tab = "upcoming" | "completed" | "closed"

const TABS: { key: Tab; label: string; empty: string }[] = [
  { key: "upcoming", label: "Upcoming", empty: "No upcoming hires." },
  { key: "completed", label: "Completed", empty: "No completed hires yet." },
  { key: "closed", label: "Cancelled", empty: "No cancelled or removed hires." },
]

const PAGE = 20

const monthLabel = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`

export function AuditorHires({ onInvoice }: { onInvoice: (b: Booking) => void }) {
  const { cars, bookings } = useBridal()
  const [tab, setTab] = React.useState<Tab>("upcoming")
  const [query, setQuery] = React.useState("")
  const [limit, setLimit] = React.useState(PAGE)

  const today = todayIso()
  const needle = query.trim().toLowerCase()
  const matches = (b: Booking) =>
    !needle || [b.customer, b.invNo, b.phone, carNames(b), b.type].some((s) => s?.toLowerCase().includes(needle))
  const byStart = (a: Booking, b: Booking) => (a.date + startTime(a)).localeCompare(b.date + startTime(b))

  const lists: Record<Tab, Booking[]> = {
    // Soonest first.
    upcoming: bookings.filter((b) => isActive(b) && b.date >= today && matches(b)).sort(byStart),
    // Most recent first.
    completed: bookings.filter((b) => isActive(b) && b.date < today && matches(b)).sort((a, b) => byStart(b, a)),
    closed: bookings
      .filter((b) => !isActive(b) && matches(b))
      .sort((a, b) => (b.closedAt ?? b.date).localeCompare(a.closedAt ?? a.date)),
  }
  const list = lists[tab]
  const visible = list.slice(0, limit)
  const carById = (id: string) => cars.find((c) => c.id === id)

  // A new tab or search starts from the top of the list again.
  const pick = (t: Tab) => {
    setTab(t)
    setLimit(PAGE)
  }
  const search = (q: string) => {
    setQuery(q)
    setLimit(PAGE)
  }

  return (
    <div className="grid gap-3">
      <InputGroup className="h-11 bg-card">
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label="Search hires"
          placeholder="Customer, invoice no., phone or car"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      </InputGroup>

      <div role="tablist" aria-label="Hires" className="grid grid-cols-3 gap-1 rounded-full border bg-muted p-1">
        {TABS.map((t) => {
          const active = t.key === tab
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => pick(t.key)}
              className={cn(
                "flex h-10 items-center justify-center gap-1.5 rounded-full px-2 text-sm font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t.label}
              <span
                className={cn(
                  "rounded-full px-1.5 text-xs tabular-nums",
                  active ? "bg-primary text-primary-foreground" : "bg-background/70"
                )}
              >
                {lists[t.key].length}
              </span>
            </button>
          )
        })}
      </div>

      {list.length === 0 ? (
        <Empty className="rounded-xl border bg-card py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CalendarIcon />
            </EmptyMedia>
            <EmptyDescription>
              {needle ? `No ${TABS.find((t) => t.key === tab)!.label.toLowerCase()} hires match “${query.trim()}”.` : TABS.find((t) => t.key === tab)!.empty}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          {visible.map((b, i) => {
            // A heading whenever the month changes, so a long list is easy to scan.
            const month = monthLabel(tab === "closed" ? (b.closedAt ?? b.date) : b.date)
            const prev = visible[i - 1]
            const newMonth = !prev || monthLabel(tab === "closed" ? (prev.closedAt ?? prev.date) : prev.date) !== month
            return (
              <React.Fragment key={b.id}>
                {newMonth && (
                  <h2 className="mt-2 px-1 text-xs font-semibold tracking-widest text-muted-foreground uppercase first:mt-0">
                    {month}
                  </h2>
                )}
                <ItemGroup>
                  <BookingRow booking={b} cars={b.cars.map((c) => carById(c.carId))} onInvoice={onInvoice} />
                </ItemGroup>
              </React.Fragment>
            )
          })}
          <div className="grid gap-2 pt-1 text-center">
            <p className="text-sm text-muted-foreground">
              Showing {visible.length} of {list.length}
            </p>
            {visible.length < list.length && (
              <Button variant="outline" size="lg" className="w-full rounded-full sm:mx-auto sm:w-auto" onClick={() => setLimit((n) => n + PAGE)}>
                Show {Math.min(PAGE, list.length - visible.length)} more
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
