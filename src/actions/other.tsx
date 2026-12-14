"use server";

import { requireAdmin } from "@/lib/authz";
import { db } from "@/db";
import {
  eventsData,
  attendeeData,
  mentorAttendanceData,
  mentorData,
  groupData,
  ambassadorData,
  faqContentData,
  groupRouteAttendance,
  tourRoute,
  tourRouteStop,
  adminData,
  seminarData,
} from "@/db/schema";
import { eq, asc, and, sql, inArray } from "drizzle-orm";
import { normalizeId, scannedStudentId } from "@/lib/scannerIds";

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                   Other Functions                                    //
//                                                                                      //
//--------------------------------------------------------------------------------------//

const assignMentorsToEvent = async (
  eventId: number,
  job: string,
): Promise<void> => {
  if (job.trim().toUpperCase() === "ALL") {
    const allMentors = await db.select().from(mentorData);
    for (const mentor of allMentors) {
      await db
        .insert(mentorAttendanceData)
        .values({
          eventId: eventId,
          mentorId: mentor.mentorId,
          status: false,
        })
        .onConflictDoNothing();
    }
  } else {
    const specificMentors = await db
      .select()
      .from(mentorData)
      .where(sql`upper(trim(${mentorData.job})) = ${job.trim().toUpperCase()}`);
    for (const mentor of specificMentors) {
      await db
        .insert(mentorAttendanceData)
        .values({
          eventId: eventId,
          mentorId: mentor.mentorId,
          status: false,
        })
        .onConflictDoNothing();
    }
  }
};

//--------------------------------------------------------------------------------------//
//                                End of Other Functions                                //
//--------------------------------------------------------------------------------------//

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                         Read                                         //
//                                                                                      //
//--------------------------------------------------------------------------------------//
export const getAllEvents = async (job?: string) => {
  await requireAdmin();
  interface EventWithMentors {
    eventId: number;
    name: string;
    date: string;
    time: string;
    date2: string | null;
    time2: string | null;
    location: string;
    job: string;
    description: string | null;
    mentors: Array<{
      fName: string;
      lName: string;
      mentor_id: number;
      status: boolean;
    }>;
  }

  const allEventsWithMentors: EventWithMentors[] = [];

  let events = await db.select().from(eventsData).orderBy(asc(eventsData.date));
  if (job) {
    const normalizedJob = job.trim().toUpperCase();
    events = events.filter(
      (event) => (event.job ?? "").trim().toUpperCase() === normalizedJob,
    );
  }
  for (const event of events) {
    const attendance = await db
      .select({
        mentor_id: mentorAttendanceData.mentorId,
        status: mentorAttendanceData.status,
        fName: mentorData.fName,
        lName: mentorData.lName,
      })
      .from(mentorAttendanceData)
      .innerJoin(
        mentorData,
        eq(mentorAttendanceData.mentorId, mentorData.mentorId),
      )
      .where(eq(mentorAttendanceData.eventId, event.eventId));
    allEventsWithMentors.push({
      eventId: event.eventId,
      name: String(event.name),
      date: String(event.date),
      job: String(event.job),
      time: String(event.time),
      date2: event.date2 ? String(event.date2) : null,
      time2: event.time2 ?? null,
      location: String(event.location),
      description: event.description,
      mentors: attendance as Array<{
        fName: string;
        lName: string;
        mentor_id: number;
        status: boolean;
      }>,
    });
  }
  return allEventsWithMentors;
};

export const getEventOptions = async () => {
  await requireAdmin();
  const events = await db
    .select({
      eventId: eventsData.eventId,
      name: eventsData.name,
      date: eventsData.date,
      time: eventsData.time,
      date2: eventsData.date2,
      time2: eventsData.time2,
    })
    .from(eventsData)
    .orderBy(asc(eventsData.date));

  return events.map((event) => ({
    eventId: event.eventId,
    name: String(event.name),
    date: String(event.date),
    time: String(event.time),
    date2: event.date2 ? String(event.date2) : null,
    time2: event.time2 ?? null,
  }));
};

export const getEventById = async (eventId: number) => {
  await requireAdmin();
  const event = await db
    .select()
    .from(eventsData)
    .where(eq(eventsData.eventId, eventId));
  return event[0];
};

// Why a scanned ID cannot be checked in to an event. isAdmin and isFreshman mean the
// ID is not a mentor but belongs to an admin or a freshman, so the scanner can say who it is.
export type ScanMissReason = "notAnId" | "notAMentor" | "notAssigned" | "isAdmin" | "isFreshman";

export type ScanMentorResult =
  | {
      success: true;
      kind: "checkedIn" | "alreadyCheckedIn";
      mentor: { mentorId: number; fName: string; lName: string };
    }
  | { success: true; kind: "miss"; scannedId: string; reason: ScanMissReason; name?: string }
  | { success: false; error: string };

// A scanned ID that is not a mentor: check whether it is an admin or a freshman
// (registered attendee, or on the freshman seminar roster) so the scanner can say so.
const whoElseIs = async (
  id: number,
): Promise<{ reason: ScanMissReason; name?: string }> => {
  const nameOf = (r: { fName: string | null; lName: string | null }) =>
    `${r.fName ?? ""} ${r.lName ?? ""}`.trim() || undefined;

  const [admin] = await db
    .select({ fName: adminData.fName, lName: adminData.lName })
    .from(adminData)
    .where(eq(adminData.adminId, id))
    .limit(1);
  if (admin) return { reason: "isAdmin", name: nameOf(admin) };

  const [attendee] = await db
    .select({ fName: attendeeData.fName, lName: attendeeData.lName })
    .from(attendeeData)
    .where(eq(attendeeData.attendeeId, id))
    .limit(1);
  if (attendee) return { reason: "isFreshman", name: nameOf(attendee) };

  const [seminar] = await db
    .select({ fName: seminarData.fName, lName: seminarData.lName })
    .from(seminarData)
    .where(eq(seminarData.freshmenId, id))
    .limit(1);
  if (seminar) return { reason: "isFreshman", name: nameOf(seminar) };

  return { reason: "notAMentor" };
};

// Mark a mentor present at an event from a scanned student ID card. Writes the
// same mentor_attendance_data.status flag the admin checkboxes do, and only for
// mentors already on the event (assigned by job when the event was created).
export const scanMentorAttendance = async (
  eventId: number,
  rawScannedId: string,
): Promise<ScanMentorResult> => {
  await requireAdmin();
  const scannedId = normalizeId(rawScannedId);
  const mentorId = scannedStudentId(scannedId);
  if (mentorId === null) {
    return { success: true, kind: "miss", scannedId, reason: "notAnId" };
  }

  try {
    const rows = await db
      .select({
        mentorId: mentorData.mentorId,
        fName: mentorData.fName,
        lName: mentorData.lName,
        status: mentorAttendanceData.status,
        assigned: mentorAttendanceData.eventId,
      })
      .from(mentorData)
      .leftJoin(
        mentorAttendanceData,
        and(
          eq(mentorAttendanceData.mentorId, mentorData.mentorId),
          eq(mentorAttendanceData.eventId, eventId),
        ),
      )
      .where(eq(mentorData.mentorId, mentorId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      return { success: true, kind: "miss", scannedId, ...(await whoElseIs(mentorId)) };
    }
    if (row.assigned === null) {
      return { success: true, kind: "miss", scannedId, reason: "notAssigned" };
    }

    const mentor = { mentorId: row.mentorId, fName: row.fName ?? "", lName: row.lName ?? "" };
    if (row.status) {
      return { success: true, kind: "alreadyCheckedIn", mentor };
    }

    await db
      .update(mentorAttendanceData)
      .set({ status: true })
      .where(
        and(
          eq(mentorAttendanceData.eventId, eventId),
          eq(mentorAttendanceData.mentorId, mentorId),
        ),
      );
    return { success: true, kind: "checkedIn", mentor };
  } catch {
    return { success: false, error: "Could not save this scan. Please try again." };
  }
};

export const getMentorAttendanceAllEvents = async () => {
  await requireAdmin();
  interface EventWithMentorsAttendance {
    eventId: number;
    name: string;
    date: string;
    time: string;
    date2: string | null;
    time2: string | null;
    mentors: Array<{
      fName: string;
      lName: string;
      mentor_id: number;
      job: string;
      status: boolean;
    }>;
  }

  const allEventsWithMentorsAttendance: EventWithMentorsAttendance[] = [];

  const events = await db
    .select()
    .from(eventsData)
    .orderBy(asc(eventsData.date));

  for (const event of events) {
    const attendance = await db
      .select({
        mentor_id: mentorAttendanceData.mentorId,
        status: mentorAttendanceData.status,
        fName: mentorData.fName,
        lName: mentorData.lName,
        job: mentorData.job,
      })
      .from(mentorAttendanceData)
      .innerJoin(
        mentorData,
        eq(mentorAttendanceData.mentorId, mentorData.mentorId),
      )
      .where(eq(mentorAttendanceData.eventId, event.eventId));
    allEventsWithMentorsAttendance.push({
      eventId: event.eventId,
      name: String(event.name),
      date: String(event.date),
      time: String(event.time),
      date2: event.date2 ? String(event.date2) : null,
      time2: event.time2 ?? null,
      mentors: attendance as Array<{
        fName: string;
        lName: string;
        mentor_id: number;
        job: string;
        status: boolean;
      }>,
    });
  }
  return allEventsWithMentorsAttendance;
};

export const getRoyalRumbleGroupAttendance = async () => {
  await requireAdmin();
  // Interfaces inside the function
  interface Attendee {
    attendee_id: string;
    name: string;
    present: boolean;
  }

  interface Mentor {
    mentor_id: string;
    name: string;
    status: boolean | null;
  }

  interface GroupDetail {
    group_id: number;
    name: string;
    route_num: number;
    event_order: string;
    attendees: Attendee[];
    mentors: Mentor[];
  }

  // 1️⃣ Fetch all groups ordered by integer groupId
  const groups = await db
    .select({
      groupId: groupData.groupId,
      name: groupData.name,
      routeNum: groupData.routeNum,
      eventOrder: groupData.eventOrder,
    })
    .from(groupData)
    .orderBy(sql`${groupData.groupId} ASC`);

  // 2️⃣ Fetch all attendees
  const attendees = await db
    .select({
      groupId: attendeeData.groupId,
      attendeeId: attendeeData.attendeeId,
      fName: attendeeData.fName,
      lName: attendeeData.lName,
      present: attendeeData.present,
    })
    .from(attendeeData);

  // 3️⃣ Get the Royal Rumble event ID
  const royalRumbleEvent = await db
    .select({ eventId: eventsData.eventId })
    .from(eventsData)
    .where(eq(eventsData.isRoyalRumble, true))
    .limit(1);

  const royalRumbleEventId = royalRumbleEvent[0]?.eventId;

  // 4️⃣ Fetch mentors and their attendance for the Royal Rumble
  const mentors = await db
    .select({
      groupId: ambassadorData.groupId,
      mentorId: mentorData.mentorId,
      fName: mentorData.fName,
      lName: mentorData.lName,
      status: mentorAttendanceData.status,
    })
    .from(ambassadorData)
    .innerJoin(mentorData, eq(ambassadorData.mentorId, mentorData.mentorId))
    .leftJoin(
      mentorAttendanceData,
      and(
        eq(ambassadorData.mentorId, mentorAttendanceData.mentorId),
        eq(mentorAttendanceData.eventId, royalRumbleEventId),
      ),
    );

  // 5️⃣ Build group map
  const groupMap = new Map<number, GroupDetail>();

  for (const g of groups) {
    groupMap.set(g.groupId, {
      group_id: g.groupId,
      name: g.name,
      route_num: g.routeNum ?? 0,
      event_order: g.eventOrder ? JSON.parse(g.eventOrder).join(", ") : "",
      attendees: [],
      mentors: [],
    });
  }

  // 6️⃣ Attach attendees to their groups
  for (const f of attendees) {
    if (f.groupId === null) continue;
    const group = groupMap.get(f.groupId);
    if (group) {
      group.attendees.push({
        attendee_id: f.attendeeId.toString(),
        name: `${f.fName} ${f.lName}`,
        present: f.present ?? false,
      });
    }
  }

  // 7️⃣ Attach mentors to their groups
  for (const m of mentors) {
    if (m.groupId === null) continue;
    const group = groupMap.get(m.groupId);
    if (group) {
      group.mentors.push({
        mentor_id: m.mentorId.toString(),
        name: `${m.fName} ${m.lName}`,
        status: m.status ?? false,
      });
    }
  }

  // 8️⃣ Return the array of groups
  return Array.from(groupMap.values());
};

export const getRoyalRumbleEventId = async (): Promise<number | null> => {
  await requireAdmin();
  const royalRumbleEvent = await db
    .select({ eventId: eventsData.eventId })
    .from(eventsData)
    .where(eq(eventsData.isRoyalRumble, true))
    .limit(1);
  return royalRumbleEvent[0]?.eventId ?? null;
};

export const getFAQContent = async () => {
  const faqContent = await db
    .select({
      id: faqContentData.id,
      question: faqContentData.question,
      answer: faqContentData.answer,
    })
    .from(faqContentData)
    .orderBy(asc(faqContentData.id));
  return faqContent;
};

export const getRoyalRumbleTicketLink = async (): Promise<string> => {
  const royalRumbleEvent = await db
    .select({ content: siteContent.content })
    .from(siteContent)
    .where(eq(siteContent.key, "royalRumbleTicketLink"))
    .limit(1);
  return royalRumbleEvent[0]?.content ?? "";
};

//--------------------------------------------------------------------------------------//
//                                                                                      //
//                              Day of Event stats                                      //
//                                                                                      //
//--------------------------------------------------------------------------------------//

// "Groups on tour" = groups with a route assigned that have marked present
// at at least one of THAT ROUTE's stops but not every one of them yet
// (started, not finished). group_route_attendance also holds non-Tour block
// rows (Gym, Leonard, etc. — see ensureGroupBlockAttendance), so this joins
// through tour_route_stop to scope the count to only the group's actual
// tour route stops, not every block it has attendance rows for.
export const getDayOfEventStats = async (): Promise<{
  attendeesCheckedIn: number;
  attendeesTotal: number;
  mentorsTotal: number;
  groupsOnTour: number;
  groupsWithRoute: number;
}> => {
  await requireAdmin();
  const [attendeeCounts, mentorCountRows, tourCounts] = await Promise.all([
    db
      .select({
        checkedIn: sql<number>`count(*) filter (where ${attendeeData.present} = true)`,
        total: sql<number>`count(*)`,
      })
      .from(attendeeData),
    db.select({ total: sql<number>`count(*)` }).from(mentorData),
    db
      .select({
        groupId: groupData.groupId,
        stopsTotal: sql<number>`count(${tourRouteStop.routeStopId})`,
        stopsPresent: sql<number>`count(*) filter (where ${groupRouteAttendance.present} = true)`,
      })
      .from(groupData)
      .innerJoin(tourRoute, eq(groupData.routeNum, tourRoute.routeNum))
      .innerJoin(tourRouteStop, eq(tourRouteStop.routeId, tourRoute.routeId))
      .innerJoin(
        groupRouteAttendance,
        and(
          eq(groupRouteAttendance.groupId, groupData.groupId),
          eq(groupRouteAttendance.hallwayStopId, tourRouteStop.hallwayStopId),
        ),
      )
      .where(sql`${groupData.routeNum} is not null`)
      .groupBy(groupData.groupId),
  ]);

  const groupsWithRoute = tourCounts.length;
  const groupsOnTour = tourCounts.filter(
    (g) => Number(g.stopsPresent) > 0 && Number(g.stopsPresent) < Number(g.stopsTotal),
  ).length;

  return {
    attendeesCheckedIn: Number(attendeeCounts[0]?.checkedIn ?? 0),
    attendeesTotal: Number(attendeeCounts[0]?.total ?? 0),
    mentorsTotal: Number(mentorCountRows[0]?.total ?? 0),
    groupsOnTour,
    groupsWithRoute,
  };
};

//--------------------------------------------------------------------------------------//
//                                     End of Read                                      //
//--------------------------------------------------------------------------------------//
//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                         Add                                          //
//                                                                                      //
//--------------------------------------------------------------------------------------//

export const addEvent = async (data: {
  name: string;
  job: string;
  date: string;
  time: string;
  date2?: string | null;
  time2?: string | null;
  location: string;
  description: string;
  isRoyalRumble?: boolean;
}) => {
  await requireAdmin();
  const eventResult = await db
    .insert(eventsData)
    .values({
      name: data.name,
      job: data.job,
      date: data.date,
      time: data.time,
      date2: data.date2 || null,
      time2: data.time2 || null,
      location: data.location,
      description: data.description,
      isRoyalRumble: data.isRoyalRumble ?? false,
    })
    .returning();

  await assignMentorsToEvent(Number(eventResult[0].eventId), data.job);

  return {
    success: true,
    name: data.name,
    job: data.job,
    date: data.date,
    eventId: Number(eventResult[0].eventId),
  };
};

export const addFAQEntry = async (question: string, answer: string) => {
  await requireAdmin();
  const result = await db
    .insert(faqContentData)
    .values({ question, answer })
    .returning();
  return {
    success: true,
    id: result[0].id,
    question,
    answer,
  };
};

//--------------------------------------------------------------------------------------//
//                                      End of Add                                      //
//--------------------------------------------------------------------------------------//
//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                        Update                                        //
//                                                                                      //
//--------------------------------------------------------------------------------------//
export const updateEventByID = async (
  eventId: number,
  data: {
    name: string;
    job: string;
    date: string;
    time: string;
    date2?: string | null;
    time2?: string | null;
    location: string;
    description: string;
  },
  currentJob?: string,
) => {
  await requireAdmin();
  await db
    .update(eventsData)
    .set({
      name: data.name,
      job: data.job,
      date: data.date,
      time: data.time,
      date2: data.date2 || null,
      time2: data.time2 || null,
      location: data.location,
      description: data.description,
    })
    .where(eq(eventsData.eventId, eventId));

  if (currentJob !== data.job) {
    await db
      .delete(mentorAttendanceData)
      .where(eq(mentorAttendanceData.eventId, eventId));
    await assignMentorsToEvent(eventId, data.job);
    console.log("Job changed, mentors reassigned");
  }

  return { success: true, eventId: eventId };
};

export const updateMentorAttendanceById = async (
  eventId: number,
  mentorId: number,
  status: boolean,
) => {
  await requireAdmin();
  await db
    .update(mentorAttendanceData)
    .set({ status: status })
    .where(
      and(
        eq(mentorAttendanceData.eventId, eventId),
        eq(mentorAttendanceData.mentorId, mentorId),
      ),
    );
  return {
    success: true,
    eventId: eventId,
    mentorId: mentorId,
    status: status,
  };
};

export const confirmMentorAttendanceOverrides = async (
  eventId: number,
  mentorIds: number[],
) => {
  await requireAdmin();
  if (mentorIds.length > 0) {
    await db
      .update(mentorAttendanceData)
      .set({ status: true })
      .where(
        and(
          eq(mentorAttendanceData.eventId, eventId),
          inArray(mentorAttendanceData.mentorId, mentorIds),
        ),
      );
  }
  return { success: true, eventId, mentorIds };
};

export const updateFAQEntryById = async (
  id: number,
  question: string,
  answer: string,
) => {
  await requireAdmin();
  await db
    .update(faqContentData)
    .set({ question, answer })
    .where(eq(faqContentData.id, id));
  return {
    success: true,
    id,
    question,
    answer,
  };
};

export const updateRoyalRumbleTicketLink = async (link: string) => {
  await requireAdmin();
  const existing = await db
    .select()
    .from(siteContent)
    .where(eq(siteContent.key, "royalRumbleTicketLink"));

  if (existing.length > 0) {
    await db
      .update(siteContent)
      .set({ content: link })
      .where(eq(siteContent.key, "royalRumbleTicketLink"));
  } else {
    await db
      .insert(siteContent)
      .values({ key: "royalRumbleTicketLink", content: link });
  }
  return {
    success: true,
    link,
  };
};

//--------------------------------------------------------------------------------------//
//                                    End of Update                                     //
//--------------------------------------------------------------------------------------//
//--------------------------------------------------------------------------------------//
//                                                                                      //
//                                        Delete                                        //
//                                                                                      //
//--------------------------------------------------------------------------------------//
export const deleteEvent = async (eventId: number) => {
  await requireAdmin();
  await db.delete(eventsData).where(eq(eventsData.eventId, eventId));

  await db
    .delete(mentorAttendanceData)
    .where(eq(mentorAttendanceData.eventId, eventId));
  return { success: true, eventId: eventId };
};

export const deleteFAQEntry = async (id: number) => {
  await requireAdmin();
  await db.delete(faqContentData).where(eq(faqContentData.id, id));
  return { success: true, id };
};

//--------------------------------------------------------------------------------------//
//                                    End of Delete                                     //
//--------------------------------------------------------------------------------------//

{
  /* ====================================
=               editable content                =
==================================== */
}
import { siteContent } from "@/db/schema";

export async function getContent(key: string) {
  const result = await db
    .select()
    .from(siteContent)
    .where(eq(siteContent.key, key));

  return result[0]?.content ?? "";
}

export async function saveContent(key: string, content: string) {
  await requireAdmin();
  const existing = await db
    .select()
    .from(siteContent)
    .where(eq(siteContent.key, key));

  if (existing.length > 0) {
    await db
      .update(siteContent)
      .set({ content })
      .where(eq(siteContent.key, key));
  } else {
    await db.insert(siteContent).values({ key, content });
  }
}

{
  /* ======== End of editable content ======== */
}
