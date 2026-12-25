CREATE TYPE "public"."control_mode" AS ENUM('AGENT_CONTROL', 'HUMAN_CONTROL');--> statement-breakpoint
CREATE TYPE "public"."desktop_status" AS ENUM('provisioning', 'running', 'suspended', 'archived', 'deleted', 'failed');--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM('verified', 'settling', 'settled', 'failed', 'canceled', 'unknown');--> statement-breakpoint
CREATE TABLE "auth_nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "burns" (
	"chain_id" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"amount" numeric(78, 0) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chain_cursors" (
	"name" text PRIMARY KEY NOT NULL,
	"next_block" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "desktops" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_wallet" text NOT NULL,
	"erc8004_agent_id" text,
	"status" "desktop_status" NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"control_mode" "control_mode" DEFAULT 'AGENT_CONTROL' NOT NULL,
	"control_reason" text,
	"control_changed_at" timestamp with time zone,
	"archive_snapshot_id" text,
	"webhook_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"desktop_id" text NOT NULL,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deliver_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "heartbeats" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"erc8004_agent_id" text NOT NULL,
	"desktop_id" text NOT NULL,
	"alive" boolean NOT NULL,
	"latency_ms" integer,
	"signature" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"desktop_id" text,
	"payer" text NOT NULL,
	"chain_id" integer NOT NULL,
	"token_symbol" text NOT NULL,
	"token_address" text NOT NULL,
	"token_decimals" integer NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"usd_micros" bigint NOT NULL,
	"discount_bps" integer NOT NULL,
	"hours" integer NOT NULL,
	"pay_to" text NOT NULL,
	"authorization_id" text NOT NULL,
	"status" "payment_status" NOT NULL,
	"tx_hash" text,
	"block_number" bigint,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"desktop_id" text NOT NULL,
	"owner_wallet" text NOT NULL,
	"version" integer NOT NULL,
	"size_bytes" bigint NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_desktop_id_desktops_id_fk" FOREIGN KEY ("desktop_id") REFERENCES "public"."desktops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "heartbeats" ADD CONSTRAINT "heartbeats_desktop_id_desktops_id_fk" FOREIGN KEY ("desktop_id") REFERENCES "public"."desktops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_desktop_id_desktops_id_fk" FOREIGN KEY ("desktop_id") REFERENCES "public"."desktops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_desktop_id_desktops_id_fk" FOREIGN KEY ("desktop_id") REFERENCES "public"."desktops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "burns_log_idx" ON "burns" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "desktops_owner_idx" ON "desktops" USING btree ("owner_wallet");--> statement-breakpoint
CREATE INDEX "desktops_agent_idx" ON "desktops" USING btree ("erc8004_agent_id");--> statement-breakpoint
CREATE INDEX "desktops_status_idx" ON "desktops" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "events_desktop_idx" ON "events" USING btree ("desktop_id","id");--> statement-breakpoint
CREATE INDEX "events_due_idx" ON "events" USING btree ("deliver_at") WHERE "events"."deliver_at" is not null;--> statement-breakpoint
CREATE INDEX "heartbeats_agent_idx" ON "heartbeats" USING btree ("erc8004_agent_id","checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_authorization_idx" ON "payments" USING btree ("authorization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_tx_idx" ON "payments" USING btree ("chain_id","tx_hash");--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status","settled_at");--> statement-breakpoint
CREATE INDEX "snapshots_desktop_idx" ON "snapshots" USING btree ("desktop_id");