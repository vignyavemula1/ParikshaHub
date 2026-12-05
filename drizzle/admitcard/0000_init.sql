CREATE TABLE "admit_cards" (
	"candidate_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"priority" integer NOT NULL,
	"token" uuid NOT NULL,
	"object_key" text,
	"snapshot" jsonb NOT NULL,
	"reason" text NOT NULL,
	"seq" bigserial NOT NULL,
	"queued_at" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "admit_cards_candidate_id_version_pk" PRIMARY KEY("candidate_id","version"),
	CONSTRAINT "admit_cards_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "candidate_proj" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"roll_number" text NOT NULL,
	"full_name" text NOT NULL,
	"dob" text NOT NULL,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL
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
CREATE TABLE "seat_proj" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"centre_code" text NOT NULL,
	"centre_name" text NOT NULL,
	"district" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe" boolean NOT NULL,
	"exam_at" text NOT NULL,
	"alloc_version" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_one_live" ON "admit_cards" USING btree ("candidate_id") WHERE status in ('pending','generated');--> statement-breakpoint
CREATE INDEX "admit_cards_status_idx" ON "admit_cards" USING btree ("status");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;