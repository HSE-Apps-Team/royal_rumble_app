# Architecture

## Stack

| Layer | Choice |
|---|---|
| Framework | Next.js 16 (App Router), React 19, TypeScript |
| Database | PostgreSQL via [Neon](https://neon.tech) serverless |
| ORM | [Drizzle ORM](https://orm.drizzle.team) (`drizzle-orm/neon-http`) + Drizzle Kit for migrations |
| Auth | Auth.js v5 (`next-auth`), single provider: Microsoft Entra ID (Azure AD) |
| UI | Bootstrap 5 + `react-bootstrap`, plus per-feature CSS under `src/app/css/` |
| Rich text | Tiptap, used in the admin site-content editor |
| Bulk data | SheetJS (`xlsx`) for Excel import/export, `file-saver` for downloads |
| Field encryption | Node `crypto` (AES-256-GCM), `src/lib/crypto.ts` |
| Hosting | Vercel |

There is no Prisma anywhere in this project — `src/db/schema.ts` is the
single source of truth for the data model, and `drizzle/` holds the
generated SQL migrations.

## Directory map

```
auth.ts                  Auth.js configuration (providers, session, callbacks)
middleware.ts             Coarse page gate for /admin and /mentor (pages only;
                            Server Actions and API routes check auth themselves)
drizzle.config.ts         Drizzle Kit config (points at DATABASE_URL_UNPOOLED)
drizzle/                  Generated SQL migrations + snapshots

src/db/
  index.ts                Drizzle client (Neon HTTP driver)
  schema.ts                Full schema — tables, indexes, relations

src/actions/               Server actions ("use server") — the data-access
                            and business-logic layer, one file per domain:
  admin.tsx                 Admin account CRUD
  attendees.tsx              Attendee roster CRUD, encryption of health data
  group.tsx                  Groups, group assignment, ghost groups (largest file)
  job.tsx                    Job catalog (job_data) CRUD, slug/route resolution
  mentor.tsx                 Mentor roster CRUD
  other.tsx                  Events, site content, FAQ, day-of-event stats
  reset.tsx                  Destructive "reset table" utilities (admin only)
  routes.tsx                  Tour route engine: route assignment, scheduling, attendance

src/lib/                   Small, stateless helpers
  authz.ts                   Authorization helpers (requireAdmin, requireMentor, ...)
                                called at the top of every Server Action / API route
  userIdentity.ts            Server-only admin/mentor lookups by Entra oid or email,
                                used by auth.ts (sign-in) and authz.ts (per request)
  crypto.ts                  AES-256-GCM encrypt/decrypt
  fixEmail.ts                 Email normalization (lowercase/trim)
  formatEventDates.ts         Date/time formatting for events
  mentorUpload.ts              Shared "insert one mentor row" logic used by
                                both upload endpoints
  nonUtilityJobs.ts             Static config for simple, non-protected job types
  toTitleCase.ts                Name casing helper

src/app/
  page.tsx, about/, faq/       Public marketing/info pages
  layout.tsx                    Root layout
  admin/                         Admin console (see docs/FEATURES.md)
  mentor/                        Mentor dashboards (see docs/FEATURES.md)
  api/                           Route handlers (see docs/API.md)
  components/                    ~35 shared UI components
  context/                       AlertContext, ToastContext (global UI state)
  css/                           Feature-scoped stylesheets
  assets/                        Images
```

## Authentication and authorization

Auth is Microsoft Entra ID (Azure AD) SSO via Auth.js v5, configured in
[`auth.ts`](../auth.ts):

- **Session strategy**: JWT with `maxAge: 30 * 60`. This is a **30-minute
  inactivity timeout, not a hard limit.** With the JWT strategy, Auth.js
  re-encodes the token and re-sets the session cookie with a fresh 30-minute
  expiry every time the session is read, and `middleware.ts` (which has no
  `matcher`, so it runs on every request) reads it on every page load,
  client-side navigation and Server Action call. A user who keeps using the
  site stays signed in; one who makes no request for 30 minutes is signed
  out. `updateAge` only applies to the database session strategy and is
  ignored for JWTs, so it isn't set. (`SessionProvider` is configured with
  `refetchOnWindowFocus={false}`, so merely refocusing the tab doesn't
  extend the session; the next request does.)
- **Sign-in flow**: on successful OAuth, the `signIn` callback calls
  `resolveSignInUser` (`src/lib/userIdentity.ts`) with the Entra object ID
  (`oid` claim from the provider profile) and the lowercased email:
  1. It looks for a `mentor_data` / `admin_data` row whose `entra_oid`
     matches the `oid`.
  2. If there is none, it falls back to a case-insensitive email match and,
     on a hit, saves the `oid` onto that row so later sign-ins match on it.
     A row already bound to a *different* `oid` is not matched by email.
  3. A mentor match takes precedence over an admin match for the session's
     `job`, as before. If nothing matches, the user can still sign in but is
     tagged `job = "UNREGISTERED"` — they land on the homepage with no
     dashboard access.

  `user.id`, `user.job` and the `oid` are carried on the JWT and session.
  Matching on `oid` means a changed email in Entra doesn't lock anyone out,
  and a recycled email address can't take over someone else's row. Editing
  a row's email in the admin UI clears its `entra_oid`, so the row re-binds
  to whoever next signs in with the new address. The callbacks log no
  emails or DB rows, only a generic line when sign-in is rejected.
- **Login prompt**: `prompt: "select_account"` shows Microsoft's account
  picker, so users choose which account to use without retyping their
  password when they already have a Microsoft session.

### Role model

There is no dedicated roles table. A user's role **is** the `job` string:

- Rows in `admin_data` are implicitly `job = "ADMIN"`.
- Rows in `mentor_data` carry a `job` value that must match a `dbJob` in the
  `job_data` catalog (see [`docs/DATA_MODEL.md`](DATA_MODEL.md#job_data)).
- `job_data.isProtected` jobs (**Ambassador**, **Hallway Host**) have
  dedicated, hand-built route trees (`/admin/mentor_preview/ambassador`,
  `/mentor/ambassador`, etc.) because they have meaningfully different UI
  (group assignment, tour routing).
- All other (`isNonUtility`) jobs share one generic dashboard at the dynamic
  route `/mentor/[job]`, resolved through the job catalog's `slug`.

### Route gating (`middleware.ts`)

Middleware only does a **coarse** check on **pages**, using the role cached
in the JWT:

- `/admin/*` — requires a logged-in session with `job === "ADMIN"`.
- `/mentor/*` — requires a logged-in session with a real, registered,
  non-admin `job` (i.e. not empty and not `"UNREGISTERED"`).

`src/app/admin/layout.tsx` and `src/app/mentor/layout.tsx` additionally
redirect to `/` when there is no session at all.

Middleware does **not** protect Server Actions or API routes, and the pages
don't compare the session's job to the route. The real access control is
the per-action check described next: for example, a non-Ambassador mentor
who opens `/mentor/ambassador` gets an error, because the Ambassador-only
actions that page calls refuse them.

### Server Action and API authorization (`src/lib/authz.ts`)

Every Server Action is a public POST endpoint that can be called directly,
with or without going through a page, so every exported function in
`src/actions/*` (apart from a few public reads) starts with one of these
helpers:

| Helper | Allows |
|---|---|
| `requireUser()` | Any signed-in user who is currently an admin or a mentor |
| `requireAdmin()` | A user with a row in `admin_data` |
| `requireMentor(job?)` | A user with a row in `mentor_data` (optionally only the given job(s)) |
| `requireAdminOrMentor(job?)` | Either of the above |
| `requireMentorSelf(mentorId, job?)` | A mentor acting on their **own** `mentorId` |
| `requireAdminOrMentorSelf(mentorId)` | An admin, or a mentor acting on their own `mentorId` |
| `requireAdminOrAmbassadorOfGroup(groupId)` | An admin, or the Ambassador assigned to that group |
| `requireAdminOrAmbassadorOfAttendee(attendeeId)` | An admin, or the Ambassador of that attendee's group |
| `requireAdminForApi()` | Route Handler variant of `requireAdmin()`: returns a `401`/`403` JSON response instead of throwing |

Each helper calls `auth()` and then **re-reads the user's role from the
database** (`lookupRoles`: `admin_data` / `mentor_data` by `entra_oid`, or by
email for sessions issued before `oid` matching existed). The JWT's `job` is
never trusted on its own, so deleting someone's row, or changing a mentor's
job, takes effect on their next request. The lookup is memoized per request
with React `cache()`, so a page that calls several actions does one lookup.
Failures throw `AuthzError` (status `401` not signed in, `403` not allowed).

Public (no check) by design, because they serve public pages and return no
personal data: `getContent` (site content), `getFAQContent`,
`getRoyalRumbleTicketLink` and `getJobRoutes` (job → dashboard URL map).

Helpers that are also used internally by a less-privileged action are split
into a gated export plus an ungated private implementation (e.g.
`getGroupSchedule` → `ensureGroupBlockAttendanceImpl`), so the inner call
doesn't apply the stricter check.

The old `getUserByEmail` action was removed: as an exported Server Action it
let anyone look up whether an email belonged to an admin or mentor. The
equivalent logic now lives in the non-action module `src/lib/userIdentity.ts`.

### Dev mode

Setting `DEV_MODE=true` (server) and `NEXT_PUBLIC_DEV_MODE=true` (client)
does two things:

1. `middleware.ts` swaps in a no-op `devMiddleware` that lets every request
   through unauthenticated.
2. `auth.ts` configures **zero** OAuth providers, and individual pages
   (`admin/page.tsx`, `mentor/[job]/page.tsx`, `mentor/ambassador/page.tsx`,
   etc.) fall back to hardcoded IDs (e.g. admin ID `10000`, ambassador
   student ID `100001`) instead of reading a session.
3. Every `src/lib/authz.ts` helper returns immediately without checking
   anything, so Server Actions and API routes are open too.

This lets you develop admin/mentor features without a Microsoft Entra app
registration. It must never be enabled in production — it removes
authentication entirely.

### Admin "mentor preview"

`/admin/mentor_preview/*` lets an admin view mentor-facing UI (Ambassador
dashboard, attendance, route; the generic non-utility dashboard) without a
real mentor session. These are separate, admin-gated pages that reuse the
same components and server actions rather than a true impersonation/session
swap.

## The tour route engine

The most complex subsystem lives in [`src/actions/routes.tsx`](../src/actions/routes.tsx)
(~890 lines) and its supporting tables (`tour_route`, `tour_route_stop`,
`hallway_stop_data`, `block_schedule`, `event_order_pattern`,
`group_route_attendance` — see [`docs/DATA_MODEL.md`](DATA_MODEL.md)). At a
high level:

- A **block schedule** defines named time blocks (e.g. "Gym", "Tour",
  "Leonard") and how long each lasts.
- An **event order pattern** defines the sequence of blocks a group follows
  (e.g. Tour first vs. Tour last), so different groups can be staggered
  through shared resources without colliding.
- A **tour route** is a numbered, ordered list of hallway stops
  (`tour_route_stop`), each with its own duration.
- Each **group** (`group_data`) is assigned an `eventOrder` pattern and a
  `routeNum`, and the app computes that group's minute-by-minute schedule
  from these pieces (`getGroupSchedule`).
- **Attendance** at each stop is tracked per group in
  `group_route_attendance`, keyed on `(groupId, hallwayStopId)`.
- Non-Tour blocks (Gym, Leonard, etc.) are matched to a `hallway_stop_data`
  row by name via `ensureGroupBlockAttendance`, using a case-insensitive
  unique index for race-safe "find or create."

Groups only need genuinely different tour routes if they'd otherwise
collide on a stop at the same time — the assignment logic in `routes.tsx`
has an in-line comment explaining this rule; read it before changing route
assignment behavior.

## Attendance tracking (two independent systems)

Don't conflate these — they track different things and are marked
present/absent through different flows:

1. **Mentor event check-in** (`mentor_attendance_data`) — was a given mentor
   present at a given event. Two ways to mark it:
   - The **ID Scanner** (`src/app/components/AttendanceScanner.tsx`): an
     admin scans each mentor's student ID card with the device camera
     (ZXing, Code 39/128, see `src/lib/barcodeCamera.ts`), and
     `scanMentorAttendance` sets the mentor's row present. Launched from
     `/admin/events` and `/admin/attendance/mentor`. Ported from Royal Roll Call.
   - The admin **checkbox** on `/admin/attendance/mentor`.
   - A **bulk scan upload**: `POST /api/upload/mentor-attendance` bulk-marks
     mentors present from a scanned roster spreadsheet.
2. **Group tour attendance** (`group_route_attendance`) — whether a
   freshman group reached/checked into a given tour stop, marked live by
   Ambassadors during the event via `/mentor/ambassador/route`, and
   reviewable by admins via `/admin/attendance/all_groups`.

## Field-level encryption

`src/lib/crypto.ts` wraps AES-256-GCM. Two fields are encrypted at rest:
`attendee_data.healthConcerns` and `mentor_data.phoneNum`. `decrypt()`
tolerates legacy plaintext values (no `:` separator) for backward
compatibility with data written before encryption was introduced. The key
is a 32-byte hex string in `ENCRYPTION_KEY` — losing it makes existing
encrypted data unrecoverable, so treat it like any other production secret
(back it up outside of `.env`).

## Configuration

All environment variables are documented inline in
[`.env.example`](../.env.example); copy it to `.env.local` for local
development. Summary:

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | Pooled Neon connection string, used at runtime |
| `DATABASE_URL_UNPOOLED` | Yes (for migrations) | Direct Neon connection, used only by `drizzle-kit` |
| `ENCRYPTION_KEY` | Yes | Hex AES-256-GCM key for encrypted fields |
| `AUTH_SECRET` | Yes | Auth.js session secret |
| `AUTH_MICROSOFT_ENTRA_ID_ID` | Yes unless `DEV_MODE=true` | Entra app client ID |
| `AUTH_MICROSOFT_ENTRA_ID_SECRET` | Yes unless `DEV_MODE=true` | Entra app client secret |
| `AUTH_MICROSOFT_ENTRA_TENANT_ID` | Yes unless `DEV_MODE=true` | Entra tenant ID |
| `NEXT_PUBLIC_MICROSOFT_ENTRA_TENANT_ID` | Yes unless `DEV_MODE=true` | Client-side copy of the tenant ID |
| `DEV_MODE` / `NEXT_PUBLIC_DEV_MODE` | No | Bypasses auth entirely for local dev — never set in production |

## Known loose ends

- Both `vercel.json` (committed) and a local `.netlify/` directory
  (gitignored) exist. Vercel is the real deployment target — `.netlify` is
  local CLI state, not a second deployment pipeline.
- No automated tests exist yet.
- `npm run lint` currently crashes before linting anything: the pinned
  `@eslint/eslintrc@^0.1.0` and `eslint-config-next@^0.2.4` are far older
  than the installed ESLint 10. Until those are upgraded, use
  `npx tsc --noEmit` for static checking.
