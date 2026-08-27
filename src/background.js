import {
  createDomainMap,
  findMatchingKey,
  getDomains,
  isBareRootForKey,
  isDogEarUrlForKey,
  mergeDomains,
  normalizeDomains,
  normalizeDomainKey,
  onDomainsChanged,
  parseKey,
  setDomains,
} from "./dogear-storage.js";

const TOGGLE_MENU_ID = "dogear-toggle-host";
const MUTATION_MESSAGE_TYPE = "dogear:mutate-domains";
const REDIRECT_STATE_TTL_MS = 10000;
const ENABLED_ICON_PATHS = {
  16: "icons/icon16.png",
  48: "icons/icon48.png",
  128: "icons/icon128.png",
};
const DISABLED_ICON_PATHS = {
  16: "icons/icon16-disabled.png",
  48: "icons/icon48-disabled.png",
  128: "icons/icon128-disabled.png",
};

let domainsCache = createDomainMap();
let domainsCacheLoaded = false;
let domainsCacheRevision = 0;
let domainsLoadPromise = null;
let mutationQueue = Promise.resolve();
const redirectStates = new Map();

/**
 * Logs an error to the console under the DogEar namespace.
 * @param {string} context - Human-readable description of where the error occurred.
 * @param {unknown} error - The caught error value.
 */
function logError(context, error) {
  console.error(`DogEar: ${context}`, error);
}

/**
 * Updates the in-memory domain cache, marks it as loaded, and increments the
 * revision counter so in-flight loads can detect a superseding write.
 * @param {Object} domains - Normalized null-prototype domain map to cache.
 */
function setDomainsCache(domains) {
  domainsCache = domains;
  domainsCacheLoaded = true;
  domainsCacheRevision += 1;
}

/**
 * Returns the cached domain map if already loaded, otherwise initiates a
 * single shared load from storage and returns the resulting promise. Any
 * concurrent caller gets the same in-flight promise.
 * @returns {Promise<Object>} Normalized null-prototype domain map.
 */
function ensureDomainsCache() {
  if (domainsCacheLoaded) return Promise.resolve(domainsCache);
  if (domainsLoadPromise) return domainsLoadPromise;

  const startingRevision = domainsCacheRevision;
  domainsLoadPromise = getDomains()
    .then((domains) => {
      if (domainsCacheRevision === startingRevision) {
        setDomainsCache(domains);
      }
      return domainsCache;
    })
    .finally(() => {
      domainsLoadPromise = null;
    });
  return domainsLoadPromise;
}

/**
 * Converts a null-prototype domain map to a plain serializable object,
 * retaining only `lastUrl` and `updatedAt` per entry.
 * @param {Object} domains - Null-prototype domain map.
 * @returns {Object} Plain object safe for JSON serialization or messaging.
 */
function serializableDomains(domains) {
  return Object.fromEntries(
    Object.entries(domains).map(([key, entry]) => [
      key,
      { lastUrl: entry.lastUrl, updatedAt: entry.updatedAt },
    ])
  );
}

/**
 * Serializes all domain mutations through a single sequential promise chain,
 * preventing concurrent writes. Reads the latest stored domains, runs
 * `mutator`, persists any changes, and updates the cache.
 * @param {(domains: Object) => Promise<{ domains?: Object, changed: boolean, metadata?: Object }>} mutator
 *   - Function that receives the current domains and returns a result
 *     describing what changed.
 * @returns {Promise<{ domains: Object } & Object>} Resolved domains plus any
 *   metadata returned by the mutator.
 */
function enqueueDomainMutation(mutator) {
  const operation = mutationQueue.then(async () => {
    const current = await getDomains();
    const result = await mutator(current);
    const nextDomains = result.domains || current;

    if (result.changed) {
      await setDomains(nextDomains);
    }
    setDomainsCache(nextDomains);

    return {
      domains: nextDomains,
      ...result.metadata,
    };
  });

  mutationQueue = operation.catch((error) => {
    logError("domain mutation failed", error);
  });
  return operation;
}

/**
 * Returns true when `urlString` is a valid `http:` or `https:` URL.
 * @param {string} urlString - URL string to test.
 * @returns {boolean}
 */
function isHttpUrl(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Derives the parent domain key from a URL for context-menu tracking.
 * Strips the last path segment to produce the trackable key. For root URLs
 * returns the host-only key; for deep URLs returns the parent path key.
 * @param {string} urlString - URL string to derive from.
 * @returns {string} Normalized parent domain key, or `""` if invalid.
 */
function parentDomainKey(urlString) {
  if (!urlString) return "";
  try {
    const url = new URL(urlString);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    const host = url.hostname;
    const pathname = url.pathname.replace(/\/+$/, "");
    const segments = pathname.split("/").filter(Boolean);
    if (segments.length <= 1) return host;
    return normalizeDomainKey(host + "/" + segments.slice(0, -1).join("/") + "/");
  } catch {
    return "";
  }
}

/**
 * Returns the best available URL from a tab object, preferring `url` over
 * `pendingUrl`. Returns `""` when neither is present.
 * @param {browser.tabs.Tab | null | undefined} tab - Browser tab object.
 * @returns {string}
 */
function tabUrl(tab) {
  return (tab && (tab.url || tab.pendingUrl)) || "";
}

/**
 * Returns true when the navigation event was caused by a server-side or
 * client-side redirect qualifier.
 * @param {{ transitionQualifiers?: string[] }} details - Navigation event details.
 * @returns {boolean}
 */
function isRedirectTransition(details) {
  return Boolean(
    details.transitionQualifiers &&
      (details.transitionQualifiers.includes("server_redirect") ||
        details.transitionQualifiers.includes("client_redirect"))
  );
}

/**
 * Clears the redirect state for a tab, cancelling its expiry timeout. If
 * `expectedState` is provided, only clears when the stored state matches.
 * @param {number} tabId - Browser tab ID.
 * @param {object} [expectedState] - State object that must match the stored
 *   state for the clear to proceed.
 */
function clearRedirectState(tabId, expectedState) {
  const state = redirectStates.get(tabId);
  if (!state || (expectedState && state !== expectedState)) return;
  clearTimeout(state.timeoutId);
  redirectStates.delete(tabId);
}

/**
 * Creates and stores a new redirect state for a tab, scheduling automatic
 * expiry after `REDIRECT_STATE_TTL_MS`. Any pre-existing state is cleared.
 * @param {number} tabId - Browser tab ID.
 * @param {string} sourceKey - Normalized domain key of the root URL that
 *   triggered the redirect.
 * @returns {{ sourceKey: string, targetUrl: string,
 *   targetNavigationStarted: boolean, pendingRedirectDetails: object|null,
 *   startedAt: number, timeoutId: number }} The newly created state object.
 */
function setRedirectState(tabId, sourceKey) {
  clearRedirectState(tabId);
  const state = {
    sourceKey,
    targetUrl: "",
    targetNavigationStarted: false,
    pendingRedirectDetails: null,
    startedAt: Date.now(),
    timeoutId: 0,
  };
  state.timeoutId = setTimeout(() => {
    clearRedirectState(tabId, state);
  }, REDIRECT_STATE_TTL_MS);
  redirectStates.set(tabId, state);
  return state;
}

/**
 * Retrieves the active redirect state for a tab, evicting it if the TTL has
 * elapsed.
 * @param {number} tabId - Browser tab ID.
 * @returns {object|null} Active state object, or `null` if absent or expired.
 */
function getRedirectState(tabId) {
  const state = redirectStates.get(tabId);
  if (!state) return null;
  if (Date.now() - state.startedAt >= REDIRECT_STATE_TTL_MS) {
    clearRedirectState(tabId, state);
    return null;
  }
  return state;
}

/**
 * Initiates a dog-ear redirect for a tab navigating to a bare root URL when
 * the domain key is tracked and has a saved non-root URL. Skips if a redirect
 * for the same key is already in progress.
 * @param {{ tabId: number, url: string, frameId: number }} details
 *   - `webNavigation.onBeforeNavigate` event details.
 * @returns {Promise<void>}
 */
async function startRootRedirect(details) {
  if (details.frameId !== 0 || !isHttpUrl(details.url)) return;

  const domains = await ensureDomainsCache();
  const matchKey = findMatchingKey(domains, details.url);
  if (!matchKey) return;
  if (!isBareRootForKey(new URL(details.url), matchKey)) return;

  const existing = getRedirectState(details.tabId);
  if (existing && existing.sourceKey === matchKey) return;

  const state = setRedirectState(details.tabId, matchKey);
  try {
    if (redirectStates.get(details.tabId) !== state) return;

    const entry = domains[matchKey];
    if (
      !entry ||
      !entry.lastUrl ||
      !isDogEarUrlForKey(matchKey, entry.lastUrl)
    ) {
      const pendingRedirectDetails = state.pendingRedirectDetails;
      clearRedirectState(details.tabId, state);
      if (pendingRedirectDetails) {
        recordNavigation(pendingRedirectDetails);
      }
      return;
    }

    state.targetUrl = entry.lastUrl;
    await browser.tabs.update(details.tabId, { url: state.targetUrl });
  } catch (error) {
    clearRedirectState(details.tabId, state);
    logError(`unable to restore tab ${details.tabId}`, error);
  }
}

/**
 * Sets the browser action icon for a specific tab based on whether its URL
 * matches any tracked domain key.
 * @param {number} tabId - Browser tab ID.
 * @param {string} urlString - Current URL of the tab.
 * @param {Object} domains - Normalized domain map to check against.
 * @returns {Promise<void>}
 */
async function setIconForTab(tabId, urlString, domains) {
  const matched = findMatchingKey(domains, urlString);
  await browser.action.setIcon({
    tabId,
    path: matched ? ENABLED_ICON_PATHS : DISABLED_ICON_PATHS,
  });
}

/**
 * Refreshes the browser action icon for the currently active tab. Accepts an
 * already-resolved domain map to skip an extra storage read.
 * @param {Object|null} [domains] - Optional pre-loaded domain map.
 * @returns {Promise<void>}
 */
async function refreshIconForActiveTab(domains = null) {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number") return;
  const currentDomains = domains || await ensureDomainsCache();
  await setIconForTab(tab.id, tab.url || "", currentDomains);
}

/**
 * Updates the context menu toggle item title and enabled state to reflect
 * whether the current tab's parent domain key is tracked.
 * @param {browser.tabs.Tab | null | undefined} tab - Active tab.
 * @param {Object|null} [domains] - Optional pre-loaded domain map.
 * @returns {Promise<void>}
 */
async function updateToggleMenuText(tab, domains = null) {
  if (!tab || typeof tab.id !== "number") return;

  const url = tabUrl(tab);
  const key = parentDomainKey(url);
  if (!key) {
    await browser.contextMenus.update(TOGGLE_MENU_ID, {
      title: "Scheme not supported",
      enabled: false,
    });
    return;
  }

  const currentDomains = domains || await ensureDomainsCache();
  const tracked = Object.hasOwn(currentDomains, key);
  const { isPathKey } = parseKey(key);
  await browser.contextMenus.update(TOGGLE_MENU_ID, {
    title: tracked
      ? isPathKey ? "Untrack this Site" : "Untrack this domain"
      : isPathKey ? "Track this Site" : "Track this domain",
    enabled: true,
  });
}

/**
 * Removes all existing context menu items and creates the domain-toggle entry.
 * @returns {Promise<void>}
 */
async function createContextMenus() {
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: TOGGLE_MENU_ID,
    title: "Track this domain",
    contexts: ["action"],
  });
}

/**
 * Normalizes a domain key value received from a mutation message.
 * @param {unknown} value - Raw key value from the message payload.
 * @param {{ allowEmpty?: boolean }} [options]
 *   - `allowEmpty` - When true, an empty string is returned as-is rather than
 *     throwing. Defaults to false.
 * @returns {string} Normalized domain key.
 * @throws {Error} When `value` is not a string or normalizes to an empty
 *   string and `allowEmpty` is false.
 */
function normalizeMessageKey(value, { allowEmpty = false } = {}) {
  if (typeof value !== "string") {
    throw new Error("Invalid domain mutation key.");
  }
  if (!value && allowEmpty) return "";

  const key = normalizeDomainKey(value);
  if (!key) throw new Error(`Invalid domain mutation key "${value}".`);
  return key;
}

/**
 * Applies an options-page mutation to the in-memory domain map: removes
 * deleted/renamed keys, upserts retained rows, and clears saved URLs for
 * rows marked as cleared.
 * @param {Object} domains - Current mutable domain map.
 * @param {{ rows: Array<{ originalKey: string, key: string, clear: boolean }>,
 *   removedKeys: string[] }} payload - Validated mutation payload from the
 *   options page.
 * @returns {{ domains: Object, changed: boolean }}
 * @throws {Error} For invalid payload shape or duplicate key values.
 */
function applyOptionsMutation(domains, payload) {
  if (
    !payload ||
    !Array.isArray(payload.rows) ||
    !Array.isArray(payload.removedKeys)
  ) {
    throw new Error("Invalid options mutation.");
  }

  const removedKeys = payload.removedKeys.map((key) =>
    normalizeMessageKey(key)
  );
  const rows = payload.rows.map((row) => {
    if (!row || typeof row !== "object" || typeof row.clear !== "boolean") {
      throw new Error("Invalid options row mutation.");
    }
    return {
      originalKey: normalizeMessageKey(row.originalKey, { allowEmpty: true }),
      key: normalizeMessageKey(row.key),
      clear: row.clear,
    };
  });

  const targetKeys = new Set();
  const originalKeys = new Set();
  for (const row of rows) {
    if (targetKeys.has(row.key)) {
      throw new Error(`Duplicate domain "${row.key}".`);
    }
    targetKeys.add(row.key);

    if (row.originalKey) {
      if (originalKeys.has(row.originalKey)) {
        throw new Error(`Duplicate original domain "${row.originalKey}".`);
      }
      originalKeys.add(row.originalKey);
    }
  }

  const keysToRemove = new Set(removedKeys);
  for (const row of rows) {
    if (row.originalKey && row.originalKey !== row.key) {
      keysToRemove.add(row.originalKey);
    }
  }

  let changed = false;
  for (const key of keysToRemove) {
    if (Object.hasOwn(domains, key)) {
      delete domains[key];
      changed = true;
    }
  }

  for (const row of rows) {
    if (!Object.hasOwn(domains, row.key)) {
      domains[row.key] = { lastUrl: "", updatedAt: 0 };
      changed = true;
    }

    if (
      row.clear &&
      (domains[row.key].lastUrl !== "" || domains[row.key].updatedAt !== 0)
    ) {
      domains[row.key] = { lastUrl: "", updatedAt: 0 };
      changed = true;
    }
  }

  return { domains, changed };
}

/**
 * Handles a `mergeImport` mutation by merging the payload's domain map into
 * the current domains, keeping the entry with the higher `updatedAt` for
 * each key.
 * @param {Object} domains - Current mutable domain map.
 * @param {{ domains: Object, skippedCount: number }} payload - Decoded import
 *   payload.
 * @returns {{ domains: Object, changed: boolean, metadata: { skippedCount: number } }}
 * @throws {Error} When the payload is not a plain object.
 */
function mergeImportMutation(domains, payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid import mutation.");
  }

  const incoming = normalizeDomains(payload.domains).domains;
  const merged = mergeDomains(domains, incoming);
  const changed = JSON.stringify(serializableDomains(merged)) !==
    JSON.stringify(serializableDomains(domains));

  return {
    domains: merged,
    changed,
    metadata: {
      skippedCount: Number.isSafeInteger(payload.skippedCount) &&
        payload.skippedCount >= 0
        ? payload.skippedCount
        : 0,
    },
  };
}

/**
 * Routes an incoming mutation message to the appropriate handler and returns
 * its result promise.
 * @param {{ operation: string, payload: unknown }} message - Validated mutation
 *   message.
 * @returns {Promise<{ domains: Object } & Object>}
 * @throws {Error} For unknown operation names.
 */
function handleMutationMessage(message) {
  if (message.operation === "applyOptions") {
    return enqueueDomainMutation((domains) =>
      applyOptionsMutation(domains, message.payload)
    );
  }
  if (message.operation === "mergeImport") {
    return enqueueDomainMutation((domains) =>
      mergeImportMutation(domains, message.payload)
    );
  }
  throw new Error("Unknown domain mutation operation.");
}

/**
 * `browser.runtime.onMessage` handler for `dogear:mutate-domains` messages.
 * Dispatches the mutation asynchronously and calls `sendResponse` with the
 * result. Returns `true` to keep the message channel open.
 * @param {unknown} message - Incoming message.
 * @param {{ id?: string }} sender - Message sender details.
 * @param {(response: object) => void} sendResponse - Callback to send the reply.
 * @returns {true | undefined} `true` when the message was accepted, otherwise
 *   `undefined` to signal no response.
 */
function sendMutationResponse(message, sender, sendResponse) {
  if (
    !message ||
    message.type !== MUTATION_MESSAGE_TYPE ||
    (sender.id !== undefined && sender.id !== browser.runtime.id)
  ) {
    return undefined;
  }

  Promise.resolve().then(() => handleMutationMessage(message)).then(
    (result) => {
      sendResponse({
        ok: true,
        domains: serializableDomains(result.domains),
        skippedCount: result.skippedCount || 0,
      });
    },
    (error) => {
      logError("options mutation failed", error);
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  );
  return true;
}

/**
 * Records a committed navigation for `details.url` as the new dog-ear for its
 * matching domain key. No-ops when no key matches, the URL is a bare root for
 * the matched key, or the URL is unchanged from the currently stored value.
 * @param {{ url: string }} details - Navigation event details.
 */
function recordNavigation(details) {
  const url = details.url;
  if (!isHttpUrl(url)) return;

  enqueueDomainMutation(async (domains) => {
    const matchKey = findMatchingKey(domains, url);
    if (!matchKey) return { domains, changed: false };

    if (isBareRootForKey(new URL(url), matchKey)) {
      return { domains, changed: false };
    }

    const entry = domains[matchKey];
    if (entry.lastUrl === url) {
      return { domains, changed: false };
    }

    domains[matchKey] = {
      lastUrl: url,
      updatedAt: Date.now(),
    };
    return { domains, changed: true };
  }).catch((error) => {
    logError(`unable to record navigation for ${details.url}`, error);
  });
}

/**
 * `webNavigation.onBeforeNavigate` handler. Tracks whether an in-progress
 * redirect's target navigation has started, and triggers root-redirect logic
 * for bare-root URLs.
 * @param {{ tabId: number, frameId: number, url: string }} details
 */
function handleBeforeNavigate(details) {
  if (details.frameId !== 0 || !isHttpUrl(details.url)) return;

  const redirectState = getRedirectState(details.tabId);
  if (redirectState && details.url === redirectState.targetUrl) {
    redirectState.targetNavigationStarted = true;
  }

  const domains = domainsCacheLoaded ? domainsCache : null;
  if (domains) {
    const matchKey = findMatchingKey(domains, details.url);
    if (matchKey && isBareRootForKey(new URL(details.url), matchKey)) {
      void startRootRedirect(details);
    }
  } else {
    void startRootRedirect(details);
  }
}

/**
 * Handles committed, history-state, and fragment navigation events. Updates
 * the tab icon, manages redirect state transitions, and records the URL as the
 * new dog-ear when appropriate.
 * @param {{ tabId: number, frameId: number, url: string,
 *   transitionQualifiers?: string[] }} details - Navigation event details.
 */
function handleRecordedNavigation(details) {
  if (details.frameId !== 0 || !isHttpUrl(details.url)) return;

  void ensureDomainsCache()
    .then((domains) => setIconForTab(details.tabId, details.url, domains))
    .catch((error) => {
      logError(`unable to update icon for tab ${details.tabId}`, error);
    });

  void ensureDomainsCache().then((domains) => {
    const matchKey = findMatchingKey(domains, details.url);
    if (matchKey && isBareRootForKey(new URL(details.url), matchKey)) {
      void startRootRedirect(details);
      return;
    }

    const redirectState = getRedirectState(details.tabId);
    if (redirectState) {
      if (
        redirectState.targetUrl &&
        details.url === redirectState.targetUrl
      ) {
        clearRedirectState(details.tabId, redirectState);
        return;
      }

      if (isRedirectTransition(details)) {
        if (redirectState.targetNavigationStarted) {
          clearRedirectState(details.tabId, redirectState);
          return;
        }
        if (!redirectState.targetUrl) {
          redirectState.pendingRedirectDetails = details;
        }
        return;
      }

      clearRedirectState(details.tabId, redirectState);
    }

    recordNavigation(details);
  });
}

browser.runtime.onInstalled.addListener(() => {
  void createContextMenus().catch((error) => {
    logError("unable to create context menu", error);
  });
});

browser.runtime.onMessage.addListener(sendMutationResponse);

browser.tabs.onRemoved.addListener((tabId) => {
  clearRedirectState(tabId);
});

browser.action.onClicked.addListener(() => {
  void browser.runtime.openOptionsPage().catch((error) => {
    logError("unable to open options page", error);
  });
});

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== TOGGLE_MENU_ID || !tab) return;

  const urlString = tabUrl(tab);
  const key = parentDomainKey(urlString);
  if (!key) return;

  void enqueueDomainMutation((domains) => {
    if (Object.hasOwn(domains, key)) {
      delete domains[key];
    } else {
      domains[key] = isDogEarUrlForKey(key, urlString)
        ? { lastUrl: new URL(urlString).href, updatedAt: Date.now() }
        : { lastUrl: "", updatedAt: 0 };
    }
    return { domains, changed: true };
  }).catch((error) => {
    logError(`unable to toggle ${key}`, error);
  });
});

browser.contextMenus.onShown.addListener((_info, tab) => {
  void updateToggleMenuText(tab)
    .then(() => browser.contextMenus.refresh())
    .catch((error) => {
      logError("unable to refresh context menu", error);
    });
});

browser.tabs.onActivated.addListener(({ tabId }) => {
  void browser.tabs.get(tabId)
    .then(async (tab) => {
      const domains = await ensureDomainsCache();
      await updateToggleMenuText(tab, domains);
      await setIconForTab(tabId, tab.url || "", domains);
    })
    .catch((error) => {
      console.warn("DogEar: unable to update active tab state", tabId, error);
    });
});

browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!("url" in changeInfo) && changeInfo.status !== "complete") return;

  void ensureDomainsCache()
    .then(async (domains) => {
      await setIconForTab(tabId, tab.url || "", domains);
      await updateToggleMenuText(tab, domains);
    })
    .catch((error) => {
      logError(`unable to update tab ${tabId}`, error);
    });
});

onDomainsChanged(
  (domains) => {
    setDomainsCache(domains);
    void refreshIconForActiveTab(domains)
      .then(async () => {
        const [tab] = await browser.tabs.query({
          active: true,
          currentWindow: true,
        });
        await updateToggleMenuText(tab, domains);
      })
      .catch((error) => {
        logError("unable to refresh active tab state", error);
      });
  },
  (error) => {
    domainsCacheLoaded = false;
    logError("stored domains changed to an invalid value", error);
  }
);

const navigationFilter = { url: [{ schemes: ["http", "https"] }] };
browser.webNavigation.onBeforeNavigate.addListener(
  handleBeforeNavigate,
  navigationFilter
);
browser.webNavigation.onCommitted.addListener(
  handleRecordedNavigation,
  navigationFilter
);
browser.webNavigation.onHistoryStateUpdated.addListener(
  handleRecordedNavigation,
  navigationFilter
);
browser.webNavigation.onReferenceFragmentUpdated.addListener(
  handleRecordedNavigation,
  navigationFilter
);

void ensureDomainsCache()
  .then((domains) => refreshIconForActiveTab(domains))
  .catch((error) => {
    logError("unable to initialize stored domains", error);
  });
