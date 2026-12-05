CREATE TABLE "candidates" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"roll_number" text NOT NULL,
	"full_name" text NOT NULL,
	"dob" text NOT NULL,
	"dept_code" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "department_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"dept_code" text NOT NULL,
	"revision" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"ack" text,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dept_delivery_once" UNIQUE("dept_code","revision")
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"vacancies" integer NOT NULL,
	"endpoint_url" text NOT NULL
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
CREATE TABLE "revision_entries" (
	"revision" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"rank" integer NOT NULL,
	"selected_dept" text,
	"entry" jsonb NOT NULL,
	CONSTRAINT "revision_entries_revision_candidate_id_pk" PRIMARY KEY("revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"number" serial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"total" integer NOT NULL,
	"checksum" text NOT NULL,
	"previous" integer,
	"publish_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revisions_run_id_unique" UNIQUE("run_id")
);
--> statement-breakpoint
CREATE TABLE "run_scores" (
	"run_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"entry" jsonb NOT NULL,
	CONSTRAINT "run_scores_run_id_candidate_id_pk" PRIMARY KEY("run_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "runs_seen" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"final" boolean,
	"total" integer,
	"batches" integer,
	"checksum" text,
	"reason" text,
	"completed" jsonb,
	"received_batches" integer[] DEFAULT '{}' NOT NULL,
	"revision" integer
);
--> statement-breakpoint
CREATE INDEX "dept_delivery_due" ON "department_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "revision_entries_rank" ON "revision_entries" USING btree ("revision","rank");