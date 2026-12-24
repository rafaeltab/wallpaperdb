CREATE TABLE "color_measurements" (
	"asset_id" text NOT NULL,
	"source_id" text NOT NULL,
	"algorithm_revision" text NOT NULL,
	"original_sha256" text NOT NULL,
	"measurements" jsonb NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "color_measurements_asset_id_source_id_algorithm_revision_pk" PRIMARY KEY("asset_id","source_id","algorithm_revision")
);
