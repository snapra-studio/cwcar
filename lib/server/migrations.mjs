// PostgreSQL schema, as numbered migrations. Plain JavaScript so both the app
// (lib/server/db.ts) and scripts/migrate-sqlite-to-postgres.mjs can run them.
// Never edit a migration that has shipped; add a new one instead.
//
// Tables
//   users          driver accounts (the admin signs in with .env.local credentials)
//   cars           vehicle catalogue (own + partner fleet)
//   bookings       hires; bookings.inv_no is the hire/invoice number
//   booking_cars   cars on a hire, each with its own route, amount and driver
//   ledger         extra income / expenses per hire
//   kv             settings and one-off flags
//
// booking_cars.car_id is deliberately not a foreign key: a car can be removed
// from the catalogue while old hires keep its name (car_name snapshot).
// booking_cars.hire_date + active mirror the parent booking so the partial
// unique index ux_car_day refuses a double-booking at the database level.

/** @type {{ version: number, name: string, sql: string }[]} */
export const MIGRATIONS = [
  {
    version: 1,
    name: "initial schema",
    sql: `
CREATE TABLE users (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  email         text NOT NULL,
  phone         text NOT NULL DEFAULT '',
  role          text NOT NULL DEFAULT 'driver' CHECK (role IN ('driver')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_users_email ON users (lower(email));

CREATE TABLE cars (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  color       text NOT NULL,
  hex         text NOT NULL,
  style       text NOT NULL CHECK (style IN ('sedan', 'vintage', 'suv')),
  plate       text NOT NULL DEFAULT '',
  rate        integer NOT NULL CHECK (rate >= 0),
  image       text,
  fleet       text NOT NULL DEFAULT 'own' CHECK (fleet IN ('own', 'partner')),
  owner_name  text,
  owner_phone text,
  owner_cost  integer CHECK (owner_cost >= 0)
);

CREATE TABLE bookings (
  id         text PRIMARY KEY,
  inv_no     text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  revision   integer NOT NULL DEFAULT 1,
  status     text NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
  date       date NOT NULL,
  type       text NOT NULL CHECK (type IN ('Wedding', 'Homecoming')),
  customer   text NOT NULL,
  phone      text NOT NULL,
  address    text NOT NULL DEFAULT '',
  deco       text NOT NULL CHECK (deco IN ('artificial', 'fresh')),
  rate       integer NOT NULL CHECK (rate >= 0),
  deco_cost  integer NOT NULL CHECK (deco_cost >= 0),
  total      integer NOT NULL CHECK (total >= 0),
  advance    integer NOT NULL CHECK (advance >= 0),
  balance    integer NOT NULL CHECK (balance >= 0)
);
CREATE INDEX ix_bookings_date ON bookings (date);

CREATE TABLE booking_cars (
  booking_id  text NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
  position    integer NOT NULL,
  car_id      text NOT NULL,
  car_name    text NOT NULL,
  rate        integer NOT NULL CHECK (rate >= 0),
  fleet       text CHECK (fleet IN ('own', 'partner')),
  owner_name  text,
  owner_cost  integer CHECK (owner_cost >= 0),
  driver_id   text REFERENCES users (id) ON DELETE SET NULL,
  pickup_time text NOT NULL,
  pickup_loc  text NOT NULL,
  stops       jsonb NOT NULL DEFAULT '[]',
  drop_time   text NOT NULL,
  drop_loc    text NOT NULL,
  hire_date   date NOT NULL,
  active      boolean NOT NULL,
  PRIMARY KEY (booking_id, position)
);
CREATE INDEX ix_booking_cars_driver ON booking_cars (driver_id, hire_date);
CREATE INDEX ix_booking_cars_day ON booking_cars (hire_date) WHERE active;
CREATE UNIQUE INDEX ux_car_day ON booking_cars (car_id, hire_date) WHERE active;

CREATE TABLE ledger (
  id         text PRIMARY KEY,
  booking_id text NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('income', 'expense')),
  category   text NOT NULL,
  note       text NOT NULL DEFAULT '',
  amount     integer NOT NULL CHECK (amount > 0),
  date       date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_ledger_booking ON ledger (booking_id);

CREATE TABLE kv (
  key   text PRIMARY KEY,
  value text NOT NULL
);
`,
  },
  {
    version: 2,
    name: "uploaded files",
    // Files live in S3-compatible storage (see lib/server/storage.ts); this
    // table records what each one is and who it belongs to.
    //   owner_type   car_image / cover  public photos (fleet, landing page)
    //                booking            hire files (agreement, ID copy, slips)
    //                ledger             expense receipts
    //                car_doc            vehicle papers (insurance, licence…)
    //                driver_doc         driver papers (licence, NIC…)
    // owner_id points at cars / bookings / ledger / users by owner_type, so it
    // can't be a single foreign key; lib/server/repo.ts removes files with
    // their owner.
    sql: `
CREATE TABLE files (
  id           text PRIMARY KEY,
  owner_type   text NOT NULL CHECK (owner_type IN ('car_image', 'cover', 'booking', 'ledger', 'car_doc', 'driver_doc')),
  owner_id     text,
  doc_type     text NOT NULL DEFAULT '',
  expires_on   date,
  s3_key       text NOT NULL UNIQUE,
  file_name    text NOT NULL,
  content_type text NOT NULL,
  size         integer NOT NULL CHECK (size > 0),
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_files_owner ON files (owner_type, owner_id);
`,
  },
  {
    version: 3,
    name: "time-based availability, discount, decoration notes",
    // A car used to be blocked for the whole day by any active hire. Now it is
    // blocked only for the hire's time slot (pick-up to drop-off), so several
    // hires can share a day if their times don't overlap.
    //
    // booking_slot() turns the stored date + "HH:MM" times into a timestamp
    // range. New hires always end after they start (validated); older hires
    // whose drop-off time is earlier than pick-up ran past midnight, so their
    // slot ends the next day. A missing time blocks the rest of the day.
    // Ranges are half-open [start, end), so 8-10 and 10-13 don't clash.
    //
    // ex_car_slot (an exclusion constraint) replaces ux_car_day: the database
    // itself refuses two active hires of the same car with overlapping slots,
    // even if two saves race each other.
    sql: `
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE FUNCTION booking_slot(d date, s text, e text) RETURNS tsrange
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN s !~ '^[0-9]{2}:[0-9]{2}$' THEN tsrange(d::timestamp, (d + 1)::timestamp)
    WHEN e !~ '^[0-9]{2}:[0-9]{2}$' THEN tsrange(d + s::time, (d + 1)::timestamp)
    WHEN e::time > s::time THEN tsrange(d + s::time, d + e::time)
    ELSE tsrange(d + s::time, (d + 1) + e::time)
  END
$$;

ALTER TABLE booking_cars
  ADD COLUMN slot tsrange GENERATED ALWAYS AS (booking_slot(hire_date, pickup_time, drop_time)) STORED;

DROP INDEX ux_car_day;
ALTER TABLE booking_cars
  ADD CONSTRAINT ex_car_slot EXCLUDE USING gist (car_id WITH =, slot WITH &&) WHERE (active);

ALTER TABLE bookings
  ADD COLUMN discount integer NOT NULL DEFAULT 0 CHECK (discount >= 0),
  ADD COLUMN deco_notes text NOT NULL DEFAULT '';
`,
  },
  {
    version: 4,
    name: "indirect expenses",
    // Business costs not tied to one hire: vehicle services, car washes,
    // decoration cloths and flowers, and so on. car_id optionally says which
    // vehicle it was for; like booking_cars it isn't a foreign key, so the
    // record (and car_name snapshot) survives the car being removed.
    // Receipts attach through the files table as owner_type 'indirect'.
    sql: `
CREATE TABLE indirect_expenses (
  id         text PRIMARY KEY,
  date       date NOT NULL,
  category   text NOT NULL,
  car_id     text,
  car_name   text NOT NULL DEFAULT '',
  note       text NOT NULL DEFAULT '',
  amount     integer NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_indirect_expenses_date ON indirect_expenses (date);

ALTER TABLE files DROP CONSTRAINT files_owner_type_check;
ALTER TABLE files ADD CONSTRAINT files_owner_type_check
  CHECK (owner_type IN ('car_image', 'cover', 'booking', 'ledger', 'car_doc', 'driver_doc', 'indirect'));
`,
  },
  {
    version: 5,
    name: "car unavailable periods",
    // Times a car can't be hired (repair, service…), from start_at to end_at
    // in local time. Bookings in that time are refused (checked in the booking
    // save, under a per-car lock); two periods of one car can't overlap.
    sql: `
CREATE TABLE car_blocks (
  id         text PRIMARY KEY,
  car_id     text NOT NULL,
  car_name   text NOT NULL DEFAULT '',
  start_at   timestamp NOT NULL,
  end_at     timestamp NOT NULL,
  reason     text NOT NULL,
  note       text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  CONSTRAINT ex_car_block EXCLUDE USING gist (car_id WITH =, tsrange(start_at, end_at) WITH &&)
);
`,
  },
  {
    version: 6,
    name: "public page background video",
    // One MP4/WebM clip shown behind the public availability page, public
    // like the landing photo. settings.coverVideo holds its /api/files URL.
    sql: `
ALTER TABLE files DROP CONSTRAINT files_owner_type_check;
ALTER TABLE files ADD CONSTRAINT files_owner_type_check
  CHECK (owner_type IN ('car_image', 'cover', 'cover_video', 'booking', 'ledger', 'car_doc', 'driver_doc', 'indirect'));
`,
  },
  {
    version: 7,
    name: "admin accounts with authenticator sign-in",
    // Admins sign in with their email and a 6-digit Google Authenticator code
    // (no password). One super admin invites others; an invited admin sets up
    // the app from the emailed link, then waits for the super admin to approve.
    //   status: invited  -> link sent, app not set up yet
    //           pending  -> app set up, waiting for approval
    //           active   -> can sign in
    //           suspended -> can't sign in (kept for history)
    // totp_secret is encrypted (lib/server/totp.ts). totp_last_step stops a
    // code being used twice. recovery_hashes: the super admin's one-time
    // recovery codes (SHA-256). invite_token_hash: SHA-256 of the setup link's
    // token; the token itself is only ever in the email.
    sql: `
CREATE TABLE admins (
  id                 text PRIMARY KEY,
  email              text NOT NULL,
  name               text NOT NULL DEFAULT '',
  role               text NOT NULL CHECK (role IN ('super_admin', 'admin')),
  status             text NOT NULL CHECK (status IN ('invited', 'pending', 'active', 'suspended')),
  totp_secret        text,
  totp_pending       text,
  totp_last_step     bigint,
  recovery_hashes    text[] NOT NULL DEFAULT '{}',
  invite_token_hash  text,
  invite_expires_at  timestamptz,
  invited_by         text,
  approved_by        text,
  approved_at        timestamptz,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_admins_email ON admins (lower(email));
CREATE UNIQUE INDEX ux_admins_invite ON admins (invite_token_hash) WHERE invite_token_hash IS NOT NULL;
-- Exactly one super admin.
CREATE UNIQUE INDEX ux_admins_super ON admins (role) WHERE role = 'super_admin';
`,
  },
  {
    version: 8,
    name: "more than one super admin",
    // Super admins can invite other super admins. A super admin can't act
    // on their own account, so one active super admin always remains.
    sql: `
DROP INDEX ux_admins_super;
`,
  },
  {
    version: 9,
    name: "hire partner inquiries",
    // B2B: other hire companies ask to hire our own cars.
    //   partner_rates        per-car partner (B2B) package prices, separate
    //                        from customer day rates. NULL = not set.
    //   partners             partner company logins (approved by an admin)
    //   commission_overrides partner- or vehicle-specific commission %
    //   commission_history   who changed which commission setting, when
    //   partner_inquiries    submitted inquiries with a frozen quote snapshot
    //                        (prices/commission at the time) and the decision
    //   bookings.partner_inquiry_id  the booking an approved inquiry created
    // Default commission % and on/off live in kv 'commission'.
    sql: `
CREATE TABLE partner_rates (
  car_id          text PRIMARY KEY,
  rate_4h         integer CHECK (rate_4h >= 0),
  rate_8h         integer CHECK (rate_8h >= 0),
  rate_12h        integer CHECK (rate_12h >= 0),
  base_over_12h   integer CHECK (base_over_12h >= 0),
  hourly_over_12h integer CHECK (hourly_over_12h >= 0),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text
);

CREATE TABLE partners (
  id            text PRIMARY KEY,
  company       text NOT NULL,
  contact_name  text NOT NULL,
  email         text NOT NULL,
  phone         text NOT NULL,
  whatsapp      text NOT NULL DEFAULT '',
  password_hash text NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending', 'active', 'suspended', 'rejected')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_by    text,
  decided_at    timestamptz
);
CREATE UNIQUE INDEX ux_partners_email ON partners (lower(email));

CREATE TABLE commission_overrides (
  id         text PRIMARY KEY,
  kind       text NOT NULL CHECK (kind IN ('partner', 'vehicle')),
  target_id  text NOT NULL,
  percent    numeric(5, 2) NOT NULL CHECK (percent >= 0 AND percent <= 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text,
  UNIQUE (kind, target_id)
);

CREATE TABLE commission_history (
  id     bigserial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  actor  text NOT NULL,
  change text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE partner_inquiries (
  id               text PRIMARY KEY,
  created_at       timestamptz NOT NULL DEFAULT now(),
  partner_id       text REFERENCES partners (id) ON DELETE SET NULL,
  company          text NOT NULL,
  contact_name     text NOT NULL,
  email            text NOT NULL,
  phone            text NOT NULL,
  whatsapp         text NOT NULL DEFAULT '',
  car_id           text NOT NULL,
  car_name         text NOT NULL,
  hire_date        date NOT NULL,
  pickup_time      text NOT NULL,
  drop_time        text NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  pickup_loc       text NOT NULL,
  drop_loc         text NOT NULL,
  stops            jsonb NOT NULL DEFAULT '[]',
  notes            text NOT NULL DEFAULT '',
  quote            jsonb NOT NULL,
  total            integer NOT NULL CHECK (total >= 0),
  commission       integer NOT NULL CHECK (commission >= 0),
  net              integer NOT NULL CHECK (net >= 0),
  status           text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  rejection_reason text NOT NULL DEFAULT '',
  decided_by       text,
  decided_at       timestamptz,
  booking_id       text,
  email_status     text NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'pending', 'sent', 'failed')),
  email_attempts   integer NOT NULL DEFAULT 0,
  email_error      text NOT NULL DEFAULT '',
  email_sent_at    timestamptz
);
CREATE INDEX ix_partner_inquiries_status ON partner_inquiries (status, created_at DESC);
CREATE INDEX ix_partner_inquiries_partner ON partner_inquiries (partner_id, created_at DESC);

ALTER TABLE bookings ADD COLUMN partner_inquiry_id text;
`,
  },
  {
    version: 10,
    name: "partner inquiries without partner accounts",
    // Hire partners don't sign in: everything happens on the public
    // /inquiry page. A "specific partner" commission rate is keyed by the
    // email address they put on their inquiries (commission_overrides with
    // kind 'partner', target_id = the email in lower case).
    sql: `
ALTER TABLE partner_inquiries DROP COLUMN partner_id;
DROP TABLE partners;
`,
  },
  {
    version: 11,
    name: "partner commission as a fixed LKR amount",
    // Commission is a fixed amount per hire, not a percentage. Special rates
    // become amounts (a percentage has no fixed-amount equivalent, so any old
    // ones are dropped — there were none when this shipped). The default
    // lives in kv 'commission' as { enabled, defaultAmount }. Quotes already
    // saved with inquiries keep their percentage snapshot.
    sql: `
DELETE FROM commission_overrides;
ALTER TABLE commission_overrides DROP COLUMN percent;
ALTER TABLE commission_overrides ADD COLUMN amount integer NOT NULL CHECK (amount >= 0);
`,
  },
  {
    version: 12,
    name: "partner 10-hour package",
    // Packages are now 4 / 8 / 10 / 12 hours (+ above 12 h). The new 10 h
    // price starts as the car's 12 h price, so 8–10 h quotes don't change
    // until the admin sets it.
    sql: `
ALTER TABLE partner_rates ADD COLUMN rate_10h integer CHECK (rate_10h >= 0);
UPDATE partner_rates SET rate_10h = rate_12h;
`,
  },
  {
    version: 13,
    name: "public brochure pdf",
    // One brochure PDF for the public site's flip-book (/brochure), public
    // like the landing photo. settings.brochure holds its /api/files URL.
    sql: `
ALTER TABLE files DROP CONSTRAINT files_owner_type_check;
ALTER TABLE files ADD CONSTRAINT files_owner_type_check
  CHECK (owner_type IN ('car_image', 'cover', 'cover_video', 'brochure', 'booking', 'ledger', 'car_doc', 'driver_doc', 'indirect'));
`,
  },
  {
    version: 14,
    name: "manager role for admin accounts",
    // A manager is an admin account (same email + authenticator sign-in)
    // limited to List Hires (last 7 / next 30 days), New booking and adding
    // income / expenses; see lib/bridal/manager.ts. Existing accounts keep
    // their roles.
    sql: `
ALTER TABLE admins DROP CONSTRAINT admins_role_check;
ALTER TABLE admins ADD CONSTRAINT admins_role_check CHECK (role IN ('super_admin', 'admin', 'manager'));
`,
  },
  {
    version: 15,
    name: "inquiries, quotations, hire status history",
    // New hires start as an inquiry with a permanent reference
    // (INQ-2026-0001) that never changes: the quotation, the confirmed hire
    // (bookings.inv_no) and its invoice all carry it.
    //   ref_counters        one row per year; the next number is taken with
    //                       an UPDATE that locks the row, so two inquiries
    //                       saved at once never share a number, and numbers
    //                       are never reused (inquiries are never deleted)
    //   inquiries           the inquiry: its booking-form contents (input),
    //                       status, quoted total and decisions; booking_id
    //                       once it became a confirmed hire (unique, so one
    //                       inquiry can never make two hires)
    //   quotation_versions  every quotation issued, numbered 1, 2, …
    //   booking_events      the audit trail of every inquiry / hire action;
    //                       rows can't be edited or deleted (trigger)
    // Unconfirmed inquiries don't touch bookings or booking_cars, so they
    // never block availability. Bookings gain a "removed" status and the
    // reason / time / staff member of a cancellation or removal. Existing
    // bookings, numbers and financial records are not changed.
    sql: `
CREATE TABLE ref_counters (
  scope text PRIMARY KEY,
  last  integer NOT NULL CHECK (last > 0)
);

CREATE TABLE inquiries (
  id            text PRIMARY KEY,
  ref           text NOT NULL UNIQUE,
  status        text NOT NULL CHECK (status IN ('pending_quotation', 'quotation_ready', 'awaiting_confirmation', 'confirmed', 'rejected')),
  hire_date     date NOT NULL,
  customer      text NOT NULL,
  phone         text NOT NULL,
  input         jsonb NOT NULL,
  quoted_total  integer NOT NULL CHECK (quoted_total >= 0),
  quote_version integer NOT NULL DEFAULT 0,
  valid_until   date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text NOT NULL,
  updated_at    timestamptz,
  sent_at       timestamptz,
  sent_by       text,
  decided_at    timestamptz,
  decided_by    text,
  reject_reason text NOT NULL DEFAULT '',
  reject_note   text NOT NULL DEFAULT '',
  booking_id    text UNIQUE REFERENCES bookings (id)
);
CREATE INDEX ix_inquiries_status ON inquiries (status, hire_date);
CREATE INDEX ix_inquiries_created ON inquiries (created_at);

CREATE TABLE quotation_versions (
  inquiry_id  text NOT NULL REFERENCES inquiries (id),
  version     integer NOT NULL CHECK (version > 0),
  input       jsonb NOT NULL,
  total       integer NOT NULL CHECK (total >= 0),
  valid_until date NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text NOT NULL,
  PRIMARY KEY (inquiry_id, version)
);

CREATE TABLE booking_events (
  id          bigserial PRIMARY KEY,
  ref         text NOT NULL,
  inquiry_id  text,
  booking_id  text,
  action      text NOT NULL,
  prev_status text,
  new_status  text,
  amount      integer,
  reason      text NOT NULL DEFAULT '',
  actor       text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_booking_events_at ON booking_events (at);
CREATE INDEX ix_booking_events_ref ON booking_events (ref, at);

-- The audit trail is append-only: no UPDATE or DELETE from the app. (A
-- database operator can set cwcar.allow_audit_change = 'on' for a session,
-- e.g. to clear test records on a test copy.)
CREATE FUNCTION booking_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF coalesce(current_setting('cwcar.allow_audit_change', true), '') = 'on' THEN
    RETURN coalesce(OLD, NEW);
  END IF;
  RAISE EXCEPTION 'booking_events is append-only';
END $fn$;
CREATE TRIGGER booking_events_no_change BEFORE UPDATE OR DELETE ON booking_events
  FOR EACH ROW EXECUTE FUNCTION booking_events_append_only();

ALTER TABLE bookings DROP CONSTRAINT bookings_status_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_status_check CHECK (status IN ('confirmed', 'cancelled', 'removed'));
ALTER TABLE bookings
  ADD COLUMN inquiry_id    text,
  ADD COLUMN closed_at     timestamptz,
  ADD COLUMN closed_by     text,
  ADD COLUMN closed_reason text NOT NULL DEFAULT '';
`,
  },
  {
    version: 16,
    name: "auditor role for admin accounts",
    // An auditor is a view-only admin account: List Hires (every hire, past
    // and upcoming) and Income & Expenses, no changes of any kind. It signs
    // in with a username + password instead of an authenticator (see
    // version 17 and lib/bridal/auditor.ts).
    sql: `
ALTER TABLE admins DROP CONSTRAINT admins_role_check;
ALTER TABLE admins ADD CONSTRAINT admins_role_check CHECK (role IN ('super_admin', 'admin', 'manager', 'auditor'));
`,
  },
  {
    version: 17,
    name: "auditor password in the database",
    // The auditor password moves from .env.local into the database (scrypt,
    // like driver passwords) so the super admin can change it on the Admins
    // page. The account row always exists from now on. Until it has a
    // password, a good sign-in with AUDITOR_USERNAME / AUDITOR_PASSWORD from
    // the environment stores it (once); after that the environment is ignored.
    sql: `
ALTER TABLE admins ADD COLUMN password_hash text;
INSERT INTO admins (id, email, name, role, status, approved_at)
  VALUES (md5(random()::text || clock_timestamp()::text), 'auditor', 'Auditor', 'auditor', 'active', now())
  ON CONFLICT (lower(email)) DO NOTHING;
`,
  },
]

// Applies any migrations not yet recorded. `client` is a connected pg client.
// An advisory lock makes concurrent server starts wait for each other.
export async function migrate(client) {
  await client.query("BEGIN")
  try {
    await client.query("SELECT pg_advisory_xact_lock(4242001)")
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())"
    )
    const { rows } = await client.query("SELECT version FROM schema_migrations")
    const done = new Set(rows.map((r) => r.version))
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue
      await client.query(m.sql)
      await client.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [m.version, m.name])
    }
    await client.query("COMMIT")
  } catch (err) {
    await client.query("ROLLBACK")
    throw err
  }
}
