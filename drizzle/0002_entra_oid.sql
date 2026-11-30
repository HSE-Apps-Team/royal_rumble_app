ALTER TABLE "admin_data" ADD COLUMN "entra_oid" text;--> statement-breakpoint
ALTER TABLE "mentor_data" ADD COLUMN "entra_oid" text;--> statement-breakpoint
ALTER TABLE "admin_data" ADD CONSTRAINT "admin_data_entra_oid_unique" UNIQUE("entra_oid");--> statement-breakpoint
ALTER TABLE "mentor_data" ADD CONSTRAINT "mentor_data_entra_oid_unique" UNIQUE("entra_oid");