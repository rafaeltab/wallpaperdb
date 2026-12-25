CREATE TABLE "picture_asset_capabilities" (
	"asset_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"terminal" boolean DEFAULT false NOT NULL,
	"hdr_format" text,
	"hdr_motion" text,
	"hdr_gamut" text,
	CONSTRAINT "picture_asset_capabilities_revision_positive" CHECK ("picture_asset_capabilities"."revision" > 0),
	CONSTRAINT "picture_asset_capabilities_hdr_format_valid" CHECK ("picture_asset_capabilities"."hdr_format" IS NULL OR "picture_asset_capabilities"."hdr_format" IN ('avif', 'jpg', 'png', 'webp')),
	CONSTRAINT "picture_asset_capabilities_hdr_motion_valid" CHECK ("picture_asset_capabilities"."hdr_motion" IS NULL OR "picture_asset_capabilities"."hdr_motion" IN ('static', 'animated')),
	CONSTRAINT "picture_asset_capabilities_hdr_gamut_valid" CHECK ("picture_asset_capabilities"."hdr_gamut" IS NULL OR "picture_asset_capabilities"."hdr_gamut" IN ('srgb', 'p3', 'rec2020')),
	CONSTRAINT "picture_asset_capabilities_hdr_tuple_complete" CHECK (("picture_asset_capabilities"."hdr_format" IS NULL AND "picture_asset_capabilities"."hdr_motion" IS NULL AND "picture_asset_capabilities"."hdr_gamut" IS NULL) OR ("picture_asset_capabilities"."hdr_format" IS NOT NULL AND "picture_asset_capabilities"."hdr_motion" IS NOT NULL AND "picture_asset_capabilities"."hdr_gamut" IS NOT NULL)),
	CONSTRAINT "picture_asset_capabilities_terminal_clears_hdr" CHECK (NOT "picture_asset_capabilities"."terminal" OR ("picture_asset_capabilities"."hdr_format" IS NULL AND "picture_asset_capabilities"."hdr_motion" IS NULL AND "picture_asset_capabilities"."hdr_gamut" IS NULL))
);
