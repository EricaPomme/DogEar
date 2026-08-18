import {
  createDomainMap,
  getDomains,
  isDogEarUrlForHost,
  mergeDomains,
  normalizeDomains,
  normalizeHost,
  onDomainsChanged,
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

function logError(context, error) {
  console.error(`DogEar: ${context}`, error);
}

function setDomainsCache(domains) {
  domainsCache = domains;
  domainsCacheLoaded = true;
  domainsCacheRevision += 1;
}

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

function hasDomain(domains, host) {
  return Object.hasOwn(domains, host);
}

function serializableDomains(domains) {
  return Object.fromEntries(
    Object.entries(domains).map(([host, entry]) => [
      host,
      { lastUrl: entry.lastUrl, updatedAt: entry.updatedAt },
    ])
  );
}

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

function isHttpUrl(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isRootUrl(urlString) {
  const url = new URL(urlString);
  return url.pathname === "/" && url.search === "" && url.hash === "";
}

function hostFromUrl(urlString) {
  if (!isHttpUrl(urlString)) return "";
  return normalizeHost(new URL(urlString).hostname);
}

function tabUrl(tab) {
  return (tab && (tab.url || tab.pendingUrl)) || "";
}

function isRedirectTransition(details) {
  return Boolean(
    details.transitionQualifiers &&
      (details.transitionQualifiers.includes("server_redirect") ||
        details.transitionQualifiers.includes("client_redirect"))
  );
}

function clearRedirectState(tabId, expectedState) {
  const state = redirectStates.get(tabId);
  if (!state || (expectedState && state !== expectedState)) return;
  clearTimeout(state.timeoutId);
  redirectStates.delete(tabId);
}

function setRedirectState(tabId, sourceHost) {
  clearRedirectState(tabId);
  const state = {
    sourceHost,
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

function getRedirectState(tabId) {
  const state = redirectStates.get(tabId);
  if (!state) return null;
  if (Date.now() - state.startedAt >= REDIRECT_STATE_TTL_MS) {
    clearRedirectState(tabId, state);
    return null;
  }
  return state;
}

async function startRootRedirect(details) {
  if (
    details.frameId !== 0 ||
    !isHttpUrl(details.url) ||
    !isRootUrl(details.url)
  ) {
    return;
  }

  const host = hostFromUrl(details.url);
  if (!host) return;

  const existing = getRedirectState(details.tabId);
  if (existing && existing.sourceHost === host) return;

  const state = setRedirectState(details.tabId, host);
  try {
    const domains = await ensureDomainsCache();
    if (redirectStates.get(details.tabId) !== state) return;

    const entry = domains[host];
    if (
      !hasDomain(domains, host) ||
      !entry.lastUrl ||
      !isDogEarUrlForHost(host, entry.lastUrl)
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

async function setIconForTab(tabId, urlString, domains) {
  const host = hostFromUrl(urlString);
  await browser.action.setIcon({
    tabId,
    path: host && hasDomain(domains, host)
      ? ENABLED_ICON_PATHS
      : DISABLED_ICON_PATHS,
  });
}

async function refreshIconForActiveTab(domains = null) {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number") return;
  const currentDomains = domains || await ensureDomainsCache();
  await setIconForTab(tab.id, tab.url || "", currentDomains);
}

async function updateToggleMenuText(tab, domains = null) {
  if (!tab || typeof tab.id !== "number") return;

  const host = hostFromUrl(tabUrl(tab));
  if (!host) {
    await browser.contextMenus.update(TOGGLE_MENU_ID, {
      title: "Scheme not supported",
      enabled: false,
    });
    return;
  }

  const currentDomains = domains || await ensureDomainsCache();
  await browser.contextMenus.update(TOGGLE_MENU_ID, {
    title: hasDomain(currentDomains, host)
      ? "Untrack this domain"
      : "Track this domain",
    enabled: true,
  });
}

async function createContextMenus() {
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: TOGGLE_MENU_ID,
    title: "Track this domain",
    contexts: ["action"],
  });
}

function normalizeMessageHost(value, { allowEmpty = false } = {}) {
  if (typeof value !== "string") {
    throw new Error("Invalid domain mutation host.");
  }
  if (!value && allowEmpty) return "";

  const host = normalizeHost(value);
  if (!host) throw new Error(`Invalid domain mutation host "${value}".`);
  return host;
}

function applyOptionsMutation(domains, payload) {
  if (
    !payload ||
    !Array.isArray(payload.rows) ||
    !Array.isArray(payload.removedHosts)
  ) {
    throw new Error("Invalid options mutation.");
  }

  const removedHosts = payload.removedHosts.map((host) =>
    normalizeMessageHost(host)
  );
  const rows = payload.rows.map((row) => {
    if (!row || typeof row !== "object" || typeof row.clear !== "boolean") {
      throw new Error("Invalid options row mutation.");
    }
    return {
      originalHost: normalizeMessageHost(row.originalHost, { allowEmpty: true }),
      host: normalizeMessageHost(row.host),
      clear: row.clear,
    };
  });

  const targetHosts = new Set();
  const originalHosts = new Set();
  for (const row of rows) {
    if (targetHosts.has(row.host)) {
      throw new Error(`Duplicate domain "${row.host}".`);
    }
    targetHosts.add(row.host);

    if (row.originalHost) {
      if (originalHosts.has(row.originalHost)) {
        throw new Error(`Duplicate original domain "${row.originalHost}".`);
      }
      originalHosts.add(row.originalHost);
    }
  }

  const hostsToRemove = new Set(removedHosts);
  for (const row of rows) {
    if (row.originalHost && row.originalHost !== row.host) {
      hostsToRemove.add(row.originalHost);
    }
  }

  let changed = false;
  for (const host of hostsToRemove) {
    if (hasDomain(domains, host)) {
      delete domains[host];
      changed = true;
    }
  }

  for (const row of rows) {
    if (!hasDomain(domains, row.host)) {
      domains[row.host] = { lastUrl: "", updatedAt: 0 };
      changed = true;
    }

    if (
      row.clear &&
      (domains[row.host].lastUrl !== "" || domains[row.host].updatedAt !== 0)
    ) {
      domains[row.host] = { lastUrl: "", updatedAt: 0 };
      changed = true;
    }
  }

  return { domains, changed };
}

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

function recordNavigation(details) {
  const host = hostFromUrl(details.url);
  if (!host || isRootUrl(details.url)) return;

  enqueueDomainMutation((domains) => {
    if (!hasDomain(domains, host)) {
      return { domains, changed: false };
    }

    const entry = domains[host];
    if (entry.lastUrl === details.url) {
      return { domains, changed: false };
    }

    domains[host] = {
      lastUrl: details.url,
      updatedAt: Date.now(),
    };
    return { domains, changed: true };
  }).catch((error) => {
    logError(`unable to record navigation for ${host}`, error);
  });
}

function handleBeforeNavigate(details) {
  if (details.frameId !== 0 || !isHttpUrl(details.url)) return;

  const redirectState = getRedirectState(details.tabId);
  if (redirectState && details.url === redirectState.targetUrl) {
    redirectState.targetNavigationStarted = true;
  }

  if (isRootUrl(details.url)) {
    void startRootRedirect(details);
  }
}

function handleRecordedNavigation(details) {
  if (details.frameId !== 0 || !isHttpUrl(details.url)) return;

  void ensureDomainsCache()
    .then((domains) => setIconForTab(details.tabId, details.url, domains))
    .catch((error) => {
      logError(`unable to update icon for tab ${details.tabId}`, error);
    });

  if (isRootUrl(details.url)) {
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
  const host = hostFromUrl(urlString);
  if (!host) return;

  void enqueueDomainMutation((domains) => {
    if (hasDomain(domains, host)) {
      delete domains[host];
    } else {
      domains[host] = isDogEarUrlForHost(host, urlString)
        ? { lastUrl: new URL(urlString).href, updatedAt: Date.now() }
        : { lastUrl: "", updatedAt: 0 };
    }
    return { domains, changed: true };
  }).catch((error) => {
    logError(`unable to toggle ${host}`, error);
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
