import {
  MAX_IMPORT_BYTES,
  createExportObject,
  decodeFileImport,
  decodeImport,
  encodeExportObject,
  getDomains,
  normalizeHost,
  onDomainsChanged,
} from "./dogear-storage.js";

const MUTATION_MESSAGE_TYPE = "dogear:mutate-domains";
const tbody = document.getElementById("domains-body");
const statusEl = document.getElementById("status");
const exportOutput = document.getElementById("export-output");
const exportJson = document.getElementById("export-json");
const removedHosts = new Set();

let sortField = "domain";
let sortAscending = true;
let dirty = false;
let statusTimer = 0;
let storageChangeRevision = 0;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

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

function showError(context, error) {
  showStatus(`${context}: ${errorMessage(error)}`, { error: true });
}

function markDirty() {
  dirty = true;
}

function updateSortIndicators() {
  document.querySelectorAll(".sort-btn").forEach((button) => {
    const active = button.dataset.field === sortField;
    const indicator = button.querySelector(".sort-indicator");
    indicator.textContent = active
      ? sortAscending
        ? " \u25b2"
        : " \u25bc"
      : "";
    button.closest("th").setAttribute(
      "aria-sort",
      active ? (sortAscending ? "ascending" : "descending") : "none"
    );
  });
}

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
  updateSortIndicators();
}

function formatDate(updatedAt) {
  return updatedAt ? new Date(updatedAt).toLocaleString() : "";
}

function setInputValidity(input, valid) {
  input.classList.toggle("invalid", !valid);
  input.setAttribute("aria-invalid", String(!valid));
}

function addRow(host, entry, { markAsDirty = false } = {}) {
  const row = document.createElement("tr");
  row.dataset.originalHost = host || "";
  row.dataset.updatedAt = (entry && entry.updatedAt) || 0;
  row.dataset.cleared = "false";

  const domainCell = document.createElement("td");
  const domainInput = document.createElement("input");
  domainInput.type = "text";
  domainInput.value = host || "";
  domainInput.placeholder = "example.com";
  domainInput.setAttribute("aria-label", "Tracked domain");
  domainInput.setAttribute("aria-invalid", "false");
  domainInput.addEventListener("input", () => {
    setInputValidity(domainInput, true);
    markDirty();
  });
  domainCell.appendChild(domainInput);
  row.appendChild(domainCell);

  const urlCell = document.createElement("td");
  urlCell.className = "url-cell";
  if (entry && entry.lastUrl) {
    const link = document.createElement("a");
    link.href = entry.lastUrl;
    link.textContent = entry.lastUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    urlCell.appendChild(link);
  }
  row.appendChild(urlCell);

  const updatedCell = document.createElement("td");
  updatedCell.className = "updated-cell";
  updatedCell.textContent = formatDate(entry && entry.updatedAt);
  row.appendChild(updatedCell);

  const actionsCell = document.createElement("td");
  actionsCell.className = "actions-cell";

  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.textContent = "Delete";
  deleteButton.addEventListener("click", () => {
    const originalHost = row.dataset.originalHost;
    if (originalHost) removedHosts.add(originalHost);
    row.remove();
    markDirty();
  });
  actionsCell.appendChild(deleteButton);

  if (host) {
    const clearButton = document.createElement("button");
    clearButton.type = "button";
    clearButton.textContent = "Clear";
    clearButton.disabled = !entry.lastUrl;
    clearButton.addEventListener("click", () => {
      row.dataset.updatedAt = "0";
      row.dataset.cleared = "true";
      row.querySelector(".url-cell").textContent = "";
      row.querySelector(".updated-cell").textContent = "";
      clearButton.disabled = true;
      markDirty();
    });
    actionsCell.appendChild(clearButton);
  }
  row.appendChild(actionsCell);
  tbody.appendChild(row);

  if (markAsDirty) markDirty();
}

function render(domains) {
  tbody.innerHTML = "";
  removedHosts.clear();
  dirty = false;

  const entries = Object.entries(domains || {});
  if (!entries.length) {
    addRow("", { lastUrl: "", updatedAt: 0 });
  } else {
    entries.forEach(([host, entry]) => addRow(host, entry));
  }
  sortRows();
}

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

function collectOptionsMutation() {
  const rows = Array.from(tbody.querySelectorAll("tr"));
  const candidates = [];
  const hostsToRows = new Map();
  const pendingRemovedHosts = new Set(removedHosts);
  let invalidCount = 0;

  for (const row of rows) {
    const input = row.querySelector('input[type="text"]');
    const rawValue = input.value.trim();
    const originalHost = row.dataset.originalHost || "";

    if (!rawValue) {
      setInputValidity(input, true);
      if (originalHost) pendingRemovedHosts.add(originalHost);
      continue;
    }

    const host = normalizeHost(rawValue);
    if (!host) {
      setInputValidity(input, false);
      invalidCount += 1;
      continue;
    }

    input.value = host;
    setInputValidity(input, true);
    const candidate = {
      input,
      host,
      originalHost,
      clear: row.dataset.cleared === "true",
    };
    candidates.push(candidate);

    const matchingRows = hostsToRows.get(host) || [];
    matchingRows.push(candidate);
    hostsToRows.set(host, matchingRows);
  }

  for (const matchingRows of hostsToRows.values()) {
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
      rows: candidates.map(({ host, originalHost, clear }) => ({
        host,
        originalHost,
        clear,
      })),
      removedHosts: Array.from(pendingRemovedHosts),
    },
  };
}

async function createExport() {
  const domains = await getDomains();
  const exportObject = await createExportObject(domains);
  const encoded = await encodeExportObject(exportObject);
  exportOutput.textContent = encoded;
  exportJson.textContent = JSON.stringify(exportObject, null, 2);
  return encoded;
}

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

document.querySelectorAll(".sort-btn").forEach((button) => {
  button.addEventListener("click", () => {
    if (sortField === button.dataset.field) {
      sortAscending = !sortAscending;
    } else {
      sortField = button.dataset.field;
      sortAscending = true;
    }
    sortRows();
  });
});

document.getElementById("add-row").addEventListener("click", () => {
  addRow("", { lastUrl: "", updatedAt: 0 }, { markAsDirty: true });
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
