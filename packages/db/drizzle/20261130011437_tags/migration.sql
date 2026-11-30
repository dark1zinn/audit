CREATE TABLE "entity_tags" (
	"entity_id" uuid,
	"tag_id" uuid,
	CONSTRAINT "entity_tags_pkey" PRIMARY KEY("entity_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "tags" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"path" text NOT NULL,
	CONSTRAINT "tags_path_check" CHECK ("path" = lower("path") and length("path") <= 200)
);
--> statement-breakpoint
CREATE INDEX "entity_tags_tag_idx" ON "entity_tags" ("tag_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tags_path_uq" ON "tags" ("path");--> statement-breakpoint
CREATE INDEX "tags_path_trgm" ON "tags" USING gin ("path" gin_trgm_ops);--> statement-breakpoint
ALTER TABLE "entity_tags" ADD CONSTRAINT "entity_tags_entity_id_entities_id_fkey" FOREIGN KEY ("entity_id") REFERENCES "entities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "entity_tags" ADD CONSTRAINT "entity_tags_tag_id_tags_id_fkey" FOREIGN KEY ("tag_id") REFERENCES "tags"("id") ON DELETE CASCADE;