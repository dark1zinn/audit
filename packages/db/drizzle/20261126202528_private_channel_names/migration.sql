DROP INDEX "channels_name_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "channels_name_uq" ON "channels" ("name") WHERE "kind" = 'public';