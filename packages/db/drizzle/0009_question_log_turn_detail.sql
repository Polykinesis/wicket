ALTER TABLE "question_log" ADD COLUMN "chunk_ids" text[];--> statement-breakpoint
ALTER TABLE "question_log" ADD COLUMN "input_tokens" integer;--> statement-breakpoint
ALTER TABLE "question_log" ADD COLUMN "output_tokens" integer;--> statement-breakpoint
ALTER TABLE "question_log" ADD COLUMN "first_text_ms" integer;--> statement-breakpoint
ALTER TABLE "question_log" ADD COLUMN "latency_ms" integer;--> statement-breakpoint
ALTER TABLE "question_log" ADD COLUMN "is_preview" boolean DEFAULT false NOT NULL;