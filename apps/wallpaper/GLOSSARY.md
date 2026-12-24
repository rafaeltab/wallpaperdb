# Wallpaper

**Wallpaper**:
A contribution with its own identity, contributor and publication facts. Its associated Asset has a distinct identity and owns its immutable Sources.

**Wallpaper Asset reference**:
The confirmed Asset identity associated with a Wallpaper. It contains no storage coordinates.

**Creation intent**:
A creator's durable request to create one Wallpaper and obtain its Asset. Repeating that request preserves the Wallpaper and its intended Asset creation.

**First Source intent**:
A registered candidate and intent pair for a Wallpaper's initial content contribution. Registrations remain durable while initial candidates compete. The Asset's confirmed first Default Source may complete its matching registered intent even when another client registered later. An unregistered or non-first Source cannot publish the Wallpaper; publication commits once.

**Wallpaper publication**:
The committed fact that the Wallpaper has its confirmed Asset and first accepted Source. Public discovery independently joins this fact with Asset delivery availability.

**Contributor**:
The authenticated creator recorded by Wallpaper, distinct from Asset's configured Owner authority.

**Wallpaper deletion**:
The permanent end of one Wallpaper, for a takedown or a Contributor erasure. It asks Asset to delete the Asset and keeps a small record without the contributor, so that late events cannot bring the Wallpaper back.
_Avoid_: Unpublish, hide

**Contributor erasure**:
The deletion of every Wallpaper of one contributor, requested by User. Creation by that contributor stays refused until late requests can no longer arrive.
_Avoid_: User erasure, account deletion
