"use server";

import { requireAdmin, requireAdminOrMentorSelf, requireMentorSelf } from "@/lib/authz";
import { db } from "@/db";
import {
  eventsData,
  ambassadorData,
  hallwayHostData,
  hallwayStopData,
  mentorAttendanceData,
  mentorData,
  groupData,
} from "@/db/schema";
import { eq, sql, or, and } from "drizzle-orm";
import { encrypt, decrypt } from "@/lib/crypto";
import { toTitleCase } from "@/lib/toTitleCase";

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                         Read                                         //
//                                                                                      //
//--------------------------------------------------------------------------------------//

export const getMentorById = async (mentorId: number) => {
  await requireAdminOrMentorSelf(mentorId);
  const mentor = await db
    .select()
    .from(mentorData)
    .where(eq(mentorData.mentorId, mentorId))
    .limit(1);
  const row = mentor[0];
  if (!row) return row;
  return {
    ...row,
    phoneNum: row.phoneNum ? decrypt(row.phoneNum) : row.phoneNum,
  };
};

export const getMentors = async () => {
  await requireAdmin();
  const mentors = await db.select().from(mentorData);
  return mentors.map((row) => ({
    ...row,
    phoneNum: row.phoneNum ? decrypt(row.phoneNum) : row.phoneNum,
  }));
};

export const getAmbassadorAssignments = async () => {
  await requireAdmin();
  const groups = await db
    .select({
      groupId: ambassadorData.groupId,
      groupName: groupData.name,
      mentorId: ambassadorData.mentorId,
      fName: mentorData.fName,
      lName: mentorData.lName,
    })
    .from(mentorData)
    .where(sql`upper(trim(${mentorData.job})) = 'AMBASSADOR'`)
    .leftJoin(ambassadorData, eq(ambassadorData.mentorId, mentorData.mentorId))
    .leftJoin(groupData, eq(ambassadorData.groupId, groupData.groupId))
    .orderBy(sql`${ambassadorData.groupId} ASC NULLS FIRST`);
  return groups;
};

export const getAmbassadorEvents = async (mentorId: number) => {
  await requireMentorSelf(mentorId, "AMBASSADOR");
  const events = await db
    .select({
      eventId: eventsData.eventId,
      name: eventsData.name,
      date: eventsData.date,
      time: eventsData.time,
      date2: eventsData.date2,
      time2: eventsData.time2,
      description: eventsData.description,
      attendanceCodeExpiresAt: eventsData.attendanceCodeExpiresAt,
      attended: mentorAttendanceData.status,
    })
    .from(eventsData)
    .leftJoin(
      mentorAttendanceData,
      and(
        eq(mentorAttendanceData.eventId, eventsData.eventId),
        eq(mentorAttendanceData.mentorId, mentorId),
      ),
    )
    .orderBy(sql`${eventsData.date} ASC, ${eventsData.time} ASC`)
    .where(sql`upper(trim(${eventsData.job})) IN ('AMBASSADOR', 'ALL')`);
  return events.map((event) => ({
    ...event,
    attendanceCodeActive: Boolean(
      event.attendanceCodeExpiresAt &&
        new Date(event.attendanceCodeExpiresAt).getTime() > Date.now(),
    ),
    attended: event.attended ?? false,
  }));
};

// Hallway Host queries
export async function getAllHallways() {
  await requireAdmin();
  const hallways = await db
    .select({
      hallwayStopId: hallwayStopData.hallwayStopId,
      location: hallwayStopData.location,
    })
    .from(hallwayStopData)
    .orderBy();

  const mentors = await db
    .select({
      hallwayStopId: hallwayHostData.hallwayStopId,
      mentorId: mentorData.mentorId,
      fName: mentorData.fName,
      lName: mentorData.lName,
    })
    .from(hallwayHostData)
    .innerJoin(mentorData, eq(hallwayHostData.mentorId, mentorData.mentorId));

  // Create Groups
  interface GroupDetail {
    hallwayStopId: number;
    location: string | null;
    mentors: Array<{ mentor_id: string; name: string }>;
  }

  const groupMap = new Map<string, GroupDetail>();

  // initialize groups
  for (const g of hallways) {
    groupMap.set(g.hallwayStopId.toString(), {
      hallwayStopId: g.hallwayStopId,
      location: g.location,
      mentors: [],
    });
  }

  // attach mentors
  for (const m of mentors) {
    if (!m.hallwayStopId) continue;
    groupMap.get(m.hallwayStopId.toString())?.mentors.push({
      mentor_id: m.mentorId.toString(),
      name: m.fName + " " + m.lName,
    });
  }

  const result = Array.from(groupMap.values());

  return result;
}

export const getHallwayHostAssignments = async () => {
  await requireAdmin();
  const hosts = await db
    .select({
      hallwayStopId: hallwayHostData.hallwayStopId,
      location: hallwayStopData.location,
      mentorId: hallwayHostData.mentorId,
      fName: mentorData.fName,
      lName: mentorData.lName,
    })
    .from(hallwayHostData)
    .innerJoin(mentorData, eq(hallwayHostData.mentorId, mentorData.mentorId))
    .leftJoin(
      hallwayStopData,
      eq(hallwayHostData.hallwayStopId, hallwayStopData.hallwayStopId),
    );
  return hosts;
};

// Non-utility mentor job queries (Hallway Host, Utility Squad, CCA Convos, ...)
export const getEventsForJob = async (job: string, mentorId: number) => {
  await requireMentorSelf(mentorId);
  const jobKey = job.trim().toUpperCase();
  const events = await db
    .select({
      eventId: eventsData.eventId,
      name: eventsData.name,
      date: eventsData.date,
      time: eventsData.time,
      date2: eventsData.date2,
      time2: eventsData.time2,
      description: eventsData.description,
      attendanceCodeExpiresAt: eventsData.attendanceCodeExpiresAt,
      attended: mentorAttendanceData.status,
    })
    .from(eventsData)
    .leftJoin(
      mentorAttendanceData,
      and(
        eq(mentorAttendanceData.eventId, eventsData.eventId),
        eq(mentorAttendanceData.mentorId, mentorId),
      ),
    )
    .orderBy(sql`${eventsData.date} ASC, ${eventsData.time} ASC`)
    .where(sql`upper(trim(${eventsData.job})) IN (${jobKey}, 'ALL')`);
  return events.map((event) => ({
    ...event,
    attendanceCodeActive: Boolean(
      event.attendanceCodeExpiresAt &&
        new Date(event.attendanceCodeExpiresAt).getTime() > Date.now(),
    ),
    attended: event.attended ?? false,
  }));
};

//--------------------------------------------------------------------------------------//
//                                     End of Read                                      //
//--------------------------------------------------------------------------------------//

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                         Add                                          //
//                                                                                      //
//--------------------------------------------------------------------------------------//

export const addMentor = async (data: {
  f_name: string;
  l_name: string;
  mentor_id: number;
  graduation_year: number;
  job: string;
  email: string;
  phone_number: string;
  group_id?: number | null;
  hallway_stop_id?: number | null;
}) => {
  await requireAdmin();
  const job = data.job.trim().toUpperCase();

  await db.insert(mentorData).values({
    fName: toTitleCase(data.f_name),
    lName: toTitleCase(data.l_name),
    mentorId: data.mentor_id,
    gradYear: data.graduation_year,
    job,
    email: data.email.trim().toLowerCase(),
    phoneNum: data.phone_number ? encrypt(data.phone_number) : data.phone_number,
  });
  if (job === "AMBASSADOR") {
    await db
      .insert(ambassadorData)
      .values({
        mentorId: data.mentor_id,
        groupId: data.group_id ?? null,
      })
      .onConflictDoNothing();
  } else if (job === "HALLWAY HOST") {
    await db
      .insert(hallwayHostData)
      .values({
        mentorId: data.mentor_id,
        hallwayStopId: data.hallway_stop_id ?? null,
      })
      .onConflictDoNothing();
  }
  const eventIds = await db
    .select({ eventId: eventsData.eventId })
    .from(eventsData)
    .where(or(eq(eventsData.job, job), eq(eventsData.job, "ALL")));
  for (const event of eventIds) {
    await db
      .insert(mentorAttendanceData)
      .values({
        mentorId: data.mentor_id,
        eventId: event.eventId,
        status: false,
      })
      .onConflictDoNothing();
  }
  // return to display confirmation
  return {
    success: true,
    f_name: data.f_name,
    l_name: data.l_name,
    mentor_id: data.mentor_id,
  };
};

//--------------------------------------------------------------------------------------//
//                                     End of Add                                       //
//--------------------------------------------------------------------------------------//

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                       Update                                         //
//                                                                                      //
//--------------------------------------------------------------------------------------//

export const updateMentorByID = async (
  mentorId: number,
  data: {
    f_name: string;
    l_name: string;
    email: string;
    grad_year: number;
    job: string;
    pizza_type: string;
    languages: string;
    training_day: string;
    tshirt_size: string;
    phone_num: string;
    past_mentor?: boolean;
    interests_involvement?: string;
  },
) => {
  await requireAdmin();
  const job = data.job.trim().toUpperCase();

  const currentJob = await db
    .select({ job: mentorData.job })
    .from(mentorData)
    .where(eq(mentorData.mentorId, mentorId))
    .limit(1);
  const previousJob = currentJob[0].job?.trim().toUpperCase();
  if (previousJob !== job) {
    if (previousJob === "AMBASSADOR") {
      await db
        .delete(ambassadorData)
        .where(eq(ambassadorData.mentorId, mentorId));
    } else if (previousJob === "HALLWAY HOST") {
      await db
        .delete(hallwayHostData)
        .where(eq(hallwayHostData.mentorId, mentorId));
    }

    await db
      .delete(mentorAttendanceData)
      .where(eq(mentorAttendanceData.mentorId, mentorId));

    if (job === "AMBASSADOR") {
      await db
        .insert(ambassadorData)
        .values({
          mentorId: mentorId,
          groupId: null,
        })
        .onConflictDoNothing();
    } else if (job === "HALLWAY HOST") {
      await db
        .insert(hallwayHostData)
        .values({
          mentorId: mentorId,
          hallwayStopId: null,
        })
        .onConflictDoNothing();
    }

    const eventIds = await db
      .select({ eventId: eventsData.eventId })
      .from(eventsData)
      .where(or(eq(eventsData.job, job), eq(eventsData.job, "ALL")));
    for (const event of eventIds) {
      await db
        .insert(mentorAttendanceData)
        .values({
          mentorId: mentorId,
          eventId: event.eventId,
          status: false,
        })
        .onConflictDoNothing();
    }
  }
  const email = data.email.trim().toLowerCase();
  await db
    .update(mentorData)
    .set({
      fName: toTitleCase(data.f_name),
      lName: toTitleCase(data.l_name),
      email,
      // A new email means this row may now belong to a different person, so
      // drop the bound Entra account; it re-binds on the next sign-in.
      entraOid: sql`case when lower(${mentorData.email}) = ${email} then ${mentorData.entraOid} else null end`,
      gradYear: data.grad_year,
      job,
      pizzaType: data.pizza_type,
      languages: data.languages,
      trainingDay: data.training_day,
      tshirtSize: data.tshirt_size,
      phoneNum: data.phone_num ? encrypt(data.phone_num) : data.phone_num,
      pastMentor: data.past_mentor,
      interestsInvolvement: data.interests_involvement,
    })
    .where(eq(mentorData.mentorId, mentorId));
  return { success: true, id: mentorId };
};

export const reassignMentorGroup = async (
  mentorId: number,
  newGroupId: number | null,
) => {
  await requireAdmin();
  await db
    .update(ambassadorData)
    .set({
      groupId: newGroupId,
    })
    .where(eq(ambassadorData.mentorId, mentorId));
  return { success: true, id: mentorId };
};

export const reassignMentorHallway = async (
  mentorId: number,
  newHallwayId: string,
) => {
  await requireAdmin();
  if (newHallwayId.toLowerCase() === "unassigned") {
    newHallwayId = null as any;
  }
  await db
    .update(hallwayHostData)
    .set({
      hallwayStopId: newHallwayId ? Number(newHallwayId) : null,
    })
    .where(eq(hallwayHostData.mentorId, mentorId));
  return { success: true, id: mentorId };
};

//--------------------------------------------------------------------------------------//
//                                    End of Update                                     //
//--------------------------------------------------------------------------------------//

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                       Delete                                         //
//                                                                                      //
//--------------------------------------------------------------------------------------//

export const deleteMentorById = async (mentorId: number) => {
  await requireAdmin();
  const mentor = await getMentorById(mentorId);
  const job = mentor.job?.trim().toUpperCase();
  if (job === "AMBASSADOR") {
    await db
      .delete(ambassadorData)
      .where(eq(ambassadorData.mentorId, mentorId));
  } else if (job === "HALLWAY HOST") {
    await db
      .delete(hallwayHostData)
      .where(eq(hallwayHostData.mentorId, mentorId));
  }
  await db.delete(mentorData).where(eq(mentorData.mentorId, mentorId));
  return { success: true, id: mentorId };
};
//--------------------------------------------------------------------------------------//
//                                    End of Delete                                     //
//--------------------------------------------------------------------------------------//
