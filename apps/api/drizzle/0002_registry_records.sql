CREATE TABLE "registry_records" (
	"chain_id" integer NOT NULL,
	"registry" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"tx_hash" text,
	"error" text,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "registry_records_chain_id_registry_kind_key_pk" PRIMARY KEY("chain_id","registry","kind","key")
);
