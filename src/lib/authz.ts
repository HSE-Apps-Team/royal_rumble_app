// Authorization helpers for Server Actions and Route Handlers.
//
// middleware.ts only gates PAGE routes, and only on the role cached in the
// JWT. Server Actions are plain POST endpoints that can be called directly,
// so every exported action in src/actions/* calls one of these first.
//
// Each helper calls auth() and then re-checks the caller's role against
// admin_data / mentor_data (see lookupRoles), so removing someone from the
// DB, or changing a mentor's job, takes effect on their very next request
// rather than when their JWT expires.
//
// DEV_MODE=true skips every check, matching middleware.ts and the
// hardcoded dev IDs the pages use.
//
// Not a "use server" module on purpose: its exports must not be callable
// from the browser.

import { cache } from "react";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/db";
import { ambassadorData, attendeeData } from "@/db/schema";
import { lookupRoles, type AdminRecord, type MentorRecord } from "@/lib/userIdentity";

const isDevMode = () => process.env.DEV_MODE === "true";

export class AuthzError extends Error {
  readonly status: 401 | 403;
  constructor(status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthzError";
    this.status = status;
  }
}

export type Principal =
  | { dev: true; admin: null; mentor: null }
  | { dev: false; admin: AdminRecord | null; mentor: MentorRecord | null };

const DEV_PRINCIPAL: Principal = { dev: true, admin: null, mentor: null };

const unauthenticated = () => new AuthzError(401, "Not signed in.");
const forbidden = () => new AuthzError(403, "Not authorized.");

// Memoized per request, so an action that calls several gated helpers (or a
// page that calls several gated actions) costs one session decode and one
// pair of role queries, not one per call.
const loadPrincipal = cache(async (): Promise<Principal | null> => {
  const session = await auth();
  const user = session?.user;
  if (!user) return null;
  const roles = await lookupRoles({ oid: user.oid, email: user.email });
  return { dev: false, ...roles };
});

const ambassadorGroupOf = cache(async (mentorId: number): Promise<number | null> => {
  const rows = await db
    .select({ groupId: ambassadorData.groupId })
    .from(ambassadorData)
    .where(eq(ambassadorData.mentorId, mentorId))
    .limit(1);
  return rows[0]?.groupId ?? null;
});

async function getPrincipal(): Promise<Principal> {
  if (isDevMode()) return DEV_PRINCIPAL;
  const principal = await loadPrincipal();
  if (!principal) throw unauthenticated();
  return principal;
}

function jobMatches(mentor: MentorRecord, job?: string | string[]) {
  if (!job) return true;
  const allowed = (Array.isArray(job) ? job : [job]).map((j) => j.trim().toUpperCase());
  return allowed.includes(mentor.job);
}

// ── Role checks ──────────────────────────────────────────────────────────────

/** Any signed-in user who is currently an admin or a mentor in the DB. */
export async function requireUser(): Promise<Principal> {
  const p = await getPrincipal();
  if (p.dev) return p;
  if (!p.admin && !p.mentor) throw forbidden();
  return p;
}

/** A signed-in user with a row in admin_data. */
export async function requireAdmin(): Promise<Principal> {
  const p = await getPrincipal();
  if (p.dev) return p;
  if (!p.admin) throw forbidden();
  return p;
}

/** A signed-in user with a row in mentor_data (optionally with one of `job`). */
export async function requireMentor(job?: string | string[]): Promise<Principal> {
  const p = await getPrincipal();
  if (p.dev) return p;
  if (!p.mentor || !jobMatches(p.mentor, job)) throw forbidden();
  return p;
}

/** An admin, or a mentor (optionally with one of `job`). */
export async function requireAdminOrMentor(job?: string | string[]): Promise<Principal> {
  const p = await getPrincipal();
  if (p.dev || p.admin) return p;
  if (!p.mentor || !jobMatches(p.mentor, job)) throw forbidden();
  return p;
}

// ── Ownership checks (mentors may only touch their own data) ─────────────────

/** A mentor (optionally with one of `job`) acting on their own mentorId. */
export async function requireMentorSelf(
  mentorId: number,
  job?: string | string[],
): Promise<Principal> {
  const p = await requireMentor(job);
  if (p.dev) return p;
  if (p.mentor!.mentorId !== Number(mentorId)) throw forbidden();
  return p;
}

/** An admin (any mentorId), or a mentor acting on their own mentorId. */
export async function requireAdminOrMentorSelf(mentorId: number): Promise<Principal> {
  const p = await requireAdminOrMentor();
  if (p.dev || p.admin) return p;
  if (p.mentor!.mentorId !== Number(mentorId)) throw forbidden();
  return p;
}

/** An admin, or the Ambassador currently assigned to `groupId`. */
export async function requireAdminOrAmbassadorOfGroup(groupId: number): Promise<Principal> {
  const p = await requireAdminOrMentor("AMBASSADOR");
  if (p.dev || p.admin) return p;
  const own = await ambassadorGroupOf(p.mentor!.mentorId);
  if (own == null || own !== Number(groupId)) throw forbidden();
  return p;
}

/** An admin, or the Ambassador of the group `attendeeId` belongs to. */
export async function requireAdminOrAmbassadorOfAttendee(attendeeId: number): Promise<Principal> {
  const p = await requireAdminOrMentor("AMBASSADOR");
  if (p.dev || p.admin) return p;
  const [own, attendee] = await Promise.all([
    ambassadorGroupOf(p.mentor!.mentorId),
    db
      .select({ groupId: attendeeData.groupId })
      .from(attendeeData)
      .where(eq(attendeeData.attendeeId, Number(attendeeId)))
      .limit(1),
  ]);
  if (own == null || attendee[0]?.groupId !== own) throw forbidden();
  return p;
}

// ── Route Handler adapter ────────────────────────────────────────────────────

/**
 * For Route Handlers: returns a 401/403 JSON response if the caller isn't an
 * admin, or null if they are. Usage:
 *   const denied = await requireAdminForApi(); if (denied) return denied;
 */
export async function requireAdminForApi(): Promise<NextResponse | null> {
  try {
    await requireAdmin();
    return null;
  } catch (err) {
    if (err instanceof AuthzError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
