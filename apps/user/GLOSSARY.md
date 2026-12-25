# WallpaperDB

WallpaperDB is a community catalog of wallpapers and the people who contribute them.

## Language

**User**:
The authenticated principal whose identity is managed by Clerk.
_Avoid_: Profile, contributor

**Profile**:
The public WallpaperDB representation of a User, containing their community-facing identity and presentation.
_Avoid_: User, account

**Profile ID**:
The immutable Clerk user ID that identifies a Profile and matches the `userId` recorded on its wallpapers.
_Avoid_: Internal user ID, Clerk ID mapping

**Profile picture**:
The custom image accepted for a Profile, represented by a Asset whose identity remains stable across complete Source-set replacement. A generated avatar represents the absence of a custom picture and needs no Asset.

**Profile picture removal**:
The Profile's transition to having no custom picture, accompanied by a durable request to delete its former Asset. It completes independently of the Asset service's deletion; a later custom picture has a new Asset identity.

**Handle**:
A unique, changeable identifier for a Profile that provides its human-readable URL slug.
_Avoid_: Username, display name

**Handle alias**:
An active routing claim that redirects an earlier Handle to a Profile's current Handle. It may be removed or administratively transferred independently of the Profile's history.
_Avoid_: Previous handle, handle history

**Display name**:
A Profile's non-unique, free-form public name.
_Avoid_: Handle, username

**Biography**:
A Profile's self-authored, freely editable Markdown description.
_Avoid_: Description, bio

**Access export**:
A User's own copy of the personal data WallpaperDB currently holds: their Profile, active Handle aliases, Profile picture reference, contributed Wallpapers, recorded Wallpaper ownership, owned Assets and Profile events inside the evidence retention window. It is complete or it is not produced.
_Avoid_: Backup, data dump

**Profile event**:
An append-only record of an accepted change to a Profile or its Handle aliases. Profile events explain recent state changes but are not the source of current Profile state.
Published event details expire after the configured rolling retention window (30 days by default). Unpublished events remain available for delivery; their age still limits Handle reactivation. Current state and active routing claims survive evidence cleanup. User erasure removes them all at once.
_Avoid_: Event-sourced Profile, permanent history

**User erasure**:
The permanent removal of a User's Profile, Handle aliases, Profile events, pictures, Wallpapers, Assets and Clerk identity. It is complete once Wallpaper, Asset and Clerk have confirmed their part and the Erasure ledger has its closing entry. The User can request it here or delete their account in Clerk.
_Avoid_: Account deletion, deactivation

**Erasure fence**:
The Profile ID kept after a User erasure so that late requests and events cannot bring the Profile back.
_Avoid_: Tombstone, erased Profile

**Erasure ledger**:
The Profile IDs of recent User erasures, kept outside every database backup so that a restore can erase them again.
_Avoid_: Suppression list, erasure log

**Erasure receipt**:
The progress of one User erasure, which names nobody.
_Avoid_: Erasure certificate, proof of deletion
