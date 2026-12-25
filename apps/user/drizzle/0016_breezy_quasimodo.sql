CREATE TABLE "picture_asset_capabilities" (
	"asset_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"terminal" boolean DEFAULT false NOT NULL,
	"hdr_format" text,
	"hdr_motion" text,
	"hdr_gamut" text
);
