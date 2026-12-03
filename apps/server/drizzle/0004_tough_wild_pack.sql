ALTER TABLE "sensor_states" ADD COLUMN "ref_fingerprint" text;--> statement-breakpoint
ALTER TABLE "sensor_states" ADD COLUMN "ref_value" jsonb;--> statement-breakpoint
ALTER TABLE "sensor_states" ADD COLUMN "ref_analyzed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sensors" ADD COLUMN "change_detection" text DEFAULT 'normal' NOT NULL;