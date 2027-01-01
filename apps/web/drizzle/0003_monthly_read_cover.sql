CREATE TABLE "monthly_read_cover" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period" date NOT NULL,
	"admin_id" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_length" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "monthly_read_cover_period_id_unique" UNIQUE("period","id"),
	CONSTRAINT "monthly_read_cover_period_first_day" CHECK (extract(day from "monthly_read_cover"."period") = 1),
	CONSTRAINT "monthly_read_cover_content_type" CHECK ("monthly_read_cover"."content_type" IN ('image/jpeg', 'image/png', 'image/webp')),
	CONSTRAINT "monthly_read_cover_byte_length" CHECK ("monthly_read_cover"."byte_length" BETWEEN 1 AND 10000000),
	CONSTRAINT "monthly_read_cover_status" CHECK ("monthly_read_cover"."status" IN ('pending', 'ready', 'rejected', 'deleting', 'deleted')),
	CONSTRAINT "monthly_read_cover_attempts" CHECK ("monthly_read_cover"."attempts" BETWEEN 0 AND 3)
);
--> statement-breakpoint
ALTER TABLE "monthly_read_draft" ADD COLUMN "cover_id" uuid;--> statement-breakpoint
ALTER TABLE "monthly_read_revision" ADD COLUMN "cover_id" uuid;--> statement-breakpoint
ALTER TABLE "monthly_read_cover" ADD CONSTRAINT "monthly_read_cover_admin_id_auth_user_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monthly_read_cover_status_created_idx" ON "monthly_read_cover" USING btree ("status","created_at","id");--> statement-breakpoint
CREATE INDEX "monthly_read_cover_admin_created_idx" ON "monthly_read_cover" USING btree ("admin_id","created_at");--> statement-breakpoint
ALTER TABLE "monthly_read_draft" ADD CONSTRAINT "monthly_read_draft_cover_period_fk" FOREIGN KEY ("period","cover_id") REFERENCES "public"."monthly_read_cover"("period","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monthly_read_revision" ADD CONSTRAINT "monthly_read_revision_cover_period_fk" FOREIGN KEY ("period","cover_id") REFERENCES "public"."monthly_read_cover"("period","id") ON DELETE no action ON UPDATE no action;