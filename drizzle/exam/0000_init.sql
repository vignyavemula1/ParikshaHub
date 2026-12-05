CREATE TABLE "attendance" (
	"roll_number" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"device_seq" integer NOT NULL,
	"centre_code" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attendance_log" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"roll_number" text NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"device_seq" integer NOT NULL,
	"centre_code" text NOT NULL,
	"applied" boolean NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"manifest_hash" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"status" text NOT NULL,
	"create_attempts" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "batches_hub_id_batch_id_pk" PRIMARY KEY("hub_id","batch_id")
);
--> statement-breakpoint
CREATE TABLE "expected" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"roll_number" text NOT NULL,
	"centre_code" text NOT NULL,
	"district" text NOT NULL,
	"shift" integer NOT NULL,
	"alloc_version" integer NOT NULL,
	CONSTRAINT "expected_roll_number_unique" UNIQUE("roll_number")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"exchange" text NOT NULL,
	"routing_key" text NOT NULL,
	"message" jsonb NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "processed_messages" (
	"consumer" text NOT NULL,
	"message_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"serial" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"serial" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	"status" text NOT NULL,
	"roll_number" text,
	"shift" integer,
	"responses" text[],
	"issues" text[],
	"flag_reason" text,
	"upload_count" integer DEFAULT 1 NOT NULL,
	"source" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"released_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shift_closures" (
	"shift" integer PRIMARY KEY NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"ready_count" integer NOT NULL,
	"checksum" text NOT NULL,
	"open" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "sheets_status_idx" ON "sheets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sheets_roll_idx" ON "sheets" USING btree ("roll_number");