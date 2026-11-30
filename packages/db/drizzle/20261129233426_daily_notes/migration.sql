ALTER TABLE "docs" ADD COLUMN "personal_owner_id" uuid;--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "daily_date" date;--> statement-breakpoint
ALTER TABLE "docs" ADD COLUMN "daily_folder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "daily_notes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "docs_personal_daily_idx" ON "docs" ("personal_owner_id","daily_date") WHERE "personal_owner_id" is not null;--> statement-breakpoint
CREATE INDEX "docs_project_daily_idx" ON "docs" ("project_id","daily_date") WHERE "daily_date" is not null or "daily_folder";--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_personal_owner_id_user_id_fkey" FOREIGN KEY ("personal_owner_id") REFERENCES "user"("id");