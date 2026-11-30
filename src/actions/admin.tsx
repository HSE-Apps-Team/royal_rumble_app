"use server";

import { requireAdmin } from "@/lib/authz";
import { db } from "@/db";
import { adminData } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { toTitleCase } from "@/lib/toTitleCase";

// Read
export const getAdmins = async () => {
  await requireAdmin();
  const admins = await db.select().from(adminData);
  return admins;
};

export const getAdminById = async (adminId: number) => {
  await requireAdmin();
  const admin = await db
    .select()
    .from(adminData)
    .where(eq(adminData.adminId, adminId));
  return admin[0];
};

// Add
export const addAdmin = async (data: {
  f_name: string;
  l_name: string;
  email: string;
  admin_id: number;
}) => {
  await requireAdmin();
  const email = data.email.trim().toLowerCase();
  const fName = toTitleCase(data.f_name);
  const lName = toTitleCase(data.l_name);
  await db.insert(adminData).values({
    fName,
    lName,
    email,
    adminId: data.admin_id,
  });
  // return to display confirmation
  return {
    success: true,
    f_name: fName,
    l_name: lName,
    email,
  };
};

// Update
export const updateAdminByID = async (
  adminId: number,
  data: {
    f_name?: string;
    l_name?: string;
    email?: string;
  }
) => {
  await requireAdmin();
  const email = data.email ? data.email.trim().toLowerCase() : data.email;
  await db
    .update(adminData)
    .set({
      fName: toTitleCase(data.f_name),
      lName: toTitleCase(data.l_name),
      email,
      // A new email means this row may now belong to a different person, so
      // drop the bound Entra account; it re-binds on the next sign-in.
      ...(email
        ? { entraOid: sql`case when lower(coalesce(${adminData.email}, '')) = ${email} then ${adminData.entraOid} else null end` }
        : {}),
    })
    .where(eq(adminData.adminId, adminId));
};
// Delete
export const deleteAdminById = async (adminId: number) => {
  await requireAdmin();
  await db.delete(adminData).where(eq(adminData.adminId, adminId));
  return { success: true, id: adminId };
};
