# CHANGELOG

## Table of Contents

- [Version 1.5.1](#version-151---2026-12-29)
- [Version 1.5.0](#version-150---2026-09-07)
- [Version 1.4.0](#version-140---2026-08-26)
- [Version 1.3.0](#version-130---2026-08-26)
- [Version 1.2.2](#version-122---2026-08-25)
- [Version 1.2.1](#version-121---2026-08-25)
- [Version 1.2.0](#version-120---2026-08-24)
- [Version 1.1.1](#version-111---2026-08-24)
- [Version 1.1.0](#version-110---2026-08-23)
- [Version 1.0.0](#version-100---2026-08-18)

## Version 1.5.1 - 2026-12-29

### Changed - 1.5.1

- DogEar no longer requests any host permissions: the install prompt no
  longer asks for access to all websites, while tracking, dog-ear
  recording, and root redirects work unchanged.
- The options page now lists tracked sites most recently visited first:
  the default table sort is Last Visit (Newer -> Older) instead of
  Site (A -> Z).

## Version 1.5.0 - 2026-09-07

### Added - 1.5.0

- Responsive card layout for the sites table on viewports up to 768px wide
  (iPad Mini portrait): each tracked site renders as a card with the domain
  input and action buttons on the first row and the last URL and last update
  timestamp on the second. The column header row is hidden on mobile, where a
  list of cards replaces the table.
- The Last URL cell now shows a `/` fallback link to the tracked key's root
  when the site has no dog ear, including immediately after clicking
  **Clear**.
- Explicit ARIA roles on the domain table, rows, and cells keep the table
  semantics intact when the card layout changes the display values of table
  elements.

### Changed - 1.5.0

- Sorting moved from clickable column headers to a right-aligned
  **Sort by:** combo box with four options: Site (A -> Z), Site (Z -> A),
  Last Visit (Older -> Newer), and Last Visit (Newer -> Older). The selected
  sort order persists across saves, imports, and discards.
- First column header relabelled from "Domain" to "Site" in all views.

## Version 1.4.0 - 2026-08-26

### Added - 1.4.0

- Site toolbar now sticks to the bottom of the viewport while scrolling
  through the domain table, then rejoins normal flow once the table scrolls
  out of view.
- Clicking **Add Site** scrolls the new row into view and focuses its domain
  input when the row is not already visible.
- Technical errata section in the README documenting domain key types and
  trailing-slash asymmetry.

### Changed - 1.4.0

- "Add domain" button relabelled to **Add Site** for clarity.
- Domain key parsing refactored into shared `parseKey()` and
  `keyMatchesPath()` helpers in `dogear-storage.js`, removing duplicated
  slash-handling logic from `isBareRootForKey`, `isDogEarUrlForKey`,
  `findMatchingKey`, and the context-menu label code.

## Version 1.3.0 - 2026-08-26

### Added - 1.3.0

- **Open All** button in the options-page toolbar opens every tracked site in
  new background tabs behind the current tab.

### Changed - 1.3.0

- Options-page toolbar is now a three-column grid: domain management on the
  left, Open All centred, and bulk bookmark buttons on the right.
- Status message moved to its own line below the toolbar, right-aligned, with
  a minimum height to prevent layout shift when messages appear.
- Dog-ear link text in the Last URL column now shows only the path remainder
  after the tracked key, reducing visual clutter. The full URL remains the
  link target.
- Domain table column widths adjusted to 30/50/15/5.

## Version 1.2.2 - 2026-08-25

### Fixed - 1.2.2

- Clipboard export prefix is now case-insensitive on import, working around
  iOS lowercasing `DOGEAR1:` to `dogear1:` during clipboard copy.

## Version 1.2.1 - 2026-08-25

### Added - 1.2.1

- Toolbar below the domain table now includes `+`/`-` buttons for adding or
  removing bookmarks for all tracked domains at once, separated from the
  existing buttons by a small gap.

## Version 1.2.0 - 2026-08-24

### Added - 1.2.0

- Options page includes a bookmark toggle per tracked domain (`+`/`-`) to
  create or remove a browser bookmark in a "DogEar" folder, pointing to the
  key's root URL.
- Action buttons now have tooltips: "Untrack Site" (Del), "Remove Dog-ear"
  (Clear), and "Add Bookmark"/"Remove Bookmark" (+/-).

### Changed - 1.2.0

- "Delete" button relabelled to "Del" to match the compact actions layout.
- Action buttons use tighter padding and no inter-button margins.

## Version 1.1.1 - 2026-08-24

### Changed - 1.1.1

- Date display in the options page now renders in 24-hour format
  (`YYYY-MM-DD HH:MM:SS`) instead of locale-dependent formatting.

## Version 1.1.0 - 2026-08-23

### Added - 1.1.0

- Domain keys now support path-prefix tracking. Entries like
  `example.com/mysite/` match any URL whose host and pathname start with
  the key path, allowing per-directory dog-ears on multi-section sites.
- `findMatchingKey()` resolves the most specific (longest) matching key for a
  URL, so overlapping path keys are resolved by depth.
- Context menu "Track this domain" now derives the parent path from the
  current URL. Visiting `example.com/mysite/myarticle/0001/` offers
  "Track this Site" for `example.com/mysite/myarticle/`.
- `normalizeDomainKey()` replaces `normalizeHost()` as the single entry point
  for domain key normalization, handling both host-only and path-based keys.
- `isBareRootForKey()` and `isDogEarUrlForKey()` provide key-aware URL
  validation for redirect decisions and dog-ear recording.

### Changed - 1.1.0

- The toolbar action icon now enables when _any_ tracked key matches the
  current URL, including path-prefix keys. A user tracking only path keys
  will see the disabled icon at `https://example.com/` even when
  `example.com/foo/` is tracked.
- `recordNavigation()` now skips bare path roots in addition to bare host
  roots, so visiting the exact URL a path key was created from no longer
  overwrites the saved dog-ear.

## Version 1.0.0 - 2026-08-18

### Initial Release - 1.0.0

Initial release.
