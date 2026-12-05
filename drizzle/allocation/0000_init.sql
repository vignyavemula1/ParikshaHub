CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"params" jsonb,
	"input_hash" text,
	"output_hash" text,
	"applicants" integer,
	"allocated" integer,
	"unallocated" integer,
	"changed" integer,
	"unallocated_sample" jsonb,
	"error" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "allocations" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"centre_shift_id" text NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe" boolean DEFAULT false NOT NULL,
	"outside_preference" boolean DEFAULT false NOT NULL,
	"version" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allocations_seat_unique" UNIQUE("centre_shift_id","seat_no")
);
--> statement-breakpoint
CREATE TABLE "applicants" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"roll_number" text,
	"applied_at" timestamp with time zone,
	"prefs" text[],
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"registered" boolean DEFAULT false NOT NULL,
	"fee_settled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centre_shifts" (
	"id" text PRIMARY KEY NOT NULL,
	"centre_code" text NOT NULL,
	"district" text NOT NULL,
	"shift" integer NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor" integer NOT NULL,
	"scribe_slots" integer NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"code" text PRIMARY KEY NOT NULL,
	"district" text NOT NULL,
	"name" text NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text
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
CREATE INDEX "allocations_slot_idx" ON "allocations" USING btree ("centre_shift_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;