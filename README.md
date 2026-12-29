# DogEar

DogEar is a Manifest V3 WebExtension that gives each opted-in hostname a "dog-ear". It remembers the most recent deep URL and returns you there when you visit that host's bare root.

## Table of contents

- [Features](#features)
- [How it works](#how-it-works)
- [Configure tracked hosts](#configure-tracked-hosts)
- [Import and export](#import-and-export)
  - [Manually edit a file export](#manually-edit-a-file-export)
- [Browser compatibility](#browser-compatibility)
- [Permissions and privacy](#permissions-and-privacy)
- [Technical errata](#technical-errata)
- [Credits](#credits)

## Features

- Opt-in, exact-host tracking (`example.com` and `www.example.com` are separate entries)
- Records top-level `http` and `https` navigations, including history-state and fragment-only updates
- Redirects bare-root visits only
- Options page for adding, editing, removing, clearing, and sorting tracked hosts
- Bulk **Open All** button opens every tracked site in background tabs
- Checksum-verified clipboard and JSON file import and export
- No content scripts, remote services, or runtime dependencies

## How it works

1. Right-click the DogEar toolbar icon and choose the Track/Untrack item for the current site: **Track this domain** on a bare root, **Track this Site** on a deeper page.
2. Click the DogEar toolbar icon to open the options page.
3. Add a site and select **Save**. Input is normalised to lowercase; entering a URL keeps its hostname and any path beyond the root.
4. When a tracked host receives a top-level `http` or `https` navigation that is not its bare root, DogEar stores the full URL and the update time.
5. When navigation to the tracked host's bare root begins, DogEar redirects to the saved URL, if one exists.

A bare root is exactly `/` with no query string or fragment, such as `https://example.com/`. A URL such as `https://example.com/?tab=1` is not a bare root and can become the saved URL. DogEar starts restoration before a root navigation commits so an HTTP redirect from the root cannot replace the saved dog-ear. Root visits do not overwrite an existing dog-ear, and site-issued redirects around a root visit are guarded against accidental overwrites.

## Configure tracked hosts

The options page contains one row per tracked host:

- **Add Site** creates a new row. Save the row with a hostname such as `example.com`.
- **Save** validates and normalises the table, then applies its changes to the latest stored state. Blank new rows are ignored; invalid or duplicate rows must be corrected before Save can complete.
- **Discard Changes** reloads the last saved state.
- **Open All** opens every tracked site in new background tabs.
- **Del** removes a host when the next save is completed.
- **Clear** marks the saved URL for removal on the next save, so you can undo it before committing.
- A **Sort by** combo box orders the table: Site (A -> Z or Z -> A) or Last Visit (older -> newer or newer -> older). The table opens with the most recently visited site first.

Host matching is exact after normalisation. Schemes and ports are not part of the stored host key, while only `http` and `https` page URLs are recorded. Renaming a host clears its old dog-ear because that URL belongs to the previous host.

Background changes do not replace unsaved form input. If a navigation records a newer URL while the form is dirty, Save merges the pending table actions into that newer stored state.

## Import and export

The options page exports saved state to the clipboard, displays it for manual copying, or downloads it as a JSON file. Save pending table edits first if they should be included. The clipboard representation:

- starts with the version prefix `DOGEAR1:`
- contains a version, a SHA-256 checksum, and a domains map
- is serialised as UTF-8 JSON, gzip-compressed, and base64-encoded

The prefix, compression, and base64 encoding apply only to clipboard payloads. File exports contain the same version, checksum, and domains object as readable JSON.

Both import paths verify the version and checksum before processing entries. Valid entries must contain a finite non-negative `updatedAt` value and either an empty URL or a non-root HTTP(S) URL whose hostname exactly matches its map key. Invalid entries are skipped and reported. When both local and imported data contain a host, the entry with the most recent `updatedAt` timestamp is kept.

Raw JSON files, compressed clipboard data, and decompressed clipboard JSON are each limited to 10 MiB. The SHA-256 checksum detects accidental changes; it does not authenticate an export because anyone editing the payload can recompute it.

### Manually edit a file export

After manually changing the `domains` value in a JSON file export, recompute `checksum` before importing it. DogEar hashes the UTF-8 bytes of the compact JSON serialization of `domains`, with its top-level host keys sorted lexicographically. Entry property order remains as written in the JSON. Adjust `file` to match the path to the file you're updating.

In Bash, use `jq` and `sha256sum`:

```bash
file=./DogEar_Export_2026-08-18_14-00-00.json; domains=$(jq -c '.domains | to_entries | sort_by(.key) | from_entries' "$file"); checksum=$(printf '%s' "$domains" | sha256sum | cut -d' ' -f1); jq --arg checksum "$checksum" '.checksum = $checksum' "$file" > "$file.tmp" && mv "$file.tmp" "$file"
```

In PowerShell 7 or later, use built-in cmdlets and .NET:

```powershell
$file = '.\DogEar_Export_2026-08-18_14-00-00.json'; $data = Get-Content -Raw $file | ConvertFrom-Json -AsHashtable; $domains = [ordered]@{}; $data.domains.Keys | Sort-Object | ForEach-Object { $domains[$_] = $data.domains[$_] }; $compact = $domains | ConvertTo-Json -Compress -Depth 10; $data.checksum = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($compact))).ToLowerInvariant(); $data | ConvertTo-Json -Depth 10 | Set-Content -Encoding utf8NoBOM $file
```

## Browser compatibility

DogEar supports these browsers:

| Browser | Minimum version |
| --- | --- |
| Firefox | 121 |
| Chrome | 148 |
| Edge (Chromium) | 148 |

These are the minimum versions for the current codebase, not the broadest possible platform support.

Safari packaging/support is not yet verified in this repository.

## Permissions and privacy

- `storage` stores the tracked hosts and saved URLs in `browser.storage.local` under `dogEarDomains`.
- `tabs` updates a tab for a redirect, queries the active tab, and tracks tab state changes.
- `webNavigation` observes top-level navigation, history-state, and fragment changes.
- `bookmarks` creates and removes entries in the DogEar bookmarks folder.
- `contextMenus` adds the Track/Untrack items to the toolbar icon's right-click menu.
- The options page opens via `runtime.openOptionsPage()`, which needs no permission.
- No host permissions are requested; DogEar records URLs only for hosts you explicitly add.

DogEar has no content scripts and makes no network requests of its own. Saved URLs remain in the browser profile unless you explicitly export or copy them.

## Technical errata

### Domain key types

DogEar stores tracked entries under **domain keys** in a flat map. There are two key variants distinguished by the presence of a slash:

- **Host-only key** (`"example.com"`) - Matches the bare root of that hostname only. The key is a bare lowercase hostname with no trailing slash.
- **Path key** (`"example.com/foo/bar/"`) - Matches any URL whose host and pathname start with the key's path prefix. The key is a lowercase hostname followed by a normalised pathname with a trailing slash.

The slash is the delimiter between host and path. `parseKey()` in `dogear-storage.js` splits on the first `/` to extract the two components. Host-only keys have no slash; path keys always have one.

### Trailing-slash asymmetry

Stored keys always end with a trailing slash for path entries (e.g. `"example.com/foo/bar/"`), while `URL.pathname` keeps whatever trailing slash the URL itself carries, so both `/foo/bar` and `/foo/bar/` occur. Matching functions account for this by comparing the pathname against the key's path in three forms: with trailing slash, without trailing slash, and as a prefix for deeper paths.

## Credits

- Theme colours from [Catppuccin](https://github.com/catppuccin/), licensed under the MIT License.
