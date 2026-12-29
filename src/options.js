import {
  MAX_IMPORT_BYTES,
  createExportObject,
  decodeFileImport,
  decodeImport,
  encodeExportObject,
  getDomains,
  normalizeDomainKey,
  onDomainsChanged,
} from "./dogear-storage.js";

const MUTATION_MESSAGE_TYPE = "dogear:mutate-domains";
const tbody = document.getElementById("domains-body");
const statusEl = document.getElementById("status");
const exportOutput = document.getElementById("export-output");
const exportJson = document.getElementById("export-json");
const sortSelect = document.getElementById("sort-select");
const removedKeys = new Set();

let sortField = "updated";
let sortAscending = false;
let dirty = false;
let statusTimer = 0;
let storageChangeRevision = 0;

/**
 * Extracts a human-readable message from an error value.
 * @param {unknown} error - The caught error.
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Displays a status message in the page status area, optionally styled as an
 * error. Transient messages auto-clear after 4 seconds.
 * @param {string} message - Text to display.
 * @param {{ error?: boolean, persistent?: boolean }} [options]
 *   - `error` - Apply error styling; also makes the message persistent by default.
 *   - `persistent` - Prevent the 4-second auto-clear timer.
 */
function showStatus(message, { error = false, persistent = error } = {}) {
  clearTimeout(statusTimer);
  statusEl.textContent = message;
  statusEl.classList.toggle("error", error);

  if (!persistent && message) {
    statusTimer = setTimeout(() => {
      statusEl.textContent = "";
      statusEl.classList.remove("error");
    }, 4000);
  }
}

/**
 * Displays a persistent error status in the format `"<context>: <message>"`.
 * @param {string} context - Human-readable description of the failing operation.
 * @param {unknown} error - The caught error.
 */
function showError(context, error) {
  showStatus(`${context}: ${errorMessage(error)}`, { error: true });
}

/**
 * Sets the `dirty` flag to indicate the table has unsaved changes.
 */
function markDirty() {
  dirty = true;
}

/**
 * Re-orders all domain table rows in-place according to `sortField` and
 * `sortAscending`.
 */
function sortRows() {
  const rows = Array.from(tbody.querySelectorAll("tr"));
  rows.sort((left, right) => {
    let leftValue;
    let rightValue;

    if (sortField === "domain") {
      leftValue = left.querySelector("input").value.toLowerCase();
      rightValue = right.querySelector("input").value.toLowerCase();
    } else {
      leftValue = Number(left.dataset.updatedAt) || 0;
      rightValue = Number(right.dataset.updatedAt) || 0;
    }

    if (leftValue < rightValue) return sortAscending ? -1 : 1;
    if (leftValue > rightValue) return sortAscending ? 1 : -1;
    return 0;
  });

  rows.forEach((row) => tbody.appendChild(row));
}

/**
 * Formats a Unix millisecond timestamp as a locale-specific date/time string.
 * Returns an empty string when `updatedAt` is falsy.
 * @param {number} updatedAt - Milliseconds since epoch.
 * @returns {string}
 */
function formatDate(updatedAt) {
  if (!updatedAt) return "";
  const d = new Date(updatedAt);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Converts a normalized domain key to its bare-root HTTPS URL. Host-only keys
 * receive a trailing slash; path keys already include one.
 * @param {string} key - Normalized domain key (e.g. `"example.com"` or
 *   `"example.com/section/page/"`).
 * @returns {string} Full URL string (e.g. `"https://example.com/section/page/"`).
 */
function keyToUrl(key) {
  return `https://${key}${key.endsWith("/") ? "" : "/"}`;
}

/**
 * Populates a row's URL cell with a link: the dog-ear remainder when a
 * dog-ear exists, otherwise a "/" fallback linking to the bare root of the
 * domain key. Leaves the cell empty when `key` is empty (blank new rows).
 * @param {HTMLTableCellElement} urlCell - The URL cell to fill.
 * @param {string} key - Domain key for the row, or `""` for a blank new row.
 * @param {string} [lastUrl] - Dog-eared URL, when present.
 */
function fillUrlCell(urlCell, key, lastUrl) {
  urlCell.textContent = "";
  if (!key) return;

  const link = document.createElement("a");
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (lastUrl) {
    link.href = lastUrl;
    const prefix = `https://${key}`;
    link.textContent = lastUrl.startsWith(prefix)
      ? lastUrl.slice(prefix.length) || "/"
      : "/";
  } else {
    link.href = keyToUrl(key);
    link.textContent = "/";
  }
  urlCell.appendChild(link);
}

/**
 * Finds the "DogEar" bookmarks folder, creating it if it does not exist.
 * @returns {Promise<browser.bookmarks.BookmarkTreeNode>} The DogEar folder node.
 */
async function ensureDogEarFolder() {
  const results = await browser.bookmarks.search({ title: "DogEar" });
  const folder = results.find(
    (node) => node.type === "folder" && node.title === "DogEar"
  );
  return folder || browser.bookmarks.create({ title: "DogEar" });
}

/**
 * Searches for an existing bookmark in the "DogEar" folder that matches the
 * bare-root URL for the given domain key.
 * @param {string} key - Normalized domain key to search for.
 * @returns {Promise<browser.bookmarks.BookmarkTreeNode|null>} The matching
 *   bookmark node, or `null` if not found.
 */
async function findBookmarkForKey(key) {
  const url = keyToUrl(key);
  const folder = await ensureDogEarFolder();
  const children = await browser.bookmarks.getChildren(folder.id);
  return children.find(
    (node) => node.type === "bookmark" && node.url === url
  ) || null;
}

/**
 * Creates or removes a browser bookmark in the "DogEar" folder for the given
 * domain key. Toggles the provided button element to reflect the new state.
 * @param {string} key - Normalized domain key to bookmark.
 * @param {HTMLButtonElement} button - The button element to update after toggle.
 */
async function toggleBookmark(key, button) {
  try {
    const existing = await findBookmarkForKey(key);

    if (existing) {
      await browser.bookmarks.remove(existing.id);
      button.textContent = "+";
      button.title = "Add Bookmark";
      showStatus("Bookmark removed.");
    } else {
      const url = keyToUrl(key);
      const folder = await ensureDogEarFolder();
      await browser.bookmarks.create({ parentId: folder.id, title: url, url });
      button.textContent = "-";
      button.title = "Remove Bookmark";
      showStatus("Bookmark created.");
    }
  } catch (error) {
    showError("Unable to update bookmark", error);
  }
}

/**
 * Toggles the `invalid` CSS class and `aria-invalid` attribute on a domain
 * input to reflect its validation state.
 * @param {HTMLInputElement} input - The input element to update.
 * @param {boolean} valid - `true` to mark valid, `false` to mark invalid.
 */
function setInputValidity(input, valid) {
  input.classList.toggle("invalid", !valid);
  input.setAttribute("aria-invalid", String(!valid));
}

/**
 * Appends a new row to the domain table for the given key and entry. Wires
 * up Delete and (when `key` is non-empty) Clear action buttons. Rows and
 * cells carry explicit ARIA roles because the mobile card layout changes
 * the display values of table elements.
 * @param {string} key - Domain key for the row, or `""` for a blank new row.
 * @param {{ lastUrl: string, updatedAt: number }} entry - Domain entry data.
 * @param {{ markAsDirty?: boolean }} [options]
 *   - `markAsDirty` - When true, sets the dirty flag after adding the row.
 */
function addRow(key, entry, { markAsDirty = false } = {}) {
  const row = document.createElement("tr");
  row.setAttribute("role", "row");
  row.dataset.originalKey = key || "";
  row.dataset.updatedAt = (entry && entry.updatedAt) || 0;
  row.dataset.cleared = "false";

  const domainCell = document.createElement("td");
  domainCell.setAttribute("role", "cell");
  const domainInput = document.createElement("input");
  domainInput.type = "text";
  domainInput.value = key || "";
  domainInput.placeholder = "example.com or example.com/path/";
  domainInput.setAttribute("aria-label", "Tracked domain");
  domainInput.setAttribute("aria-invalid", "false");
  domainInput.addEventListener("input", () => {
    setInputValidity(domainInput, true);
    markDirty();
  });
  domainCell.appendChild(domainInput);
  row.appendChild(domainCell);

  const urlCell = document.createElement("td");
  urlCell.setAttribute("role", "cell");
  urlCell.className = "url-cell";
  fillUrlCell(urlCell, key, entry && entry.lastUrl);
  row.appendChild(urlCell);

  const updatedCell = document.createElement("td");
  updatedCell.setAttribute("role", "cell");
  updatedCell.className = "updated-cell";
  updatedCell.textContent = formatDate(entry && entry.updatedAt);
  row.appendChild(updatedCell);

  const actionsCell = document.createElement("td");
  actionsCell.setAttribute("role", "cell");
  actionsCell.className = "actions-cell";

  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.textContent = "Del";
  deleteButton.title = "Untrack Site";
  deleteButton.addEventListener("click", () => {
    const originalKey = row.dataset.originalKey;
    if (originalKey) removedKeys.add(originalKey);
    row.remove();
    markDirty();
  });
  actionsCell.appendChild(deleteButton);

  if (key) {
    const clearButton = document.createElement("button");
    clearButton.type = "button";
    clearButton.textContent = "Clear";
    clearButton.title = "Remove Dog-ear";
    clearButton.disabled = !entry.lastUrl;
    clearButton.addEventListener("click", () => {
      row.dataset.updatedAt = "0";
      row.dataset.cleared = "true";
      fillUrlCell(row.querySelector(".url-cell"), key);
      row.querySelector(".updated-cell").textContent = "";
      clearButton.disabled = true;
      markDirty();
    });
    actionsCell.appendChild(clearButton);

    const bookmarkButton = document.createElement("button");
    bookmarkButton.type = "button";
    bookmarkButton.textContent = "+";
    bookmarkButton.title = "Add Bookmark";
    bookmarkButton.addEventListener("click", () => toggleBookmark(key, bookmarkButton));
    findBookmarkForKey(key).then((bookmark) => {
      if (bookmark) {
        bookmarkButton.textContent = "-";
        bookmarkButton.title = "Remove Bookmark";
      }
    });
    actionsCell.appendChild(bookmarkButton);
  }
  row.appendChild(actionsCell);
  tbody.appendChild(row);

  if (markAsDirty) markDirty();
}

/**
 * Replaces the table body with rows built from `domains`, clears removed-key
 * tracking, resets the dirty flag, and sorts the result.
 * @param {Object | null} domains - Domain map to render, or `null` for empty.
 */
function render(domains) {
  tbody.innerHTML = "";
  removedKeys.clear();
  dirty = false;

  const entries = Object.entries(domains || {});
  if (!entries.length) {
    addRow("", { lastUrl: "", updatedAt: 0 });
  } else {
    entries.forEach(([key, entry]) => addRow(key, entry));
  }
  sortRows();
}

/**
 * Sends a domain mutation message to the background page and returns the
 * response.
 * @param {string} operation - Mutation operation name (`"applyOptions"` or
 *   `"mergeImport"`).
 * @param {unknown} payload - Operation-specific payload.
 * @returns {Promise<{ ok: true, domains: Object, skippedCount: number }>}
 * @throws {Error} When the background page rejects the mutation.
 */
async function sendMutation(operation, payload) {
  const response = await browser.runtime.sendMessage({
    type: MUTATION_MESSAGE_TYPE,
    operation,
    payload,
  });

  if (!response || response.ok !== true) {
    throw new Error(
      response && response.error
        ? response.error
        : "The background page did not accept the change."
    );
  }
  return response;
}

/**
 * Reads the current table state and produces the payload for an `applyOptions`
 * mutation. Validates inputs, normalizes domain keys, detects duplicates, and
 * collects the set of keys to remove.
 * @returns {{ payload: { rows: Array<{ key: string, originalKey: string,
 *   clear: boolean }>, removedKeys: string[] } }}
 * @throws {Error} When one or more rows contain invalid or duplicate domains.
 */
function collectOptionsMutation() {
  const rows = Array.from(tbody.querySelectorAll("tr"));
  const candidates = [];
  const keysToRows = new Map();
  const pendingRemovedKeys = new Set(removedKeys);
  let invalidCount = 0;

  for (const row of rows) {
    const input = row.querySelector('input[type="text"]');
    const rawValue = input.value.trim();
    const originalKey = row.dataset.originalKey || "";

    if (!rawValue) {
      setInputValidity(input, true);
      if (originalKey) pendingRemovedKeys.add(originalKey);
      continue;
    }

    const key = normalizeDomainKey(rawValue);
    if (!key) {
      setInputValidity(input, false);
      invalidCount += 1;
      continue;
    }

    input.value = key;
    setInputValidity(input, true);
    const candidate = {
      input,
      key,
      originalKey,
      clear: row.dataset.cleared === "true",
    };
    candidates.push(candidate);

    const matchingRows = keysToRows.get(key) || [];
    matchingRows.push(candidate);
    keysToRows.set(key, matchingRows);
  }

  for (const matchingRows of keysToRows.values()) {
    if (matchingRows.length < 2) continue;
    invalidCount += matchingRows.length;
    matchingRows.forEach(({ input }) => setInputValidity(input, false));
  }

  if (invalidCount) {
    throw new Error(
      `${invalidCount} invalid or duplicate domain row${invalidCount === 1 ? "" : "s"} must be corrected.`
    );
  }

  return {
    payload: {
      rows: candidates.map(({ key, originalKey, clear }) => ({
        key,
        originalKey,
        clear,
      })),
      removedKeys: Array.from(pendingRemovedKeys),
    },
  };
}

/**
 * Reads the current saved domains, builds a versioned export object, encodes
 * it, and populates the export output elements on the page.
 * @returns {Promise<string>} The encoded `DOGEAR1:`-prefixed export string.
 */
async function createExport() {
  const domains = await getDomains();
  const exportObject = await createExportObject(domains);
  const encoded = await encodeExportObject(exportObject);
  exportOutput.textContent = encoded;
  exportJson.textContent = JSON.stringify(exportObject, null, 2);
  return encoded;
}

/**
 * Sends a `mergeImport` mutation to the background page and re-renders the
 * table on success unless the table has unsaved edits. Shows a status message
 * summarizing the outcome, including any skipped entries.
 * @param {{ domains: Object, skippedCount: number }} decoded - Decoded import
 *   result from `decodeImport` or `decodeFileImport`.
 * @param {string} sourceLabel - Human-readable import source (e.g. `"File"`
 *   or `"Clipboard payload"`).
 * @returns {Promise<void>}
 */
async function importDomains(decoded, sourceLabel) {
  const wasDirty = dirty;
  const response = await sendMutation("mergeImport", {
    domains: decoded.domains,
    skippedCount: decoded.skippedCount,
  });

  if (!wasDirty) {
    render(response.domains);
  }

  const skippedMessage = response.skippedCount
    ? ` Skipped ${response.skippedCount} invalid entr${response.skippedCount === 1 ? "y" : "ies"}.`
    : "";
  const dirtyMessage = wasDirty
    ? " Unsaved table edits were preserved and will merge on Save."
    : "";
  showStatus(`${sourceLabel} imported.${skippedMessage}${dirtyMessage}`);
}

sortSelect.addEventListener("change", () => {
  const [field, direction] = sortSelect.value.split("-");
  sortField = field;
  sortAscending = direction === "asc";
  sortRows();
});

document.getElementById("add-row").addEventListener("click", () => {
  addRow("", { lastUrl: "", updatedAt: 0 }, { markAsDirty: true });
  const tbody = document.getElementById("domains-body");
  const newRow = tbody.lastElementChild;
  if (newRow) {
    newRow.scrollIntoView({ block: "nearest" });
    const toolbar = document.querySelector(".toolbar-buttons");
    if (toolbar) {
      const rowRect = newRow.getBoundingClientRect();
      const toolbarRect = toolbar.getBoundingClientRect();
      if (rowRect.bottom > toolbarRect.top) {
        window.scrollBy(0, rowRect.bottom - toolbarRect.top + 4);
      }
    }
    newRow.querySelector("input")?.focus();
  }
});

document.getElementById("reset").addEventListener("click", async () => {
  try {
    render(await getDomains());
    showStatus("Discarded unsaved changes.");
  } catch (error) {
    showError("Unable to read saved domains", error);
  }
});

document.getElementById("save").addEventListener("click", async () => {
  try {
    const { payload } = collectOptionsMutation();
    const response = await sendMutation("applyOptions", payload);
    render(response.domains);
    showStatus("Saved.");
  } catch (error) {
    showError("Unable to save", error);
  }
});

document.getElementById("bookmark-all").addEventListener("click", async () => {
  try {
    const folder = await ensureDogEarFolder();
    const children = await browser.bookmarks.getChildren(folder.id);
    const existingUrls = new Set(
      children
        .filter((node) => node.type === "bookmark")
        .map((node) => node.url)
    );

    let added = 0;
    const rows = document.querySelectorAll("#domains-body tr");
    for (const row of rows) {
      const input = row.querySelector("input");
      const key = input?.value.trim();
      if (!key) continue;

      const url = keyToUrl(key);
      if (existingUrls.has(url)) continue;

      await browser.bookmarks.create({ parentId: folder.id, title: url, url });
      existingUrls.add(url);
      added++;

      const bookmarkBtn = row.querySelector(".actions-cell button:last-child");
      if (bookmarkBtn) {
        bookmarkBtn.textContent = "-";
        bookmarkBtn.title = "Remove Bookmark";
      }
    }

    showStatus(added ? `Added ${added} bookmark${added === 1 ? "" : "s"}.` : "All domains already bookmarked.");
  } catch (error) {
    showError("Unable to add bookmarks", error);
  }
});

document.getElementById("unbookmark-all").addEventListener("click", async () => {
  try {
    const folder = await ensureDogEarFolder();
    const children = await browser.bookmarks.getChildren(folder.id);
    const bookmarksByUrl = new Map(
      children
        .filter((node) => node.type === "bookmark")
        .map((node) => [node.url, node])
    );

    let removed = 0;
    const rows = document.querySelectorAll("#domains-body tr");
    for (const row of rows) {
      const input = row.querySelector("input");
      const key = input?.value.trim();
      if (!key) continue;

      const url = keyToUrl(key);
      const bookmark = bookmarksByUrl.get(url);
      if (!bookmark) continue;

      await browser.bookmarks.remove(bookmark.id);
      bookmarksByUrl.delete(url);
      removed++;

      const bookmarkBtn = row.querySelector(".actions-cell button:last-child");
      if (bookmarkBtn) {
        bookmarkBtn.textContent = "+";
        bookmarkBtn.title = "Add Bookmark";
      }
    }

    showStatus(removed ? `Removed ${removed} bookmark${removed === 1 ? "" : "s"}.` : "No bookmarks to remove.");
  } catch (error) {
    showError("Unable to remove bookmarks", error);
  }
});

document.getElementById("open-all").addEventListener("click", async () => {
  try {
    const domains = await getDomains();
    const keys = Object.keys(domains);
    if (!keys.length) {
      showStatus("No tracked sites to open.");
      return;
    }

    const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
    let index = activeTab ? activeTab.index + 1 : undefined;

    for (const key of keys) {
      await browser.tabs.create({ url: keyToUrl(key), index, active: false });
      if (index !== undefined) index++;
    }

    showStatus(`Opened ${keys.length} site${keys.length === 1 ? "" : "s"}.`);
  } catch (error) {
    showError("Unable to open sites", error);
  }
});

document.getElementById("export").addEventListener("click", async () => {
  try {
    const encoded = await createExport();
    try {
      await navigator.clipboard.writeText(encoded);
      showStatus("Exported to clipboard.");
    } catch (error) {
      showError("Export generated, but clipboard copy failed", error);
    }
  } catch (error) {
    showError("Unable to export saved domains", error);
  }
});

document.getElementById("copy-export").addEventListener("click", async () => {
  if (!exportOutput.textContent) {
    showStatus("Nothing to copy - export first.");
    return;
  }

  try {
    await navigator.clipboard.writeText(exportOutput.textContent);
    showStatus("Copied to clipboard.");
  } catch (error) {
    showError("Unable to copy export to the clipboard", error);
  }
});

document.getElementById("export-file").addEventListener("click", async () => {
  try {
    const domains = await getDomains();
    const payload = JSON.stringify(
      await createExportObject(domains),
      null,
      2
    );
    const blob = new Blob([payload], { type: "application/json" });
    if (blob.size > MAX_IMPORT_BYTES) {
      throw new Error("Export file exceeds the 10 MiB import limit.");
    }
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const timestamp = new Date()
      .toISOString()
      .slice(0, 19)
      .replace("T", "_")
      .replace(/:/g, "-");

    anchor.href = url;
    anchor.download = `DogEar_Export_${timestamp}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    showStatus("Exported to file.");
  } catch (error) {
    showError("Unable to export saved domains", error);
  }
});

document.getElementById("import-file").addEventListener("click", () => {
  document.getElementById("import-file-input").click();
});

document
  .getElementById("import-file-input")
  .addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;

    try {
      if (file.size > MAX_IMPORT_BYTES) {
        throw new Error("Import file exceeds the 10 MiB import limit.");
      }
      const decoded = await decodeFileImport(await file.text());
      await importDomains(decoded, "File");
    } catch (error) {
      showError("File import failed", error);
    } finally {
      event.target.value = "";
    }
  });

document.getElementById("import-text-btn").addEventListener("click", async () => {
  const text = document.getElementById("import-text").value;
  if (!text.trim()) {
    showStatus("Paste an export string first.");
    return;
  }

  try {
    await importDomains(await decodeImport(text), "Clipboard payload");
  } catch (error) {
    showError("Clipboard import failed", error);
  }
});

onDomainsChanged(
  (domains) => {
    storageChangeRevision += 1;
    if (dirty) {
      showStatus(
        "Saved domains changed in the background. Unsaved edits will merge on Save.",
        { persistent: true }
      );
      return;
    }
    render(domains);
  },
  (error) => {
    showError("Unable to read changed domain data", error);
  }
);

const initialStorageRevision = storageChangeRevision;
getDomains()
  .then((domains) => {
    if (storageChangeRevision === initialStorageRevision && !dirty) {
      render(domains);
    }
  })
  .catch((error) => {
    showError("Unable to read saved domains", error);
  });
