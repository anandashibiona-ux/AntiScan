const DEFAULT_SERVER = "https://anti-scan-omega.vercel.app";
const RETIRED_SERVERS = new Set(["https://scan-lime.vercel.app"]);
const RETIRED_MODELS = new Set(["gemini-2.5-flash"]);
const activeScans = new Map();
const lastTriggerAt = { scan: 0, toggle: 0 };
let scanCounter = 0;
let lastCaptureAt = 0;

function shouldRunTrigger(kind) {
  const now = Date.now();
  const minGap = kind === "scan" ? 250 : 400;
  if (now - lastTriggerAt[kind] < minGap) return false;
  lastTriggerAt[kind] = now;
  return true;
}

function normalizeServerUrl(raw) {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input) return DEFAULT_SERVER;
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error("Enter a valid server URL (e.g. https://your-server.vercel.app or http://127.0.0.1:3037).");
  }
  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol === "https:") return parsed.origin;
  if (parsed.protocol === "http:" && isLocal) return parsed.origin;
  throw new Error("Remote servers must use https:// (or use http://127.0.0.1:3037 locally).");
}

async function getStoredConfig() {
  try {
    const stored = await chrome.storage.local.get(["serverUrl", "selectedModel"]);
    const raw = typeof stored?.serverUrl === "string" ? stored.serverUrl.trim().replace(/\/+$/, "") : "";
    let selectedModel = typeof stored?.selectedModel === "string" ? stored.selectedModel.trim() : "";
    if (RETIRED_MODELS.has(selectedModel)) {
      selectedModel = "";
      await chrome.storage.local.set({ selectedModel: "" }).catch(() => {});
    }
    if (!raw || RETIRED_SERVERS.has(raw)) {
      await chrome.storage.local.set({ serverUrl: DEFAULT_SERVER }).catch(() => {});
      return { serverUrl: DEFAULT_SERVER, selectedModel };
    }
    return { serverUrl: normalizeServerUrl(raw), selectedModel };
  } catch {
    return { serverUrl: DEFAULT_SERVER, selectedModel: "" };
  }
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 8000, externalSignal = null) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({ error: "Backend returned an unreadable response." }));
    if (!response.ok) {
      const err = new Error(data.error || `Backend request failed (${response.status}).`);
      err.status = response.status;
      throw err;
    }
    return data;
  } catch (error) {
    if (timedOut) {
      const timeoutErr = new Error("Request timed out. Check the backend server and retry.");
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

async function fetchServerStatus(serverUrl) {
  const health = await fetchJsonWithTimeout(`${serverUrl}/health`, {}, 5000);
  if (health.supportsSettingsApi === false) {
    return { supportsSettingsApi: false, ...health };
  }
  try {
    const settings = await fetchJsonWithTimeout(`${serverUrl}/api/settings`, {}, 5000);
    return { supportsSettingsApi: true, ...settings };
  } catch {
    return { supportsSettingsApi: false, ...health };
  }
}

async function optimizeScreenshot(dataUrl) {
  try {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const maxWidth = 1440;
      if (bitmap.width <= maxWidth) return dataUrl;
      const scale = maxWidth / bitmap.width;
      const canvas = new OffscreenCanvas(maxWidth, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.72 });
      const buf = await outBlob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      return `data:image/jpeg;base64,${btoa(binary)}`;
    } finally {
      bitmap.close();
    }
  } catch {
    return dataUrl;
  }
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "AUTOSCAN_PING" });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      return true;
    } catch {
      return false;
    }
  }
}

async function toggleAutoScanPanel(targetTab) {
  let tab = targetTab;
  try {
    if (!tab?.id) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) throw new Error("No active webpage was found.");
    await ensureContentScript(tab.id);
    await chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_TOGGLE_VISIBILITY" });
  } catch (error) {
    if (tab?.id) {
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
        await chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_ERROR", error: error?.message || "Could not hide or show the AutoScan panel." });
      } catch (_) { console.warn("Visibility toggle unavailable on this tab:", error); }
    }
  }
}

async function captureTabSafe(windowId, signal) {
  const waitMs = Math.max(0, 700 - (Date.now() - lastCaptureAt));
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
    if (signal?.aborted) throw new Error("Scan cancelled.");
  }
  try {
    lastCaptureAt = Date.now();
    return await chrome.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 72 });
  } catch (err) {
    if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(String(err?.message || ""))) {
      await new Promise((r) => setTimeout(r, 850));
      if (signal?.aborted) throw new Error("Scan cancelled.");
      lastCaptureAt = Date.now();
      return await chrome.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 72 });
    }
    throw err;
  }
}

async function startScan(targetTab, options = {}) {
  const { autoRetried = false, forceScreenshot = false } = typeof options === "boolean" ? { autoRetried: options } : options;
  let tab = targetTab;
  let scanId = 0;
  let controller = null;
  try {
    if (!tab?.id || !tab.windowId) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tab = active;
    }
    if (!tab?.id || !tab.windowId) throw new Error("No active webpage was found.");

    const prev = activeScans.get(tab.id);
    if (prev) prev.controller.abort();

    scanId = ++scanCounter;
    controller = new AbortController();
    activeScans.set(tab.id, { scanId, controller });

    const { serverUrl, selectedModel } = await getStoredConfig();
    fetch(`${serverUrl}/health`).catch(() => {});

    const ready = await ensureContentScript(tab.id);
    if (!ready) {
      throw new Error("Chrome cannot inject AutoScan on this page. Try a normal website; Chrome internal pages and protected pages are blocked.");
    }

    const prep = await chrome.tabs.sendMessage(tab.id, {
      type: "AUTOSCAN_PREPARE",
      scanId,
      server: serverUrl,
      forceScreenshot
    });

    if (activeScans.get(tab.id)?.scanId !== scanId || controller.signal.aborted) return;

    const useScreenshot = Boolean(forceScreenshot || prep?.needsScreenshot);
    let image = "";
    if (useScreenshot) {
      const rawScreenshot = await captureTabSafe(tab.windowId, controller.signal);
      if (activeScans.get(tab.id)?.scanId !== scanId || controller.signal.aborted) return;
      chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_SCANNING", scanId, server: serverUrl }).catch(() => {});
      image = await optimizeScreenshot(rawScreenshot);
      if (activeScans.get(tab.id)?.scanId !== scanId || controller.signal.aborted) return;
    } else {
      chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_SCANNING", scanId, server: serverUrl }).catch(() => {});
    }

    const payload = {
      domText: prep?.domText || "",
      firstOnly: Boolean(prep?.firstOnly)
    };
    if (image) payload.image = image;
    if (selectedModel) payload.model = selectedModel;

    try {
      const result = await fetchJsonWithTimeout(`${serverUrl}/api/autoscan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }, 55000, controller.signal);

      if (activeScans.get(tab.id)?.scanId !== scanId || controller.signal.aborted) return;
      await chrome.tabs.sendMessage(tab.id, {
        type: "AUTOSCAN_RESULT",
        scanId,
        result,
        capturedFingerprint: prep?.domFingerprint || ""
      });
    } catch (err) {
      if (controller.signal.aborted || activeScans.get(tab.id)?.scanId !== scanId) return;
      if (!useScreenshot && (err?.status === 400 || err?.status === 422) && !autoRetried) {
        return await startScan(tab, { autoRetried: true, forceScreenshot: true });
      }
      if (err?.status === 422 && !autoRetried) {
        const check = await chrome.tabs.sendMessage(tab.id, {
          type: "AUTOSCAN_CHECK_CHANGED",
          previousFingerprint: prep?.domFingerprint || ""
        }).catch(() => ({ changed: false }));
        if (check?.changed && activeScans.get(tab.id)?.scanId === scanId) {
          return await startScan(tab, { autoRetried: true, forceScreenshot });
        }
      }
      throw err;
    }
  } catch (error) {
    if (controller?.signal?.aborted) return;
    if (tab?.id && (!scanId || activeScans.get(tab.id)?.scanId === scanId)) {
      const msg = error?.name === "TimeoutError"
        ? "Request timed out. Check the backend server and retry."
        : (error?.message?.includes("fetch")
          ? "Cannot reach the backend server. Check Server Settings or your internet connection."
          : (error?.message || "Could not complete scan."));
      try {
        await ensureContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_ERROR", scanId, error: msg });
      } catch (_) { console.warn("AutoScan unavailable on this tab:", error); }
    }
  } finally {
    if (tab?.id && activeScans.get(tab.id)?.scanId === scanId) {
      activeScans.delete(tab.id);
    }
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command === "scan-question" && shouldRunTrigger("scan")) void startScan();
  if (command === "toggle-visibility" && shouldRunTrigger("toggle")) void toggleAutoScanPanel();
});
chrome.action.onClicked.addListener(() => {
  if (shouldRunTrigger("scan")) void startScan();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "AUTOSCAN_KEY_SCAN") {
    if (message.force || shouldRunTrigger("scan")) {
      void startScan(sender?.tab, { forceScreenshot: Boolean(message.forceScreenshot) });
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "AUTOSCAN_KEY_TOGGLE") {
    if (shouldRunTrigger("toggle")) void toggleAutoScanPanel(sender?.tab);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "AUTOSCAN_GET_SETTINGS") {
    (async () => {
      const { serverUrl, selectedModel } = await getStoredConfig();
      try {
        const status = await fetchServerStatus(serverUrl);
        sendResponse({
          ok: true,
          serverUrl,
          connected: true,
          selectedModel,
          serverModel: status.model || "",
          ...status,
          model: selectedModel || status.model || ""
        });
      } catch (e) {
        sendResponse({
          ok: true,
          serverUrl,
          connected: false,
          selectedModel,
          model: selectedModel,
          error: e?.message || `Cannot reach ${serverUrl}`
        });
      }
    })();
    return true;
  }
  if (message?.type === "AUTOSCAN_TEST_SERVER") {
    (async () => {
      try {
        const targetUrl = normalizeServerUrl(message.serverUrl);
        const { selectedModel } = await getStoredConfig();
        const status = await fetchServerStatus(targetUrl);
        sendResponse({
          ok: true,
          serverUrl: targetUrl,
          selectedModel,
          serverModel: status.model || "",
          ...status,
          model: selectedModel || status.model || ""
        });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message?.includes("fetch") ? "Server is unreachable. Check the URL or verify the server is running." : (e?.message || "Connection check failed.") });
      }
    })();
    return true;
  }
  if (message?.type === "AUTOSCAN_SAVE_SETTINGS") {
    (async () => {
      try {
        const targetUrl = normalizeServerUrl(message.serverUrl);
        const nextModel = typeof message.model === "string" ? message.model.trim() : "";
        const nextKey = typeof message.apiKey === "string" ? message.apiKey.trim() : "";

        await chrome.storage.local.set({ serverUrl: targetUrl, selectedModel: nextModel });

        let status = await fetchServerStatus(targetUrl).catch(() => null);
        if (status?.supportsSettingsApi && (nextModel || nextKey)) {
          const payload = {};
          if (nextModel) payload.model = nextModel;
          if (nextKey) payload.apiKey = nextKey;
          status = await fetchJsonWithTimeout(`${targetUrl}/api/settings`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          }, 6000);
        }

        sendResponse({
          ok: true,
          serverUrl: targetUrl,
          connected: Boolean(status),
          selectedModel: nextModel,
          serverModel: status?.model || "",
          ...(status || {}),
          model: nextModel || status?.model || ""
        });
      } catch (e) {
        sendResponse({
          ok: false,
          error: e?.message?.includes("fetch") ? "Saved URL locally, but could not reach the server." : (e?.message || "Failed to save settings.")
        });
      }
    })();
    return true;
  }
});
