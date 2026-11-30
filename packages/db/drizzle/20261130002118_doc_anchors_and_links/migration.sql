CREATE TABLE "doc_anchors" (
	"doc_id" uuid,
	"anchor_id" text,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "doc_anchors_pkey" PRIMARY KEY("doc_id","anchor_id"),
	CONSTRAINT "doc_anchors_kind_check" CHECK ("kind" in ('heading', 'block'))
);
--> statement-breakpoint
ALTER TABLE "references" ADD COLUMN "target_anchor" text;--> statement-breakpoint
ALTER TABLE "references" ADD COLUMN "target_title" text;--> statement-breakpoint
ALTER TABLE "references" ALTER COLUMN "target_id" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "references_source_target_kind_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "references_source_target_kind_uq" ON "references" ("source_id",coalesce("target_id"::text, "target_title"),"kind",coalesce("target_anchor", ''));--> statement-breakpoint
CREATE INDEX "references_unresolved_title_idx" ON "references" (lower("target_title")) WHERE "target_id" is null;--> statement-breakpoint
ALTER TABLE "doc_anchors" ADD CONSTRAINT "doc_anchors_doc_id_docs_id_fkey" FOREIGN KEY ("doc_id") REFERENCES "docs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "references" ADD CONSTRAINT "references_target_check" CHECK ("target_id" is not null or "target_title" is not null);--> statement-breakpoint
ALTER TABLE "references" DROP CONSTRAINT "references_kind_check", ADD CONSTRAINT "references_kind_check" CHECK ("kind" in ('mention', 'link', 'embed', 'blocks', 'relates', 'duplicates', 'scheduled_for', 'wikilink', 'tag'));