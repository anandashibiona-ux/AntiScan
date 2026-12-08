(() => {
  if (window.__askGeminiAutoScanActive?.()) return;
  document.getElementById("ask-gemini-autoscan-host")?.remove();
  window.__askGeminiAutoScanActive = () => Boolean(chrome.runtime?.id);
  const DEFAULT_SERVER = "https://anti-scan-omega.vercel.app";
  const DEFAULT_MODELS = [
    "gemini-flash-lite-latest",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-latest"
  ];
  let host, shadow, currentServer = DEFAULT_SERVER, loadedModel = "", supportsSettingsApi = true, supportsClientModel = true;
  let currentScanId = 0, minimized = false, panelHidden = false, settingsOpen = false, firstOnlyPref = false, scanWatchdogTimer = null, lastCapturedFingerprint = "";
  chrome.storage?.local?.get(["firstOnly"]).then((stored) => {
    if (typeof stored?.firstOnly === "boolean") firstOnlyPref = stored.firstOnly;
  }).catch(() => {});
  const $ = (s) => shadow.querySelector(s);

  function clearWatchdog() {
    if (scanWatchdogTimer) {
      clearTimeout(scanWatchdogTimer);
      scanWatchdogTimer = null;
    }
  }

  function armWatchdog(scanId) {
    clearWatchdog();
    scanWatchdogTimer = setTimeout(() => {
      if (scanId === currentScanId && host?.isConnected) {
        showError("Scan timed out. Check your internet connection or click Retry.");
      }
    }, 58000);
  }

  function ensurePanel() {
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = "ask-gemini-autoscan-host";
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:20px;bottom:20px;";
    host.style.display = panelHidden ? "none" : "block";
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `<style>
      *{box-sizing:border-box} .panel{font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#18202b;background:rgba(255,255,255,.16);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);width:min(390px,calc(100vw - 24px));max-height:min(76vh,680px);border:1px solid rgba(219,225,232,.72);border-radius:16px;display:flex;flex-direction:column;overflow:hidden}
      .head{display:flex;align-items:center;gap:9px;padding:12px 13px;background:rgba(247,249,252,.12);border-bottom:1px solid rgba(231,235,240,.6);cursor:move;user-select:none}.brand{font-weight:750;flex:1;font-size:14px}.btn{border:0;border-radius:8px;padding:7px 10px;background:#edf1f6;color:#202938;cursor:pointer;font:inherit}.btn.primary{background:#2563eb;color:white}.btn:disabled{opacity:.55;cursor:wait}.body{padding:13px;overflow:auto;overscroll-behavior:contain}.status{display:flex;gap:8px;align-items:center;color:#596579;font-size:12px;margin-bottom:12px}.dot{width:8px;height:8px;border-radius:50%;background:#2563eb;flex-shrink:0}.dot.ok{background:#16a34a}.dot.bad{background:#dc2626}.spin{border:2px solid #dbeafe;border-top-color:#2563eb;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}} h4{margin:12px 0 5px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#647084} .text{white-space:pre-wrap;overflow-wrap:anywhere}.answer{background:rgba(244,247,255,.22);border:1px solid rgba(219,229,255,.7);padding:10px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:600}.q{font-weight:650}.opts{margin:6px 0;padding-left:22px}.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.error{background:rgba(255,241,240,.85);color:#8f211b;border:1px solid rgba(255,209,204,.9);border-radius:9px;padding:10px;white-space:pre-wrap}.warn{background:rgba(255,251,235,.92);color:#92400e;border:1px solid rgba(253,230,138,.95);border-radius:9px;padding:8px 10px;font-size:12px;margin-bottom:10px}.hidden{display:none!important}.collapsed .body{display:none}.footRow{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11px;color:#748094;margin-top:12px}.linkBtn{border:0;background:none;padding:2px 4px;color:#2563eb;font:inherit;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;border-radius:6px}.linkBtn:hover{background:rgba(37,99,235,.08)}
      .cfgHead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}.cfgTitle{font-weight:700;font-size:13px;color:#18202b}.field{margin-bottom:10px}.field label{display:block;font-size:11px;font-weight:650;color:#596579;margin-bottom:4px}.row{display:flex;gap:6px;align-items:center}.inp{width:100%;border:1px solid rgba(185,196,210,.9);background:rgba(255,255,255,.78);color:#18202b;border-radius:8px;padding:7px 9px;font:inherit;font-size:12px}.inp:disabled{opacity:.65;cursor:not-allowed}.inp:focus{outline:2px solid rgba(37,99,235,.35);border-color:#2563eb}.secret{-webkit-text-security:disc}.hint{font-size:11px;color:#647084;margin-top:3px}.msg{font-size:12px;border-radius:8px;padding:8px 10px;margin-top:8px}.msg.ok{background:rgba(240,253,244,.88);color:#166534;border:1px solid rgba(187,247,208,.95)}.msg.err{background:rgba(255,241,240,.88);color:#8f211b;border:1px solid rgba(255,209,204,.95)}@media(max-width:440px){.panel{width:calc(100vw - 24px);max-height:70vh}}
    </style><section class="panel"><header class="head"><span aria-hidden="true">✦</span><span class="brand">Ask Gemini AutoScan</span><button class="btn" id="min" title="Minimize">−</button><button class="btn" id="close" title="Close">×</button></header><div class="body"><div id="scanView"><div class="status"><span class="dot" id="dot"></span><span id="status">Ready to scan</span></div><div id="staleWarn" class="warn hidden"></div><div id="results"></div><div id="err" class="error hidden"></div><label style="display:flex;gap:7px;align-items:center;margin-top:12px;font-size:12px;color:#596579"><input id="firstOnly" type="checkbox"> Answer only the first detected question</label><div class="actions"><button class="btn primary" id="copy">Copy Answer</button><button class="btn" id="again">Scan Again</button><button class="btn primary hidden" id="retry">Retry</button></div></div><div id="settingsView" class="hidden"><div class="cfgHead"><span class="cfgTitle">Server Settings</span><button class="btn" id="cfgBack" type="button">← Back</button></div><div class="status" style="margin-bottom:10px"><span class="dot" id="cfgDot"></span><span id="cfgStatus">Checking server…</span></div><div class="field"><label for="cfgUrl">Backend Server URL (Local or Cloud)</label><div class="row"><input class="inp" id="cfgUrl" name="ag_server_url" type="url" placeholder="${DEFAULT_SERVER}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-form-type="other"><button class="btn" id="cfgTest" type="button">Test</button></div></div><div class="field"><label for="cfgModel">Gemini Model</label><input class="inp" id="cfgModel" name="ag_model_name" type="text" list="cfgModels" placeholder="gemini-flash-lite-latest" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-form-type="other"><datalist id="cfgModels"></datalist><div class="hint" id="cfgModelHint">Defaults to gemini-flash-lite-latest for fast, accurate reasoning.</div></div><div class="field"><label for="cfgKey">Gemini API Key (local server only)</label><input class="inp secret" id="cfgKey" name="ag_api_key_token" type="text" placeholder="Leave blank to keep existing key" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-form-type="other"><div class="hint" id="cfgKeyHint">Managed by your cloud Vercel server</div></div><div class="actions"><button class="btn primary" id="cfgSave" type="button">Save Settings</button><button class="btn" id="cfgReset" type="button">Reset URL</button></div><div id="cfgMsg" class="msg hidden"></div></div><div class="footRow"><span>Screen processed safely.</span><button class="linkBtn" id="settingsBtn" type="button" title="Configure local server, model, and API key">⚙ Server Settings</button></div></div></section>`;
    document.documentElement.appendChild(host);

    const modelList = $("#cfgModels");
    modelList.replaceChildren(...DEFAULT_MODELS.map(m => { const o = document.createElement("option"); o.value = m; return o; }));

    $("#firstOnly").checked = firstOnlyPref;
    chrome.storage?.local?.get(["firstOnly"]).then((stored) => {
      if (typeof stored?.firstOnly === "boolean") {
        firstOnlyPref = stored.firstOnly;
        if (host?.isConnected) $("#firstOnly").checked = firstOnlyPref;
      }
    }).catch(() => {});

    $("#firstOnly").addEventListener("change", () => {
      firstOnlyPref = $("#firstOnly").checked;
      chrome.storage?.local?.set({ firstOnly: firstOnlyPref }).catch(() => {});
    });
    $("#close").addEventListener("click", () => { clearWatchdog(); host.remove(); host = null; settingsOpen = false; panelHidden = true; });
    $("#min").addEventListener("click", () => { minimized = !minimized; $(".panel").classList.toggle("collapsed", minimized); $("#min").textContent = minimized ? "□" : "−"; });
    $("#again").addEventListener("click", () => {
      const currentFp = getDomFingerprint(extractRelevantDomText());
      const sameQuestion = Boolean(lastCapturedFingerprint && currentFp === lastCapturedFingerprint);
      triggerScanFromUi(sameQuestion);
    });
    $("#retry").addEventListener("click", () => triggerScanFromUi(true));
    $("#copy").addEventListener("click", async () => { const text = shadow.querySelector("#results").innerText; try { await navigator.clipboard.writeText(text || ""); $("#copy").textContent = "Copied!"; setTimeout(() => { if(host?.isConnected) $("#copy").textContent = "Copy Answer"; }, 1200); } catch { setStatus("Clipboard blocked. Select and copy the answer manually.", false); } });
    $("#settingsBtn").addEventListener("click", () => toggleSettings(!settingsOpen));
    $("#cfgBack").addEventListener("click", () => toggleSettings(false));
    $("#cfgTest").addEventListener("click", () => testServerConnection());
    $("#cfgSave").addEventListener("click", () => saveServerSettings());
    $("#cfgReset").addEventListener("click", () => { $("#cfgUrl").value = DEFAULT_SERVER; $("#cfgKey").value = ""; void saveServerSettings(); });
    $("#cfgUrl").addEventListener("input", () => {
      const val = $("#cfgUrl").value.trim();
      const isLocal = val.startsWith("http://127.0.0.1") || val.startsWith("http://localhost");
      if (isLocal) {
        $("#cfgModel").disabled = false;
        $("#cfgKey").disabled = false;
        $("#cfgKeyHint").textContent = "Stored only on your local server (.env)";
      }
    });
    const head = $(".head"); let drag = null;
    head.addEventListener("pointerdown", e => { if (e.target.closest("button")) return; const r=host.getBoundingClientRect(); drag={x:e.clientX-r.left,y:e.clientY-r.top}; head.setPointerCapture(e.pointerId); });
    head.addEventListener("pointermove", e => { if(!drag)return; host.style.left=Math.max(0,Math.min(innerWidth-host.offsetWidth,e.clientX-drag.x))+"px"; host.style.top=Math.max(0,Math.min(innerHeight-45,e.clientY-drag.y))+"px"; host.style.right="auto"; host.style.bottom="auto"; });
    head.addEventListener("pointerup", () => drag=null);
  }

  function triggerScanFromUi(forceScreenshot = false) {
    ensurePanel();
    if (settingsOpen) void toggleSettings(false);
    setStatus("Starting scan…", true);
    $("#results").replaceChildren();
    $("#staleWarn").classList.add("hidden");
    chrome.runtime.sendMessage({ type: "AUTOSCAN_KEY_SCAN", force: true, forceScreenshot }).catch(() => {});
  }

  function setCfgMessage(text, isError = false) {
    const box = $("#cfgMsg");
    if (!text) { box.classList.add("hidden"); box.textContent = ""; return; }
    box.textContent = text;
    box.className = `msg ${isError ? "err" : "ok"}`;
  }

  function applySettingsSnapshot(data) {
    if (data?.serverUrl) {
      currentServer = data.serverUrl;
      $("#cfgUrl").value = data.serverUrl;
    }
    supportsSettingsApi = data?.supportsSettingsApi !== false;
    supportsClientModel = data?.supportsClientModel !== false;
    const dot = $("#cfgDot");
    dot.classList.remove("spin", "ok", "bad");
    const activeModel = data?.selectedModel || data?.model || data?.serverModel || "";
    if (data?.connected === false) {
      dot.classList.add("bad");
      $("#cfgStatus").textContent = data.error || "Server unreachable";
    } else if (data?.ok) {
      dot.classList.add("ok");
      $("#cfgStatus").textContent = `Connected · Model: ${activeModel || "unknown"}`;
    } else {
      dot.classList.add("bad");
      $("#cfgStatus").textContent = data?.error || "Server unreachable";
    }

    loadedModel = activeModel;
    $("#cfgModel").value = activeModel;
    $("#cfgModel").disabled = false;

    const mergedModels = [...DEFAULT_MODELS, ...(Array.isArray(data?.availableModels) ? data.availableModels : [])]
      .filter((m, idx, arr) => m && arr.indexOf(m) === idx);
    $("#cfgModels").replaceChildren(...mergedModels.map(m => {
      const opt = document.createElement("option");
      opt.value = m;
      return opt;
    }));

    const isCloudConnected = data?.connected !== false && !supportsSettingsApi;
    $("#cfgKey").disabled = isCloudConnected;
    if (isCloudConnected) $("#cfgKey").value = "";

    if (isCloudConnected) {
      $("#cfgModelHint").textContent = supportsClientModel
        ? "Saved in extension & applied per scan."
        : "Saved in extension (redeploy backend to switch cloud model per scan).";
      $("#cfgKeyHint").textContent = "API key is managed via Vercel Environment Variables on cloud servers.";
    } else {
      $("#cfgModelHint").textContent = "Applied to local server (.env) and extension.";
      $("#cfgKeyHint").textContent = data?.apiKeyPreview
        ? `Current key: ${data.apiKeyPreview} (stored in server/.env)`
        : "Stored only on your local server (.env)";
    }
  }

  async function toggleSettings(open) {
    ensurePanel();
    settingsOpen = Boolean(open);
    $("#scanView").classList.toggle("hidden", settingsOpen);
    $("#settingsView").classList.toggle("hidden", !settingsOpen);
    $("#settingsBtn").textContent = settingsOpen ? "← Back to Scan" : "⚙ Server Settings";
    if (!settingsOpen) return;

    setCfgMessage("");
    $("#cfgDot").className = "dot spin";
    $("#cfgStatus").textContent = "Loading server settings…";
    try {
      const data = await chrome.runtime.sendMessage({ type: "AUTOSCAN_GET_SETTINGS" });
      applySettingsSnapshot(data);
    } catch (e) {
      applySettingsSnapshot({ connected: false, serverUrl: currentServer, error: e?.message || "Could not load settings." });
    }
  }

  async function testServerConnection() {
    setCfgMessage("");
    $("#cfgDot").className = "dot spin";
    $("#cfgStatus").textContent = "Testing connection…";
    $("#cfgTest").disabled = true;
    try {
      const data = await chrome.runtime.sendMessage({ type: "AUTOSCAN_TEST_SERVER", serverUrl: $("#cfgUrl").value });
      applySettingsSnapshot({ ...data, connected: Boolean(data?.ok) });
      setCfgMessage(data?.ok ? `Connected to ${data.serverUrl}.` : (data?.error || "Server check failed."), !data?.ok);
    } catch (e) {
      applySettingsSnapshot({ connected: false, error: e?.message || "Connection test failed." });
      setCfgMessage(e?.message || "Connection test failed.", true);
    } finally {
      $("#cfgTest").disabled = false;
    }
  }

  async function saveServerSettings() {
    setCfgMessage("");
    $("#cfgSave").disabled = true;
    $("#cfgDot").className = "dot spin";
    $("#cfgStatus").textContent = "Saving settings…";
    try {
      const nextUrl = $("#cfgUrl").value.trim() || DEFAULT_SERVER;
      const nextModel = $("#cfgModel").value.trim();
      const nextKey = $("#cfgKey").disabled ? "" : $("#cfgKey").value.trim();

      const data = await chrome.runtime.sendMessage({
        type: "AUTOSCAN_SAVE_SETTINGS",
        serverUrl: nextUrl,
        model: nextModel,
        apiKey: nextKey
      });
      if (!data?.ok) throw new Error(data?.error || "Could not save settings.");
      $("#cfgKey").value = "";
      applySettingsSnapshot(data);
      setCfgMessage(data.connected ? "Settings saved and connected." : "Server URL saved locally (start backend to connect).");
    } catch (e) {
      $("#cfgDot").className = "dot bad";
      $("#cfgStatus").textContent = e?.message || "Save failed.";
      setCfgMessage(e?.message || "Save failed.", true);
    } finally {
      $("#cfgSave").disabled = false;
    }
  }

  // Alt+S hides/shows only the extension's own host element.
  // It never changes visibility or styles of the webpage or its MCQ content.
  function togglePanelVisibility() {
    if (!host?.isConnected) {
      panelHidden = false;
      ensurePanel();
      return;
    }
    panelHidden = !panelHidden;
    host.style.display = panelHidden ? "none" : "block";
  }

  function setStatus(s, loading=false) {
    ensurePanel();
    $("#status").textContent=s;
    const dot = $("#dot");
    dot.classList.toggle("spin", loading);
    dot.classList.remove("ok", "bad");
    $("#err").classList.add("hidden");
    $("#retry").classList.add("hidden");
  }

  function showError(message) {
    ensurePanel();
    panelHidden=false;
    host.style.display="block";
    $("#status").textContent="Scan failed";
    $("#dot").classList.remove("spin", "ok");
    $("#dot").classList.add("bad");
    $("#err").textContent=message;
    $("#err").classList.remove("hidden");
    $("#retry").classList.remove("hidden");
    $("#again").disabled=false;
  }

  function el(tag, cls, text) { const n=document.createElement(tag); if(cls)n.className=cls; if(text!==undefined)n.textContent=text; return n; }

  function render(data, pageChanged = false) {
    ensurePanel();
    if (settingsOpen) void toggleSettings(false);
    panelHidden = false;
    host.style.display = "block";
    minimized = false;
    $(".panel").classList.remove("collapsed");
    $("#min").textContent = "−";

    const warn = $("#staleWarn");
    if (pageChanged) {
      warn.textContent = "⚠ The question on the page changed while scanning. Click Scan Again for the new question.";
      warn.classList.remove("hidden");
    } else {
      warn.classList.add("hidden");
      warn.textContent = "";
    }

    const root=$("#results"); root.replaceChildren();
    const qs=Array.isArray(data.questions)?data.questions: [{question:data.extractedText||"Detected text",options:[],answer:data.answer||"No answer returned.",explanation:""}];
    qs.forEach((q,i)=>{ const block=el("section"); if(qs.length>1) block.append(el("h4",null,`Question ${i+1}`)); block.append(el("div","q",q.question||"Question not detected"));
      if(Array.isArray(q.options)&&q.options.length){const list=el("ol","opts"); q.options.forEach(o=>list.append(el("li",null,String(o)))); block.append(list);}
      block.append(el("h4",null,"Gemini answer"),el("div","answer",q.answer||"No answer returned.")); root.append(block);
    });
    $("#status").textContent=`Answer ready · ${qs.length} question${qs.length===1?"":"s"}`;
    $("#dot").classList.remove("spin", "bad");
    $("#dot").classList.add("ok");
    $("#err").classList.add("hidden");
    $("#retry").classList.add("hidden");
    $("#again").disabled=false;
  }

  function waitForPaint() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function isElementVisible(node) {
    if (!node || node.closest("#ask-gemini-autoscan-host, nav, header, footer, aside, time, [role=navigation], [role=timer], [aria-hidden=true], [class*=palette i], [class*=watermark i], [class*=timer i], [class*=countdown i], [class*=clock i], [id*=timer i], [id*=countdown i]")) return false;
    if (!node.getClientRects().length) return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const opacity = parseFloat(style.opacity || "1");
    if (opacity === 0 || (style.pointerEvents === "none" && opacity < 0.45)) return false;
    return true;
  }

  function hasVisualQuestionContent(domText, optionCount = 0) {
    try {
      if (!domText || domText.length < 40) return true;
      if (optionCount < 2) return true;
      if (/[\uE000-\uF8FF]/.test(domText)) return true;

      if (document.querySelector(".ace_editor, .cm-editor, .CodeMirror, .katex, .MathJax, pre, table, video, iframe")) {
        const block = document.querySelector(".ace_editor, .cm-editor, .CodeMirror, .katex, .MathJax, pre, table, video, iframe");
        if (block && isElementVisible(block)) return true;
      }

      const visuals = document.querySelectorAll("img, canvas, svg");
      for (const v of visuals) {
        if (!isElementVisible(v)) continue;
        if (v.closest("button")) continue;
        const r = v.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const insideQuestion = Boolean(v.closest("label, [role=option], [role=radio], [role=checkbox], [class*=question i], [class*=option i], [class*=choice i], p"));
        if (insideQuestion || (r.width > 36 && r.height > 36)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  function isPageLoading() {
    try {
      const domText = extractRelevantDomText();
      const hasInteractiveQuestion = Boolean(document.querySelector("input[type=radio], input[type=checkbox], [role=radio], [role=checkbox], pre, code"));
      if (hasInteractiveQuestion && domText.length >= 25) return false;
      if (domText.length >= 80) return false;
      const loaders = document.querySelectorAll("[aria-busy=true], .ant-spin-spinning, .MuiCircularProgress-root, [class*=spinner i], [class*=loading i], [class*=loader i]");
      for (const l of loaders) {
        if (!l.closest("#ask-gemini-autoscan-host") && l.getClientRects().length) return true;
      }
      const media = document.querySelectorAll("img, canvas");
      for (const m of media) {
        if (m.closest("#ask-gemini-autoscan-host, nav, header, footer")) continue;
        const r = m.getBoundingClientRect();
        if (r.width > 120 && r.height > 60) return false;
      }
      return domText.length < 20;
    } catch {
      return false;
    }
  }

  async function waitIfPageLoading(maxWaitMs = 1400) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs && isPageLoading()) {
      await new Promise((r) => setTimeout(r, 110));
    }
  }

  function getDomFingerprint(domText) {
    const withoutTimers = (domText || "")
      .replace(/\b(?:time\s*(?:left|remaining)|timer|countdown)\s*:?\s*(?:\d+\s*(?:h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)\s*|\d{1,2}:\d{2}(?::\d{2})?)+/gi, " ")
      .replace(/\bskip\s*\(\s*\d+\s*(?:s|sec|secs)\s*\)/gi, " ")
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ");
    const normalized = withoutTimers.replace(/\s+/g, " ").trim().slice(0, 400);
    return `${location.href}::${normalized}`;
  }

  function extractCodeContext() {
    try {
      const blocks = [];
      const seen = new Set();
      const addBlock = (raw) => {
        const cleaned = (raw || "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
        if (cleaned.length >= 12 && cleaned.length <= 5000 && !seen.has(cleaned)) {
          seen.add(cleaned);
          blocks.push(cleaned);
        }
      };

      for (const container of document.querySelectorAll(".ace_text-layer, .cm-content, .CodeMirror-code, .view-lines")) {
        if (container.closest("#ask-gemini-autoscan-host")) continue;
        const lineNodes = container.querySelectorAll(".ace_line, .cm-line, .CodeMirror-line, .view-line");
        const text = lineNodes.length
          ? [...lineNodes].map(n => n.textContent || "").join("\n")
          : (container.innerText || container.textContent || "");
        addBlock(text);
      }

      for (const pre of document.querySelectorAll("pre, code")) {
        if (pre.closest("#ask-gemini-autoscan-host, .ace_text-layer, .cm-content, .CodeMirror-code, .view-lines")) continue;
        if (pre.tagName === "CODE" && pre.closest("pre")) continue;
        const text = (pre.innerText || pre.textContent || "").trim();
        if (pre.tagName === "PRE" || text.includes("\n") || /[{}();]/.test(text)) addBlock(text);
      }

      const currentCode = blocks.join("\n\n").slice(0, 5000);
      const cacheKey = `askGeminiLastCode:${location.pathname}`;
      if (currentCode) {
        try { sessionStorage.setItem(cacheKey, currentCode); } catch {}
        return `VISIBLE_OR_DOM_CODE:\n${currentCode}`;
      }
      try {
        const cached = sessionStorage.getItem(cacheKey) || "";
        if (cached) {
          return `PREVIOUS_QUIZ_CODE (from an earlier screen of this quiz; ONLY use if the current question refers to "the provided implementation/code" and no code is visible now):\n${cached}`;
        }
      } catch {}
      return "";
    } catch { return ""; }
  }

  const UI_CHROME_RE = /^(?:save\s*&\s*next|previous|next|skip(?:\s*\(\s*\d+\s*s?\s*\))?|submit|mark for review|clear response|submit quiz|end practice|show explanation|practice instructions|cancel|start|leave|continue here|saving\.{0,3}|saved)$/i;

  function cleanOptionText(raw) {
    return (raw || "")
      .replace(/\s*\b(?:saving\.{0,3}|saved)\s*$/i, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function extractStructuredOptions() {
    const options = [];
    const seen = new Set();
    const pushOption = (raw) => {
      const cleaned = cleanOptionText(raw);
      if (cleaned.length >= 1 && cleaned.length <= 500 && !UI_CHROME_RE.test(cleaned) && !seen.has(cleaned)) {
        seen.add(cleaned);
        options.push(cleaned);
      }
    };

    const nativeControls = [...document.querySelectorAll("input[type=radio], input[type=checkbox], [role=radio], [role=checkbox], [role=option]")]
      .filter((el) => isElementVisible(el));
    for (const ctrl of nativeControls) {
      const container = ctrl.closest("label, [role=radio], [role=checkbox], [role=option], li") || ctrl.parentElement;
      const text = ctrl.matches("input")
        ? (ctrl.labels?.[0]?.innerText || container?.innerText || ctrl.getAttribute("aria-label") || "")
        : (ctrl.innerText || ctrl.textContent || "");
      pushOption(text);
    }

    if (options.length < 2) {
      const classOptions = [...document.querySelectorAll("[class*=option i], [class*=choice i]")]
        .filter((el) => isElementVisible(el) && !el.querySelector("[class*=option i], [class*=choice i]"));
      for (const el of classOptions) {
        pushOption(el.innerText || el.textContent || "");
      }
    }

    if (options.length < 2) {
      const optionStartRe = /^[A-H](?:[.):]\s*|(?:\r?\n|\t|\s{2,})\s*)\S/;
      const parseLetterCard = (el) => {
        const text = (el.innerText || "").trim();
        if (!text || text.length > 450) return null;
        const innerLetterMatches = text.match(/(?:^|\n)[A-H](?:[.):]|\r?\n)/g);
        if (innerLetterMatches && innerLetterMatches.length > 1) return null;

        const firstChild = el.firstElementChild;
        const badgeText = (firstChild?.innerText || "").trim();
        if (/^[A-H]$/.test(badgeText) && text.length > badgeText.length + 1) {
          const rest = cleanOptionText(text.slice(badgeText.length));
          if (rest) return { letter: badgeText, body: rest };
        }
        if (optionStartRe.test(text)) {
          const m = text.match(/^([A-H])(?:[.):]\s*|(?:\r?\n|\t|\s{2,})\s*)([\s\S]+)$/);
          if (m) return { letter: m[1], body: cleanOptionText(m[2]) };
        }
        return null;
      };

      const cardCandidates = [...document.querySelectorAll("button, [role=button], [tabindex], div, label, li")]
        .filter((el) => {
          if (!isElementVisible(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 100 || r.height < 18 || r.height > 240) return false;
          if (el.querySelector("button, [role=button]")) return false;
          return Boolean(parseLetterCard(el));
        });

      const distinctLetters = new Set();
      const lettered = [];
      for (const el of cardCandidates) {
        const parsed = parseLetterCard(el);
        if (!parsed) continue;
        if (!distinctLetters.has(parsed.letter)) {
          distinctLetters.add(parsed.letter);
          lettered.push(`${parsed.letter}. ${parsed.body}`);
        }
      }
      if (distinctLetters.has("A") && distinctLetters.has("B")) {
        for (const item of lettered) pushOption(item);
      }
    }

    return options.slice(0, 12);
  }

  function extractDomSnapshot() {
    try {
      const options = extractStructuredOptions();
      const nodes = [...document.querySelectorAll("h1,h2,h3,h4,p,label,li,button,[role=question],[role=option],[role=listitem],[role=checkbox],[role=radio],[draggable=true],[data-rbd-draggable-id],.question,[class*=question i],[class*=option i],[class*=choice i],[class*=step i],[class*=prompt i],[class*=statement i],input[type=radio],input[type=checkbox]")];
      const seen = new Set();
      const lines = [];
      for (const n of nodes) {
        if (!isElementVisible(n)) continue;
        const raw = n.matches("input")
          ? (n.labels?.[0]?.innerText || n.getAttribute("aria-label") || "")
          : (n.innerText || n.textContent || "");
        const text = raw.replace(/\s+/g, " ").trim();
        if (text.length > 1 && text.length < 1200 && !UI_CHROME_RE.test(text) && !seen.has(text)) {
          seen.add(text);
          lines.push(text);
          if (lines.length >= 120) break;
        }
      }
      let checkboxes = [...document.querySelectorAll("input[type=checkbox], [role=checkbox], [aria-checked]")]
        .filter(el => !el.closest("#ask-gemini-autoscan-host") && !el.matches('[role="radio"], input[type="radio"]'));
      if (checkboxes.length < 2) {
        checkboxes = [...document.querySelectorAll("[class*=checkbox i]")]
          .filter(el => !el.closest("#ask-gemini-autoscan-host") && !el.matches('[role="radio"], input[type="radio"], [class*=radio i]') && !el.querySelector("[class*=checkbox i]"));
      }
      if (checkboxes.length >= 2) {
        lines.unshift("QUESTION_UI_HINT: Multi-select checkboxes detected (Select all that apply — evaluate EVERY option independently and list ALL correct options).");
      }
      if (options.length >= 2) {
        lines.push(`DETECTED_OPTIONS (use ONLY these exact options):\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`);
      }
      const codeSection = extractCodeContext();
      if (codeSection) lines.push(codeSection);
      return {
        domText: lines.join("\n").slice(0, 12000),
        optionCount: options.length
      };
    } catch {
      return { domText: "", optionCount: 0 };
    }
  }

  function extractRelevantDomText() {
    return extractDomSnapshot().domText;
  }

  const onKeyDown = (event) => {
    if (!chrome.runtime?.id) {
      window.removeEventListener("keydown", onKeyDown, true);
      return;
    }
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
    if (event.isComposing || event.getModifierState?.("AltGraph")) return;
    const key = (event.key || "").toLowerCase();
    if (event.code === "KeyX" || key === "x") {
      event.preventDefault();
      event.stopPropagation();
      chrome.runtime.sendMessage({ type: "AUTOSCAN_KEY_SCAN" }).catch(() => {});
    } else if (event.code === "KeyS" || key === "s") {
      event.preventDefault();
      event.stopPropagation();
      chrome.runtime.sendMessage({ type: "AUTOSCAN_KEY_TOGGLE" }).catch(() => {});
    }
  };
  window.addEventListener("keydown", onKeyDown, true);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "AUTOSCAN_PING") {
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "AUTOSCAN_PREPARE") {
      currentScanId = msg.scanId || currentScanId;
      currentServer = msg.server || currentServer;
      (async () => {
        await waitIfPageLoading();
        const { domText, optionCount } = extractDomSnapshot();
        const domFingerprint = getDomFingerprint(domText);
        const firstOnly = host?.isConnected ? Boolean($("#firstOnly")?.checked) : firstOnlyPref;
        const needsScreenshot = Boolean(msg.forceScreenshot) || hasVisualQuestionContent(domText, optionCount);
        if (needsScreenshot && host?.isConnected) {
          host.style.display = "none";
          await waitForPaint();
        }
        sendResponse({ domText, domFingerprint, firstOnly, needsScreenshot });
      })();
      return true;
    }
    if (msg?.type === "AUTOSCAN_SCANNING") {
      if (msg.scanId && msg.scanId !== currentScanId) return false;
      ensurePanel();
      if (settingsOpen) void toggleSettings(false);
      panelHidden = false;
      host.style.display = "block";
      minimized = false;
      $(".panel").classList.remove("collapsed");
      $("#min").textContent = "−";
      $("#staleWarn").classList.add("hidden");
      $("#results").replaceChildren();
      setStatus("Generating answer with Gemini…", true);
      armWatchdog(currentScanId);
      return false;
    }
    if (msg?.type === "AUTOSCAN_CHECK_CHANGED") {
      const currentFp = getDomFingerprint(extractRelevantDomText());
      sendResponse({ changed: Boolean(msg.previousFingerprint && currentFp !== msg.previousFingerprint) });
      return false;
    }
    if (msg?.type === "AUTOSCAN_RESULT") {
      if (msg.scanId && msg.scanId !== currentScanId) return false;
      clearWatchdog();
      lastCapturedFingerprint = msg.capturedFingerprint || "";
      const currentFp = getDomFingerprint(extractRelevantDomText());
      const changed = Boolean(msg.capturedFingerprint && currentFp && currentFp !== msg.capturedFingerprint);
      render(msg.result, changed);
      return false;
    }
    if (msg?.type === "AUTOSCAN_TOGGLE_VISIBILITY") {
      togglePanelVisibility();
      return false;
    }
    if (msg?.type === "AUTOSCAN_ERROR") {
      if (msg.scanId && currentScanId && msg.scanId !== currentScanId) return false;
      clearWatchdog();
      showError(msg.error || "Unable to start scan on this page.");
      return false;
    }
  });
})();
