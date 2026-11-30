CREATE TABLE "vault_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_by" uuid NOT NULL,
	"parent_id" uuid NOT NULL,
	"name" text NOT NULL,
	"zip_key" text,
	"status" text NOT NULL,
	"phase" text NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"root_doc_id" uuid,
	"report" jsonb,
	"failure" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "vault_imports_status_check" CHECK ("status" in ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "vault_imports_phase_check" CHECK ("phase" in ('queued', 'reading', 'attachments', 'notes', 'done'))
);
--> statement-breakpoint
CREATE INDEX "vault_imports_created_by_idx" ON "vault_imports" ("created_by","created_at");--> statement-breakpoint
ALTER TABLE "vault_imports" ADD CONSTRAINT "vault_imports_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "vault_imports" ADD CONSTRAINT "vault_imports_parent_id_entities_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "entities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "vault_imports" ADD CONSTRAINT "vault_imports_root_doc_id_docs_id_fkey" FOREIGN KEY ("root_doc_id") REFERENCES "docs"("id") ON DELETE SET NULL;