CREATE TABLE "answer_keys" (
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"answers" jsonb NOT NULL,
	"note" text,
	"published_by" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_keys_shift_version_pk" PRIMARY KEY("shift","version")
);
--> statement-breakpoint
CREATE TABLE "eval_sheets" (
	"serial" text PRIMARY KEY NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"shift" integer NOT NULL,
	"responses" text[] NOT NULL,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"source" text,
	"status" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "marks" (
	"run_id" uuid NOT NULL,
	"serial" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"normalised" numeric(8, 2) NOT NULL,
	"explanation" jsonb,
	CONSTRAINT "marks_run_id_serial_pk" PRIMARY KEY("run_id","serial")
);
--> statement-breakpoint
CREATE TABLE "normalisation_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"method" text NOT NULL,
	"params" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "normalisation_versions_run_id_unique" UNIQUE("run_id")
);
--> statement-breakpoint
CREATE TABLE "objection_questions" (
	"objection_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	CONSTRAINT "objection_q_unique" UNIQUE("candidate_id","shift","question")
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"questions" integer[] NOT NULL,
	"comment" text,
	"status" text NOT NULL,
	"upheld" integer[],
	"refund_amount" integer,
	"filed_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"decided_at" timestamp with time zone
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
CREATE TABLE "question_decisions" (
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"base_version" integer NOT NULL,
	"decision" text NOT NULL,
	"new_correct" text[],
	"dropped" boolean DEFAULT false NOT NULL,
	"note" text,
	"decided_by" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "question_decisions_shift_question_base_version_pk" PRIMARY KEY("shift","question","base_version")
);
--> statement-breakpoint
CREATE TABLE "run_tasks" (
	"run_id" uuid NOT NULL,
	"chunk" integer NOT NULL,
	"serials" text[] NOT NULL,
	"status" text NOT NULL,
	"done_by" text,
	"done_at" timestamp with time zone,
	CONSTRAINT "run_tasks_run_id_chunk_pk" PRIMARY KEY("run_id","chunk")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" serial NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"final" boolean NOT NULL,
	"key_versions" jsonb NOT NULL,
	"generations" jsonb NOT NULL,
	"base_run_id" uuid,
	"reason" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"total_tasks" integer NOT NULL,
	"done_tasks" integer DEFAULT 0 NOT NULL,
	"norm_version_id" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "runs_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"run_id" uuid NOT NULL,
	"serial" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw" numeric(7, 2) NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"multi" integer NOT NULL,
	"dropped_awarded" integer NOT NULL,
	"outcomes" text NOT NULL,
	"scored_by" text,
	CONSTRAINT "scores_run_id_serial_pk" PRIMARY KEY("run_id","serial")
);
--> statement-breakpoint
CREATE TABLE "shift_status" (
	"shift" integer PRIMARY KEY NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	"ready_count" integer,
	"checksum" text,
	"generation" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "eval_sheets_shift_idx" ON "eval_sheets" USING btree ("shift","status");--> statement-breakpoint
CREATE INDEX "objections_shift_idx" ON "objections" USING btree ("shift","status");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at is null;