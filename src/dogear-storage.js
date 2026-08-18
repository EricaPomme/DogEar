const STORAGE_KEY = "dogEarDomains";
const EXPORT_PREFIX = "DOGEAR1:";
const EXPORT_VERSION = 1;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_CHARACTERS = Math.ceil((MAX_IMPORT_BYTES * 4) / 3) + 4;
const SAFE_HOST_RE = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$/i;

function createDomainMap() {
  return Object.create(null);
}

function normalizeHost(input) {
  const raw = String(input || "").trim().toLowerCase();
  if (!raw) return "";

  try {
    const url = raw.includes("://") ? new URL(raw) : new URL(`https://${raw}`);
    return url.hostname;
  } catch {
    return SAFE_HOST_RE.test(raw) ? raw : "";
  }
}

function isBareRoot(url) {
  return url.pathname === "/" && url.search === "" && url.hash === "";
}

function isDogEarUrlForHost(host, urlString) {
  if (!urlString) return false;

  try {
    const url = new URL(urlString);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      normalizeHost(url.hostname) === host &&
      !isBareRoot(url)
    );
  } catch {
    return false;
  }
}

function isValidDomainEntry(host, entry) {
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
  return isDogEarUrlForHost(host, entry.lastUrl);
}

function normalizeDomains(value, { skipInvalid = false } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("DogEar domains must be an object.");
  }

  const domains = createDomainMap();
  let skippedCount = 0;

  for (const [rawHost, entry] of Object.entries(value)) {
    const host = normalizeHost(rawHost);
    if (!host || !isValidDomainEntry(host, entry)) {
      if (!skipInvalid) {
        throw new Error(`Invalid DogEar entry for "${rawHost}".`);
      }
      skippedCount += 1;
      continue;
    }

    const normalizedEntry = {
      lastUrl: entry.lastUrl,
      updatedAt: entry.updatedAt,
    };
    const current = domains[host];
    if (!current || normalizedEntry.updatedAt >= current.updatedAt) {
      domains[host] = normalizedEntry;
    }
  }

  return { domains, skippedCount };
}

function toSerializableDomains(domains) {
  return Object.fromEntries(
    Object.entries(domains).map(([host, entry]) => [
      host,
      { lastUrl: entry.lastUrl, updatedAt: entry.updatedAt },
    ])
  );
}

async function getDomains() {
  const result = await browser.storage.local.get(STORAGE_KEY);
  if (!Object.hasOwn(result, STORAGE_KEY)) return createDomainMap();
  return normalizeDomains(result[STORAGE_KEY]).domains;
}

async function setDomains(domains) {
  const normalized = normalizeDomains(domains).domains;
  await browser.storage.local.set({
    [STORAGE_KEY]: toSerializableDomains(normalized),
  });
}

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

async function createExportObject(domains) {
  const normalized = normalizeDomains(domains).domains;
  const serializable = toSerializableDomains(normalized);
  return {
    version: EXPORT_VERSION,
    checksum: await computeChecksum(serializable),
    domains: serializable,
  };
}

function assertWithinImportLimit(byteLength, label) {
  if (byteLength > MAX_IMPORT_BYTES) {
    throw new Error(`${label} exceeds the 10 MiB import limit.`);
  }
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }

  return btoa(binary);
}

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

async function decodeImport(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith(EXPORT_PREFIX)) {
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

async function decodeFileImport(text) {
  const raw = String(text || "");
  assertWithinImportLimit(
    new TextEncoder().encode(raw).byteLength,
    "Import file"
  );
  return parseExportObject(JSON.parse(raw));
}

export {
  MAX_IMPORT_BYTES,
  createDomainMap,
  normalizeHost,
  isDogEarUrlForHost,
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
