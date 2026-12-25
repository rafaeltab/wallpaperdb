WITH retired AS (
	SELECT
		p."id",
		p."picture_asset_id" AS former_picture_asset_id,
		'evt_retire_' || replace(gen_random_uuid()::text, '-', '') AS event_id
	FROM "profiles" p
	WHERE p."picture_asset_id" IS NOT NULL
		AND p."picture_asset_id" NOT LIKE 'asset\_%' ESCAPE '\'
),
updated AS (
	UPDATE "profiles" p
	SET
		"picture_asset_id" = NULL,
		"version" = p."version" + 1,
		"updated_at" = GREATEST(p."updated_at", now())
	FROM retired r
	WHERE p."id" = r."id"
	RETURNING
		p."id",
		p."display_name",
		p."handle",
		p."biography_markdown",
		p."version",
		p."created_at",
		p."updated_at",
		r."former_picture_asset_id",
		r."event_id"
)
INSERT INTO "outbox_events" ("id", "subject", "aggregate_id", "payload", "created_at")
SELECT
	u."event_id",
	'profile.updated',
	u."id",
	jsonb_build_object(
		'eventId', u."event_id",
		'eventType', 'profile.updated',
		'timestamp', to_char(u."updated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
		'change', jsonb_build_object(
			'type', 'picture-changed',
			'before', u."former_picture_asset_id",
			'after', NULL,
			'source', 'remove',
			'asset', NULL
		),
		'profile', jsonb_build_object(
			'id', u."id",
			'displayName', u."display_name",
			'handle', u."handle",
			'claimGeneration', hc."claim_generation",
			'aliases', COALESCE(
				(
					SELECT jsonb_agg(
						jsonb_build_object(
							'handle', a."handle",
							'claimGeneration', a."claim_generation",
							'createdAt', to_char(a."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
							'expiresAt', CASE
								WHEN a."expires_at" IS NULL THEN NULL
								ELSE to_char(a."expires_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
							END
						)
						ORDER BY a."created_at", a."handle"
					)
					FROM "handle_claims" a
					WHERE a."profile_id" = u."id" AND a."kind" = 'alias'
				),
				'[]'::jsonb
			),
			'biographyMarkdown', u."biography_markdown",
			'pictureAssetId', NULL,
			'version', u."version",
			'createdAt', to_char(u."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
			'updatedAt', to_char(u."updated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
		)
	),
	u."updated_at"
FROM updated u
INNER JOIN "handle_claims" hc
	ON hc."handle" = u."handle" AND hc."profile_id" = u."id" AND hc."kind" = 'profile';--> statement-breakpoint
DROP TABLE "profile_picture_assets" CASCADE;--> statement-breakpoint
DROP TYPE "public"."picture_asset_state";
