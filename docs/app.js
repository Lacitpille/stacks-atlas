(function () {
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const stacksBaseUrl = "https://stacks.math.columbia.edu";
  const renderPageVersion = "20260310c";
  const maxDirectoryDepth = 3;
  const staticIndexUrl = `./data/stacks_index.json?v=${encodeURIComponent(renderPageVersion)}`;
  const storageKeys = {
    labelMode: "stacks-label-mode",
    maxBuildDepth: "stacks-max-build-depth",
    nodeLimit: "stacks-node-limit",
    graphZoom: "stacks-graph-zoom"
  };
  const defaultContentMeta = "The selected node's rendered content will appear here.";
  const defaultContentMessage = "Select a graph node to load its rendered content.";
  const labelModeOptions = [
    { value: "name", label: "name" },
    { value: "tag", label: "tag" }
  ];
  const nodeLimitOptions = [
    { value: "150", label: "150" },
    { value: "300", label: "300" },
    { value: "600", label: "600" },
    { value: "all", label: "all" }
  ];
  const graphZoomStep = 1.18;

  const refs = {
    searchInput: document.getElementById("searchInput"),
    searchMeta: document.getElementById("searchMeta"),
    searchResults: document.getElementById("searchResults"),
    breadcrumb: document.getElementById("breadcrumb"),
    currentSummary: document.getElementById("currentSummary"),
    nodeSummary: document.getElementById("nodeSummary"),
    homeBtn: document.getElementById("homeBtn"),
    upBtn: document.getElementById("upBtn"),
    mainTitle: document.getElementById("mainTitle"),
    mainSubtitle: document.getElementById("mainSubtitle"),
    viewControls: document.getElementById("viewControls"),
    directoryView: document.getElementById("directoryView"),
    graphView: document.getElementById("graphView"),
    graphStats: document.getElementById("graphStats"),
    graphCanvasWrap: document.getElementById("graphCanvasWrap"),
    graphSvg: document.getElementById("graphSvg"),
    graphEmpty: document.getElementById("graphEmpty"),
    nodeContentPanel: document.getElementById("nodeContentPanel"),
    nodeContentMeta: document.getElementById("nodeContentMeta"),
    nodeContentBody: document.getElementById("nodeContentBody"),
    nodeContentLink: document.getElementById("nodeContentLink")
  };

  function readStoredNumber(key, fallback, options = {}) {
    const { min = -Infinity, max = Infinity, round = false } = options;
    const stored = Number(window.localStorage.getItem(key));
    if (!Number.isFinite(stored)) return fallback;
    const clamped = clamp(stored, min, max);
    return round ? Math.round(clamped) : clamped;
  }

  function readStoredNodeLimit() {
    const stored = window.localStorage.getItem(storageKeys.nodeLimit);
    if (!stored) return 300;
    if (stored === "all") return Infinity;
    const parsed = Number(stored);
    return Number.isFinite(parsed) ? parsed : 300;
  }

  const state = {
    itemsByTag: new Map(),
    rootTags: [],
    currentTag: null,
    currentView: "directory",
    selectedNodeTag: null,
    detailTag: null,
    labelMode: window.localStorage.getItem(storageKeys.labelMode) || "name",
    maxBuildDepth: readStoredNumber(storageKeys.maxBuildDepth, 5, { min: 1, round: true }),
    nodeLimit: readStoredNodeLimit(),
    graphZoom: readStoredNumber(storageKeys.graphZoom, 1, { min: 0.01, max: 5 }),
    graphCache: new Map(),
    lastVisibleGraph: null,
    graphvizPromise: null,
    graphviz: null,
    graphRenderToken: 0,
    graphBaseWidth: 0,
    graphBaseHeight: 0,
    routeLock: false,
    contentCache: new Map(),
    contentShardCache: new Map(),
    dataReady: false,
    dataSource: "static",
    transform: { x: 0, y: 0 },
    pointer: {
      active: false,
      pointerId: null,
      startX: 0,
      startY: 0,
      originX: 0,
      originY: 0,
      dragMoved: false
    }
  };

  function savePreferences() {
    window.localStorage.setItem(storageKeys.labelMode, state.labelMode);
    window.localStorage.setItem(storageKeys.maxBuildDepth, String(state.maxBuildDepth));
    window.localStorage.setItem(storageKeys.nodeLimit, state.nodeLimit === Infinity ? "all" : String(state.nodeLimit));
    window.localStorage.setItem(storageKeys.graphZoom, String(state.graphZoom));
  }

  function normalizeText(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function titleCase(value) {
    if (!value) return "Item";
    return String(value)
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
      .join(" ");
  }

  function itemLabel(item) {
    if (!item) return "";
    const name = String(item.name || "").trim();
    if (name) return name;
    const typeName = titleCase(item.type);
    return item.reference ? `${typeName} ${item.reference}` : `${typeName} ${item.tag}`;
  }

  function graphLabel(item) {
    return state.labelMode === "tag" ? item.tag : itemLabel(item);
  }

  function secondaryLine(item) {
    if (!item) return "";
    const bits = [];
    if (item.reference) bits.push(`reference ${item.reference}`);
    if (item.type) bits.push(item.type);
    bits.push(`tag ${item.tag}`);
    return bits.join(" | ");
  }

  function compareItems(left, right) {
    const leftRef = normalizeText(left && left.reference);
    const rightRef = normalizeText(right && right.reference);
    if (leftRef && rightRef) {
      const refDiff = collator.compare(left.reference, right.reference);
      if (refDiff !== 0) return refDiff;
    } else if (leftRef || rightRef) {
      return leftRef ? -1 : 1;
    }
    return collator.compare(itemLabel(left), itemLabel(right));
  }

  function getItem(tag) {
    return tag ? state.itemsByTag.get(tag) || null : null;
  }

  function getDetailItem() {
    return getItem(state.detailTag || state.selectedNodeTag);
  }

  function setGraphSelection(tag) {
    state.selectedNodeTag = tag;
    state.detailTag = tag;
  }

  function resolveApiContentUrl(item) {
    if (!item) return "";
    return item.apiContentUrl || `${stacksBaseUrl}/data/tag/${encodeURIComponent(item.tag)}/content/full`;
  }

  function contentShardId(tag) {
    return String(tag || "").slice(0, 2).toUpperCase();
  }

  function resolveStaticContentShardUrl(tag) {
    return `./data/content/${encodeURIComponent(contentShardId(tag))}.json?v=${encodeURIComponent(renderPageVersion)}`;
  }

  function resolveTagUrl(item) {
    if (!item) return "";
    return `${stacksBaseUrl}/tag/${encodeURIComponent(item.tag)}`;
  }

  function resolveFetchedContentBaseUrl(sourceUrl) {
    const raw = String(sourceUrl || "").trim();
    if (!raw) return `${stacksBaseUrl}/`;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (/^(?:\.\/)?data\/content\/[0-9A-Z]{2}\.json/i.test(raw) || /^\/data\/content\/[0-9A-Z]{2}\.json/i.test(raw)) {
      return `${stacksBaseUrl}/`;
    }

    try {
      return new URL(raw, stacksBaseUrl).href;
    } catch (error) {
      return `${stacksBaseUrl}/`;
    }
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function createDependencyEdge(source, target) {
    return { source, target, id: `${source}->${target}` };
  }

  function buildAdjacency(tags, edges) {
    const incoming = new Map();
    const outgoing = new Map();
    Array.from(tags).forEach((tag) => {
      incoming.set(tag, []);
      outgoing.set(tag, []);
    });
    edges.forEach((edge) => {
      if (incoming.has(edge.target)) incoming.get(edge.target).push(edge.source);
      if (outgoing.has(edge.source)) outgoing.get(edge.source).push(edge.target);
    });
    return { incoming, outgoing };
  }

  function breadthFirstDistances(startTag, getNeighbors) {
    const distances = new Map([[startTag, 0]]);
    const queue = [startTag];

    while (queue.length) {
      const current = queue.shift();
      const currentDistance = distances.get(current) || 0;
      getNeighbors(current).forEach((nextTag) => {
        if (distances.has(nextTag)) return;
        distances.set(nextTag, currentDistance + 1);
        queue.push(nextTag);
      });
    }

    return distances;
  }

  function traverseAdjacency(startTag, adjacency, edgeIdFor) {
    const nodes = new Set();
    const edges = edgeIdFor ? new Set() : null;
    const queue = [startTag];

    while (queue.length) {
      const current = queue.shift();
      (adjacency.get(current) || []).forEach((nextTag) => {
        if (edges) edges.add(edgeIdFor(current, nextTag));
        if (nodes.has(nextTag)) return;
        nodes.add(nextTag);
        queue.push(nextTag);
      });
    }

    return { nodes, edges };
  }

  function resetIndexState() {
    state.itemsByTag.clear();
    state.rootTags = [];
    state.currentTag = null;
    state.currentView = "directory";
    state.selectedNodeTag = null;
    state.detailTag = null;
    state.graphCache.clear();
    state.lastVisibleGraph = null;
    state.contentCache.clear();
    state.contentShardCache.clear();
  }

  function buildIndex(records) {
    resetIndexState();
    (Array.isArray(records) ? records : []).forEach((record) => {
      state.itemsByTag.set(record.tag, {
        tag: record.tag,
        parent: record.parent,
        depth: record.depth ?? 0,
        type: record.type || "unknown",
        reference: record.reference || "",
        name: record.name || "",
        apiContentUrl: record.apiContentUrl || "",
        deps: Array.isArray(record.deps) ? record.deps.filter((tag) => typeof tag === "string" && tag) : [],
        children: [],
        visibleChildren: [],
        isLeaf: false,
        opensGraph: false,
        searchBlob: ""
      });
    });

    state.itemsByTag.forEach((item) => {
      if (item.parent && state.itemsByTag.has(item.parent)) {
        state.itemsByTag.get(item.parent).children.push(item.tag);
      }
    });

    state.itemsByTag.forEach((item) => {
      item.children.sort((left, right) => compareItems(getItem(left), getItem(right)));
      item.visibleChildren = item.children.filter((childTag) => {
        const child = getItem(childTag);
        return child && child.depth <= maxDirectoryDepth;
      });
      item.isLeaf = item.children.length === 0;
      item.opensGraph = item.depth >= maxDirectoryDepth || item.visibleChildren.length === 0;
      item.searchBlob = normalizeText([item.tag, item.reference, item.name, item.type, itemLabel(item)].join(" "));
    });

    state.rootTags = Array.from(state.itemsByTag.values())
      .filter((item) => !item.parent || !state.itemsByTag.has(item.parent))
      .sort(compareItems)
      .map((item) => item.tag);
  }

  function renderAppStatus(title, message) {
    refs.mainTitle.textContent = title;
    refs.mainSubtitle.textContent = message;
    refs.mainSubtitle.hidden = !message;
    refs.currentSummary.className = "summary-card empty-state";
    refs.currentSummary.textContent = message;
    refs.nodeSummary.className = "summary-card empty-state";
    refs.nodeSummary.textContent = "Static data is still loading.";
    refs.breadcrumb.innerHTML = "";
    refs.searchMeta.textContent = message;
    refs.searchResults.className = "search-results empty";
    refs.searchResults.textContent = "";
    refs.directoryView.innerHTML = `<div class="empty-state">${escapeHtml(message)}</div>`;
    refs.graphView.classList.add("hidden");
    refs.directoryView.classList.remove("hidden");
    resetSelectedContent();
  }

  async function fetchJson(url) {
    const response = await fetch(url, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store"
    });
    const rawText = await response.text();
    let payload = null;
    try {
      payload = rawText ? JSON.parse(rawText) : null;
    } catch (error) {
    }
    if (!response.ok) {
      const message = payload && typeof payload.error === "string"
        ? payload.error
        : `HTTP ${response.status}`;
      throw new Error(message);
    }
    if (!payload || typeof payload !== "object") {
      throw new Error("The API returned an invalid JSON payload.");
    }
    return payload;
  }

  async function loadStaticIndex() {
    state.dataReady = false;
    renderAppStatus("Loading data...", "Fetching the static Stacks index bundle.");
    try {
      const payload = await fetchJson(staticIndexUrl);
      const records = Array.isArray(payload.items) ? payload.items : [];
      if (!records.length) throw new Error("The static index did not contain any items.");
      buildIndex(records);
      state.dataReady = true;
      restoreRoute();
    } catch (error) {
      renderAppStatus(
        "Static data failed",
        `Unable to load ./data/stacks_index.json. ${error && error.message ? error.message : error}`
      );
    }
  }

  function getLineage(tag) {
    if (!tag) return [];
    const lineage = [];
    let cursor = getItem(tag);
    while (cursor) {
      lineage.push(cursor.tag);
      cursor = cursor.parent ? getItem(cursor.parent) : null;
    }
    return lineage.reverse();
  }

  function currentDirectoryChildren() {
    if (!state.currentTag) return state.rootTags.map(getItem).filter(Boolean);
    const current = getItem(state.currentTag);
    return current ? current.visibleChildren.map(getItem).filter(Boolean) : [];
  }

  function resolveNavigationView(item, preferredView) {
    if (!item) return "directory";
    if (preferredView === "directory" && item.opensGraph) return "graph";
    if (preferredView === "graph" || preferredView === "directory") return preferredView;
    return item.opensGraph ? "graph" : "directory";
  }

  function navigateTo(tag, forceView) {
    if (!tag) {
      state.currentTag = null;
      state.currentView = "directory";
      setGraphSelection(null);
      state.lastVisibleGraph = null;
      render();
      syncRoute();
      return;
    }

    const item = getItem(tag);
    if (!item) return;
    state.currentTag = tag;
    state.currentView = resolveNavigationView(item, forceView);
    setGraphSelection(state.currentView === "graph" ? tag : null);
    state.lastVisibleGraph = null;
    render();
    syncRoute();
  }

  function syncRoute() {
    const parts = [];
    if (state.currentTag) parts.push(`tag=${encodeURIComponent(state.currentTag)}`);
    if (state.currentTag) parts.push(`view=${state.currentView}`);
    const nextHash = parts.length ? `#${parts.join("&")}` : "#home";
    if (window.location.hash === nextHash) return;
    state.routeLock = true;
    window.location.hash = nextHash;
    window.setTimeout(() => {
      state.routeLock = false;
    }, 0);
  }

  function restoreRoute() {
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash || hash === "home") {
      navigateTo(null);
      return;
    }
    const params = new URLSearchParams(hash);
    const tag = params.get("tag");
    const view = params.get("view");
    if (tag && getItem(tag)) {
      navigateTo(tag, view === "graph" || view === "directory" ? view : undefined);
      return;
    }
    navigateTo(null);
  }

  function bindEvents() {
    refs.homeBtn.addEventListener("click", () => navigateTo(null));
    refs.upBtn.addEventListener("click", () => {
      const current = getItem(state.currentTag);
      navigateTo(current && current.parent ? current.parent : null, "directory");
    });

    refs.searchInput.addEventListener("input", renderSearchResults);
    refs.searchInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const results = searchItems(refs.searchInput.value);
      if (!results.length) return;
      event.preventDefault();
      navigateTo(results[0].tag);
    });

    window.addEventListener("hashchange", () => {
      if (!state.routeLock) restoreRoute();
    });

    refs.graphSvg.addEventListener("pointerdown", handleGraphPointerDown);
    refs.graphSvg.addEventListener("pointermove", handleGraphPointerMove);
    refs.graphSvg.addEventListener("pointerup", handleGraphPointerUp);
    refs.graphSvg.addEventListener("pointercancel", handleGraphPointerCancel);
    refs.graphSvg.addEventListener("wheel", handleGraphWheel, { passive: false });

    window.addEventListener("resize", () => {
      if (state.currentView === "graph" && state.lastVisibleGraph) {
        applyGraphZoom();
      }
    });

    window.addEventListener("mathjax-ready", () => {
      if (!refs.nodeContentPanel || refs.nodeContentPanel.classList.contains("hidden")) return;
      if (!refs.nodeContentBody || !refs.nodeContentBody.querySelector(".api-content-html")) return;
      typesetNodeContent();
    });
  }

  function searchItems(query) {
    const normalized = normalizeText(query);
    if (!normalized) return [];
    const tokens = normalized.split(" ").filter(Boolean);
    const results = [];

    state.itemsByTag.forEach((item) => {
      let score = 0;
      const tag = normalizeText(item.tag);
      const reference = normalizeText(item.reference);
      const name = normalizeText(item.name);
      const label = normalizeText(itemLabel(item));

      if (tag === normalized) score += 3000;
      else if (tag.startsWith(normalized)) score += 1800;
      else if (tag.includes(normalized)) score += 900;

      if (reference === normalized) score += 2400;
      else if (reference.startsWith(normalized)) score += 1000;
      else if (reference.includes(normalized)) score += 520;

      if (name === normalized) score += 2200;
      else if (name.startsWith(normalized)) score += 1400;
      else if (name.includes(normalized)) score += 860;

      if (label.startsWith(normalized)) score += 700;
      if (tokens.length && tokens.every((token) => item.searchBlob.includes(token))) score += tokens.length * 120;

      if (score > 0) results.push({ item, score });
    });

    return results
      .sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        if (left.item.depth !== right.item.depth) return left.item.depth - right.item.depth;
        return compareItems(left.item, right.item);
      })
      .slice(0, 24)
      .map((entry) => entry.item);
  }

  function renderSearchResults() {
    const query = refs.searchInput.value;
    const results = searchItems(query);

    if (!query.trim()) {
      refs.searchMeta.textContent = `Start typing to match directory nodes or graph entries up to depth ${maxDirectoryDepth}.`;
      refs.searchResults.className = "search-results empty";
      refs.searchResults.textContent = "No results yet";
      return;
    }

    refs.searchMeta.textContent = results.length
      ? `Found ${results.length} matches. Press Enter to open the first result.`
      : "No matches found.";
    if (!results.length) {
      refs.searchResults.className = "search-results empty";
      refs.searchResults.textContent = "No matching directories or entries.";
      return;
    }

    refs.searchResults.className = "search-results";
    refs.searchResults.innerHTML = "";
    results.forEach((item) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "search-result";
      button.innerHTML = `
        <strong>${escapeHtml(itemLabel(item))}</strong>
        <div class="muted-line">${escapeHtml(secondaryLine(item))}</div>
        <div class="pill-row">
          <span class="meta-pill">${item.opensGraph ? "graph" : "directory"}</span>
          <span class="meta-pill">depth ${escapeHtml(String(item.depth))}</span>
        </div>
      `;
      button.addEventListener("click", () => navigateTo(item.tag));
      refs.searchResults.appendChild(button);
    });
  }

  function render() {
    renderBreadcrumb();
    renderHeader();
    renderCurrentSummary();
    renderDetailPanels();
    renderSearchResults();

    if (state.currentView === "graph") {
      refs.directoryView.classList.add("hidden");
      refs.graphView.classList.remove("hidden");
      renderGraph();
    } else {
      refs.graphView.classList.add("hidden");
      refs.directoryView.classList.remove("hidden");
      renderDirectory();
    }
  }

  function renderDetailPanels() {
    renderNodeSummary();
    renderSelectedContent();
  }

  function renderBreadcrumb() {
    refs.breadcrumb.innerHTML = "";
    const home = document.createElement("button");
    home.type = "button";
    home.className = "breadcrumb-item";
    home.textContent = "Top Level";
    home.addEventListener("click", () => navigateTo(null));
    refs.breadcrumb.appendChild(home);

    getLineage(state.currentTag).forEach((tag, index, all) => {
      const item = getItem(tag);
      if (!item) return;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `breadcrumb-item${index === all.length - 1 ? " current" : ""}`;
      chip.textContent = itemLabel(item);
      chip.addEventListener("click", () => navigateTo(tag, item.opensGraph ? "graph" : "directory"));
      refs.breadcrumb.appendChild(chip);
    });
  }

  function renderHeader() {
    const current = getItem(state.currentTag);
    const isGraphView = state.currentView === "graph";
    document.body.classList.toggle("graph-focus-mode", isGraphView);
    refs.homeBtn.disabled = !current;
    refs.upBtn.disabled = !current;

    if (!current) {
      refs.mainTitle.textContent = "Top Level";
      refs.mainSubtitle.textContent = `Browse ${state.rootTags.length} top-level parts, then drill into chapters, sections, and subsections before opening dependency graphs.`;
    } else if (state.currentView === "directory") {
      refs.mainTitle.textContent = itemLabel(current);
      refs.mainSubtitle.textContent = `This directory contains ${current.visibleChildren.length} items.`;
    } else {
      refs.mainTitle.textContent = itemLabel(current);
      refs.mainSubtitle.textContent = "";
    }
    refs.mainSubtitle.hidden = !refs.mainSubtitle.textContent;

    renderViewControls();
  }

  function createControlGroup(labelText, options = {}) {
    const element = document.createElement(options.tagName || "div");
    element.className = options.className || "control-group";
    const label = document.createElement("span");
    label.className = "control-label";
    label.textContent = labelText;
    element.appendChild(label);
    return element;
  }

  function createSegmentedControl(entries) {
    const segmented = document.createElement("div");
    segmented.className = "segmented";
    entries.forEach((entry) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = entry.label;
      button.className = entry.active ? "active" : "";
      button.addEventListener("click", entry.onClick);
      segmented.appendChild(button);
    });
    return segmented;
  }

  function buildLabelModeControl() {
    const group = createControlGroup("Node Label");
    group.appendChild(createSegmentedControl(labelModeOptions.map((entry) => ({
      label: entry.label,
      active: state.labelMode === entry.value,
      onClick: () => {
        if (state.labelMode === entry.value) return;
        state.labelMode = entry.value;
        state.lastVisibleGraph = null;
        savePreferences();
        renderGraph();
      }
    }))));
    return group;
  }

  function buildDepthControl(maxAvailableDepth, effectiveDepth) {
    const group = createControlGroup("Build Depth", { tagName: "label", className: "control-group range-control" });
    const depthInput = document.createElement("input");
    depthInput.type = "range";
    depthInput.className = "depth-slider";
    depthInput.min = "1";
    depthInput.max = String(maxAvailableDepth);
    depthInput.step = "1";
    depthInput.value = String(effectiveDepth);

    const depthValue = document.createElement("span");
    depthValue.className = "control-value";
    depthValue.textContent = `${effectiveDepth} / ${maxAvailableDepth}`;

    depthInput.addEventListener("input", () => {
      const nextDepth = Number(depthInput.value);
      depthValue.textContent = `${nextDepth} / ${maxAvailableDepth}`;
      updateMaxBuildDepth(nextDepth, { preserveControls: true });
    });

    group.append(depthInput, depthValue);
    return group;
  }

  function buildNodeLimitControl() {
    const group = createControlGroup("Node Limit", { tagName: "label" });
    const limitSelect = document.createElement("select");
    nodeLimitOptions.forEach((entry) => {
      const option = document.createElement("option");
      option.value = entry.value;
      option.textContent = entry.label;
      limitSelect.appendChild(option);
    });
    limitSelect.value = state.nodeLimit === Infinity ? "all" : String(state.nodeLimit);
    limitSelect.addEventListener("change", () => {
      state.nodeLimit = limitSelect.value === "all" ? Infinity : Number(limitSelect.value);
      state.lastVisibleGraph = null;
      savePreferences();
      renderGraph();
    });
    group.appendChild(limitSelect);
    return group;
  }

  function buildZoomControl() {
    const group = createControlGroup("Zoom");
    group.appendChild(createSegmentedControl([
      { label: "-", active: false, onClick: () => updateGraphZoom(state.graphZoom / graphZoomStep) },
      { label: `${Math.round(state.graphZoom * 100)}%`, active: true, onClick: () => updateGraphZoom(1) },
      { label: "+", active: false, onClick: () => updateGraphZoom(state.graphZoom * graphZoomStep) }
    ]));
    return group;
  }

  function renderViewControls() {
    refs.viewControls.innerHTML = "";
    if (state.currentView !== "graph") return;
    const currentMeta = state.currentTag ? getGraphMeta(state.currentTag) : null;
    const maxAvailableDepth = currentMeta
      ? graphMetaMaxDepth(currentMeta)
      : Math.max(5, state.maxBuildDepth);
    const effectiveDepth = Math.min(Math.max(1, state.maxBuildDepth), maxAvailableDepth);

    refs.viewControls.append(
      buildLabelModeControl(),
      buildDepthControl(maxAvailableDepth, effectiveDepth),
      buildNodeLimitControl(),
      buildZoomControl()
    );
  }

  function renderCurrentSummary() {
    const current = getItem(state.currentTag);
    if (!current) {
      refs.currentSummary.className = "summary-card";
      refs.currentSummary.innerHTML = `
        <div class="summary-title">Top Level</div>
        <div class="summary-subtitle">There are ${state.rootTags.length} top-level parts. Open a branch to drill down to depth 3, then switch into dependency graphs.</div>
        <div class="pill-row">
          <span class="meta-pill">total nodes ${state.itemsByTag.size}</span>
          <span class="meta-pill">top-level parts ${state.rootTags.length}</span>
        </div>
      `;
      return;
    }

    const lineage = getLineage(current.tag);
    refs.currentSummary.className = "summary-card";
    refs.currentSummary.innerHTML = `
      <div class="summary-title">${escapeHtml(itemLabel(current))}</div>
      <div class="summary-subtitle">${escapeHtml(secondaryLine(current))}</div>
      <div class="pill-row">
        <span class="meta-pill">depth ${current.depth}</span>
        <span class="meta-pill">path ${lineage.length}</span>
        <span class="meta-pill">${current.opensGraph ? "graph entry" : `children ${current.visibleChildren.length}`}</span>
      </div>
    `;
  }

  function renderNodeSummary() {
    const detail = getDetailItem();
    if (!detail || state.currentView !== "graph") {
      refs.nodeSummary.className = "summary-card empty-state";
      refs.nodeSummary.textContent = "Click a graph node to see its details.";
      return;
    }

    const actionLabel = detail.opensGraph ? "Open graph" : "Open directory";
    refs.nodeSummary.className = "summary-card";
    refs.nodeSummary.innerHTML = `
      <div class="summary-title">${escapeHtml(itemLabel(detail))}</div>
      <div class="summary-subtitle">${escapeHtml(secondaryLine(detail))}</div>
      <div class="pill-row">
        <span class="meta-pill">${detail.opensGraph ? "graph entry" : "directory"}</span>
        <span class="meta-pill">children ${detail.visibleChildren.length}</span>
        <span class="meta-pill">deps ${detail.deps.length}</span>
      </div>
      <div class="summary-actions">
        <button id="openSelectedBtn" type="button">${actionLabel}</button>
        <a class="secondary-btn link-btn" href="${escapeHtml(resolveApiContentUrl(detail))}" target="_blank" rel="noopener noreferrer">Open content</a>
        <a class="secondary-btn link-btn" href="${escapeHtml(resolveTagUrl(detail))}" target="_blank" rel="noopener noreferrer">Open tag page</a>
      </div>
    `;

    const button = document.getElementById("openSelectedBtn");
    if (button) {
      button.addEventListener("click", () => navigateTo(detail.tag, detail.opensGraph ? "graph" : "directory"));
    }
  }

  const proseInlineMathStopWords = new Set([
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "if", "in", "into", "is",
    "it", "of", "on", "or", "than", "that", "the", "their", "then", "these", "this", "those", "to",
    "was", "were", "which", "while", "with"
  ]);

  function isProbablyPlainTextInlineMath(value) {
    const inner = String(value || "").replace(/\s+/g, " ").trim();
    if (!inner || inner.length < 24) return false;
    if (/[\\{}_^=<>+\-*/|\[\]$]/.test(inner)) return false;
    const words = inner.match(/[A-Za-z]{2,}/g) || [];
    if (words.length < 5) return false;

    let stopWordCount = 0;
    for (const word of words) {
      if (proseInlineMathStopWords.has(word.toLowerCase())) {
        stopWordCount += 1;
        if (stopWordCount >= 2) break;
      }
    }

    return stopWordCount >= 2 || inner.includes(",");
  }

  function replaceFalseInlineMathText(text) {
    const source = String(text || "");
    if (!source.includes("\\(") || !source.includes("\\)")) return source;

    let cursor = 0;
    let output = "";

    while (cursor < source.length) {
      const openIndex = source.indexOf("\\(", cursor);
      if (openIndex < 0) {
        output += source.slice(cursor);
        break;
      }

      const closeIndex = source.indexOf("\\)", openIndex + 2);
      if (closeIndex < 0) {
        output += source.slice(cursor);
        break;
      }

      const inner = source.slice(openIndex + 2, closeIndex);
      output += source.slice(cursor, openIndex);
      output += isProbablyPlainTextInlineMath(inner) ? `(${inner})` : source.slice(openIndex, closeIndex + 2);
      cursor = closeIndex + 2;
    }

    return output;
  }

  function unwrapFalseInlineMathDelimiters(root) {
    if (!root || typeof document === "undefined" || typeof NodeFilter === "undefined") return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const text = node && node.nodeValue;
        const parent = node && node.parentElement;
        if (!text || !text.includes("\\(") || !text.includes("\\)")) return NodeFilter.FILTER_REJECT;
        if (parent && parent.closest("script, style, textarea, pre, code")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const textNodes = [];
    while (walker.nextNode()) {
      textNodes.push(walker.currentNode);
    }

    textNodes.forEach((node) => {
      const nextValue = replaceFalseInlineMathText(node.nodeValue);
      if (nextValue !== node.nodeValue) node.nodeValue = nextValue;
    });
  }

  function normalizeFetchedContent(rawText, contentType, sourceUrl) {
    const trimmed = String(rawText || "").trim();
    if (!trimmed) return "";

    if (/application\/json/i.test(contentType || "")) {
      try {
        const payload = JSON.parse(trimmed);
        if (typeof payload === "string") return normalizeFetchedContent(payload, "text/html", sourceUrl);
        if (payload && typeof payload.html === "string") return normalizeFetchedContent(payload.html, "text/html", sourceUrl);
        if (payload && typeof payload.content === "string") return normalizeFetchedContent(payload.content, "text/html", sourceUrl);
      } catch (error) {
      }
    }

    const parsed = new DOMParser().parseFromString(trimmed, "text/html");
    const resolvedSourceUrl = resolveFetchedContentBaseUrl(sourceUrl);
    parsed.querySelectorAll("script, style, link, meta, title").forEach((node) => node.remove());

    parsed.querySelectorAll("a[href]").forEach((link) => {
      const href = link.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      try {
        link.setAttribute("href", new URL(href, resolvedSourceUrl).href);
      } catch (error) {
      }
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    });

    parsed.querySelectorAll("img[src]").forEach((image) => {
      const src = image.getAttribute("src");
      if (!src) return;
      try {
        image.setAttribute("src", new URL(src, resolvedSourceUrl).href);
      } catch (error) {
      }
      image.setAttribute("loading", "lazy");
    });

    unwrapFalseInlineMathDelimiters(parsed.body || parsed);

    return (parsed.body ? parsed.body.innerHTML : trimmed).trim();
  }

  async function loadContentShard(tag) {
    const shardId = contentShardId(tag);
    if (state.contentShardCache.has(shardId)) return state.contentShardCache.get(shardId);

    const promise = fetchJson(resolveStaticContentShardUrl(tag))
      .then((payload) => payload && typeof payload === "object" ? payload : {})
      .catch((error) => {
        state.contentShardCache.delete(shardId);
        throw error;
      });

    state.contentShardCache.set(shardId, promise);
    return promise;
  }

  function typesetNodeContent() {
    if (!refs.nodeContentBody) return;
    if (!window.MathJax || typeof window.MathJax.typesetPromise !== "function") return;
    if (typeof window.MathJax.typesetClear === "function") {
      try {
        window.MathJax.typesetClear([refs.nodeContentBody]);
      } catch (error) {
        console.error("MathJax typesetClear failed", error);
      }
    }
    window.MathJax.typesetPromise([refs.nodeContentBody]).catch((error) => {
      console.error("MathJax typeset failed for node content", error, refs.nodeContentBody.innerHTML);
    });
  }

  function refreshSelectedContentFor(tag) {
    const activeDetail = getDetailItem();
    if (activeDetail && activeDetail.tag === tag) renderSelectedContent();
  }

  function setNodeContentBody(className, options = {}) {
    refs.nodeContentBody.className = className;
    if (Object.prototype.hasOwnProperty.call(options, "text")) {
      refs.nodeContentBody.textContent = options.text;
      return;
    }
    refs.nodeContentBody.innerHTML = options.html || "";
  }

  function resetSelectedContent() {
    refs.nodeContentPanel.classList.add("hidden");
    refs.nodeContentLink.setAttribute("href", "#");
    refs.nodeContentMeta.textContent = defaultContentMeta;
    setNodeContentBody("node-content-body empty-state", { text: defaultContentMessage });
  }

  function renderLoadingContent(detail, sourceLabel) {
    const suffix = sourceLabel ? ` via ${escapeHtml(sourceLabel)}` : "";
    setNodeContentBody("node-content-body loading", {
      html: `<div class="empty-state">Loading ${escapeHtml(itemLabel(detail))}${suffix}...</div>`
    });
  }

  function renderReadyContent(html) {
    setNodeContentBody("node-content-body", {
      html: html
        ? `<article class="api-content-html">${html}</article>`
        : `<div class="empty-state">The API returned empty content.</div>`
    });
    if (html) typesetNodeContent();
  }

  function renderFallbackContent(detail, message) {
    const fallbackUrl = resolveTagUrl(detail);
    const fallbackLabel = "official tag page";
    setNodeContentBody("node-content-body", {
      html: `
        <div class="empty-state">Inline fetch failed (${escapeHtml(message || "unknown error")}). Showing the ${escapeHtml(fallbackLabel)} below instead.</div>
        <iframe class="api-content-frame" src="${escapeHtml(fallbackUrl)}" loading="lazy" referrerpolicy="no-referrer"></iframe>
      `
    });
  }

  async function ensureSelectedContent(detail) {
    if (!detail) return;
    const current = state.contentCache.get(detail.tag);
    if (current && (current.status === "loading" || current.status === "ready" || current.status === "iframe")) return;

    state.contentCache.set(detail.tag, { status: "loading", sourceLabel: "static shard" });
    renderSelectedContent();

    try {
      const shard = await loadContentShard(detail.tag);
      const rawHtml = shard && typeof shard[detail.tag] === "string" ? shard[detail.tag] : "";
      const html = rawHtml
        ? normalizeFetchedContent(rawHtml, "text/html", resolveStaticContentShardUrl(detail.tag))
        : "";
      state.contentCache.set(detail.tag, { status: "ready", html, sourceLabel: "static shard" });
      refreshSelectedContentFor(detail.tag);
    } catch (error) {
      state.contentCache.set(detail.tag, {
        status: "iframe",
        message: error instanceof Error ? error.message : String(error || "Failed to load static content.")
      });
      refreshSelectedContentFor(detail.tag);
    }
  }

  function renderSelectedContent() {
    const detail = getDetailItem();
    if (!refs.nodeContentPanel || !refs.nodeContentBody || !refs.nodeContentMeta || !refs.nodeContentLink) return;

    if (!detail || state.currentView !== "graph") {
      resetSelectedContent();
      return;
    }

    refs.nodeContentPanel.classList.remove("hidden");
    refs.nodeContentLink.setAttribute("href", resolveTagUrl(detail));
    refs.nodeContentMeta.textContent = `${itemLabel(detail)} | ${detail.tag}`;

    const cached = state.contentCache.get(detail.tag);
    if (!cached) {
      setNodeContentBody("node-content-body loading", {
        html: `<div class="empty-state">Loading rendered content...</div>`
      });
      ensureSelectedContent(detail);
      return;
    }

    if (cached.status === "loading") {
      renderLoadingContent(detail, cached.sourceLabel);
      return;
    }

    if (cached.status === "ready") {
      renderReadyContent(cached.html);
      return;
    }

    renderFallbackContent(detail, cached.message);
  }

  function renderDirectory() {
    const current = getItem(state.currentTag);
    const children = currentDirectoryChildren();
    const title = current ? `Children of ${itemLabel(current)}` : "Top Level";
    const description = current
      ? `Click a child item to keep drilling down. Directory navigation stops at depth ${maxDirectoryDepth}; deeper items open the dependency graph directly.`
      : `Start from the ${state.rootTags.length} top-level parts and drill down to depth ${maxDirectoryDepth}, where entries open the dependency graph view.`;

    refs.directoryView.innerHTML = `
      <div class="directory-header">
        <h2>${escapeHtml(title)}</h2>
        <p>${escapeHtml(description)}</p>
      </div>
      <div id="directoryGrid" class="directory-grid"></div>
    `;

    const grid = document.getElementById("directoryGrid");
    children.forEach((item) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "directory-card";
      button.innerHTML = `
        <div class="card-title">${escapeHtml(itemLabel(item))}</div>
        <div class="card-subtitle">${escapeHtml(secondaryLine(item))}</div>
        <div class="card-footer">
          <span class="status-chip">${item.opensGraph ? "Open Graph" : `${item.visibleChildren.length} children`}</span>
          <span class="status-chip">depth ${escapeHtml(String(item.depth))}</span>
        </div>
      `;
      button.addEventListener("click", () => navigateTo(item.tag));
      grid.appendChild(button);
    });

    if (!children.length) {
      grid.innerHTML = `<div class="empty-state">This directory has no more child items.</div>`;
    }
  }

  function getGraphMeta(targetTag) {
    if (state.graphCache.has(targetTag)) return state.graphCache.get(targetTag);

    const shortestHop = breadthFirstDistances(targetTag, (currentTag) => {
      const currentItem = getItem(currentTag);
      return currentItem ? currentItem.deps.filter((depTag) => state.itemsByTag.has(depTag)) : [];
    });
    const allTags = Array.from(shortestHop.keys());
    const visibleSet = new Set(allTags);
    const edges = [];

    allTags.forEach((dependentTag) => {
      const dependent = getItem(dependentTag);
      if (!dependent) return;
      dependent.deps.forEach((depTag) => {
        if (!visibleSet.has(depTag)) return;
        edges.push(createDependencyEdge(depTag, dependentTag));
      });
    });
    const { incoming, outgoing } = buildAdjacency(allTags, edges);

    const longestToTarget = new Map();
    const visiting = new Set();

    function computeLongest(tag) {
      if (tag === targetTag) return 0;
      if (longestToTarget.has(tag)) return longestToTarget.get(tag);
      if (visiting.has(tag)) return shortestHop.get(tag) || 0;
      visiting.add(tag);
      let best = null;
      (outgoing.get(tag) || []).forEach((nextTag) => {
        const candidate = computeLongest(nextTag) + 1;
        best = best == null ? candidate : Math.max(best, candidate);
      });
      visiting.delete(tag);
      const resolved = best == null ? shortestHop.get(tag) || 0 : best;
      longestToTarget.set(tag, resolved);
      return resolved;
    }

    allTags.forEach((tag) => computeLongest(tag));

    const meta = {
      targetTag,
      allTags,
      nodeCount: allTags.length,
      edgeCount: edges.length,
      shortestHop,
      longestToTarget,
      incoming,
      outgoing,
      edges
    };

    state.graphCache.set(targetTag, meta);
    return meta;
  }

  function graphMetaMaxDepth(meta) {
    return meta.allTags.reduce((maxDepth, tag) => Math.max(maxDepth, meta.shortestHop.get(tag) || 0), 1);
  }

  function resolveVisibleGraph(targetTag) {
    const meta = getGraphMeta(targetTag);
    const maxAvailableDepth = graphMetaMaxDepth(meta);
    const effectiveBuildDepth = Math.min(Math.max(1, state.maxBuildDepth), maxAvailableDepth);
    const hopPass = meta.allTags.filter((tag) => (meta.shortestHop.get(tag) || 0) <= effectiveBuildDepth);

    hopPass.sort((leftTag, rightTag) => {
      const leftHop = meta.shortestHop.get(leftTag) || 0;
      const rightHop = meta.shortestHop.get(rightTag) || 0;
      if (leftHop !== rightHop) return leftHop - rightHop;
      const leftLevel = meta.longestToTarget.get(leftTag) || 0;
      const rightLevel = meta.longestToTarget.get(rightTag) || 0;
      if (rightLevel !== leftLevel) return rightLevel - leftLevel;
      return compareItems(getItem(leftTag), getItem(rightTag));
    });

    const limited = Number.isFinite(state.nodeLimit) ? hopPass.slice(0, state.nodeLimit) : hopPass.slice();
    if (!limited.includes(targetTag)) limited.unshift(targetTag);
    const limitedSet = new Set(limited);
    const edges = meta.edges.filter((edge) => limitedSet.has(edge.source) && limitedSet.has(edge.target));
    const limitedAdjacency = buildAdjacency(limited, edges);
    const connectedNodes = traverseAdjacency(targetTag, limitedAdjacency.incoming).nodes;
    const visibleTags = limited.filter((tag) => tag === targetTag || connectedNodes.has(tag));
    const visibleSet = new Set(visibleTags);
    const visibleEdges = edges.filter((edge) => visibleSet.has(edge.source) && visibleSet.has(edge.target));
    const { incoming, outgoing } = buildAdjacency(visibleTags, visibleEdges);

    return {
      targetTag,
      meta,
      effectiveBuildDepth,
      maxAvailableDepth,
      visibleTags,
      visibleEdges,
      incoming,
      outgoing,
      layoutKey: createLayoutKey(targetTag, visibleTags, visibleEdges),
      renderedNodeCount: visibleTags.length,
      renderedEdgeCount: visibleEdges.length
    };
  }

  function createLayoutKey(targetTag, visibleTags, visibleEdges) {
    const signature = `${visibleTags.slice().sort().join(",")}|${visibleEdges.map((edge) => edge.id).sort().join(",")}`;
    let hash = 2166136261;
    for (let index = 0; index < signature.length; index += 1) {
      hash ^= signature.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `${targetTag}:${(hash >>> 0).toString(36)}`;
  }

  function computeHighlight(visibleGraph, selectedTag) {
    const selected = selectedTag && visibleGraph.visibleTags.includes(selectedTag) ? selectedTag : visibleGraph.targetTag;
    const upstream = traverseAdjacency(selected, visibleGraph.incoming, (current, sourceTag) => `${sourceTag}->${current}`);
    const downstream = traverseAdjacency(selected, visibleGraph.outgoing, (current, nextTag) => `${current}->${nextTag}`);

    return {
      selected,
      upstreamNodes: upstream.nodes,
      downstreamNodes: downstream.nodes,
      upstreamEdges: upstream.edges,
      downstreamEdges: downstream.edges
    };
  }

  function buildLabelLines(label) {
    if (state.labelMode === "tag") return [label];
    const clean = String(label || "").trim();
    if (!clean) return [""];
    const words = clean.split(/\s+/).filter(Boolean);
    const lines = [];
    let current = "";
    const maxLength = 12;

    words.forEach((word) => {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxLength) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    });
    if (current) lines.push(current);

    if (lines.length > 3) return [lines[0], lines[1], `${lines[2].slice(0, maxLength - 3)}...`];
    if (lines.length === 1 && lines[0].length > maxLength) return [lines[0].slice(0, maxLength - 3) + "..."];
    return lines;
  }

  function escapeDot(value) {
    return String(value || "")
      .replace(/\\/g, "\\\\")
      .replace(/"/g, "\\\"")
      .replace(/\n/g, "\\n");
  }

  function graphvizNodeId(tag) {
    return `node-${String(tag).replace(/[^a-z0-9_-]+/gi, "-")}`;
  }

  function graphvizEdgeId(source, target) {
    return `edge-${String(source).replace(/[^a-z0-9_-]+/gi, "-")}-${String(target).replace(/[^a-z0-9_-]+/gi, "-")}`;
  }

  function graphvizNodeStyle(item, tag, highlight, targetTag) {
    if (tag === highlight.selected && tag === targetTag) {
      return { fill: "#f4c97b", stroke: "#b97800", font: "#17324d", penWidth: 2.6 };
    }
    if (tag === targetTag) {
      return { fill: "#f7d79c", stroke: "#cc8a1c", font: "#17324d", penWidth: 2.2 };
    }
    if (tag === highlight.selected) {
      return { fill: "#ffe5a6", stroke: "#d1910f", font: "#17324d", penWidth: 2.4 };
    }
    if (highlight.upstreamNodes.has(tag)) {
      return { fill: "#eaf3ff", stroke: "#1f77b4", font: "#123f69", penWidth: 2.1 };
    }
    if (highlight.downstreamNodes.has(tag)) {
      return { fill: "#ebf7eb", stroke: "#2ca02c", font: "#1b5f1b", penWidth: 2.1 };
    }
    if (highlight.selected) {
      return { fill: "#f8fafc", stroke: "#cfdae5", font: "#8aa0b3", penWidth: 1.3 };
    }
    return { fill: "#ffffff", stroke: "#95a8bb", font: "#17324d", penWidth: 1.5 };
  }

  function graphvizEdgeStyle(edge, highlight) {
    if (highlight.upstreamEdges.has(edge.id)) {
      return { color: "#1f77b4", penWidth: 2.2 };
    }
    if (highlight.downstreamEdges.has(edge.id)) {
      return { color: "#2ca02c", penWidth: 2.2 };
    }
    if (highlight.selected) {
      return { color: "#d7e0e8", penWidth: 1.1 };
    }
    return { color: "#b3c5d8", penWidth: 1.4 };
  }

  function buildGraphvizDot(visibleGraph, highlight) {
    const lines = [
      "digraph G {",
      '  graph [layout="dot", rankdir="LR", bgcolor="transparent", pad="0.35", nodesep="0.32", ranksep="0.85", outputorder="edgesfirst", splines="spline"];',
      '  node [shape="ellipse", style="filled", fontname="Segoe UI", fontsize="10", margin="0.16,0.10"];',
      '  edge [arrowhead="normal", arrowsize="0.75"];'
    ];

    visibleGraph.visibleTags
      .slice()
      .sort((leftTag, rightTag) => {
        const leftHop = visibleGraph.meta.shortestHop.get(leftTag) || 0;
        const rightHop = visibleGraph.meta.shortestHop.get(rightTag) || 0;
        if (rightHop !== leftHop) return rightHop - leftHop;
        return compareItems(getItem(leftTag), getItem(rightTag));
      })
      .forEach((tag) => {
        const item = getItem(tag);
        if (!item) return;
        const style = graphvizNodeStyle(item, tag, highlight, visibleGraph.targetTag);
        const label = buildLabelLines(graphLabel(item)).join("\n");
        const attrs = [
          `id="${escapeDot(graphvizNodeId(tag))}"`,
          `label="${escapeDot(label)}"`,
          `tooltip="${escapeDot(secondaryLine(item))}"`,
          `fillcolor="${style.fill}"`,
          `color="${style.stroke}"`,
          `fontcolor="${style.font}"`,
          `penwidth="${style.penWidth}"`
        ];
        lines.push(`  "${escapeDot(tag)}" [${attrs.join(", ")}];`);
      });

    visibleGraph.visibleEdges
      .slice()
      .sort((left, right) => collator.compare(left.id, right.id))
      .forEach((edge) => {
        const style = graphvizEdgeStyle(edge, highlight);
        const attrs = [
          `id="${escapeDot(graphvizEdgeId(edge.source, edge.target))}"`,
          `color="${style.color}"`,
          `penwidth="${style.penWidth}"`
        ];
        lines.push(`  "${escapeDot(edge.source)}" -> "${escapeDot(edge.target)}" [${attrs.join(", ")}];`);
      });

    lines.push("}");
    return lines.join("\n");
  }

  function measureGraphSvg(svg) {
    const viewBox = svg.getAttribute("viewBox");
    if (viewBox) {
      const parts = viewBox.split(/\s+/).map((part) => Number(part));
      if (parts.length === 4 && parts.every((value) => Number.isFinite(value))) {
        return { width: parts[2], height: parts[3] };
      }
    }
    const width = parseFloat(String(svg.getAttribute("width") || "").replace(/[^\d.]+/g, ""));
    const height = parseFloat(String(svg.getAttribute("height") || "").replace(/[^\d.]+/g, ""));
    return {
      width: Number.isFinite(width) ? width : refs.graphCanvasWrap.clientWidth,
      height: Number.isFinite(height) ? height : refs.graphCanvasWrap.clientHeight
    };
  }

  function ensureGraphviz() {
    if (state.graphviz) return Promise.resolve(state.graphviz);
    if (!state.graphvizPromise) {
      if (!window.Viz || typeof window.Viz.instance !== "function") {
        return Promise.reject(new Error("Graphviz runtime not found. Confirm that viz-global.js loaded correctly."));
      }
      state.graphvizPromise = window.Viz.instance().then((viz) => {
        state.graphviz = viz;
        return viz;
      });
    }
    return state.graphvizPromise;
  }

  function renderGraphStats(visibleGraph) {
    const depthLabel = `${visibleGraph.effectiveBuildDepth} / ${visibleGraph.maxAvailableDepth} hops`;

    refs.graphStats.innerHTML = `
      <span class="stat-pill">total nodes ${visibleGraph.meta.nodeCount}</span>
      <span class="stat-pill">total edges ${visibleGraph.meta.edgeCount}</span>
      <span class="stat-pill">rendered nodes ${visibleGraph.renderedNodeCount}</span>
      <span class="stat-pill">rendered edges ${visibleGraph.renderedEdgeCount}</span>
      <span class="stat-pill">build depth ${depthLabel}</span>
      <span class="stat-pill">layout Graphviz dot</span>
      <span class="stat-pill">zoom ${Math.round(state.graphZoom * 100)}%</span>
    `;
  }

  function updateMaxBuildDepth(nextDepth, options = {}) {
    const resolvedDepth = Math.max(1, Math.round(Number(nextDepth) || 1));
    if (resolvedDepth === state.maxBuildDepth) return;
    state.maxBuildDepth = resolvedDepth;
    savePreferences();
    renderGraph({ preserveControls: Boolean(options.preserveControls) });
  }

  function renderGraph(options = {}) {
    const preserveControls = Boolean(options.preserveControls);
    const target = getItem(state.currentTag);
    if (!target) return;
    const visibleGraph = resolveVisibleGraph(target.tag);
    const previous = state.lastVisibleGraph;
    const graphChanged = !previous || previous.layoutKey !== visibleGraph.layoutKey;

    state.lastVisibleGraph = visibleGraph;
    if (!state.selectedNodeTag || !visibleGraph.visibleTags.includes(state.selectedNodeTag)) {
      setGraphSelection(target.tag);
    }

    renderGraphStats(visibleGraph);
    renderDetailPanels();
    if (!preserveControls) renderViewControls();

    refs.graphSvg.innerHTML = "";
    const highlight = computeHighlight(visibleGraph, state.selectedNodeTag);
    if (visibleGraph.renderedNodeCount === 0) {
      refs.graphEmpty.classList.remove("hidden");
      refs.graphEmpty.textContent = "No dependency nodes are available in the current range.";
      return;
    } else if (visibleGraph.renderedNodeCount === 1 && target.deps.length === 0) {
      refs.graphEmpty.classList.remove("hidden");
      refs.graphEmpty.textContent = "This entry has no recorded dependencies, so only the node itself is shown.";
    } else {
      refs.graphEmpty.classList.remove("hidden");
      refs.graphEmpty.textContent = "Running Graphviz layout...";
    }

    const renderToken = ++state.graphRenderToken;
    const dot = buildGraphvizDot(visibleGraph, highlight);

    ensureGraphviz()
      .then((viz) => {
        if (renderToken !== state.graphRenderToken) return;
        if (state.currentView !== "graph" || state.currentTag !== target.tag) return;

        const svgText = viz.renderString(dot, { format: "svg", engine: "dot" });
        const parsed = new DOMParser().parseFromString(svgText, "image/svg+xml");
        const svg = parsed.documentElement;
        const imported = document.importNode(svg, true);

        imported.setAttribute("aria-label", "dependency graph");
        imported.setAttribute("preserveAspectRatio", "xMinYMin meet");

        const size = measureGraphSvg(imported);
        state.graphBaseWidth = size.width;
        state.graphBaseHeight = size.height;

        refs.graphSvg.replaceChildren(imported);
        if (graphChanged) {
          fitGraphToViewport({ width: state.graphBaseWidth, height: state.graphBaseHeight });
          renderGraphStats(visibleGraph);
          if (!preserveControls) renderViewControls();
        } else {
          applyGraphZoom();
        }

        if (visibleGraph.renderedNodeCount === 1 && target.deps.length === 0) {
          refs.graphEmpty.classList.remove("hidden");
          refs.graphEmpty.textContent = "This entry has no recorded dependencies, so only the node itself is shown.";
        } else {
          refs.graphEmpty.classList.add("hidden");
          refs.graphEmpty.textContent = "";
        }
      })
      .catch((error) => {
        if (renderToken !== state.graphRenderToken) return;
        refs.graphSvg.innerHTML = "";
        refs.graphEmpty.classList.remove("hidden");
        refs.graphEmpty.textContent = `Graphviz render failed: ${error && error.message ? error.message : error}`;
      });
  }

  function graphNodeTag(nodeElement) {
    const title = nodeElement.querySelector("title");
    return title ? title.textContent : null;
  }

  function updateGraphZoom(nextZoom, anchor) {
    const previousZoom = state.graphZoom;
    const resolvedZoom = Math.round(clamp(nextZoom, 0.01, 5) * 100) / 100;
    if (resolvedZoom === previousZoom) return;

    const rect = refs.graphSvg.getBoundingClientRect();
    const anchorX = anchor ? clamp(anchor.clientX - rect.left, 0, rect.width) : rect.width / 2;
    const anchorY = anchor ? clamp(anchor.clientY - rect.top, 0, rect.height) : rect.height / 2;
    const graphX = previousZoom ? (anchorX - state.transform.x) / previousZoom : 0;
    const graphY = previousZoom ? (anchorY - state.transform.y) / previousZoom : 0;

    state.graphZoom = resolvedZoom;
    state.transform.x = anchorX - graphX * resolvedZoom;
    state.transform.y = anchorY - graphY * resolvedZoom;
    savePreferences();
    applyGraphZoom();
    renderGraphStats(state.lastVisibleGraph || {
      meta: { nodeCount: 0, edgeCount: 0 },
      renderedNodeCount: 0,
      renderedEdgeCount: 0,
      effectiveBuildDepth: state.maxBuildDepth,
      maxAvailableDepth: state.maxBuildDepth
    });
    renderViewControls();
  }

  function applyGraphZoom() {
    const svg = refs.graphSvg.querySelector("svg");
    if (!svg) return;
    svg.style.position = "absolute";
    svg.style.left = "0";
    svg.style.top = "0";
    svg.style.width = `${state.graphBaseWidth}px`;
    svg.style.height = `${state.graphBaseHeight}px`;
    svg.style.transformOrigin = "0 0";
    svg.style.transform = `translate(${state.transform.x}px, ${state.transform.y}px) scale(${state.graphZoom})`;
  }

  function fitGraphToViewport(layout) {
    const bounds = refs.graphSvg.getBoundingClientRect();
    const safeWidth = Math.max(bounds.width - 56, 120);
    const safeHeight = Math.max(bounds.height - 56, 120);
    const scale = Math.min(safeWidth / layout.width, safeHeight / layout.height, 1);
    state.graphZoom = Math.round(clamp(scale, 0.01, 5) * 100) / 100;
    state.transform.x = (bounds.width - layout.width * state.graphZoom) / 2;
    state.transform.y = (bounds.height - layout.height * state.graphZoom) / 2;
    applyGraphZoom();
  }

  function handleGraphClick(event) {
    if (state.currentView !== "graph" || !state.lastVisibleGraph) return;
    const nodeElement = event.target.closest("g.node");
    if (nodeElement) {
      const tag = graphNodeTag(nodeElement);
      if (!tag || !state.lastVisibleGraph.visibleTags.includes(tag)) return;
      setGraphSelection(tag);
      renderGraph();
      return;
    }

    if (!refs.graphSvg.contains(event.target)) return;
    setGraphSelection(state.currentTag);
    renderGraph();
  }

  function handleGraphWheel(event) {
    if (state.currentView !== "graph") return;
    event.preventDefault();
    updateGraphZoom(event.deltaY < 0 ? state.graphZoom * 1.12 : state.graphZoom / 1.12, event);
  }

  function handleGraphPointerDown(event) {
    if (state.currentView !== "graph" || !state.lastVisibleGraph) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    state.pointer.active = true;
    state.pointer.pointerId = event.pointerId;
    state.pointer.startX = event.clientX;
    state.pointer.startY = event.clientY;
    state.pointer.originX = state.transform.x;
    state.pointer.originY = state.transform.y;
    state.pointer.dragMoved = false;
    refs.graphSvg.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function handleGraphPointerMove(event) {
    if (!state.pointer.active || event.pointerId !== state.pointer.pointerId) return;
    const deltaX = event.clientX - state.pointer.startX;
    const deltaY = event.clientY - state.pointer.startY;
    if (!state.pointer.dragMoved && Math.abs(deltaX) + Math.abs(deltaY) <= 4) return;
    state.pointer.dragMoved = true;
    refs.graphSvg.classList.add("is-panning");
    state.transform.x = state.pointer.originX + deltaX;
    state.transform.y = state.pointer.originY + deltaY;
    applyGraphZoom();
  }

  function handleGraphPointerUp(event) {
    if (!state.pointer.active || event.pointerId !== state.pointer.pointerId) return;
    const dragged = state.pointer.dragMoved;
    resetGraphPointer(event.pointerId);
    if (dragged) return;
    const targetElement = document.elementFromPoint(event.clientX, event.clientY);
    if (!targetElement || !refs.graphSvg.contains(targetElement)) return;
    handleGraphClick({ target: targetElement });
  }

  function handleGraphPointerCancel(event) {
    if (!state.pointer.active || event.pointerId !== state.pointer.pointerId) return;
    resetGraphPointer(event.pointerId);
  }

  function resetGraphPointer(pointerId) {
    state.pointer.active = false;
    state.pointer.pointerId = null;
    state.pointer.dragMoved = false;
    refs.graphSvg.classList.remove("is-panning");
    try {
      refs.graphSvg.releasePointerCapture(pointerId);
    } catch (error) {
    }
  }

  bindEvents();
  loadStaticIndex();
})();
