const STORAGE_KEY = "dogEarDomains";
const EXPORT_PREFIX = "DOGEAR1:";
const EXPORT_VERSION = 1;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_CHARACTERS = Math.ceil((MAX_IMPORT_BYTES * 4) / 3) + 4;
const SAFE_HOST_RE = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$/i;

/**
 * Creates a null-prototype object suitable for use as a domain map,
 * avoiding inherited property collisions.
 * @returns {Object} An empty null-prototype domain map.
 */
function createDomainMap() {
  return Object.create(null);
}

/**
 * Normalizes an arbitrary host-like or path-like string to a domain key.
 * Host-only keys are bare lowercase hostnames (e.g. `"example.com"`).
 * Path keys include a normalized pathname with a trailing slash
 * (e.g. `"example.com/foo/bar/"`). Accepts bare hostnames, full URLs,
 * or partial strings and resolves them via the URL parser. Falls back to
 * a safe-key regex for bare names when URL parsing fails.
 * @param {string} input - Raw host, URL, or host+path string to normalize.
 * @returns {string} Normalized domain key, or an empty string if invalid.
 */
function normalizeDomainKey(input) {
  const raw = String(input || "").trim().toLowerCase();
  if (!raw) return "";

  try {
    const url = raw.includes("://") ? new URL(raw) : new URL(`https://${raw}`);
    const host = url.hostname;
    const pathname = url.pathname.replace(/\/+$/, "");
    return pathname ? `${host}${pathname}/` : host;
  } catch {
    if (SAFE_HOST_RE.test(raw)) return raw;
    const slashIndex = raw.indexOf("/");
    if (slashIndex > 0) {
      const host = raw.slice(0, slashIndex);
      const path = raw.slice(slashIndex).replace(/\/+$/, "");
      if (SAFE_HOST_RE.test(host) && /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/i.test(path)) {
        return `${host}${path}/`;
      }
    }
    return "";
  }
}

/**
 * Splits a normalized domain key into its host and path components.
 * Host-only keys return an empty path string.
 * @param {string} key - Normalized domain key.
 * @returns {{ host: string, path: string, isPathKey: boolean }}
 */
function parseKey(key) {
  const slashIndex = key.indexOf("/");
  if (slashIndex === -1) return { host: key, path: "", isPathKey: false };
  return {
    host: key.slice(0, slashIndex),
    path: key.slice(slashIndex).replace(/\/+$/, ""),
    isPathKey: true,
  };
}

/**
 * Tests whether a URL's pathname matches a key's path prefix.
 * Handles trailing-slash asymmetry between stored keys (always slashed)
 * and URL pathnames (which may or may not end with a slash).
 * @param {URL} url - Already-parsed URL object.
 * @param {string} keyPath - Key path with trailing slash already stripped.
 * @returns {boolean}
 */
function keyMatchesPath(url, keyPath) {
  return (
    url.pathname === keyPath + "/" ||
    url.pathname === keyPath ||
    url.pathname.startsWith(keyPath + "/")
  );
}

/**
 * Returns true when a URL represents the bare root for a given domain key.
 * For host-only keys the bare root is pathname `/`. For path keys it is the
 * key's path with or without a trailing slash. The URL must have no query
 * string or hash fragment.
 * @param {URL} url - Already-parsed URL object.
 * @param {string} key - Normalized domain key.
 * @returns {boolean}
 */
function isBareRootForKey(url, key) {
  if (url.search !== "" || url.hash !== "") return false;
  const { path } = parseKey(key);
  if (!path) return url.pathname === "/";
  const pathname = url.pathname.replace(/\/+$/, "");
  return pathname === path;
}

/**
 * Returns true when `urlString` is a valid http/https URL that belongs to
 * the tracked domain key and is not a bare root for that key.
 * @param {string} key - Normalized domain key to compare against.
 * @param {string} urlString - URL string to validate.
 * @returns {boolean}
 */
function isDogEarUrlForKey(key, urlString) {
  if (!urlString) return false;

  try {
    const url = new URL(urlString);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (isBareRootForKey(url, key)) return false;

    const { host, path } = parseKey(key);
    return normalizeDomainKey(url.hostname) === host && keyMatchesPath(url, path);
  } catch {
    return false;
  }
}

/**
 * Validates a single domain entry object for the given key.
 * Checks shape, numeric constraints, and that `lastUrl` is a valid dog-ear
 * URL for the key (or empty with updatedAt === 0).
 * @param {string} key - Normalized domain key the entry belongs to.
 * @param {unknown} entry - Value to validate.
 * @returns {boolean}
 */
function isValidDomainEntry(key, entry) {
  if (
    !entry ||
    typeof entry !== "object" ||
    Array.isArray(entry) ||
    typeof entry.lastUrl !== "string" ||
    typeof entry.updatedAt !== "number" ||
    !Number.isFinite(entry.updatedAt) ||
    entry.updatedAt < 0
  ) {
    return false;
  }

  if (!entry.lastUrl) return entry.updatedAt === 0;
  return isDogEarUrlForKey(key, entry.lastUrl);
}

/**
 * Validates and normalizes a raw domains object, resolving duplicate keys by
 * keeping the entry with the highest `updatedAt` timestamp.
 * @param {unknown} value - Raw domains value to normalize.
 * @param {{ skipInvalid?: boolean }} [options]
 *   - `skipInvalid` - When true, silently skip invalid entries instead of
 *     throwing. Defaults to false.
 * @returns {{ domains: Object, skippedCount: number }} Null-prototype domain
 *   map and count of skipped entries.
 * @throws {Error} When `value` is not an object or an entry is invalid and
 *   `skipInvalid` is false.
 */
function normalizeDomains(value, { skipInvalid = false } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("DogEar domains must be an object.");
  }

  const domains = createDomainMap();
  let skippedCount = 0;

  for (const [rawKey, entry] of Object.entries(value)) {
    const key = normalizeDomainKey(rawKey);
    if (!key || !isValidDomainEntry(key, entry)) {
      if (!skipInvalid) {
        throw new Error(`Invalid DogEar entry for "${rawKey}".`);
      }
      skippedCount += 1;
      continue;
    }

    const normalizedEntry = {
      lastUrl: entry.lastUrl,
      updatedAt: entry.updatedAt,
    };
    const current = domains[key];
    if (!current || normalizedEntry.updatedAt >= current.updatedAt) {
      domains[key] = normalizedEntry;
    }
  }

  return { domains, skippedCount };
}

/**
 * Converts a null-prototype domain map to a plain serializable object,
 * retaining only `lastUrl` and `updatedAt` per entry.
 * @param {Object} domains - Null-prototype domain map.
 * @returns {Object} Plain object safe for JSON serialization.
 */
function toSerializableDomains(domains) {
  return Object.fromEntries(
    Object.entries(domains).map(([host, entry]) => [
      host,
      { lastUrl: entry.lastUrl, updatedAt: entry.updatedAt },
    ])
  );
}

/**
 * Reads and normalizes the stored domain map from `browser.storage.local`.
 * Returns an empty null-prototype map if no data has been saved yet.
 * @returns {Promise<Object>} Normalized null-prototype domain map.
 */
async function getDomains() {
  const result = await browser.storage.local.get(STORAGE_KEY);
  if (!Object.hasOwn(result, STORAGE_KEY)) return createDomainMap();
  return normalizeDomains(result[STORAGE_KEY]).domains;
}

/**
 * Normalizes `domains` and writes it to `browser.storage.local`.
 * @param {Object} domains - Domain map to persist.
 * @returns {Promise<void>}
 */
async function setDomains(domains) {
  const normalized = normalizeDomains(domains).domains;
  await browser.storage.local.set({
    [STORAGE_KEY]: toSerializableDomains(normalized),
  });
}

/**
 * Registers a listener that fires whenever the stored domain map changes in
 * `browser.storage.local`. Parses and normalizes the new value before
 * invoking `callback`; calls `onError` for invalid payloads or deletions.
 * @param {(domains: Object) => void} callback - Invoked with the normalized
 *   domain map on each valid storage change.
 * @param {(error: unknown) => void} [onError] - Invoked when the new storage
 *   value fails validation. Defaults to `console.error`.
 * @returns {() => void} Unsubscribe function.
 */
function onDomainsChanged(callback, onError = console.error) {
  const listener = (changes, areaName) => {
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;

    try {
      const value = changes[STORAGE_KEY].newValue;
      const domains = value === undefined
        ? createDomainMap()
        : normalizeDomains(value).domains;
      callback(domains);
    } catch (error) {
      onError(error);
    }
  };

  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}

/**
 * Merges two domain maps, preferring entries with the higher `updatedAt`
 * timestamp when the same host exists in both.
 * @param {Object} localDomains - The current persisted domain map.
 * @param {Object} incomingDomains - Imported domain map to merge in.
 * @returns {Object} New null-prototype domain map with merged entries.
 */
function mergeDomains(localDomains, incomingDomains) {
  const merged = normalizeDomains(localDomains).domains;
  const incoming = normalizeDomains(incomingDomains).domains;

  for (const [host, entry] of Object.entries(incoming)) {
    const current = merged[host];
    if (!current || entry.updatedAt >= current.updatedAt) {
      merged[host] = { lastUrl: entry.lastUrl, updatedAt: entry.updatedAt };
    }
  }

  return merged;
}

/**
 * Produces a deterministic JSON string from a domain map by sorting keys,
 * used as the pre-image for checksum computation.
 * @param {Object} domains - Domain map to canonicalize.
 * @returns {string} Sorted JSON string.
 * @throws {Error} When `domains` is not a plain object.
 */
function canonicalizeDomains(domains) {
  if (!domains || typeof domains !== "object" || Array.isArray(domains)) {
    throw new Error("Export domains must be an object.");
  }

  return JSON.stringify(
    Object.fromEntries(
      Object.keys(domains)
        .sort()
        .map((host) => [host, domains[host]])
    )
  );
}

/**
 * Computes a SHA-256 hex checksum of the canonicalized domain map.
 * @param {Object} domains - Serializable domain map.
 * @returns {Promise<string>} 64-character lowercase hex string.
 */
async function computeChecksum(domains) {
  const canonical = canonicalizeDomains(domains);
  const buffer = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical)
  );

  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Normalizes `domains` and assembles a versioned export object containing
 * a SHA-256 checksum and a serializable domain map.
 * @param {Object} domains - Domain map to export.
 * @returns {Promise<{ version: number, checksum: string, domains: Object }>}
 */
async function createExportObject(domains) {
  const normalized = normalizeDomains(domains).domains;
  const serializable = toSerializableDomains(normalized);
  return {
    version: EXPORT_VERSION,
    checksum: await computeChecksum(serializable),
    domains: serializable,
  };
}

/**
 * Throws an error when `byteLength` exceeds the 10 MiB import limit.
 * @param {number} byteLength - Size in bytes to check.
 * @param {string} label - Human-readable description used in the error message.
 * @throws {Error}
 */
function assertWithinImportLimit(byteLength, label) {
  if (byteLength > MAX_IMPORT_BYTES) {
    throw new Error(`${label} exceeds the 10 MiB import limit.`);
  }
}

/**
 * Encodes a `Uint8Array` to a base64 string using chunked processing to
 * avoid call-stack overflow on large payloads.
 * @param {Uint8Array} bytes - Binary data to encode.
 * @returns {string} Base64 string.
 */
function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }

  return btoa(binary);
}

/**
 * Decodes a base64 string to a `Uint8Array`, enforcing the import size limit
 * before and after decoding.
 * @param {string} value - Base64 string, optionally containing whitespace.
 * @returns {Uint8Array} Decoded binary data.
 * @throws {Error} When the encoded or decoded size exceeds 10 MiB.
 */
function base64ToBytes(value) {
  if (value.length > MAX_BASE64_CHARACTERS) {
    throw new Error("Encoded clipboard payload exceeds the 10 MiB import limit.");
  }

  const compact = value.replace(/\s/g, "");
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
  assertWithinImportLimit(estimatedBytes, "Compressed clipboard payload");

  const binary = atob(compact);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  assertWithinImportLimit(bytes.byteLength, "Compressed clipboard payload");
  return bytes;
}

/**
 * Reads all chunks from a `ReadableStream<Uint8Array>`, enforcing the 10 MiB
 * import limit incrementally and cancelling the stream if exceeded.
 * @param {ReadableStream<Uint8Array>} stream - Stream to read.
 * @param {string} label - Description used in size-limit error messages.
 * @returns {Promise<Uint8Array>} Concatenated stream contents.
 * @throws {Error} When the total bytes exceed 10 MiB.
 */
async function readStreamWithLimit(stream, label) {
  const reader = stream.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_IMPORT_BYTES) {
        await reader.cancel();
        throw new Error(`${label} exceeds the 10 MiB import limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * Validates a parsed export object: checks required fields, verifies the
 * SHA-256 checksum, then normalizes and returns the embedded domains.
 * @param {unknown} parsed - Already-JSON-parsed value to validate.
 * @returns {Promise<{ domains: Object, skippedCount: number }>}
 * @throws {Error} For structural violations or checksum mismatches.
 */
async function parseExportObject(parsed) {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.version !== EXPORT_VERSION ||
    typeof parsed.checksum !== "string" ||
    !/^[a-f0-9]{64}$/i.test(parsed.checksum) ||
    !parsed.domains ||
    typeof parsed.domains !== "object" ||
    Array.isArray(parsed.domains)
  ) {
    throw new Error("Invalid export payload.");
  }

  const expected = await computeChecksum(parsed.domains);
  if (parsed.checksum.toLowerCase() !== expected) {
    throw new Error("Checksum mismatch; payload may be corrupted or modified.");
  }

  return normalizeDomains(parsed.domains, { skipInvalid: true });
}

/**
 * Serializes an export object to a gzip-compressed, base64-encoded string
 * prefixed with `DOGEAR1:`, enforcing the 10 MiB size limit.
 * @param {{ version: number, checksum: string, domains: Object }} exportObject
 *   - Versioned export object from `createExportObject`.
 * @returns {Promise<string>} Encoded export string ready for clipboard or file.
 * @throws {Error} When the JSON payload exceeds 10 MiB.
 */
async function encodeExportObject(exportObject) {
  const payload = JSON.stringify(exportObject);
  assertWithinImportLimit(
    new TextEncoder().encode(payload).byteLength,
    "Export payload"
  );

  const stream = new Blob([payload])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  const compressed = await readStreamWithLimit(stream, "Compressed export payload");
  return EXPORT_PREFIX + bytesToBase64(compressed);
}

/**
 * Decodes a `DOGEAR1:`-prefixed clipboard import string: strips the prefix,
 * base64-decodes, gunzips, JSON-parses, and validates via `parseExportObject`.
 * @param {string} text - Raw clipboard text.
 * @returns {Promise<{ domains: Object, skippedCount: number }>}
 * @throws {Error} For format errors, size violations, or checksum mismatches.
 */
async function decodeImport(text) {
  const raw = String(text || "").trim();
  if (!raw.toUpperCase().startsWith(EXPORT_PREFIX)) {
    throw new Error("Invalid export format.");
  }

  const compressed = base64ToBytes(raw.slice(EXPORT_PREFIX.length));
  const decompressedStream = new Blob([compressed])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const decompressed = await readStreamWithLimit(
    decompressedStream,
    "Decompressed clipboard payload"
  );
  const json = new TextDecoder("utf-8", { fatal: true }).decode(decompressed);
  return parseExportObject(JSON.parse(json));
}

/**
 * Decodes a plain-JSON file import string: enforces the 10 MiB size limit,
 * JSON-parses, and validates via `parseExportObject`.
 * @param {string} text - Raw file content.
 * @returns {Promise<{ domains: Object, skippedCount: number }>}
 * @throws {Error} For size violations, JSON parse errors, or checksum mismatches.
 */
async function decodeFileImport(text) {
  const raw = String(text || "");
  assertWithinImportLimit(
    new TextEncoder().encode(raw).byteLength,
    "Import file"
  );
  return parseExportObject(JSON.parse(raw));
}

/**
 * Finds the most specific (longest) domain key in `domains` that matches
 * the given URL. For host-only keys, matches by hostname. For path keys,
 * matches by hostname + pathname prefix. Returns `null` when no key matches.
 * @param {Object} domains - Normalized null-prototype domain map.
 * @param {string} urlString - URL string to match against.
 * @returns {string|null} The matching key, or `null`.
 */
function findMatchingKey(domains, urlString) {
  if (!urlString) return null;
  try {
    const url = new URL(urlString);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;

    const hostname = url.hostname;
    const hostnameSlash = `${hostname}/`;
    let best = null;

    for (const keyStr of Object.keys(domains)) {
      if (keyStr !== hostname && !keyStr.startsWith(hostnameSlash)) continue;

      const { host, path } = parseKey(keyStr);
      const matches = path
        ? normalizeDomainKey(hostname) === host && keyMatchesPath(url, path)
        : true;
      if (matches && (!best || keyStr.length > best.length)) best = keyStr;
    }

    return best;
  } catch {
    return null;
  }
}

export {
  MAX_IMPORT_BYTES,
  createDomainMap,
  normalizeDomainKey,
  parseKey,
  isDogEarUrlForKey,
  isBareRootForKey,
  findMatchingKey,
  normalizeDomains,
  getDomains,
  setDomains,
  onDomainsChanged,
  mergeDomains,
  createExportObject,
  encodeExportObject,
  decodeImport,
  decodeFileImport,
};
