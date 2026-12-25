import { COLOR_FEATURE_NAMES } from '../capabilities/catalogue/index.js';

export const colorModes = ['VIBE', 'PROPORTIONS'] as const;
export const colorQualities = ['RELAXED', 'FAVORITE', 'STRICT'] as const;
export const colorTargetNames = COLOR_FEATURE_NAMES.map(
  // biome-ignore lint/plugin/noTypeAssertion: String.prototype.toUpperCase() returns string rather than preserving the Uppercase<S> literal type
  (name) => name.toUpperCase() as Uppercase<typeof name>
);

export const schema = `#graphql
	"""
	A wallpaper image or video
	"""
	type Wallpaper {
		"""
		Unique identifier for the wallpaper
		"""
		wallpaperId: ID!

		"""
		Immutable public Profile ID of the contributor
		"""
		profileId: ID!

		"""
		Deprecated contributor identifier retained during the Profile ID migration
		"""
		userId: String! @deprecated(reason: "Use profileId")

		"""
		Public contributor Profile when its projection is available
		"""
		profile: Profile

		"""
		The Asset that delivers this Wallpaper. Null when it has variants instead.
		"""
		asset: WallpaperAsset

		"""
		Available variants (pre-generated sizes/formats)
		"""
		variants: [Variant!]!

		"""
		When the wallpaper was originally uploaded
		"""
		uploadedAt: String!

		"""
		When the wallpaper metadata was last updated
		"""
		updatedAt: String!
	}

	type WallpaperAsset {
		id: ID!

		"""
		The exact original. Select a Rendition by adding the Asset API's query parameters.
		The URL stays the same when the Asset's Sources change.
		"""
		url: String!

		"""
		Every output the Asset can deliver, at least one
		"""
		capabilities: [AssetCapability!]!
	}

	"""
	One output that has all of these characteristics together. Null means unknown.
	"""
	type AssetCapability {
		kind: AssetCapabilityKind!
		format: AssetFormat!
		motion: AssetMotion
		range: AssetRange
		gamut: AssetGamut
		depth: AssetDepth
		alpha: AssetAlpha

		"""
		The native Source sizes this output can be made from
		"""
		coverage: [AssetCoverage!]!
	}

	type AssetCoverage {
		width: Int!
		height: Int!

		"""
		Limits of a transformed output. Null for an unchanged original.
		"""
		limits: AssetLimits
	}

	type AssetLimits {
		maxWidth: Int!
		maxHeight: Int!
		maxPixels: Float!
		maxAnimationFrames: Int!
		maxAnimationPixels: Float!
		maxOutputBytes: Float!
		fits: [AssetFit!]!
	}

	"""
	Bits per channel. SINGLE has bits. GAIN_MAP has baseBits and mapBits.
	"""
	type AssetDepth {
		kind: AssetDepthKind!
		bits: Int
		baseBits: Int
		mapBits: Int
	}

	enum AssetCapabilityKind {
		"""
		The Asset can transform to this output
		"""
		QUALIFIED
		"""
		Only the unchanged original has these characteristics
		"""
		ORIGINAL_ONLY
	}

	enum AssetFormat {
		JPG
		PNG
		WEBP
		AVIF
		GIF
	}

	enum AssetMotion {
		STATIC
		ANIMATED
	}

	enum AssetRange {
		SDR
		HDR
	}

	enum AssetGamut {
		SRGB
		P3
		REC2020
	}

	enum AssetDepthKind {
		SINGLE
		GAIN_MAP
	}

	enum AssetAlpha {
		OPAQUE
		BINARY
		FRACTIONAL
	}

	enum AssetFit {
		INSIDE
		CONTAIN
		COVER
		FILL
	}

	"""
	A specific size/format variant of a wallpaper
	"""
	type Variant {
		"""
		Width in pixels
		"""
		width: Int!

		"""
		Height in pixels
		"""
		height: Int!

		"""
		Aspect ratio (width / height)
		"""
		aspectRatio: Float!

		"""
		Image format (jpeg, png, webp)
		"""
		format: String!

		"""
		File size in bytes
		"""
		fileSizeBytes: Int!

		"""
		When this variant was created
		"""
		createdAt: String!

		"""
		URL to access this variant (computed field)
		"""
		url: String!
	}

	"""
	Filter options for searching wallpapers
	"""
	input WallpaperFilter {
		"""
		Filter by public Profile ID
		"""
		profileId: ID

		"""
		Deprecated contributor filter retained during the Profile ID migration
		"""
		userId: String @deprecated(reason: "Use profileId")

		"""
		Filter by what the Asset can deliver
		"""
		rendition: RenditionFilter

		"""
		Filter by variant properties
		"""
		variants: VariantFilter
	}

	"""
	Characteristics that the Asset must be able to deliver together in one output.
	Unknown characteristics never match. Whether the output is stored doesn't matter.
	"""
	input RenditionFilter {
		format: AssetFormat
		motion: AssetMotion
		range: AssetRange
		transparency: AssetTransparency
		coverage: CoverageFilter
	}

	"""
	What one native Source size of that same output must satisfy
	"""
	input CoverageFilter {
		minWidth: Int
		minHeight: Int

		"""
		The shape, up to and including 5% wider or narrower
		"""
		aspectRatio: AspectRatio
	}

	input AspectRatio {
		width: Int!
		height: Int!
	}

	enum AssetTransparency {
		OPAQUE
		"""
		Binary or fractional alpha
		"""
		TRANSPARENT
	}

	"""
	Filter options for variant properties
	"""
	input VariantFilter {
		"""
		Filter by exact width
		"""
		width: Int

		"""
		Filter by exact height
		"""
		height: Int
	}

	"""
	Sort options for wallpaper search
	"""
	input WallpaperSort {
		"""
		Rank results by color similarity
		"""
		color: ColorSort
	}

	"""
	Color sort input
	"""
	input ColorSort {
		"""
		Ranking mode. Defaults to VIBE.
		"""
		mode: ColorMode

		"""
		Color quality preset. Defaults to FAVORITE.
		"""
		quality: ColorQuality

		"""
		One through ten independently scored color targets
		"""
		targets: [ColorTarget!]!
	}

	enum ColorMode {
		${colorModes.join('\n\t\t')}
	}

	enum ColorQuality {
		${colorQualities.join('\n\t\t')}
	}

	enum ColorTargetName {
		${colorTargetNames.join('\n\t\t')}
	}

	"""
	A concrete or named color target. Supply exactly one of color and name.
	"""
	input ColorTarget {
		"""Override the query mode for this target."""
		mode: ColorMode
		"""Override the query quality preference for this target."""
		quality: ColorQuality

		"""
		Hex color in #RRGGBB format
		"""
		color: String

		"""
		Named color or color-distribution target
		"""
		name: ColorTargetName

		"""
		Independent target proportion from 0 through 100 in steps of 10.
		Required in PROPORTIONS mode. Omit in VIBE mode.
		"""
		percent: Int
	}

	"""
	An edge in a connection
	"""
	type WallpaperEdge {
		"""
		The wallpaper node
		"""
		node: Wallpaper!
	}

	"""
	Information about pagination in a connection
	"""
	type PageInfo {
		"""
		Whether there are more pages after this one
		"""
		hasNextPage: Boolean!

		"""
		Whether there are pages before this one
		"""
		hasPreviousPage: Boolean!

		"""
		Cursor to the first item in this page
		"""
		startCursor: String

		"""
		Cursor to the last item in this page
		"""
		endCursor: String
	}

	"""
	A connection to a list of wallpapers
	"""
	type WallpaperConnection {
		"""
		List of wallpaper edges
		"""
		edges: [WallpaperEdge!]!

		"""
		Pagination information
		"""
		pageInfo: PageInfo!
	}

	"""
	A public Profile snapshot
	"""
	type Profile {
		id: ID!
		handle: String!
		displayName: String!
		biographyMarkdown: String!
		picture: ProfilePicture
		canonicalPath: String!
		version: Int!
		createdAt: String!
		updatedAt: String!
		wallpapers(first: Int, after: String, last: Int, before: String): WallpaperConnection!
	}

	"""
	Compact qualified HDR delivery facts for a Profile picture
	"""
	type ProfilePictureHdr {
		format: AssetFormat!
		motion: AssetMotion!
		gamut: AssetGamut!
	}

	type ProfilePicture {
		id: ID!
		url: String!
		"""
		Qualified HDR delivery facts when Asset can serve this picture in HDR. Null for SDR, old storage, or uninspected pictures.
		"""
		hdr: ProfilePictureHdr
	}

	type HandleResolution {
		profile: Profile!
		requestedHandle: String!
		isAlias: Boolean!
		canonicalHandle: String!
	}

	type ProfileEdge {
		node: Profile!
	}

	type ProfileConnection {
		edges: [ProfileEdge!]!
		pageInfo: PageInfo!
	}

	type Query {
		"""
		Get a Profile by its immutable Profile ID
		"""
		profile(id: ID!): Profile

		"""
		Resolve an exact Handle to its canonical Profile
		"""
		profileByHandle(handle: String!): HandleResolution

		"""
		Discover Profiles by Handle, active alias, or Display name
		Query accepts 1–100 characters after trimming. First defaults to 10, with a maximum of 50.
		A leading @ is optional. Cursors remain bound to the normalized query.
		"""
		searchProfiles(query: String!, first: Int, after: String): ProfileConnection!

		"""
		Search for wallpapers with optional filters and pagination
		"""
		searchWallpapers(
			"""
			Filter criteria
			"""
			filter: WallpaperFilter

			"""
			Sort criteria
			"""
			sort: WallpaperSort

			"""
			Number of items to return (forward pagination)
			"""
			first: Int

			"""
			Cursor to start after (forward pagination)
			"""
			after: String

			"""
			Number of items to return (backward pagination)
			"""
			last: Int

			"""
			Cursor to start before (backward pagination)
			"""
			before: String
		): WallpaperConnection!

		"""
		Get a specific wallpaper by ID
		"""
		getWallpaper(
			"""
			The unique wallpaper ID
			"""
			wallpaperId: ID!
		): Wallpaper
	}
`;
