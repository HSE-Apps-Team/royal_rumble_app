// Server-only identity lookups against admin_data / mentor_data.
//
// Deliberately NOT a "use server" module: everything exported from a
// "use server" file becomes a Server Action that anyone can POST to, and
// these functions must only ever run inside auth.ts and src/lib/authz.ts.

import { db } from "@/db";
import { adminData, mentorData } from "@/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";

export type Identity = {
  /** Microsoft Entra object ID (`oid` claim). */
  oid?: string | null;
  email?: string | null;
};

export type AdminRecord = { adminId: number };
export type MentorRecord = { mentorId: number; job: string };

export type Roles = {
  admin: AdminRecord | null;
  mentor: MentorRecord | null;
};

const normalizeEmail = (email?: string | null) => {
  const e = email?.trim().toLowerCase();
  return e ? e : null;
};

const normalizeJob = (job?: string | null) => (job ?? "").trim().toUpperCase();

// ── Sign-in: match by oid, else by email (and bind the oid to that row) ──────

async function matchMentorForSignIn(
  oid: string | null,
  email: string | null,
): Promise<MentorRecord | null> {
  if (oid) {
    const byOid = await db
      .select({ mentorId: mentorData.mentorId, job: mentorData.job })
      .from(mentorData)
      .where(eq(mentorData.entraOid, oid))
      .limit(1);
    if (byOid[0]) return { mentorId: byOid[0].mentorId, job: normalizeJob(byOid[0].job) };
  }
  if (!email) return null;

  const byEmail = await db
    .select({
      mentorId: mentorData.mentorId,
      job: mentorData.job,
      entraOid: mentorData.entraOid,
    })
    .from(mentorData)
    .where(sql`lower(${mentorData.email}) = ${email}`)
    .limit(1);
  const row = byEmail[0];
  if (!row) return null;

  if (oid) {
    // Row already bound to a different Entra account: refuse rather than
    // let a second account take it over just by sharing the email.
    if (row.entraOid && row.entraOid !== oid) return null;
    if (!row.entraOid) {
      const linked = await db
        .update(mentorData)
        .set({ entraOid: oid })
        .where(and(eq(mentorData.mentorId, row.mentorId), isNull(mentorData.entraOid)))
        .returning({ mentorId: mentorData.mentorId });
      // Lost a race to another account binding this row first.
      if (!linked[0]) return null;
    }
  }
  return { mentorId: row.mentorId, job: normalizeJob(row.job) };
}

async function matchAdminForSignIn(
  oid: string | null,
  email: string | null,
): Promise<AdminRecord | null> {
  if (oid) {
    const byOid = await db
      .select({ adminId: adminData.adminId })
      .from(adminData)
      .where(eq(adminData.entraOid, oid))
      .limit(1);
    if (byOid[0]) return byOid[0];
  }
  if (!email) return null;

  const byEmail = await db
    .select({ adminId: adminData.adminId, entraOid: adminData.entraOid })
    .from(adminData)
    .where(sql`lower(${adminData.email}) = ${email}`)
    .limit(1);
  const row = byEmail[0];
  if (!row) return null;

  if (oid) {
    if (row.entraOid && row.entraOid !== oid) return null;
    if (!row.entraOid) {
      const linked = await db
        .update(adminData)
        .set({ entraOid: oid })
        .where(and(eq(adminData.adminId, row.adminId), isNull(adminData.entraOid)))
        .returning({ adminId: adminData.adminId });
      if (!linked[0]) return null;
    }
  }
  return { adminId: row.adminId };
}

/**
 * Resolves the signing-in user to a DB record. Matches on Entra oid first;
 * if there's no oid match, falls back to the lowercased email and, on a hit,
 * saves the oid onto that row so later sign-ins match on oid. Checks both
 * tables (binding the oid to each match); a mentor match takes precedence
 * for the session's job, as before.
 */
export async function resolveSignInUser(
  identity: Identity,
): Promise<{ id: number; job: string } | null> {
  const oid = identity.oid?.trim() || null;
  const email = normalizeEmail(identity.email);

  const [mentor, admin] = await Promise.all([
    matchMentorForSignIn(oid, email),
    matchAdminForSignIn(oid, email),
  ]);

  if (mentor) return { id: mentor.mentorId, job: mentor.job };
  if (admin) return { id: admin.adminId, job: "ADMIN" };
  return null;
}

// ── Per-request role lookup (read-only, used by src/lib/authz.ts) ────────────

/**
 * Looks up the caller's CURRENT roles in the database. With an oid, matches
 * only on entra_oid. Without one (a session issued before oid matching was
 * deployed), falls back to the session's lowercased email.
 */
export async function lookupRoles(identity: Identity): Promise<Roles> {
  const oid = identity.oid?.trim() || null;
  const email = normalizeEmail(identity.email);
  if (!oid && !email) return { admin: null, mentor: null };

  const mentorWhere = oid
    ? eq(mentorData.entraOid, oid)
    : sql`lower(${mentorData.email}) = ${email}`;
  const adminWhere = oid
    ? eq(adminData.entraOid, oid)
    : sql`lower(${adminData.email}) = ${email}`;

  const [mentorRows, adminRows] = await Promise.all([
    db
      .select({ mentorId: mentorData.mentorId, job: mentorData.job })
      .from(mentorData)
      .where(mentorWhere)
      .limit(1),
    db
      .select({ adminId: adminData.adminId })
      .from(adminData)
      .where(adminWhere)
      .limit(1),
  ]);

  return {
    mentor: mentorRows[0]
      ? { mentorId: mentorRows[0].mentorId, job: normalizeJob(mentorRows[0].job) }
      : null,
    admin: adminRows[0] ?? null,
  };
}
