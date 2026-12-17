"use strict";
const $ = id => document.getElementById(id);
/** Escape untrusted trial labels / file names before any HTML interpolation. */
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
const boot = JSON.parse($("trial-data").textContent);
let embeddedTemplates = {};
try {
  const tEl = $("skeleton-templates-data");
  if (tEl && tEl.textContent.trim()) {
    embeddedTemplates = JSON.parse(tEl.textContent);
  }
} catch (e) {
  console.warn("Could not parse embedded skeleton templates:", e);
}

const token = location.hash.slice(1);

let trial = null, frame = 0, playing = false, lastTick = 0, elapsed = 0;
let yaw = -0.15, pitch = 0.22, zoom = 1, pan = [0, 0], center = [0, 0, 0], span = 1;
// Trial-wide lowest marker height (oriented Z), used as the "auto" ground
// plane reference. Computed once per fit() instead of per-frame so the grid
// does not flicker when the lowest marker changes frame-to-frame (e.g. feet
// alternating, or transient marker dropout) — see getFloorHeight().
let autoFloorZ = 0;
let distances = [], activeMarkerIndex = 0, showDistance = false;
let angles = [], showAngle = false, angleMode = "3pt";
let selectedMarkerIndices = new Set([0]);
let pinnedMarkerIndices = new Set();
let viewportMode = "rotate";
let selectionBox = null;
let skeletonPairs = [];
/** Per-person (or whole-trial) skeleton instances; `skeletonPairs` is their flatten. */
let skeletonByGroup = {};
const SKELETON_ALL_GROUP = "_all_";
let customSegments = [];
let activeSkeletonTemplate = "none";
let loadedCustomTemplate = null;
// Layers: extra trials sharing the scene (see "Layers" section near uploadFile).
let layers = [];
let activeLayerId = null;
let nextLayerId = 1;
let switchingLayer = false;
const LAYER_COLORS = ["#f97316", "#a855f7", "#22d3ee", "#facc15", "#f43f5e", "#84cc16", "#e879f9", "#38bdf8"];
let popoutWindows = {};
let skeletonColor = "auto";
let skeletonPaletteIndex = -1;
let quickFilterCutoff = 6.0;
let pointerDownButton = 0;

// Reference video sync & multi-camera state
let refVideosList = [];
let activeVideoIndex = -1;
let refVideoFile = null;
let refVideoInfo = null;
let videoFrameOffset = 0;
// Superposition (A + B) and DLT3D projection state — see "Video superposition" below.
let videoSuper = defaultVideoSuper();
let superMode = null; // null | { kind: "adjust" } | { kind: "align", stage, a: [], b: [] }
let superDrag = null;
let superBToken = 0;
let pendingSuperMatrix = null;
let videoSwitchToken = 0;
let videoOverlayDirty = false;
let videoOverlayHotUntil = 0;
let dltProj = null;

// Reference System (LCS) and Signal Conditioning State
let rawLoadedXYZ = null;
let currentLCS = { x: "+X", y: "+Y", z: "+Z", tx: 0, ty: 0, tz: 0, ap: "+Y", axial: "+Z" };
let activeFilterConfig = null;
let filterPreviewActive = false;
let filterPreviewSeries = null;
let analysisResults = {};

// Force Platforms & Kinetics (Visual3D & Mokka Parity)
let showForcePlates = true;
let showForceVectors = true;
let forceVectorScale = 0.001; // 1.0 mm per N (0.001 m/N)
let forceThreshold = 15.0; // 15 N
let rawForcePlates = null;

// Marker Appearance Palette (matching /home/preto/data/vaila/vaila/viewc3d.py)
const MARKER_PALETTE = [
  { name: "Orange", hex: "#f97316" }, // [1.0, 0.65, 0.0] - Default in viewc3d.py
  { name: "Blue", hex: "#3b82f6" },   // [0.0, 0.5, 1.0]
  { name: "Green", hex: "#22c55e" },  // [0.0, 1.0, 0.0]
  { name: "Red", hex: "#ef4444" },    // [1.0, 0.0, 0.0]
  { name: "White", hex: "#ffffff" },  // [1.0, 1.0, 1.0]
  { name: "Yellow", hex: "#eab308" }, // [1.0, 1.0, 0.0]
  { name: "Purple", hex: "#a855f7" }, // [0.5, 0.0, 1.0]
  { name: "Cyan", hex: "#06b6d4" },   // [0.0, 1.0, 1.0]
  { name: "Pink", hex: "#ec4899" },   // [1.0, 0.0, 1.0]
  { name: "Gray", hex: "#6b7280" },   // [0.5, 0.5, 0.5]
  { name: "Black", hex: "#111827" },  // [0.0, 0.0, 0.0]
];

let markerSize = 3.5;
/** Per-label size overrides (px); draw falls back to global `markerSize`. */
let markerSizeOverrides = {};
/** Per-label color overrides (hex); draw falls back to global `markerColor`. */
let markerColorOverrides = {};
let markerColor = "auto";
let markerPaletteIndex = -1;

function effectiveMarkerSize(index) {
  if (!trial || !trial.labels || index == null || index < 0) return markerSize;
  const label = trial.labels[index];
  if (label != null && Object.prototype.hasOwnProperty.call(markerSizeOverrides, label)) {
    const v = Number(markerSizeOverrides[label]);
    if (Number.isFinite(v)) return Math.max(1, Math.min(15, v));
  }
  return markerSize;
}

function markerColorName(colorHex) {
  if (colorHex === "auto") return "Default";
  const match = MARKER_PALETTE.find(p => p.hex.toLowerCase() === String(colorHex).toLowerCase());
  return match ? match.name : colorHex;
}

/** Resolved draw color for one marker (override → anatomical auto → global/theme). */
function effectiveMarkerColor(index, themeDefaultColor) {
  if (trial && trial.labels && index != null && index >= 0) {
    const label = trial.labels[index];
    if (label != null && Object.prototype.hasOwnProperty.call(markerColorOverrides, label)) {
      return markerColorOverrides[label];
    }
  }
  if (markerColor === "auto" && (skeletonPairs.length > 0 || activeSkeletonTemplate !== "none")) {
    const mSide = getMarkerAnatomicalSide(index);
    if (mSide === "left") return SKELETON_SIDE_COLORS.left;
    if (mSide === "right") return SKELETON_SIDE_COLORS.right;
    if (mSide === "center") return SKELETON_SIDE_COLORS.center;
  }
  return markerColor === "auto" ? themeDefaultColor : markerColor;
}

function syncMarkerSizeUI() {
  const display = (selectedMarkerIndices.size > 0 && trial)
    ? effectiveMarkerSize(activeMarkerIndex)
    : markerSize;
  if ($("marker-size-slider")) $("marker-size-slider").value = String(display);
  if ($("marker-size-val")) $("marker-size-val").textContent = `${display.toFixed(1)} px`;
}

function syncMarkerColorUI() {
  let display = markerColor;
  if (selectedMarkerIndices.size > 0 && trial && Array.isArray(trial.labels)
    && activeMarkerIndex >= 0 && activeMarkerIndex < trial.labels.length) {
    const label = trial.labels[activeMarkerIndex];
    if (label != null && Object.prototype.hasOwnProperty.call(markerColorOverrides, label)) {
      display = markerColorOverrides[label];
    }
  }
  const colorName = display === "auto" ? "Default (Theme)" : markerColorName(display);
  if ($("marker-color-name-badge")) $("marker-color-name-badge").textContent = colorName;
  if ($("marker-color-custom") && display !== "auto") $("marker-color-custom").value = display;
  document.querySelectorAll("#marker-color-swatches .color-swatch-btn").forEach(btn => {
    btn.classList.toggle("selected", btn.dataset.color === display);
  });
}

function setMarkerSize(size) {
  const clamped = Math.max(1, Math.min(15, Number(size) || 3.5));
  if (selectedMarkerIndices.size > 0 && trial && Array.isArray(trial.labels)) {
    for (const idx of selectedMarkerIndices) {
      const label = trial.labels[idx];
      if (label != null) markerSizeOverrides[label] = clamped;
    }
  } else {
    markerSize = clamped;
  }
  syncMarkerSizeUI();
  draw();
  saveSessionState();
}

function adjustMarkerSize(delta) {
  const current = (selectedMarkerIndices.size > 0 && trial)
    ? effectiveMarkerSize(activeMarkerIndex)
    : markerSize;
  setMarkerSize(current + delta);
}

function setMarkerColor(colorHex, colorName) {
  if (!colorName) colorName = colorHex === "auto" ? "Default" : markerColorName(colorHex);
  if (selectedMarkerIndices.size > 0 && trial && Array.isArray(trial.labels) && colorHex !== "auto") {
    for (const idx of selectedMarkerIndices) {
      const label = trial.labels[idx];
      if (label != null) markerColorOverrides[label] = colorHex;
    }
    status(`Marker color: ${colorName} (${selectedMarkerIndices.size} selected)`);
  } else if (selectedMarkerIndices.size > 0 && trial && Array.isArray(trial.labels) && colorHex === "auto") {
    for (const idx of selectedMarkerIndices) {
      const label = trial.labels[idx];
      if (label != null) delete markerColorOverrides[label];
    }
    status(`Marker color: Default (${selectedMarkerIndices.size} selected)`);
  } else {
    markerColor = colorHex;
    status(`Marker color: ${colorName}`);
  }
  syncMarkerColorUI();
  draw();
  saveSessionState();
}

function cycleMarkerColor() {
  markerPaletteIndex = (markerPaletteIndex + 1) % (MARKER_PALETTE.length + 1);
  if (markerPaletteIndex === MARKER_PALETTE.length) {
    setMarkerColor("auto", "Default (Theme)");
  } else {
    const item = MARKER_PALETTE[markerPaletteIndex];
    setMarkerColor(item.hex, item.name);
  }
}

function resetMarkerStyle() {
  markerPaletteIndex = -1;
  markerSizeOverrides = {};
  markerColorOverrides = {};
  markerSize = 3.5;
  markerColor = "auto";
  syncMarkerSizeUI();
  syncMarkerColorUI();
  status("Marker color: Default");
  draw();
  saveSessionState();
}

/** Virtual whole-body CoM marker (`CoM` / legacy `CenterOfMass_deLeva_*`). */
function isComLabel(label) {
  if (label == null) return false;
  const text = String(label);
  return text === "CoM" || text.startsWith("CoM_") || text.startsWith("CenterOfMass_deLeva");
}

/**
 * Person/object prefix for multi-subject C3Ds (`piquerez_p12` → `piquerez`).
 * Bare `p12` / CoM virtual markers → null (whole-trial apply target).
 */
function markerGroupKey(label) {
  if (label == null || typeof label !== "string") return null;
  if (isComLabel(label)) return null;
  const match = label.match(/^(.+)_p\d+$/i);
  return match ? match[1] : null;
}

function groupMarkerIndices(labels, key) {
  if (!Array.isArray(labels)) return [];
  if (!key || key === SKELETON_ALL_GROUP) {
    return labels.map((_, i) => i).filter(i => !isComLabel(labels[i]));
  }
  const prefix = `${key}_`;
  return labels
    .map((lbl, i) => [lbl, i])
    .filter(([lbl]) => lbl === key || String(lbl).startsWith(prefix))
    .map(([, i]) => i)
    .filter(i => !isComLabel(labels[i]));
}

function localMarkerLabel(label, key) {
  if (!key || key === SKELETON_ALL_GROUP || label == null) return label;
  const prefix = `${key}_`;
  const text = String(label);
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function activeApplyGroupKey() {
  if (!trial || !Array.isArray(trial.labels) || activeMarkerIndex < 0) return SKELETON_ALL_GROUP;
  return markerGroupKey(trial.labels[activeMarkerIndex]) || SKELETON_ALL_GROUP;
}

function updateApplyTargetBadge() {
  const el = $("apply-target-badge");
  if (!el) return;
  if (!trial || !Array.isArray(trial.labels)) {
    el.textContent = "Target: —";
    return;
  }
  const key = activeApplyGroupKey();
  const count = groupMarkerIndices(trial.labels, key).length;
  el.textContent = key === SKELETON_ALL_GROUP
    ? `Target: whole trial (${count})`
    : `Target: ${key} (${count})`;
}

function rebuildSkeletonPairs() {
  skeletonPairs = [];
  for (const entry of Object.values(skeletonByGroup)) {
    if (entry && Array.isArray(entry.pairs)) skeletonPairs.push(...entry.pairs);
  }
  const badge = $("skeleton-status-badge");
  if (badge) {
    const n = skeletonPairs.length;
    const groups = Object.keys(skeletonByGroup).length;
    if (n > 0) {
      badge.textContent = groups > 1 ? `${n} connections (${groups} groups)` : `${n} connections`;
      badge.style.color = "var(--accent)";
    } else {
      badge.textContent = "No skeleton";
      badge.style.color = "var(--text-muted)";
    }
  }
}

function clearAllSkeletons() {
  skeletonByGroup = {};
  skeletonPairs = [];
  activeSkeletonTemplate = "none";
  rebuildSkeletonPairs();
  // Do not syncActiveLayerSkeletonState here: load()/initSkeleton clear globals while
  // switching layers; syncing would clobber the target layer before restore.
}

/** Keep the active layer row/stash in sync when skeleton is applied without switching layers. */
function syncActiveLayerSkeletonState() {
  if (!layers.length || activeLayerId == null || switchingLayer) return;
  const layer = layers.find(l => l.id === activeLayerId);
  if (!layer) return;
  layer.template = activeSkeletonTemplate;
  layer.customTemplate = loadedCustomTemplate;
  layer.skeletonPairs = skeletonPairs.slice();
  if (!layer.stash) layer.stash = {};
  layer.stash.skeletonByGroup = JSON.parse(JSON.stringify(skeletonByGroup));
  if ($("layers-list")) renderLayersPanel();
}

function setSkeletonColor(colorHex, colorName) {
  skeletonColor = colorHex;
  if (!colorName) {
    if (colorHex === "auto") {
      colorName = "Default";
    } else {
      const match = MARKER_PALETTE.find(p => p.hex.toLowerCase() === colorHex.toLowerCase());
      colorName = match ? match.name : colorHex;
    }
  }
  if ($("skeleton-color-name-badge")) $("skeleton-color-name-badge").textContent = colorName;
  if ($("skeleton-color-custom") && colorHex !== "auto") $("skeleton-color-custom").value = colorHex;
  document.querySelectorAll("#skeleton-color-swatches .color-swatch-btn").forEach(btn => {
    btn.classList.toggle("selected", btn.dataset.color === colorHex);
  });
  status(`Skeleton color: ${colorName}`);
  draw();
  saveSessionState();
}

function resetSkeletonStyle() {
  skeletonPaletteIndex = -1;
  setSkeletonColor("auto", "Default");
}

function setViewportMode(mode) {
  if (!["select", "rotate", "pan"].includes(mode)) return;
  viewportMode = mode;
  for (const m of ["select", "rotate", "pan"]) {
    const btn = $(`btn-mode-${m}`);
    if (btn) {
      btn.classList.toggle("active", m === mode);
      btn.setAttribute("aria-pressed", m === mode ? "true" : "false");
    }
  }
}

let showLabAxes = true;
let groundLevel = "auto";
let currentTheme = "dark";
try {
  const saved = localStorage.getItem("mkvis3d_theme") || sessionStorage.getItem("mkvis3d_theme");
  if (saved === "light" || saved === "dark") {
    currentTheme = saved;
  }
} catch (e) {}

function setTheme(theme) {
  currentTheme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", currentTheme);
  try {
    localStorage.setItem("mkvis3d_theme", currentTheme);
    sessionStorage.setItem("mkvis3d_theme", currentTheme);
  } catch (e) {}

  const themeIcon = $("theme-icon");
  const themeLabel = $("theme-label");
  const btnToggle = $("btn-toggle-theme");
  if (themeIcon) themeIcon.textContent = currentTheme === "light" ? "☀️" : "🌙";
  if (themeLabel) themeLabel.textContent = currentTheme === "light" ? "Light" : "Dark";
  if (btnToggle) {
    btnToggle.title = currentTheme === "light"
      ? "Light Mode Active (Click or Alt+T for Dark Mode)"
      : "Dark Mode Active (Click or Alt+T for Light Mode)";
  }

  // Update View menu items
  if ($("action-theme-dark")) {
    $("action-theme-dark").textContent = (currentTheme === "dark" ? "✓ " : "  ") + "Dark Mode";
  }
  if ($("action-theme-light")) {
    $("action-theme-light").textContent = (currentTheme === "light" ? "✓ " : "  ") + "Light Mode";
  }

  const autoSwatch = document.querySelector('#marker-color-swatches .color-swatch-btn[data-color="auto"]');
  if (autoSwatch) {
    autoSwatch.style.background = currentTheme === "light" ? "#475569" : "#9bbed7";
  }
  const skeletonAutoSwatch = document.querySelector('#skeleton-color-swatches .color-swatch-btn[data-color="auto"]');
  if (skeletonAutoSwatch) {
    skeletonAutoSwatch.style.background = "linear-gradient(135deg, #00ff00 0%, #3399ff 50%, #ff8000 100%)";
  }

  // Synchronize detached/popout windows
  for (const paneId in popoutWindows) {
    const popWin = popoutWindows[paneId];
    if (popWin && !popWin.closed && popWin.document && popWin.document.documentElement) {
      popWin.document.documentElement.setAttribute("data-theme", currentTheme);
      syncPopoutContent(paneId);
    }
  }

  // Redraw canvases with new theme palette
  draw();
  saveSessionState();
}

function toggleTheme() {
  setTheme(currentTheme === "dark" ? "light" : "dark");
}

const canvas = $("scene"), ctx = canvas.getContext("2d");
const graph1 = $("graph"), gx1 = graph1.getContext("2d");
const graph2 = $("graph2") ? $("graph2").getContext("2d") : null;

const valid = p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);

function status(message, error = false) {
  if (!$("status")) return;
  $("status").textContent = message;
  $("status").classList.toggle("error", error);
}

function orient(p) {
  return p;
}

function projectOriented(p, w = canvas.clientWidth, h = canvas.clientHeight) {
  const diff = [p[0] - center[0], p[1] - center[1], p[2] - center[2]];
  const x = Math.cos(yaw) * diff[0] - Math.sin(yaw) * diff[1];
  const depth = Math.sin(yaw) * diff[0] + Math.cos(yaw) * diff[1];
  const z = Math.cos(pitch) * diff[2] + Math.sin(pitch) * depth;
  const s = Math.min(w, h) * 0.75 / span * zoom;
  const camDepth = depth * Math.cos(pitch) - diff[2] * Math.sin(pitch);
  return [w / 2 + x * s + pan[0], h / 2 - z * s + pan[1], camDepth];
}

function project(raw, w = canvas.clientWidth, h = canvas.clientHeight) {
  if (!valid(raw)) return [NaN, NaN, NaN];
  return projectOriented(orient(raw), w, h);
}

function line(a, b, color, width = 1, targetCtx = ctx, w = canvas.clientWidth, h = canvas.clientHeight) {
  if (!valid(a) || !valid(b)) return;
  const p = project(a, w, h), q = project(b, w, h);
  if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) return;
  targetCtx.strokeStyle = color;
  targetCtx.lineWidth = width;
  targetCtx.beginPath();
  targetCtx.moveTo(p[0], p[1]);
  targetCtx.lineTo(q[0], q[1]);
  targetCtx.stroke();
}

function fit() {
  if (!trial) return;
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const stride = Math.max(1, Math.floor(trial.xyz.length / 50));
  for (let f = 0; f < trial.xyz.length; f += stride) {
    for (const raw of trial.xyz[f]) {
      if (!valid(raw)) continue;
      for (let j = 0; j < 3; j++) {
        lo[j] = Math.min(lo[j], raw[j]);
        hi[j] = Math.max(hi[j], raw[j]);
      }
    }
  }
  for (const layer of overlayLayers()) {
    const xyz = layer.data.xyz;
    const layerStride = Math.max(1, Math.floor(xyz.length / 50));
    for (let f = 0; f < xyz.length; f += layerStride) {
      for (const raw of xyz[f]) {
        if (!valid(raw)) continue;
        for (let j = 0; j < 3; j++) {
          lo[j] = Math.min(lo[j], raw[j]);
          hi[j] = Math.max(hi[j], raw[j]);
        }
      }
    }
  }
  // Include force plate corners in scene bounds
  if (trial.force_plates && trial.force_plates.length && showForcePlates) {
    for (const fp of trial.force_plates) {
      if (!fp.corners) continue;
      for (const corner of fp.corners) {
        if (!valid(corner)) continue;
        for (let j = 0; j < 3; j++) {
          lo[j] = Math.min(lo[j], corner[j]);
          hi[j] = Math.max(hi[j], corner[j]);
        }
      }
    }
  }

  if (!Number.isFinite(lo[0]) || !Number.isFinite(hi[0]) || lo[0] === Infinity) {
    lo = [-1, -1, 0];
    hi = [1, 1, 1];
  }

  center = lo.map((v, j) => (v + hi[j]) / 2);
  span = Math.max(...hi.map((v, j) => v - lo[j]), 0.01);
  if (!Number.isFinite(span) || span <= 0) span = 1.0;
  if (!Number.isFinite(center[0])) center = [0, 0, 0];

  autoFloorZ = Number.isFinite(lo[2]) ? lo[2] : 0;
  zoom = 1;
  pan = [0, 0];
  draw();
}

// Compute floor height for ground grid
function getFloorHeight() {
  if (!trial) return 0;
  if (groundLevel === "origin") return 0;

  // If force plates are present, ground surface is at plate level
  if (trial.force_plates && trial.force_plates.length && showForcePlates) {
    let minFpZ = Infinity;
    for (const fp of trial.force_plates) {
      if (fp.corners) {
        for (const corner of fp.corners) {
          if (valid(corner)) minFpZ = Math.min(minFpZ, corner[2]);
        }
      }
    }
    if (Number.isFinite(minFpZ)) return minFpZ;
  }

  // Trial-wide lowest marker height, computed once in fit() rather than
  // per-frame here: with no force plates to anchor it, recomputing from
  // just the current frame's markers made the floor track whichever marker
  // happened to be lowest at each instant (feet alternating during gait,
  // brief marker dropout, reconstruction noise near the ground), so the
  // grid visibly flickered/shifted every frame instead of staying still.
  return autoFloorZ;
}

// 3D Ground Plane Grid
function drawGroundGrid(targetCtx = ctx, w = canvas.clientWidth, h = canvas.clientHeight) {
  if (!$("grid") || !$("grid").checked) return;
  const floorH = getFloorHeight();
  const gridSize = Math.max(span * 1.5, 2.0);
  const step = gridSize > 5 ? 1.0 : gridSize > 2 ? 0.5 : 0.2;
  // Cap high enough for FIFA pitch (~105×68 m); old min(20) only covered ~40 m.
  const count = Math.min(200, Math.ceil(gridSize / step));
  const extent = count * step;
  const isLight = currentTheme === "light";

  // Grid center aligned to world coordinates (snapped to step)
  const snapCenterX = Math.round(center[0] / step) * step;
  const snapCenterY = Math.round(center[1] / step) * step;

  targetCtx.lineWidth = 1;

  // Lines of constant X (parallel to Y axis / Walkway direction)
  // When line is at X = 0 (or closest to center if 0 not in view), highlight Y axis in GREEN (RGB: Y = Green)
  for (let i = -count; i <= count; i++) {
    const posX = snapCenterX + i * step;
    const isYAxis = Math.abs(posX) < 1e-4;
    const isCenterFallback = (!isYAxis && i === 0 && Math.abs(snapCenterX) > extent);
    const isAxis = isYAxis || isCenterFallback;

    targetCtx.strokeStyle = isAxis
      ? (isLight ? "rgba(22, 163, 74, 0.75)" : "rgba(130, 217, 157, 0.7)")
      : (isLight ? "rgba(100, 116, 139, 0.25)" : "rgba(75, 105, 135, 0.25)");
    targetCtx.lineWidth = isAxis ? 1.5 : 1;
    const p1 = projectOriented([posX, snapCenterY - extent, floorH], w, h);
    const p2 = projectOriented([posX, snapCenterY + extent, floorH], w, h);
    targetCtx.beginPath();
    targetCtx.moveTo(p1[0], p1[1]);
    targetCtx.lineTo(p2[0], p2[1]);
    targetCtx.stroke();
  }

  // Lines of constant Y (parallel to X axis / Mediolateral / Squat bar direction)
  // When line is at Y = 0 (or closest to center if 0 not in view), highlight X axis in RED (RGB: X = Red)
  for (let i = -count; i <= count; i++) {
    const posY = snapCenterY + i * step;
    const isXAxis = Math.abs(posY) < 1e-4;
    const isCenterFallback = (!isXAxis && i === 0 && Math.abs(snapCenterY) > extent);
    const isAxis = isXAxis || isCenterFallback;

    targetCtx.strokeStyle = isAxis
      ? (isLight ? "rgba(220, 38, 38, 0.75)" : "rgba(239, 134, 134, 0.7)")
      : (isLight ? "rgba(100, 116, 139, 0.25)" : "rgba(75, 105, 135, 0.25)");
    targetCtx.lineWidth = isAxis ? 1.5 : 1;
    const p1 = projectOriented([snapCenterX - extent, posY, floorH], w, h);
    const p2 = projectOriented([snapCenterX + extent, posY, floorH], w, h);
    targetCtx.beginPath();
    targetCtx.moveTo(p1[0], p1[1]);
    targetCtx.lineTo(p2[0], p2[1]);
    targetCtx.stroke();
  }
}

// Built-in fallback Lower Body Squat skeleton template
const VICON_SQUAT_TEMPLATE = {
  schema: "vicon_squat",
  connections: [
    ["D_barra2", "D_barra1"], ["D_barra1", "barra_centro"],
    ["barra_centro", "E_barra1"], ["E_barra1", "E_barra2"],
    ["D_trocanter", "D_joelho"], ["D_joelho", "D_tornozelo"],
    ["E_trocanter", "E_joelho"], ["E_joelho", "E_tornozelo"],
    ["D_trocanter", "E_trocanter"],
    ["D_acromio", "E_acromio"],
    ["D_acromio", "D_trocanter"], ["E_acromio", "E_trocanter"],
    ["D_acromio", "D_mao"], ["E_acromio", "E_mao"]
  ]
};

// Anatomical skeleton color palette matching vaila/sam3dinov3.py & vaila/sam3dinov3_visualize.py:
// Left side: Green (#00ff00 / rgb(0, 255, 0))
// Right side: Orange (#ff8000 / rgb(255, 128, 0))
// Center / Midline / Cross-side: Light Blue (#3399ff / rgb(51, 153, 255))
const SKELETON_SIDE_COLORS = {
  left: "#00ff00",
  right: "#ff8000",
  center: "#3399ff"
};

function getMarkerSide(name) {
  if (!name || typeof name !== "string") return "center";
  const clean = name.trim();

  // 1. Explicit prefixes (English & Portuguese)
  if (/^(left[-_.]|l[-_.]|e[-_]|esq[-_]|esquerdo[-_]|esquerda[-_])/i.test(clean)) return "left";
  if (/^(right[-_.]|r[-_.]|d[-_]|dir[-_]|direito[-_]|direita[-_])/i.test(clean)) return "right";

  // 2. Explicit suffixes
  if (/[-_.](left|l|esq|esquerdo|esquerda)$/i.test(clean)) return "left";
  if (/[-_.](right|r|dir|direito|direita)$/i.test(clean)) return "right";

  // 3. Explicit infixes (e.g. of_l_eyebrow, of_r_eyebrow, corner_of_l_nostril)
  if (/[-_.](left|l|esq)[-_.]/i.test(clean)) return "left";
  if (/[-_.](right|r|dir)[-_.]/i.test(clean)) return "right";

  // 4. Standalone words
  if (/\b(left|esquerdo|esquerda)\b/i.test(clean)) return "left";
  if (/\b(right|direito|direita)\b/i.test(clean)) return "right";

  // 5. Mocap uppercase acronyms: LASI, RASI, LKNE, RKNE, etc.
  if (/^L[A-Z0-9]{2,5}$/.test(clean) && !/^(LIP|LOW|LEG|LUM)/i.test(clean)) return "left";
  if (/^R[A-Z0-9]{2,5}$/.test(clean) && !/^(RIB|ROOT|REAR)/i.test(clean)) return "right";

  return "center";
}

function getBoneSide(sideA, sideB) {
  if (sideA === "left" && sideB === "left") return "left";
  if (sideA === "right" && sideB === "right") return "right";
  return "center";
}

function getMarkerAnatomicalSide(idx) {
  if (!trial || idx < 0 || idx >= trial.labels.length) return "center";
  const label = trial.labels[idx] || "";
  let side = getMarkerSide(label);
  if (side === "center" && activeSkeletonTemplate !== "none" && embeddedTemplates[activeSkeletonTemplate]) {
    const tpl = embeddedTemplates[activeSkeletonTemplate];
    if (Array.isArray(tpl.keypoints) && idx < tpl.keypoints.length) {
      side = getMarkerSide(tpl.keypoints[idx]);
    }
  }
  return side;
}

function getBoneColor(i, j) {
  const sideA = getMarkerAnatomicalSide(i);
  const sideB = getMarkerAnatomicalSide(j);
  const boneSide = getBoneSide(sideA, sideB);
  return SKELETON_SIDE_COLORS[boneSide] || SKELETON_SIDE_COLORS.center;
}

// Skeleton initialization - does NOT auto-load pairs, user loads explicitly
function initSkeleton(labels) {
  clearAllSkeletons();
  if ($("skeleton-template-select")) $("skeleton-template-select").value = "none";
  updateApplyTargetBadge();
}

// Apply chosen skeleton template to current trial
/**
 * Resolve template connections to `[idxA, idxB, side, color]` pairs for a marker label list.
 * Pure: shared by the active trial and every overlay layer.
 */
function resolveSkeletonPairs(templateObj, labels, segments = []) {
  const pairs = [];
  if (!templateObj || !Array.isArray(templateObj.connections) || !Array.isArray(labels)) return pairs;
  const isZeroBased = (templateObj && typeof templateObj.note === "string" && templateObj.note.includes("0-based"))
    || (Array.isArray(templateObj.connections) && templateObj.connections.some(c => Array.isArray(c) && (String(c[0]).toLowerCase() === "p0" || String(c[1]).toLowerCase() === "p0")));

  const labelMap = new Map();
  labels.forEach((lbl, idx) => {
    const clean = lbl.toLowerCase().trim();
    labelMap.set(clean, idx);
    labelMap.set(clean.replace(/_/g, "-"), idx);
    labelMap.set(clean.replace(/-/g, "_"), idx);
    if (isZeroBased) {
      labelMap.set(`p${idx}`, idx);
    } else {
      labelMap.set(`p${idx + 1}`, idx);
    }
  });

  const tKeypoints = Array.isArray(templateObj.keypoints) ? templateObj.keypoints : [];
  const tKeypointToIdx = new Map();
  tKeypoints.forEach((kpName, kpIdx) => {
    tKeypointToIdx.set(kpName.toLowerCase().trim(), kpIdx);
  });

  for (const conn of templateObj.connections) {
    if (!Array.isArray(conn) || conn.length < 2) continue;
    const aStr = String(conn[0]).toLowerCase().trim();
    const bStr = String(conn[1]).toLowerCase().trim();
    let idxA = -1, idxB = -1;

    if (labelMap.has(aStr)) idxA = labelMap.get(aStr);
    else if (labelMap.has(aStr.replace(/_/g, "-"))) idxA = labelMap.get(aStr.replace(/_/g, "-"));
    else if (labelMap.has(aStr.replace(/-/g, "_"))) idxA = labelMap.get(aStr.replace(/-/g, "_"));
    else if (tKeypointToIdx.has(aStr)) {
      const pIdx = tKeypointToIdx.get(aStr);
      if (pIdx < labels.length) idxA = pIdx;
    }

    if (labelMap.has(bStr)) idxB = labelMap.get(bStr);
    else if (labelMap.has(bStr.replace(/_/g, "-"))) idxB = labelMap.get(bStr.replace(/_/g, "-"));
    else if (labelMap.has(bStr.replace(/-/g, "_"))) idxB = labelMap.get(bStr.replace(/-/g, "_"));
    else if (tKeypointToIdx.has(bStr)) {
      const pIdx = tKeypointToIdx.get(bStr);
      if (pIdx < labels.length) idxB = pIdx;
    }

    if (idxA >= 0 && idxB >= 0 && idxA < labels.length && idxB < labels.length && idxA !== idxB) {
      const getKpName = (str, idx) => {
        if (!/^p\d+$/i.test(str)) return str;
        const pNum = parseInt(str.slice(1), 10);
        const kpIdx = isZeroBased ? pNum : pNum - 1;
        return (tKeypoints[kpIdx] || labels[idx] || str);
      };
      const nameA = getKpName(aStr, idxA);
      const nameB = getKpName(bStr, idxB);
      const sideA = getMarkerSide(nameA);
      const sideB = getMarkerSide(nameB);
      const boneSide = getBoneSide(sideA, sideB);
      const boneColor = SKELETON_SIDE_COLORS[boneSide] || SKELETON_SIDE_COLORS.center;
      pairs.push([idxA, idxB, boneSide, boneColor]);
    }
  }

  if (Array.isArray(segments) && segments.length > 0) {
    for (const seg of segments) {
      if (!Array.isArray(seg) || seg.length < 2) continue;
      const aStr = String(seg[0]).toLowerCase().trim();
      const bStr = String(seg[1]).toLowerCase().trim();
      const idxA = labelMap.get(aStr);
      const idxB = labelMap.get(bStr);
      if (idxA !== undefined && idxB !== undefined && idxA !== idxB) {
        if (!pairs.some(p => (p[0] === idxA && p[1] === idxB) || (p[0] === idxB && p[1] === idxA))) {
          const nameA = labels[idxA] || aStr;
          const nameB = labels[idxB] || bStr;
          const sideA = getMarkerSide(nameA);
          const sideB = getMarkerSide(nameB);
          const boneSide = getBoneSide(sideA, sideB);
          const boneColor = SKELETON_SIDE_COLORS[boneSide] || SKELETON_SIDE_COLORS.center;
          pairs.push([Math.min(idxA, idxB), Math.max(idxA, idxB), boneSide, boneColor]);
        }
      }
    }
  }

  return pairs;
}

function trialPersonGroupKeys(labels) {
  if (!Array.isArray(labels)) return [];
  const keys = [];
  const seen = new Set();
  for (const label of labels) {
    const key = markerGroupKey(label);
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function applySkeletonTemplate(templateObj, groupKey = null) {
  if (!trial) return 0;
  const key = groupKey || activeApplyGroupKey();
  if (!templateObj || !Array.isArray(templateObj.connections)) {
    delete skeletonByGroup[key];
    rebuildSkeletonPairs();
    syncActiveLayerSkeletonState();
    draw();
    return 0;
  }
  if (key === SKELETON_ALL_GROUP && trialPersonGroupKeys(trial.labels).length > 1) {
    status("Click a marker on one person/object, then Load Skeleton (multi-person file).", true);
    return 0;
  }
  const idxs = groupMarkerIndices(trial.labels, key);
  if (idxs.length === 0) {
    status("No markers in the apply target group.", true);
    return 0;
  }
  const localLabels = idxs.map(i => localMarkerLabel(trial.labels[i], key));
  const segs = key === SKELETON_ALL_GROUP ? customSegments : [];
  const localPairs = resolveSkeletonPairs(templateObj, localLabels, segs);
  const pairs = localPairs.map(([a, b, side, color]) => [idxs[a], idxs[b], side, color]);
  if (pairs.length === 0) {
    const targetName = key === SKELETON_ALL_GROUP ? "whole trial" : key;
    status(`Skeleton resolved 0 connections for target "${targetName}" (${idxs.length} markers).`, true);
    return 0;
  }
  skeletonByGroup[key] = { templateId: activeSkeletonTemplate, pairs };
  rebuildSkeletonPairs();
  if ($("bones")) $("bones").checked = skeletonPairs.length > 0;
  syncActiveLayerSkeletonState();
  draw();
  return pairs.length;
}

const DE_LEVA = {
  female: {
    mass: { head: 0.0668, trunk: 0.4257, upper_arm: 0.0255, forearm: 0.0138, hand: 0.0056, thigh: 0.1478, shank: 0.0481, foot: 0.0129 },
    com: { head: 0.4841, trunk: 0.4964, upper_arm: 0.5754, forearm: 0.4559, hand: 0.7474, thigh: 0.3612, shank: 0.4352, foot: 0.4014 }
  },
  male: {
    mass: { head: 0.0694, trunk: 0.4346, upper_arm: 0.0271, forearm: 0.0162, hand: 0.0061, thigh: 0.1416, shank: 0.0433, foot: 0.0137 },
    com: { head: 0.5002, trunk: 0.5138, upper_arm: 0.5772, forearm: 0.4574, hand: 0.7900, thigh: 0.4095, shank: 0.4395, foot: 0.4415 }
  }
};

function createDeLevaCOM() {
  if (!trial || !rawLoadedXYZ) return;
  const template = embeddedTemplates[activeSkeletonTemplate];
  // Whole-body CoM needs a loaded template with named keypoints (MediaPipe 33,
  // SAM MHR-70, Sapiens2, …). Landmark completeness is checked below — not size.
  if (!template || !Array.isArray(template.keypoints) || template.keypoints.length === 0) {
    status("Load a whole-body skeleton (MediaPipe Pose 33, SAM MHR-70, or Sapiens2) before creating de Leva CoM.", true);
    return;
  }
  const groupKey = activeApplyGroupKey();
  if (groupKey === SKELETON_ALL_GROUP && trialPersonGroupKeys(trial.labels).length > 1) {
    status("Click a marker on one person, then Create CoM (multi-person file).", true);
    return;
  }
  const groupIdxs = groupMarkerIndices(trial.labels, groupKey);
  if (groupIdxs.length < 1) {
    const targetName = groupKey === SKELETON_ALL_GROUP ? "whole trial" : groupKey;
    status(`Apply target "${targetName}" has no markers for de Leva CoM.`, true);
    return;
  }
  const normalized = value => String(value).toLowerCase().replaceAll("-", "_");
  // Template keypoint order → trial indices of the active person/group.
  const indices = new Map();
  template.keypoints.forEach((name, kpIdx) => {
    if (kpIdx < groupIdxs.length) indices.set(normalized(name), groupIdxs[kpIdx]);
  });
  const indexOf = (...names) => {
    for (const name of names) {
      if (indices.has(name)) return indices.get(name);
    }
    return -1;
  };
  const ids = {
    nose: indexOf("nose"),
    neck: indexOf("neck"),
    leftShoulder: indexOf("left_shoulder"),
    rightShoulder: indexOf("right_shoulder"),
    leftElbow: indexOf("left_elbow"),
    rightElbow: indexOf("right_elbow"),
    leftWrist: indexOf("left_wrist"),
    rightWrist: indexOf("right_wrist"),
    // MediaPipe Pose 33 has index/pinky tips, not middle-finger tip.
    leftMiddle: indexOf("left_middle_tip", "left_middle_finger4", "left_index", "left_index_tip", "left_pinky"),
    rightMiddle: indexOf("right_middle_tip", "right_middle_finger4", "right_index", "right_index_tip", "right_pinky"),
    leftHip: indexOf("left_hip"),
    rightHip: indexOf("right_hip"),
    leftKnee: indexOf("left_knee"),
    rightKnee: indexOf("right_knee"),
    leftAnkle: indexOf("left_ankle"),
    rightAnkle: indexOf("right_ankle"),
    leftHeel: indexOf("left_heel"),
    rightHeel: indexOf("right_heel"),
    // MediaPipe Pose 33 exposes a single foot_index tip per side.
    leftBigToe: indexOf("left_big_toe_tip", "left_big_toe", "left_foot_index"),
    rightBigToe: indexOf("right_big_toe_tip", "right_big_toe", "right_foot_index"),
    leftSmallToe: indexOf("left_small_toe_tip", "left_small_toe", "left_foot_index"),
    rightSmallToe: indexOf("right_small_toe_tip", "right_small_toe", "right_foot_index")
  };
  const requiredKeys = [
    "nose", "leftShoulder", "rightShoulder", "leftElbow", "rightElbow",
    "leftWrist", "rightWrist", "leftMiddle", "rightMiddle",
    "leftHip", "rightHip", "leftKnee", "rightKnee",
    "leftAnkle", "rightAnkle", "leftHeel", "rightHeel"
  ];
  const missingRequired = requiredKeys.filter(key => ids[key] < 0);
  if (ids.leftBigToe < 0 && ids.leftSmallToe < 0) missingRequired.push("leftToe");
  if (ids.rightBigToe < 0 && ids.rightSmallToe < 0) missingRequired.push("rightToe");
  // Neck is optional: MediaPipe Pose has none; head proximal falls back to shoulder mid.
  if (missingRequired.length) {
    status(`The selected skeleton lacks landmarks required by de Leva CoM: ${missingRequired.join(", ")}.`, true);
    return;
  }

  const sex = $("com-sex")?.value === "female" ? "female" : "male";
  const coefficients = DE_LEVA[sex];
  const midpoint = (a, b) => valid(a) && valid(b)
    ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
    : null;
  const firstValid = (...pts) => {
    for (const pt of pts) {
      if (valid(pt)) return pt;
    }
    return null;
  };
  const comTrajectory = rawLoadedXYZ.map(points => {
    const p = key => (ids[key] >= 0 ? points[ids[key]] : null);
    const shoulderMid = midpoint(p("leftShoulder"), p("rightShoulder"));
    const hipMid = midpoint(p("leftHip"), p("rightHip"));
    const neckPt = firstValid(p("neck"), shoulderMid);
    const leftToes = firstValid(
      midpoint(p("leftBigToe"), p("leftSmallToe")),
      p("leftBigToe"),
      p("leftSmallToe")
    );
    const rightToes = firstValid(
      midpoint(p("rightBigToe"), p("rightSmallToe")),
      p("rightBigToe"),
      p("rightSmallToe")
    );
    const segments = [
      ["head", neckPt, p("nose")],
      ["trunk", shoulderMid, hipMid],
      ["upper_arm", p("leftShoulder"), p("leftElbow")],
      ["upper_arm", p("rightShoulder"), p("rightElbow")],
      ["forearm", p("leftElbow"), p("leftWrist")],
      ["forearm", p("rightElbow"), p("rightWrist")],
      ["hand", p("leftWrist"), p("leftMiddle")],
      ["hand", p("rightWrist"), p("rightMiddle")],
      ["thigh", p("leftHip"), p("leftKnee")],
      ["thigh", p("rightHip"), p("rightKnee")],
      ["shank", p("leftKnee"), p("leftAnkle")],
      ["shank", p("rightKnee"), p("rightAnkle")],
      ["foot", p("leftHeel"), leftToes],
      ["foot", p("rightHeel"), rightToes]
    ];
    const weighted = [0, 0, 0];
    let availableMass = 0;
    for (const [segment, proximal, distal] of segments) {
      if (!valid(proximal) || !valid(distal)) continue;
      const fraction = coefficients.com[segment];
      const mass = coefficients.mass[segment];
      for (let axis = 0; axis < 3; axis++) {
        weighted[axis] += mass * (proximal[axis] + fraction * (distal[axis] - proximal[axis]));
      }
      availableMass += mass;
    }
    return availableMass > 0 ? weighted.map(value => value / availableMass) : null;
  });

  const label = groupKey === SKELETON_ALL_GROUP ? "CoM" : `CoM_${groupKey}`;
  let comIndex = trial.labels.findIndex(existing => existing === label);
  // Replace a legacy long name or previous CoM for the same apply target.
  if (comIndex < 0) {
    comIndex = trial.labels.findIndex(existing => {
      if (!isComLabel(existing)) return false;
      if (groupKey === SKELETON_ALL_GROUP) return existing === "CoM" || String(existing).startsWith("CenterOfMass_deLeva");
      return existing === `CoM_${groupKey}` || String(existing).startsWith(`CenterOfMass_deLeva_${groupKey}_`);
    });
  }
  if (comIndex < 0) {
    comIndex = trial.labels.length;
    trial.labels.push(label);
    rawLoadedXYZ.forEach((points, index) => points.push(comTrajectory[index]));
  } else {
    trial.labels[comIndex] = label;
    rawLoadedXYZ.forEach((points, index) => { points[comIndex] = comTrajectory[index]; });
  }
  recomputeTrialXYZ();
  refreshMarkerSelectors();
  buildTable();
  activeMarkerIndex = comIndex;
  selectedMarkerIndices = new Set([comIndex]);
  if ($("marker-select")) $("marker-select").value = String(comIndex);
  applySkeletonTemplate(template, groupKey);
  updateApplyTargetBadge();
  syncMarkerSizeUI();
  if ($("marker-count-badge")) $("marker-count-badge").textContent = `${trial.labels.length} markers`;
  status(`Created ${label}; the virtual marker is included in CSV, C3D, Blender, BVH, and HTML exports.`);
}

function drawSkeleton(pts, targetCtx = ctx, w = canvas.clientWidth, h = canvas.clientHeight, pairs = skeletonPairs) {
  if (!$("bones") || !$("bones").checked || !pairs.length || !pts) return;
  const isAuto = skeletonColor === "auto";
  for (const pair of pairs) {
    const i = pair[0], j = pair[1];
    if (valid(pts[i]) && valid(pts[j])) {
      const color = isAuto ? (pair[3] || getBoneColor(i, j)) : skeletonColor;
      line(pts[i], pts[j], color, 2, targetCtx, w, h);
    }
  }
}

/** Labels + template that pitch helpers resolve against (active trial by default). */
function activeFieldScene() {
  return { labels: trial ? trial.labels : null, template: activeSkeletonTemplate };
}

/** Resolve marker index by label (case/underscore insensitive). */
function markerIndexByLabel(name, labels = trial && trial.labels) {
  if (!labels || !name) return -1;
  const want = String(name).toLowerCase().trim().replace(/-/g, "_");
  for (let i = 0; i < labels.length; i++) {
    const lbl = String(labels[i] || "").toLowerCase().trim().replace(/-/g, "_");
    if (lbl === want) return i;
  }
  return -1;
}

function markerAt(pts, name, labels = trial && trial.labels) {
  const idx = markerIndexByLabel(name, labels);
  if (idx < 0 || !pts || !valid(pts[idx])) return null;
  return pts[idx];
}

/** Project and stroke a closed or open polyline in world XYZ. */
function drawWorldPolyline(worldPts, color, width, targetCtx, w, h, closed = false) {
  if (!worldPts || worldPts.length < 2) return;
  const projected = [];
  for (const p of worldPts) {
    if (!valid(p)) return;
    projected.push(projectOriented(p, w, h));
  }
  targetCtx.beginPath();
  targetCtx.moveTo(projected[0][0], projected[0][1]);
  for (let i = 1; i < projected.length; i++) {
    targetCtx.lineTo(projected[i][0], projected[i][1]);
  }
  if (closed) targetCtx.closePath();
  targetCtx.strokeStyle = color;
  targetCtx.lineWidth = width;
  targetCtx.stroke();
}

/** FIFA Law 1 / vailá regulation radius for centre circle and penalty arc (m). */
const PENALTY_ARC_RADIUS_M = 9.15;

/**
 * Resolve a pitch landmark by semantic name, with fallbacks for pN-only trials.
 * Mirrors applySkeletonTemplate dual 0/1-based indexing when using template keypoints.
 */
function pitchMarkerAt(pts, name, aliases = [], scene = activeFieldScene()) {
  const labels = scene.labels;
  const names = [name, ...aliases];
  for (const n of names) {
    const hit = markerAt(pts, n, labels);
    if (hit) return hit;
  }
  const tpl = embeddedTemplates[scene.template];
  const kps = tpl && Array.isArray(tpl.keypoints) ? tpl.keypoints : [];
  if (!kps.length || !labels || !pts) return null;

  const isZeroBased = (typeof tpl.note === "string" && tpl.note.includes("0-based"))
    || (Array.isArray(tpl.connections) && tpl.connections.some(c => Array.isArray(c)
      && (String(c[0]).toLowerCase() === "p0" || String(c[1]).toLowerCase() === "p0")));

  for (const n of names) {
    const want = String(n).toLowerCase().trim().replace(/-/g, "_");
    const kpIdx = kps.findIndex(k => String(k).toLowerCase().trim().replace(/-/g, "_") === want);
    if (kpIdx < 0) continue;
    // Prefer trial index whose pN token maps to this keypoint slot.
    for (let i = 0; i < labels.length; i++) {
      const lbl = String(labels[i] || "").toLowerCase().trim();
      const m = /^p(\d+)$/.exec(lbl);
      if (!m) continue;
      const pNum = parseInt(m[1], 10);
      const slot = isZeroBased ? pNum : pNum - 1;
      if (slot === kpIdx && valid(pts[i])) return pts[i];
    }
    if (kpIdx < pts.length && valid(pts[kpIdx])) return pts[kpIdx];
  }
  return null;
}

/**
 * Penalty arc ("meia-lua") per vailá drawsportsfields.penalty_arc_geometry.
 * Returns {center:[x,y], radius, theta1, theta2} with angles in radians, or null.
 */
function penaltyArcGeometry(pts, side, scene = activeFieldScene()) {
  const spot = pitchMarkerAt(pts, `${side}_penalty_spot`, [], scene);
  if (!spot) return null;
  const center = [spot[0], spot[1]];

  const intersectionKeys = [
    `${side}_penalty_arc_left_intersection`,
    `${side}_penalty_arc_right_intersection`,
  ];
  // vailá alias: penalty_area_top_left → pen_box_bottom_inner (same line X as top_inner).
  let lineX = null;
  for (const key of [
    ...intersectionKeys,
    `${side}_penalty_area_top_left`,
    `${side}_pen_box_bottom_inner`,
    `${side}_pen_box_top_inner`,
  ]) {
    const p = pitchMarkerAt(pts, key, [], scene);
    if (p) {
      lineX = p[0];
      break;
    }
  }
  if (lineX == null) return null;

  let radius = null;
  for (const key of intersectionKeys) {
    const p = pitchMarkerAt(pts, key, [], scene);
    if (p) {
      radius = Math.hypot(p[0] - center[0], p[1] - center[1]);
      break;
    }
  }
  if (radius == null) {
    const field = pitchMarkerAt(pts, "center_field", [], scene);
    const circleTop = pitchMarkerAt(pts, "center_circle_top", ["center_circle_top_intersection"], scene);
    if (field && circleTop) {
      radius = Math.abs(circleTop[1] - field[1]);
    }
  }
  if (radius == null || !(radius > 0)) radius = PENALTY_ARC_RADIUS_M;

  const dx = Math.abs(lineX - center[0]);
  if (!(dx > 0 && dx < radius)) return null;
  const theta = Math.acos(Math.min(1, Math.max(-1, dx / radius)));
  if (side === "left") {
    return { center, radius, theta1: -theta, theta2: theta };
  }
  return { center, radius, theta1: Math.PI - theta, theta2: Math.PI + theta };
}

/**
 * Procedural center circle + penalty arcs for soccerfield_kiki49.
 * Mirrors vaila/drawsportsfields.py penalty_arc_geometry (Law 1 / FIFA).
 */
function drawSoccerFieldCurves(pts, targetCtx = ctx, w = canvas.clientWidth, h = canvas.clientHeight, scene = activeFieldScene()) {
  if (!$("bones") || !$("bones").checked || !pts) return;
  if (scene.template !== "soccerfield_kiki49") return;

  const isLight = currentTheme === "light";
  const lineColor = isLight ? "rgba(148, 163, 184, 0.95)" : "rgba(226, 232, 240, 0.9)";
  const floorZ = getFloorHeight();
  const nSeg = 64;

  const center = pitchMarkerAt(pts, "center_field", [], scene);
  const circleTop = pitchMarkerAt(pts, "center_circle_top", ["center_circle_top_intersection"], scene);
  let centerRadius = PENALTY_ARC_RADIUS_M;
  if (center && circleTop) {
    const ry = Math.abs(circleTop[1] - center[1]);
    if (ry > 0) centerRadius = ry;
  }

  if (center && centerRadius > 0) {
    const ring = [];
    for (let i = 0; i <= nSeg; i++) {
      const a = (i / nSeg) * Math.PI * 2;
      ring.push([
        center[0] + centerRadius * Math.cos(a),
        center[1] + centerRadius * Math.sin(a),
        floorZ,
      ]);
    }
    drawWorldPolyline(ring, lineColor, 2, targetCtx, w, h, false);
  }

  for (const side of ["left", "right"]) {
    const geom = penaltyArcGeometry(pts, side, scene);
    if (!geom) continue;
    const span = geom.theta2 - geom.theta1;
    const steps = Math.max(16, Math.ceil(nSeg * Math.abs(span) / (Math.PI * 2)));
    const arc = [];
    for (let i = 0; i <= steps; i++) {
      const ang = geom.theta1 + span * (i / steps);
      arc.push([
        geom.center[0] + geom.radius * Math.cos(ang),
        geom.center[1] + geom.radius * Math.sin(ang),
        floorZ,
      ]);
    }
    drawWorldPolyline(arc, lineColor, 2, targetCtx, w, h, false);
  }
}

// Draw 3D Physical Force Platforms on Floor
function drawForcePlates(targetCtx = ctx, w = canvas.clientWidth, h = canvas.clientHeight) {
  if (!trial || !trial.force_plates || !trial.force_plates.length || !showForcePlates) return;
  const isLight = currentTheme === "light";
  const fillColor = isLight ? "rgba(203, 213, 225, 0.45)" : "rgba(30, 41, 59, 0.55)";
  const strokeColor = isLight ? "rgba(100, 116, 139, 0.85)" : "rgba(71, 85, 105, 0.9)";
  const gridColor = isLight ? "rgba(148, 163, 184, 0.35)" : "rgba(51, 65, 85, 0.45)";
  const labelColor = isLight ? "#334155" : "#94a3b8";

  for (const fp of trial.force_plates) {
    if (!fp.corners || fp.corners.length < 4) continue;
    const c = fp.corners;
    const p0 = project(c[0], w, h), p1 = project(c[1], w, h);
    const p2 = project(c[2], w, h), p3 = project(c[3], w, h);

    if (!Number.isFinite(p0[0]) || !Number.isFinite(p1[0]) || !Number.isFinite(p2[0]) || !Number.isFinite(p3[0])) continue;

    // Draw plate surface quad
    targetCtx.beginPath();
    targetCtx.moveTo(p0[0], p0[1]);
    targetCtx.lineTo(p1[0], p1[1]);
    targetCtx.lineTo(p2[0], p2[1]);
    targetCtx.lineTo(p3[0], p3[1]);
    targetCtx.closePath();

    targetCtx.fillStyle = fillColor;
    targetCtx.fill();
    targetCtx.strokeStyle = strokeColor;
    targetCtx.lineWidth = 1.5;
    targetCtx.stroke();

    // Internal cross markings
    const midTop = [(c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2, (c[0][2] + c[1][2]) / 2];
    const midBot = [(c[3][0] + c[2][0]) / 2, (c[3][1] + c[2][1]) / 2, (c[3][2] + c[2][2]) / 2];
    const midLeft = [(c[0][0] + c[3][0]) / 2, (c[0][1] + c[3][1]) / 2, (c[0][2] + c[3][2]) / 2];
    const midRight = [(c[1][0] + c[2][0]) / 2, (c[1][1] + c[2][1]) / 2, (c[1][2] + c[2][2]) / 2];

    const pmTop = project(midTop, w, h), pmBot = project(midBot, w, h);
    const pmLeft = project(midLeft, w, h), pmRight = project(midRight, w, h);

    targetCtx.strokeStyle = gridColor;
    targetCtx.lineWidth = 1;
    targetCtx.beginPath();
    targetCtx.moveTo(pmTop[0], pmTop[1]);
    targetCtx.lineTo(pmBot[0], pmBot[1]);
    targetCtx.moveTo(pmLeft[0], pmLeft[1]);
    targetCtx.lineTo(pmRight[0], pmRight[1]);
    targetCtx.stroke();

    // Plate Label at center
    const center3D = [
      (c[0][0] + c[2][0]) / 2,
      (c[0][1] + c[2][1]) / 2,
      (c[0][2] + c[2][2]) / 2,
    ];
    const pc = project(center3D, w, h);
    targetCtx.fillStyle = labelColor;
    targetCtx.font = "bold 11px system-ui, sans-serif";
    targetCtx.textAlign = "center";
    targetCtx.textBaseline = "middle";
    targetCtx.fillText(fp.name || `FP${fp.id + 1}`, pc[0], pc[1]);
    targetCtx.textAlign = "left";
    targetCtx.textBaseline = "alphabetic";
  }
}

// Draw Dynamic Ground Reaction Force (GRF) Vectors & COP
function drawForceVectors(targetCtx = ctx, w = canvas.clientWidth, h = canvas.clientHeight) {
  if (!trial || !trial.force_plates || !trial.force_plates.length || !showForceVectors) return;
  const isLight = currentTheme === "light";
  const vectorColor = isLight ? "#ea580c" : "#f97316";
  const copColor = isLight ? "#eab308" : "#facc15";

  let totalFz = 0;
  const plateReadouts = [];

  for (const fp of trial.force_plates) {
    if (!fp.cop || !fp.force) continue;
    const cop = fp.cop[frame];
    const force = fp.force[frame];
    const contact = fp.contact ? fp.contact[frame] : true;

    if (!cop || !valid(cop) || !force || !valid(force) || !contact) continue;

    const fz = force[2];
    const fMag = Math.hypot(force[0], force[1], force[2]);
    if (Math.abs(fz) < forceThreshold || fMag < 1.0) continue;

    totalFz += fz;
    plateReadouts.push(`${fp.name}: ${Math.round(fz)} N`);

    // Project Center of Pressure
    const pCop = project(cop, w, h);

    // Tip of vector in 3D (meters)
    const tip3D = [
      cop[0] + force[0] * forceVectorScale,
      cop[1] + force[1] * forceVectorScale,
      cop[2] + force[2] * forceVectorScale,
    ];
    const pTip = project(tip3D, w, h);

    if (!Number.isFinite(pCop[0]) || !Number.isFinite(pTip[0])) continue;

    // Draw COP marker on plate surface
    targetCtx.beginPath();
    targetCtx.arc(pCop[0], pCop[1], 4.5, 0, Math.PI * 2);
    targetCtx.fillStyle = copColor;
    targetCtx.fill();
    targetCtx.strokeStyle = isLight ? "#0f172a" : "#ffffff";
    targetCtx.lineWidth = 1.5;
    targetCtx.stroke();

    // Draw 3D Force Vector Shaft
    targetCtx.beginPath();
    targetCtx.moveTo(pCop[0], pCop[1]);
    targetCtx.lineTo(pTip[0], pTip[1]);
    targetCtx.strokeStyle = vectorColor;
    targetCtx.lineWidth = 3.5;
    targetCtx.stroke();

    // Draw Arrowhead at tip
    const dx = pTip[0] - pCop[0], dy = pTip[1] - pCop[1];
    const len = Math.hypot(dx, dy);
    if (len > 4) {
      const angle = Math.atan2(dy, dx);
      const headLen = Math.min(14, len * 0.4);
      const headAngle = Math.PI / 6;

      targetCtx.beginPath();
      targetCtx.moveTo(pTip[0], pTip[1]);
      targetCtx.lineTo(
        pTip[0] - headLen * Math.cos(angle - headAngle),
        pTip[1] - headLen * Math.sin(angle - headAngle)
      );
      targetCtx.lineTo(
        pTip[0] - headLen * Math.cos(angle + headAngle),
        pTip[1] - headLen * Math.sin(angle + headAngle)
      );
      targetCtx.closePath();
      targetCtx.fillStyle = vectorColor;
      targetCtx.fill();
    }

    // Force magnitude readout next to arrow tip
    targetCtx.font = "bold 11px system-ui, sans-serif";
    targetCtx.fillStyle = isLight ? "#0f172a" : "#f0f6fc";
    targetCtx.fillText(`${Math.round(fMag)} N`, pTip[0] + 8, pTip[1] - 4);
  }

  // Update sidebar readouts
  if ($("total-fz-val")) {
    $("total-fz-val").textContent = `${Math.round(totalFz)} N`;
  }
  if ($("plate-mini-readouts")) {
    $("plate-mini-readouts").textContent = plateReadouts.length > 0 ? plateReadouts.join(" · ") : "No active contact";
  }
}

// Render 3D scene to any canvas context (main scene or detached popout window)
function drawSceneToContext(targetCtx, w, h) {
  targetCtx.clearRect(0, 0, w, h);
  if (!trial) return;

  drawGroundGrid(targetCtx, w, h);

  // Draw Force Platforms on the floor
  drawForcePlates(targetCtx, w, h);

  // Draw Ground Reaction Force Vectors & Center of Pressure
  drawForceVectors(targetCtx, w, h);

  const pts = trial.xyz[frame] || [];
  const activeIdx = activeMarkerIndex;
  const a = Number($("marker-a") ? $("marker-a").value : 0);
  const b = Number($("marker-b") ? $("marker-b").value : 1);
  const isLight = currentTheme === "light";

  // Coordinate axes at origin
  const origin = [0, 0, 0];
  const axesColors = isLight
    ? ["#dc2626", "#16a34a", "#2563eb"]
    : ["#ef8686", "#82d99d", "#7faeeb"];
  const axesLabels = ["X", "Y", "Z"];
  for (let i = 0; showLabAxes && i < 3; i++) {
    const end = [0, 0, 0]; end[i] = span * 0.22;
    line(origin, end, axesColors[i], 2, targetCtx, w, h);
    const p = project(end, w, h);
    targetCtx.fillStyle = axesColors[i];
    targetCtx.font = "bold 11px system-ui, sans-serif";
    targetCtx.fillText(axesLabels[i], p[0] + 5, p[1]);
  }

  // Other layers (time-synced overlays) under the active trial
  drawLayerOverlays(targetCtx, w, h);

  // Draw Skeleton Bones
  drawSkeleton(pts, targetCtx, w, h);
  // Kiki pitch: procedural center circle + penalty arcs (meia-lua)
  drawSoccerFieldCurves(pts, targetCtx, w, h);

  // Trajectory Trail of active marker
  if ($("trail") && $("trail").checked && activeIdx >= 0 && activeIdx < trial.labels.length) {
    const trailColor = isLight ? "#0f766e" : "#35827c";
    for (let f = Math.max(1, frame - 120); f <= frame; f++) {
      const p = trial.xyz[f - 1][activeIdx], q = trial.xyz[f][activeIdx];
      if (valid(p) && valid(q)) line(p, q, trailColor, 1.5, targetCtx, w, h);
    }
  }

  // Distance line between Marker A and B (optional toggle)
  if (showDistance && valid(pts[a]) && valid(pts[b])) {
    const distColor = isLight ? "#b45309" : "#f2c875";
    line(pts[a], pts[b], distColor, 2, targetCtx, w, h);
  }

  // Live 3D Coordinate Triads for s1 and s2 segment bases (RGB: X=Red, Y=Green, Z=Blue)
  drawKinematicsTriads(targetCtx, w, h);

  // Live 3D Vector Angle & Arc (Dot Product)
  drawVectorAngle3D(targetCtx, w, h);

  // Render Marker Points with custom size and custom/palette color
  const visible = pts.map((p, i) => ({ p, i })).filter(v => valid(v.p)).map(v => ({ ...v, q: project(v.p, w, h) })).sort((a, b) => b.q[2] - a.q[2]);

  const actColor = isLight ? "#0f766e" : "#59dec3";
  const bColor = isLight ? "#b45309" : "#f2c875";
  const themeDefaultColor = isLight ? "#475569" : "#9bbed7";

  for (const { i, q } of visible) {
    const isAct = i === activeIdx;
    const isSelected = selectedMarkerIndices.has(i);
    const isA = showDistance && i === a, isB = showDistance && i === b;
    const isCOM = isComLabel(trial.labels[i]);
    const baseRadius = effectiveMarkerSize(i);
    targetCtx.beginPath();
    const radius = isAct || isCOM ? Math.max(3, baseRadius * 1.7) : (isA || isB ? Math.max(2.5, baseRadius * 1.4) : baseRadius);
    targetCtx.arc(q[0], q[1], radius, 0, Math.PI * 2);

    const ptColor = effectiveMarkerColor(i, themeDefaultColor);

    targetCtx.fillStyle = isCOM ? "#ec4899" : (isAct ? actColor : (isA ? actColor : (isB ? bColor : ptColor)));
    targetCtx.fill();

    // Group highlight halo for selected markers that are not the single active marker
    if (isSelected && !isAct) {
      targetCtx.beginPath();
      targetCtx.arc(q[0], q[1], radius + 2.5, 0, Math.PI * 2);
      targetCtx.strokeStyle = isLight ? "rgba(15, 118, 110, 0.85)" : "rgba(89, 222, 195, 0.85)";
      targetCtx.lineWidth = 1.8;
      targetCtx.stroke();
    }

    // Persistent golden halo for pinned / marked markers
    const isPinned = pinnedMarkerIndices.has(i);
    if (isPinned) {
      targetCtx.beginPath();
      targetCtx.arc(q[0], q[1], radius + 4.5, 0, Math.PI * 2);
      targetCtx.strokeStyle = isLight ? "#d97706" : "#f59e0b";
      targetCtx.lineWidth = 2.2;
      targetCtx.stroke();
    }

    if (isAct || isCOM) {
      targetCtx.strokeStyle = isLight ? "#0f172a" : "#ffffff";
      targetCtx.lineWidth = Math.max(1.5, baseRadius * 0.4);
      targetCtx.stroke();
    }

    const showGlobalLabels = $("labels") && $("labels").checked;
    if (showGlobalLabels || isPinned) {
      targetCtx.fillStyle = isPinned
        ? (isLight ? "#b45309" : "#fcd34d")
        : (isAct ? (isLight ? "#0f172a" : "#ffffff") : (isLight ? "#475569" : "#adbdcd"));
      targetCtx.font = (isPinned || isAct ? "bold 11px" : "10px") + " system-ui, sans-serif";
      const prefix = isPinned ? "📌 " : "";
      targetCtx.fillText(prefix + trial.labels[i], q[0] + radius + 3, q[1] - 3);
    }
  }

  // Draw Marquee Box Selection Overlay if dragging in select mode
  if (selectionBox && targetCtx === ctx) {
    targetCtx.save();
    const bx = Math.min(selectionBox.x1, selectionBox.x2);
    const by = Math.min(selectionBox.y1, selectionBox.y2);
    const bw = Math.abs(selectionBox.x2 - selectionBox.x1);
    const bh = Math.abs(selectionBox.y2 - selectionBox.y1);
    targetCtx.fillStyle = isLight ? "rgba(15, 118, 110, 0.15)" : "rgba(89, 222, 195, 0.15)";
    targetCtx.fillRect(bx, by, bw, bh);
    targetCtx.strokeStyle = isLight ? "#0f766e" : "#59dec3";
    targetCtx.lineWidth = 1.5;
    targetCtx.setLineDash([4, 3]);
    targetCtx.strokeRect(bx, by, bw, bh);
    targetCtx.restore();
  }
}

// 3D Scene Rendering
function draw() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (w > 0 && h > 0) {
    drawSceneToContext(ctx, w, h);
  }
  if (!trial) return;

  // Update Frame readout & timeline slider
  const curTime = (frame / trial.rate_hz).toFixed(3);
  const totalTime = ((trial.xyz.length - 1) / trial.rate_hz).toFixed(3);
  $("frame").textContent = `${frame + 1} / ${trial.xyz.length} · ${curTime} s / ${totalTime} s`;
  $("timeline").value = String(frame);
  if (layers.length) updateLayerFrameReadouts();
  if ($("clean-curr-frame-label")) {
    $("clean-curr-frame-label").textContent = `f=${frame}`;
  }

  // Update distance readout
  const d = distances[frame];
  if ($("distance")) {
    if (!showDistance) {
      $("distance").textContent = Number.isFinite(d) ? `${d.toFixed(4)} m (Hidden)` : "Hidden";
      $("distance").style.opacity = "0.55";
    } else {
      $("distance").textContent = Number.isFinite(d) ? `${d.toFixed(4)} m` : "Missing";
      $("distance").style.opacity = "1";
    }
  }

  // Update Vector Dot Product Angle readout
  const curAngle = angles[frame];
  if ($("angle-metric-val")) {
    if (!showAngle) {
      $("angle-metric-val").textContent = Number.isFinite(curAngle) ? `${curAngle.toFixed(2)}° (Hidden)` : "Hidden";
      $("angle-metric-val").style.opacity = "0.55";
    } else {
      $("angle-metric-val").textContent = Number.isFinite(curAngle) ? `${curAngle.toFixed(2)}°` : "Missing";
      $("angle-metric-val").style.opacity = "1";
    }
  }
  if ($("angle-details-val")) {
    const is3pt = angleMode === "3pt";
    const isAbs = angleMode === "abs";
    const a = Number($("angle-marker-a") ? $("angle-marker-a").value : 0);
    const b = Number($("angle-marker-b") ? $("angle-marker-b").value : 1);
    const c = Number($("angle-marker-c") ? $("angle-marker-c").value : 2);
    const v1a = Number($("angle-v1-a") ? $("angle-v1-a").value : 0);
    const v1b = Number($("angle-v1-b") ? $("angle-v1-b").value : 1);
    const v2c = Number($("angle-v2-c") ? $("angle-v2-c").value : 2);
    const v2d = Number($("angle-v2-d") ? $("angle-v2-d").value : 3);
    const absA = Number($("angle-abs-a") ? $("angle-abs-a").value : 0);
    const absB = Number($("angle-abs-b") ? $("angle-abs-b").value : 1);
    const absAxis = $("angle-abs-axis") ? $("angle-abs-axis").value : "+Z";
    const framePts = trial.xyz[frame];
    let u = null, v = null;
    if (framePts) {
      if (is3pt) {
        const pa = framePts[a], pb = framePts[b], pc = framePts[c];
        if (valid(pa) && valid(pb) && valid(pc)) {
          u = [pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]];
          v = [pc[0] - pb[0], pc[1] - pb[1], pc[2] - pb[2]];
        }
      } else if (isAbs) {
        const pa = framePts[absA], pb = framePts[absB];
        if (valid(pa) && valid(pb)) {
          const segVec = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
          const axisData = getGlobalAxisVector(absAxis, segVec);
          u = axisData.uVec;
          v = axisData.refVec;
        }
      } else {
        const p1 = framePts[v1a], p2 = framePts[v1b], p3 = framePts[v2c], p4 = framePts[v2d];
        if (valid(p1) && valid(p2) && valid(p3) && valid(p4)) {
          u = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
          v = [p4[0] - p3[0], p4[1] - p3[1], p4[2] - p3[2]];
        }
      }
    }
    if (u && v) {
      const normU = Math.hypot(u[0], u[1], u[2]);
      const normV = Math.hypot(v[0], v[1], v[2]);
      const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
      $("angle-details-val").textContent = `u·v: ${dot.toFixed(4)} | ||u||: ${normU.toFixed(3)} m | ||v||: ${normV.toFixed(3)} m`;
    } else {
      $("angle-details-val").textContent = "u·v: — | ||u||: — | ||v||: —";
    }
  }

  // Draw charts and update table
  drawPlot1();
  drawPlot2();
  updateTable();
  updateKinematicsLiveUI();

  // Synchronize any popped out subwindows, including keyed mosaic tiles
  // (e.g. "panel-3d#1", "panel-3d#2" — see tileMosaicViews()).
  for (const paneId of Object.keys(popoutWindows)) {
    syncPopoutContent(paneId);
  }

  // Keep the reference video (if loaded) frame-locked to playback.
  syncRefVideo();
}

// Curve visibility states for Plot 1 and Plot 2
let plot1CurveVisibility = { x: true, y: true, z: true };
let plot2CurveVisibility = { x: true, y: true, z: true };
let interpolatedMarkers = {}; // markerIndex -> original raw trajectory backup

function findSeriesGaps(values) {
  const gaps = [];
  if (!values || !values.length) return gaps;
  const n = values.length;
  let i = 0;
  while (i < n) {
    if (values[i] !== null && Number.isFinite(values[i])) {
      i++;
      continue;
    }
    const start = i;
    while (i < n && (values[i] === null || !Number.isFinite(values[i]))) {
      i++;
    }
    const end = i - 1;
    gaps.push({ start, end, length: end - start + 1 });
  }
  return gaps;
}

function getActiveMarkerGaps() {
  if (!trial || !trial.xyz || activeMarkerIndex < 0 || activeMarkerIndex >= trial.labels.length) return [];
  const xVals = trial.xyz.map(p => (valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][0] : NaN));
  return findSeriesGaps(xVals);
}

function updatePlotHeaderUI(plotNum, mode) {
  const prefix = `plot${plotNum}`;
  const toggleGroup = $(`${prefix}-curve-toggles`);
  const interpTools = $(`${prefix}-interp-tools`);
  const gapBadge = $(`${prefix}-gap-badge`);
  const revertBtn = $(`btn-revert-plot${plotNum}`);

  const isActiveMarkerMode = mode && mode.startsWith("active-");
  const derivMode = parseDerivMode(mode);
  const isXyzMode = mode === "active-xyz" || (derivMode !== null && derivMode.part === "xyz");
  const methodSel = $(`${prefix}-deriv-method`);
  if (methodSel) methodSel.style.display = derivMode ? "" : "none";
  const derivBtn = $(`btn-export-${prefix}-derivs`);
  if (derivBtn) derivBtn.style.display = derivMode ? "" : "none";
  if (derivMode) syncDerivMethodUI();

  // Curve chips (X, Y, Z)
  if (toggleGroup) {
    toggleGroup.style.display = isXyzMode ? "inline-flex" : "none";
    const vis = plotNum === 1 ? plot1CurveVisibility : plot2CurveVisibility;
    const btnX = $(`btn-${prefix}-chip-x`);
    const btnY = $(`btn-${prefix}-chip-y`);
    const btnZ = $(`btn-${prefix}-chip-z`);
    if (btnX) btnX.classList.toggle("active", Boolean(vis.x));
    if (btnY) btnY.classList.toggle("active", Boolean(vis.y));
    if (btnZ) btnZ.classList.toggle("active", Boolean(vis.z));
  }

  // Active marker gaps & interpolation tools
  if (isActiveMarkerMode && trial && trial.xyz && activeMarkerIndex >= 0 && activeMarkerIndex < trial.labels.length) {
    const gaps = getActiveMarkerGaps();
    const totalMissing = gaps.reduce((acc, g) => acc + g.length, 0);
    const totalFrames = trial.xyz.length;
    const markerName = trial.labels[activeMarkerIndex] || `Marker ${activeMarkerIndex + 1}`;

    if (gapBadge) {
      gapBadge.style.display = "inline-flex";
      if (totalMissing > 0) {
        const pct = ((totalMissing / totalFrames) * 100).toFixed(1);
        gapBadge.className = "gap-badge error";
        gapBadge.textContent = `⚠ ${totalMissing} gaps (${pct}%)`;
        gapBadge.title = `${totalMissing} missing frames in "${markerName}". Click ⚡ Interpolate to gap-fill.`;
      } else {
        gapBadge.className = "gap-badge ok";
        gapBadge.textContent = "✓ 100% OK";
        gapBadge.title = `No missing frames in "${markerName}". Trajectory is complete.`;
      }
    }

    if (interpTools) {
      interpTools.style.display = "inline-flex";
    }

    if (revertBtn) {
      revertBtn.style.display = interpolatedMarkers[activeMarkerIndex] ? "inline-block" : "none";
    }
  } else {
    if (gapBadge) gapBadge.style.display = "none";
    if (interpTools) interpTools.style.display = "none";
    if (revertBtn) revertBtn.style.display = "none";
  }
}

function drawPlot1() {
  const canvasG = graph1;
  const gx = gx1;
  const mode = $("plot1-mode") ? $("plot1-mode").value : "active-xyz";
  updatePlotHeaderUI(1, mode);
  drawSinglePlot(canvasG, gx, mode, $("plot1-readout"), 1);
}

function drawPlot2() {
  if (!graph2 || !$("panel-plot2") || $("panel-plot2").hidden) return;
  const canvasG = $("graph2");
  const gx = graph2;
  const mode = $("plot2-mode") ? $("plot2-mode").value : "active-z";
  updatePlotHeaderUI(2, mode);
  drawSinglePlot(canvasG, gx, mode, $("plot2-readout"), 2);
}

function drawPlots() {
  drawPlot1();
  drawPlot2();
}

// ── Marker derivatives (velocity / acceleration) ───────────────────────────
// Modes: active-(vel|acc)-(xyz|3d|xy|xz|yz). "central" (default) mirrors
// biomech_math/derivatives.py: v = (p[i+1]-p[i-1])/2dt, a = second difference, NaN at
// or next to a gap. "spline" asks the server (GCV smoothing spline, analytic derivatives).
const DERIV_MODE_RE = /^active-(vel|acc)-(xyz|3d|xy|xz|yz)$/;
const DERIV_KEYS = ["x", "y", "z", "vx", "vy", "vz", "v3d", "vxy", "vxz", "vyz", "ax", "ay", "az", "a3d", "axy", "axz", "ayz"];
let derivMethod = "central";
const derivCache = new Map();

function parseDerivMode(mode) {
  const m = DERIV_MODE_RE.exec(mode || "");
  return m ? { kind: m[1], part: m[2] } : null;
}

function centralDerivColumns(pts, rate) {
  const n = pts.length, dt = 1 / rate;
  const ok = pts.map(p => valid(p));
  const cols = {};
  for (const k of DERIV_KEYS) cols[k] = new Array(n).fill(NaN);
  const axes = ["x", "y", "z"];
  for (let i = 0; i < n; i++) {
    if (!ok[i]) continue;
    axes.forEach((a, j) => { cols[a][i] = pts[i][j]; });
    if (i > 0 && i < n - 1 && ok[i - 1] && ok[i + 1]) {
      axes.forEach((a, j) => {
        cols[`v${a}`][i] = (pts[i + 1][j] - pts[i - 1][j]) / (2 * dt);
        cols[`a${a}`][i] = (pts[i + 1][j] - 2 * pts[i][j] + pts[i - 1][j]) / (dt * dt);
      });
    } else if (i === 0 && n > 1 && ok[1]) {
      axes.forEach((a, j) => { cols[`v${a}`][i] = (pts[1][j] - pts[0][j]) / dt; });
    } else if (i === n - 1 && n > 1 && ok[n - 2]) {
      axes.forEach((a, j) => { cols[`v${a}`][i] = (pts[n - 1][j] - pts[n - 2][j]) / dt; });
    }
  }
  fillDerivMagnitudes(cols);
  return cols;
}

function fillDerivMagnitudes(cols) {
  const n = cols.x.length;
  for (const p of ["v", "a"]) {
    const [cx, cy, cz] = [cols[`${p}x`], cols[`${p}y`], cols[`${p}z`]];
    for (let i = 0; i < n; i++) {
      cols[`${p}3d`][i] = Math.hypot(cx[i], cy[i], cz[i]);
      cols[`${p}xy`][i] = Math.hypot(cx[i], cy[i]);
      cols[`${p}xz`][i] = Math.hypot(cx[i], cz[i]);
      cols[`${p}yz`][i] = Math.hypot(cy[i], cz[i]);
    }
  }
}

function derivSignature(pts) {
  let s = 0, c = 0;
  for (const p of pts) if (valid(p)) { s += p[0] + 2 * p[1] + 3 * p[2]; c++; }
  return `${pts.length}:${c}:${s.toFixed(9)}`;
}

/** Columns for one marker. Sync: spline results come from the cache, central meanwhile. */
function markerDerivColumns(idx, method = derivMethod) {
  const pts = trial.xyz.map(f => f[idx]);
  if (method === "spline" && boot.server && token) {
    const key = `${idx}|${trial.rate_hz}|${derivSignature(pts)}`;
    const hit = derivCache.get(key);
    if (hit && hit.columns) return { columns: hit.columns, method: "spline", pending: false };
    if (!hit) ensureDerivColumns(idx, "spline").then(() => drawPlots(), error => status(`Spline derivatives: ${error.message}`, true));
    return { columns: centralDerivColumns(pts, trial.rate_hz), method: "central", pending: !hit || !hit.error };
  }
  return { columns: centralDerivColumns(pts, trial.rate_hz), method: "central", pending: false };
}

async function ensureDerivColumns(idx, method) {
  const pts = trial.xyz.map(f => f[idx]);
  if (method !== "spline") return { columns: centralDerivColumns(pts, trial.rate_hz), method: "central" };
  if (!boot.server || !token) throw new Error("spline derivatives need the local GUI session");
  const key = `${idx}|${trial.rate_hz}|${derivSignature(pts)}`;
  const hit = derivCache.get(key);
  if (hit && hit.columns) return { columns: hit.columns, method: "spline" };
  if (derivCache.size > 48) derivCache.clear();
  derivCache.set(key, { pending: true });
  try {
    const response = await fetch("/api/analyze/marker_derivatives", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ xyz: pts.map(p => (valid(p) ? p : [null, null, null])), rate_hz: trial.rate_hz, method: "spline" }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "derivative request failed");
    const columns = {};
    for (const k of DERIV_KEYS) columns[k] = (body.columns[k] || []).map(v => (v === null ? NaN : v));
    derivCache.set(key, { columns });
    return { columns, method: "spline" };
  } catch (error) {
    derivCache.set(key, { error: true });
    throw error;
  }
}

function derivSeries(mode, plotId, colors) {
  const d = parseDerivMode(mode);
  const { columns, method, pending } = markerDerivColumns(activeMarkerIndex);
  const isVel = d.kind === "vel";
  const p = isVel ? "v" : "a", sym = isVel ? "V" : "A", unit = isVel ? "m/s" : "m/s²";
  const tag = method === "spline" ? " · spline" : (pending ? " · spline…" : "");
  if (d.part === "xyz") {
    const isPlot2 = plotId === 2 || plotId === "panel-plot2" || (typeof plotId === "string" && plotId.includes("plot2"));
    const vis = isPlot2 ? plot2CurveVisibility : plot1CurveVisibility;
    const out = [];
    for (const [axis, color] of [["x", colors.colX], ["y", colors.colY], ["z", colors.colZ]]) {
      if (vis[axis]) out.push({ name: `${sym}${axis} (${unit})${tag}`, color, values: columns[`${p}${axis}`] });
    }
    return out.length ? out : [{ name: `${sym}z (${unit})${tag}`, color: colors.colZ, values: columns[`${p}z`] }];
  }
  const label = d.part === "3d" ? "3D" : d.part.toUpperCase();
  return [{ name: `|${sym}| ${label} (${unit})${tag}`, color: colors.colSpeed, values: columns[`${p}${d.part}`] }];
}

function derivModeValues(mode) {
  const d = parseDerivMode(mode);
  if (!d) return null;
  const p = d.kind === "vel" ? "v" : "a";
  return markerDerivColumns(activeMarkerIndex).columns[`${p}${d.part === "xyz" ? "z" : d.part}`];
}

function csvNumber(v) {
  return Number.isFinite(v) ? v.toFixed(6) : "";
}

function derivFileStem() {
  const stem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const marker = String(trial.labels[activeMarkerIndex] || `marker_${activeMarkerIndex + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${stem}_${marker}`;
}

/** Export exactly the curves the plot shows (one column per series). */
async function exportPlottedSeriesCsv(mode, plotId) {
  if (parseDerivMode(mode) && derivMethod === "spline") {
    try { await ensureDerivColumns(activeMarkerIndex, "spline"); } catch (error) { status(`Spline derivatives: ${error.message}`, true); return; }
  }
  const series = getSeriesForMode(mode, plotId);
  if (!series.length) { status("Nothing to export for this plot mode.", true); return; }
  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100;
  const lines = [["frame", "time_s", ...series.map(s => `"${s.name}"`)].join(",")];
  for (let f = 0; f < trial.xyz.length; f++) {
    lines.push([f, (f / rate).toFixed(5), ...series.map(s => csvNumber(s.values[f]))].join(","));
  }
  download(lines.join("\n") + "\n", `${derivFileStem()}_${mode.replace("active-", "")}.csv`, "text/csv");
  status(`Exported ${series.length} plotted series (${trial.xyz.length} frames).`);
}

/** Position, velocity and acceleration of the active marker: components, 3D and the 3 planes. */
async function exportMarkerDerivativesCsv() {
  if (!trial) { status("Load a trial before exporting derivatives.", true); return; }
  let result;
  try { result = await ensureDerivColumns(activeMarkerIndex, derivMethod); } catch (error) { status(`Spline derivatives: ${error.message}`, true); return; }
  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100;
  const lines = [["frame", "time_s", ...DERIV_KEYS].join(",")];
  for (let f = 0; f < trial.xyz.length; f++) {
    lines.push([f, (f / rate).toFixed(5), ...DERIV_KEYS.map(k => csvNumber(result.columns[k][f]))].join(","));
  }
  download(lines.join("\n") + "\n", `${derivFileStem()}_derivatives_${result.method}.csv`, "text/csv");
  status(`Exported position, velocity and acceleration (${result.method}, ${trial.xyz.length} frames, SI units).`);
}

function syncDerivMethodUI() {
  for (const n of [1, 2]) {
    const sel = $(`plot${n}-deriv-method`);
    if (!sel) continue;
    sel.value = derivMethod;
    const opt = sel.querySelector('option[value="spline"]');
    if (opt) opt.disabled = !boot.server;
  }
}

function initDerivativeControls() {
  for (const n of [1, 2]) {
    const sel = $(`plot${n}-deriv-method`);
    if (sel) {
      sel.onchange = () => {
        derivMethod = sel.value === "spline" ? "spline" : "central";
        syncDerivMethodUI();
        drawPlots();
        saveSessionState();
      };
    }
    const btn = $(`btn-export-plot${n}-derivs`);
    if (btn) btn.onclick = exportMarkerDerivativesCsv;
  }
  syncDerivMethodUI();
}

function getSeriesForMode(mode, plotId = 1) {
  if (mode === "active-speed") mode = "active-vel-3d"; // sessions saved before derivative modes
  const isLight = currentTheme === "light";
  const colDistance = isLight ? "#b45309" : "#f2c875";
  const colZ = isLight ? "#0f766e" : "#59dec3";
  const colX = isLight ? "#dc2626" : "#ef8686";
  const colY = isLight ? "#16a34a" : "#82d99d";
  const colSpeed = isLight ? "#7c3aed" : "#a38bf5";

  const series = [];
  const totalFrames = trial ? trial.xyz.length : 0;
  if (!trial) return series;

  if (mode === "distance") {
    series.push({ name: "Distance", color: colDistance, values: distances });
  } else if (mode === "angle-dot-product") {
    const colAngle = isLight ? "#0284c7" : "#38bdf8";
    series.push({ name: "Angle θ (Dot Product °)", color: colAngle, values: angles });
  } else if (mode === "active-z") {
    const vals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][2] : NaN);
    series.push({ name: "Z (Height)", color: colZ, values: vals });
  } else if (mode === "active-x") {
    const vals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][0] : NaN);
    series.push({ name: "X", color: colX, values: vals });
  } else if (mode === "active-y") {
    const vals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][1] : NaN);
    series.push({ name: "Y", color: colY, values: vals });
  } else if (mode === "active-xyz") {
    const isPlot2 = plotId === 2 || plotId === "panel-plot2" || (typeof plotId === "string" && plotId.includes("plot2"));
    const vis = isPlot2 ? plot2CurveVisibility : plot1CurveVisibility;
    if (vis.x) {
      const xVals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][0] : NaN);
      series.push({ name: "X", color: colX, values: xVals });
    }
    if (vis.y) {
      const yVals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][1] : NaN);
      series.push({ name: "Y", color: colY, values: yVals });
    }
    if (vis.z) {
      const zVals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][2] : NaN);
      series.push({ name: "Z", color: colZ, values: zVals });
    }
    if (series.length === 0) {
      const zVals = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][2] : NaN);
      series.push({ name: "Z", color: colZ, values: zVals });
    }
  } else if (mode === "kinematics-euler" && kinematicsData.euler) {
    const isPlot2 = plotId === 2 || plotId === "panel-plot2" || (typeof plotId === "string" && plotId.includes("plot2"));
    const vis = isPlot2 ? plot2CurveVisibility : plot1CurveVisibility;
    if (vis.x) {
      series.push({
        name: "Angle 1 (Flex/Ext °)",
        color: colX,
        values: kinematicsData.euler.map(e => e && Number.isFinite(e[0]) ? e[0] : NaN)
      });
    }
    if (vis.y) {
      series.push({
        name: "Angle 2 (Add/Abd °)",
        color: colY,
        values: kinematicsData.euler.map(e => e && Number.isFinite(e[1]) ? e[1] : NaN)
      });
    }
    if (vis.z) {
      series.push({
        name: "Angle 3 (Rotation °)",
        color: colZ,
        values: kinematicsData.euler.map(e => e && Number.isFinite(e[2]) ? e[2] : NaN)
      });
    }
  } else if (parseDerivMode(mode)) {
    series.push(...derivSeries(mode, plotId, { colX, colY, colZ, colSpeed }));
  } else if (mode === "fp-all-fz" && trial.force_plates && trial.force_plates.length) {
    const fpPalette = isLight
      ? ["#ea580c", "#2563eb", "#059669", "#7c3aed"]
      : ["#f97316", "#60a5fa", "#34d399", "#a78bfa"];
    const totalFzVals = new Array(totalFrames).fill(0);
    trial.force_plates.forEach((fp, idx) => {
      const col = fpPalette[idx % fpPalette.length];
      const vals = fp.force.map(f => f ? f[2] : 0);
      series.push({ name: `${fp.name} Fz (N)`, color: col, values: vals });
      for (let i = 0; i < totalFrames; i++) {
        if (Number.isFinite(vals[i])) totalFzVals[i] += vals[i];
      }
    });
    series.unshift({
      name: "Total Vertical GRF (N)",
      color: isLight ? "#dc2626" : "#ef4444",
      values: totalFzVals,
    });
  } else if (mode.startsWith("fp-plate-") && trial.force_plates) {
    const pIdx = Number(mode.replace("fp-plate-", ""));
    const fp = trial.force_plates[pIdx];
    if (fp && fp.force) {
      const colX = isLight ? "#dc2626" : "#ef8686";
      const colY = isLight ? "#16a34a" : "#82d99d";
      const colZ = isLight ? "#2563eb" : "#60a5fa";
      series.push({ name: `${fp.name} Fx (N)`, color: colX, values: fp.force.map(f => f ? f[0] : 0) });
      series.push({ name: `${fp.name} Fy (N)`, color: colY, values: fp.force.map(f => f ? f[1] : 0) });
      series.push({ name: `${fp.name} Fz (N)`, color: colZ, values: fp.force.map(f => f ? f[2] : 0) });
    }
  } else if (mode === "fp-cop" && trial.force_plates) {
    const copPalette = isLight
      ? [["#b45309", "#d97706"], ["#1d4ed8", "#3b82f6"]]
      : [["#f59e0b", "#fbbf24"], ["#60a5fa", "#93c5fd"]];
    trial.force_plates.forEach((fp, idx) => {
      const cols = copPalette[idx % copPalette.length];
      const copX = fp.cop.map(p => p && Number.isFinite(p[0]) ? p[0] : NaN);
      const copY = fp.cop.map(p => p && Number.isFinite(p[1]) ? p[1] : NaN);
      series.push({ name: `${fp.name} COP X (m)`, color: cols[0], values: copX });
      series.push({ name: `${fp.name} COP Y (m)`, color: cols[1], values: copY });
    });
  }
  return series;
}

function drawSinglePlot(canvasG, gx, mode, readoutEl, plotId) {
  const w = canvasG.clientWidth, h = canvasG.clientHeight;
  gx.clearRect(0, 0, w, h);
  if (!trial) return;

  const isLight = currentTheme === "light";
  const series = getSeriesForMode(mode, plotId);
  let lo = Infinity, hi = -Infinity;
  for (const s of series) {
    for (const v of s.values) {
      if (Number.isFinite(v)) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
  }

  const isPlot1 = plotId === 1 || plotId === "panel-plot1";
  const hasPreview = isPlot1 && filterPreviewActive && filterPreviewSeries && Array.isArray(filterPreviewSeries.values);
  if (hasPreview) {
    for (const v of filterPreviewSeries.values) {
      if (Number.isFinite(v)) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
  }

  const totalFrames = trial.xyz.length;
  if (!Number.isFinite(lo)) {
    lo = -1;
    hi = 1;
  }
  const extent = Math.max(hi - lo, 0.001);

  if (readoutEl) {
    let curVals = series.map(s => {
      const v = s.values[frame];
      return `${s.name}: ${Number.isFinite(v) ? v.toFixed(3) : "—"}`;
    }).join("  |  ");
    if (hasPreview) {
      const pv = filterPreviewSeries.values[frame];
      curVals += `  |  [Preview: ${Number.isFinite(pv) ? pv.toFixed(3) : "—"}]`;
    }
    readoutEl.textContent = curVals;
  }

  // Grid lines
  gx.strokeStyle = isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.08)";
  gx.lineWidth = 1;
  for (let k = 0; k <= 3; k++) {
    const y = 14 + k * (h - 28) / 3;
    gx.beginPath();
    gx.moveTo(50, y);
    gx.lineTo(w - 10, y);
    gx.stroke();
  }

  // Visual3D-style gap detection & shading
  let plotGaps = [];
  if (mode && mode.startsWith("active-")) {
    plotGaps = getActiveMarkerGaps();
  } else if (mode === "distance") {
    plotGaps = findSeriesGaps(distances);
  } else if (mode === "angle-dot-product") {
    plotGaps = findSeriesGaps(angles);
  }

  if (plotGaps.length > 0) {
    gx.save();
    const plotWidth = w - 65;
    const xStart = 50;
    for (const gap of plotGaps) {
      const x1 = xStart + gap.start * plotWidth / Math.max(1, totalFrames - 1);
      const x2 = xStart + (gap.end + 1) * plotWidth / Math.max(1, totalFrames - 1);
      const gapW = Math.max(2, x2 - x1);

      // Shaded vertical gap band
      gx.fillStyle = isLight ? "rgba(239, 68, 68, 0.12)" : "rgba(239, 68, 68, 0.18)";
      gx.fillRect(x1, 10, gapW, h - 24);

      // Diagonal hatching pattern
      gx.strokeStyle = isLight ? "rgba(239, 68, 68, 0.22)" : "rgba(239, 68, 68, 0.32)";
      gx.lineWidth = 1;
      gx.beginPath();
      for (let hx = x1 - (h - 24); hx < x2; hx += 8) {
        const sx = Math.max(x1, hx);
        const sy = 10 + (sx - hx);
        const ex = Math.min(x2, hx + (h - 24));
        const ey = 10 + (ex - hx);
        if (sx < ex) {
          gx.moveTo(sx, sy);
          gx.lineTo(ex, ey);
        }
      }
      gx.stroke();

      // Bottom warning bar
      gx.fillStyle = isLight ? "#dc2626" : "#ef4444";
      gx.fillRect(x1, h - 15, gapW, 3);

      // Gap badge text if band is wide enough
      if (gapW >= 32) {
        gx.fillStyle = isLight ? "#b91c1c" : "#fca5a5";
        gx.font = "bold 9px system-ui, sans-serif";
        gx.fillText(`${gap.length}f gap`, x1 + 2, 22);
      }
    }
    gx.restore();
  }

  // Draw plot curves
  for (const s of series) {
    gx.strokeStyle = s.color;
    gx.lineWidth = 1.5;
    gx.beginPath();
    let started = false;
    s.values.forEach((d, i) => {
      if (!Number.isFinite(d)) {
        started = false;
        return;
      }
      const x = 50 + i * (w - 65) / Math.max(1, totalFrames - 1);
      const y = h - 16 - (d - lo) * (h - 34) / extent;
      if (started) gx.lineTo(x, y);
      else gx.moveTo(x, y);
      started = true;
    });
    gx.stroke();
  }

  // Overlay Live Filter Preview series as dashed line
  if (hasPreview) {
    gx.save();
    gx.strokeStyle = isLight ? "#ea580c" : "#38bdf8";
    gx.lineWidth = 2.0;
    gx.setLineDash([5, 3]);
    gx.beginPath();
    let started = false;
    filterPreviewSeries.values.forEach((d, i) => {
      if (!Number.isFinite(d)) {
        started = false;
        return;
      }
      const x = 50 + i * (w - 65) / Math.max(1, totalFrames - 1);
      const y = h - 16 - (d - lo) * (h - 34) / extent;
      if (started) gx.lineTo(x, y);
      else gx.moveTo(x, y);
      started = true;
    });
    gx.stroke();
    gx.restore();
  }

  gx.fillStyle = isLight ? "#64748b" : "#8298ad";
  gx.font = "10px system-ui, sans-serif";
  gx.fillText(`${hi.toFixed(3)}`, 2, 14);
  gx.fillText(`${lo.toFixed(3)}`, 2, h - 10);

  const curX = 50 + frame * (w - 65) / Math.max(1, totalFrames - 1);
  gx.strokeStyle = isLight ? "#b45309" : "#f2c875";
  gx.lineWidth = 1.5;
  gx.beginPath();
  gx.moveTo(curX, 0);
  gx.lineTo(curX, h);
  gx.stroke();
}

function updateTable() {
  if (!$("panel-table") || $("panel-table").hidden || !trial) return;
  const tbody = $("marker-table-body");
  if (!tbody) return;
  const pts = trial.xyz[frame] || [];
  const isLight = currentTheme === "light";
  const okColor = isLight ? "#0f766e" : "#59dec3";
  const errColor = isLight ? "#dc2626" : "#ef8686";

  for (let i = 0; i < trial.labels.length; i++) {
    const row = tbody.children[i];
    if (!row) continue;
    const p = pts[i];
    const isOk = valid(p);
    row.classList.toggle("selected", selectedMarkerIndices.has(i));
    row.classList.toggle("active-marker", i === activeMarkerIndex);
    row.cells[2].textContent = isOk ? "OK" : "Missing";
    row.cells[2].style.color = isOk ? okColor : errColor;
    row.cells[3].textContent = isOk ? p[0].toFixed(3) : "—";
    row.cells[4].textContent = isOk ? p[1].toFixed(3) : "—";
    row.cells[5].textContent = isOk ? p[2].toFixed(3) : "—";
  }
}

function buildTable() {
  const tbody = $("marker-table-body");
  if (!tbody || !trial) return;
  tbody.replaceChildren(...trial.labels.map((lbl, i) => {
    const tr = document.createElement("tr");
    tr.onclick = e => {
      if (e.shiftKey) {
        toggleMarkerSelection(i);
      } else {
        setSingleSelectedMarker(i);
      }
    };
    const tdIdx = document.createElement("td");
    tdIdx.textContent = String(i + 1);
    const tdName = document.createElement("td");
    const strong = document.createElement("strong");
    strong.textContent = lbl;
    tdName.appendChild(strong);
    // Build row cells without innerHTML so malicious marker labels cannot XSS.
    tr.replaceChildren(tdIdx, tdName, ...[0, 1, 2, 3].map(() => {
      const td = document.createElement("td");
      td.textContent = "—";
      return td;
    }));
    return tr;
  }));
}

function measure() {
  if (!trial) return;
  const a = Number($("marker-a").value), b = Number($("marker-b").value);
  distances = trial.xyz.map(p => valid(p[a]) && valid(p[b]) ? Math.hypot(...p[a].map((v, j) => v - p[b][j])) : NaN);
  draw();
  saveSessionState();
}

function getGlobalAxisVector(axisKey, u) {
  switch (axisKey) {
    case "+Z": return { uVec: u, refVec: [0, 0, 1] };
    case "-Z": return { uVec: u, refVec: [0, 0, -1] };
    case "+Y": return { uVec: u, refVec: [0, 1, 0] };
    case "-Y": return { uVec: u, refVec: [0, -1, 0] };
    case "+X": return { uVec: u, refVec: [1, 0, 0] };
    case "-X": return { uVec: u, refVec: [-1, 0, 0] };
    case "sagittal": return { uVec: [0, u[1], u[2]], refVec: [0, 0, 1] };
    case "frontal": return { uVec: [u[0], 0, u[2]], refVec: [0, 0, 1] };
    case "transverse": return { uVec: [u[0], u[1], 0], refVec: [0, 1, 0] };
    default: return { uVec: u, refVec: [0, 0, 1] };
  }
}

function measureAngle() {
  if (!trial) return;
  const is3pt = angleMode === "3pt";
  const isAbs = angleMode === "abs";
  const a = Number($("angle-marker-a") ? $("angle-marker-a").value : 0);
  const b = Number($("angle-marker-b") ? $("angle-marker-b").value : 1);
  const c = Number($("angle-marker-c") ? $("angle-marker-c").value : 2);
  const v1a = Number($("angle-v1-a") ? $("angle-v1-a").value : 0);
  const v1b = Number($("angle-v1-b") ? $("angle-v1-b").value : 1);
  const v2c = Number($("angle-v2-c") ? $("angle-v2-c").value : 2);
  const v2d = Number($("angle-v2-d") ? $("angle-v2-d").value : 3);
  const absA = Number($("angle-abs-a") ? $("angle-abs-a").value : 0);
  const absB = Number($("angle-abs-b") ? $("angle-abs-b").value : 1);
  const absAxis = $("angle-abs-axis") ? $("angle-abs-axis").value : "+Z";

  const nFrames = trial.xyz.length;
  angles = new Array(nFrames);

  for (let f = 0; f < nFrames; f++) {
    const framePts = trial.xyz[f];
    let u = null, v = null;
    if (framePts) {
      if (is3pt) {
        const pa = framePts[a], pb = framePts[b], pc = framePts[c];
        if (valid(pa) && valid(pb) && valid(pc)) {
          u = [pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]];
          v = [pc[0] - pb[0], pc[1] - pb[1], pc[2] - pb[2]];
        }
      } else if (isAbs) {
        const pa = framePts[absA], pb = framePts[absB];
        if (valid(pa) && valid(pb)) {
          const segVec = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
          const axisData = getGlobalAxisVector(absAxis, segVec);
          u = axisData.uVec;
          v = axisData.refVec;
        }
      } else {
        const p1 = framePts[v1a], p2 = framePts[v1b], p3 = framePts[v2c], p4 = framePts[v2d];
        if (valid(p1) && valid(p2) && valid(p3) && valid(p4)) {
          u = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
          v = [p4[0] - p3[0], p4[1] - p3[1], p4[2] - p3[2]];
        }
      }
    }
    if (u && v) {
      const normU = Math.hypot(u[0], u[1], u[2]);
      const normV = Math.hypot(v[0], v[1], v[2]);
      if (normU > 1e-9 && normV > 1e-9) {
        const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
        const cosVal = Math.max(-1.0, Math.min(1.0, dot / (normU * normV)));
        angles[f] = Math.acos(cosVal) * (180.0 / Math.PI);
      } else {
        angles[f] = NaN;
      }
    } else {
      angles[f] = NaN;
    }
  }

  draw();
  saveSessionState();
}

function pause() {
  playing = false;
  $("play").textContent = "Play";
  elapsed = 0;
  const video = $("ref-video");
  if (video && !video.paused) {
    video.pause();
  }
  draw();
}

function syncActiveMarkerUI() {
  if ($("marker-select")) $("marker-select").value = String(activeMarkerIndex);
  if ($("clean-marker-select")) $("clean-marker-select").value = String(activeMarkerIndex);
  if ($("flt-active-marker-name") && trial && trial.labels && trial.labels[activeMarkerIndex]) {
    $("flt-active-marker-name").textContent = trial.labels[activeMarkerIndex];
  }
}

function selectActiveMarker(idx, syncSelection = true) {
  activeMarkerIndex = idx;
  if (syncSelection) {
    selectedMarkerIndices = new Set([idx]);
  }
  syncActiveMarkerUI();
  updateApplyTargetBadge();
  syncMarkerSizeUI();
  syncMarkerColorUI();
  syncPointsModal();
  updateTable();
  draw();
  saveSessionState();
}

function setSingleSelectedMarker(idx) {
  selectActiveMarker(idx, true);
}

function toggleMarkerSelection(idx) {
  if (selectedMarkerIndices.has(idx)) {
    selectedMarkerIndices.delete(idx);
    if (activeMarkerIndex === idx && selectedMarkerIndices.size > 0) {
      activeMarkerIndex = Array.from(selectedMarkerIndices)[selectedMarkerIndices.size - 1];
    }
  } else {
    selectedMarkerIndices.add(idx);
    activeMarkerIndex = idx;
  }
  syncActiveMarkerUI();
  updateApplyTargetBadge();
  syncMarkerSizeUI();
  syncMarkerColorUI();
  syncPointsModal();
  updateTable();
  draw();
  saveSessionState();
}

function clearMarkerSelectionGroup() {
  selectedMarkerIndices = new Set();
  syncMarkerSizeUI();
  syncMarkerColorUI();
  syncPointsModal();
  updateTable();
  draw();
  saveSessionState();
}

function setSelectedMarkers(indices, explicitActiveIndex = null) {
  selectedMarkerIndices = new Set(indices);
  if (explicitActiveIndex !== null && explicitActiveIndex >= 0) {
    activeMarkerIndex = explicitActiveIndex;
  } else if (selectedMarkerIndices.size > 0 && !selectedMarkerIndices.has(activeMarkerIndex)) {
    activeMarkerIndex = Array.from(selectedMarkerIndices)[selectedMarkerIndices.size - 1];
  }
  syncActiveMarkerUI();
  updateApplyTargetBadge();
  syncMarkerSizeUI();
  syncMarkerColorUI();
  syncPointsModal();
  updateTable();
  draw();
  saveSessionState();
}

function selectAllMarkers() {
  if (!trial || !trial.labels) return;
  const all = trial.labels.map((_, i) => i);
  setSelectedMarkers(all, activeMarkerIndex);
}

function unselectAllMarkers() {
  clearMarkerSelectionGroup();
}

function syncLoopToggleButton() {
  const btn = $("loop-toggle");
  const loop = $("loop");
  if (!btn || !loop) return;
  btn.setAttribute("aria-pressed", loop.checked ? "true" : "false");
  btn.title = loop.checked ? "Loop Playback: On" : "Loop Playback: Off";
}

function toggleLoop() {
  const loop = $("loop");
  if (!loop) return;
  loop.checked = !loop.checked;
  loop.dispatchEvent(new Event("change"));
  syncLoopToggleButton();
}

function collectViewerState() {
  if (!trial) return {};
  return {
      trialName: trial.name,
      frame,
      activeMarkerIndex,
      markerA: $("marker-a") ? $("marker-a").value : "0",
      markerB: $("marker-b") ? $("marker-b").value : "1",
      activeSkeletonTemplate,
      yaw, pitch, zoom, pan,
      up: $("up") ? $("up").value : "z",
      grid: $("grid") ? $("grid").checked : true,
      labels: $("labels") ? $("labels").checked : true,
      trail: $("trail") ? $("trail").checked : true,
      bones: $("bones") ? $("bones").checked : true,
      loop: $("loop") ? $("loop").checked : true,
      showLabAxes, groundLevel,
      showDistance,
      showAngle,
      angleMode,
      angleMarkerA: $("angle-marker-a") ? $("angle-marker-a").value : "0",
      angleMarkerB: $("angle-marker-b") ? $("angle-marker-b").value : "1",
      angleMarkerC: $("angle-marker-c") ? $("angle-marker-c").value : "2",
      angleV1A: $("angle-v1-a") ? $("angle-v1-a").value : "0",
      angleV1B: $("angle-v1-b") ? $("angle-v1-b").value : "1",
      angleV2C: $("angle-v2-c") ? $("angle-v2-c").value : "2",
      angleV2D: $("angle-v2-d") ? $("angle-v2-d").value : "3",
      showForcePlates,
      showForceVectors,
      forceVectorScale,
      forceThreshold,
      speed: $("speed") ? $("speed").value : "1",
      rateHz: trial.rate_hz,
      theme: currentTheme,
      markerSize,
      markerSizeOverrides: { ...markerSizeOverrides },
      markerColor,
      markerColorOverrides: { ...markerColorOverrides },
      skeletonColor,
      skeletonByGroup: Object.fromEntries(
        Object.entries(skeletonByGroup).map(([k, v]) => [k, { templateId: v.templateId, pairs: v.pairs }])
      ),
      selectedMarkerIndices: Array.from(selectedMarkerIndices),
      pinnedMarkerIndices: Array.from(pinnedMarkerIndices),
      quickFilterCutoff,
      customSegments,
      viewportMode,
      currentLCS,
      activeFilterConfig,
      angleAbsA: $("angle-abs-a") ? $("angle-abs-a").value : "0",
      angleAbsB: $("angle-abs-b") ? $("angle-abs-b").value : "1",
      angleAbsAxis: $("angle-abs-axis") ? $("angle-abs-axis").value : "+Z",
      derivativeMethod: derivMethod,
      plot1Mode: $("plot1-mode") ? $("plot1-mode").value : "active-xyz",
      plot2Mode: $("plot2-mode") ? $("plot2-mode").value : "active-z",
      plot1CurveVisibility,
      plot2CurveVisibility,
      plotHeight: $("windows-container") ? getComputedStyle($("windows-container")).getPropertyValue("--plot-height").trim() : "170px",
      videoColWidth: $("windows-container") ? getComputedStyle($("windows-container")).getPropertyValue("--video-col-width").trim() : "420px",
      videoFrameOffset,
      referenceVideo: collectReferenceVideoState()
  };
}

function saveSessionState() {
  if (!trial) return;
  try {
    const state = collectViewerState();
    sessionStorage.setItem("mkvis3d_session", JSON.stringify(state));
  } catch (e) {
    // Ignore quota errors
  }
}

function readSessionState() {
  try { return JSON.parse(sessionStorage.getItem("mkvis3d_session") || "null"); } catch (e) { return null; }
}

function restoreSessionState(data, state = readSessionState()) {
  try {
    if (!state || state.trialName !== data.name) return;

    if (state.currentLCS && typeof state.currentLCS === "object") {
      if (state.currentLCS.x && state.currentLCS.y && state.currentLCS.z) {
        currentLCS = {
          x: state.currentLCS.x,
          y: state.currentLCS.y,
          z: state.currentLCS.z,
          tx: state.currentLCS.tx || 0,
          ty: state.currentLCS.ty || 0,
          tz: state.currentLCS.tz || 0,
          ap: state.currentLCS.ap || state.currentLCS.y,
          axial: state.currentLCS.axial || state.currentLCS.z
        };
      } else if (state.currentLCS.ap && state.currentLCS.axial) {
        const oldRes = computeLCSMatrix(state.currentLCS.ap, state.currentLCS.axial);
        currentLCS = {
          x: oldRes.valid ? oldRes.mlName : "+X",
          y: state.currentLCS.ap,
          z: state.currentLCS.axial,
          tx: 0, ty: 0, tz: 0,
          ap: state.currentLCS.ap,
          axial: state.currentLCS.axial
        };
      }
    }
    if (state.activeFilterConfig && typeof state.activeFilterConfig === "object") {
      activeFilterConfig = state.activeFilterConfig;
    }

    if (Number.isFinite(state.frame) && state.frame >= 0 && state.frame < data.xyz.length) {
      frame = state.frame;
    }
    if (Number.isFinite(state.activeMarkerIndex)) {
      activeMarkerIndex = state.activeMarkerIndex;
      if ($("marker-select")) $("marker-select").value = String(activeMarkerIndex);
    }
    if (state.markerA && $("marker-a")) $("marker-a").value = state.markerA;
    if (state.markerB && $("marker-b")) $("marker-b").value = state.markerB;
    if (Number.isFinite(state.yaw)) yaw = state.yaw;
    if (Number.isFinite(state.pitch)) pitch = state.pitch;
    if (Number.isFinite(state.zoom)) zoom = state.zoom;
    if (Array.isArray(state.pan)) pan = state.pan;
    if (state.up && $("up")) $("up").value = state.up;
    if (typeof state.grid === "boolean" && $("grid")) $("grid").checked = state.grid;
    if (typeof state.labels === "boolean" && $("labels")) $("labels").checked = state.labels;
    if (typeof state.trail === "boolean" && $("trail")) $("trail").checked = state.trail;
    if (typeof state.bones === "boolean" && $("bones")) $("bones").checked = state.bones;
    if (typeof state.loop === "boolean" && $("loop")) $("loop").checked = state.loop;
    syncLoopToggleButton();
    if (typeof state.showLabAxes === "boolean") showLabAxes = state.showLabAxes;
    if (["auto", "origin"].includes(state.groundLevel)) groundLevel = state.groundLevel;
    syncSceneMenu();
    if (typeof state.showDistance === "boolean") setDistanceVisible(state.showDistance);
    if (typeof state.showAngle === "boolean") setAngleVisible(state.showAngle);
    if (state.angleMode) setAngleMode(state.angleMode);
    if (state.angleMarkerA && $("angle-marker-a")) $("angle-marker-a").value = state.angleMarkerA;
    if (state.angleMarkerB && $("angle-marker-b")) $("angle-marker-b").value = state.angleMarkerB;
    if (state.angleMarkerC && $("angle-marker-c")) $("angle-marker-c").value = state.angleMarkerC;
    if (state.angleV1A && $("angle-v1-a")) $("angle-v1-a").value = state.angleV1A;
    if (state.angleV1B && $("angle-v1-b")) $("angle-v1-b").value = state.angleV1B;
    if (state.angleV2C && $("angle-v2-c")) $("angle-v2-c").value = state.angleV2C;
    if (state.angleV2D && $("angle-v2-d")) $("angle-v2-d").value = state.angleV2D;
    if (state.angleAbsA && $("angle-abs-a")) $("angle-abs-a").value = state.angleAbsA;
    if (state.angleAbsB && $("angle-abs-b")) $("angle-abs-b").value = state.angleAbsB;
    if (state.angleAbsAxis && $("angle-abs-axis")) $("angle-abs-axis").value = state.angleAbsAxis;
    if (typeof state.showForcePlates === "boolean") {
      showForcePlates = state.showForcePlates;
      if ($("show-force-plates")) $("show-force-plates").checked = showForcePlates;
    }
    if (typeof state.showForceVectors === "boolean") {
      showForceVectors = state.showForceVectors;
      if ($("show-force-vectors")) $("show-force-vectors").checked = showForceVectors;
    }
    if (Number.isFinite(state.forceVectorScale)) {
      forceVectorScale = state.forceVectorScale;
      if ($("force-scale-slider")) $("force-scale-slider").value = String((forceVectorScale * 1000).toFixed(1));
      if ($("force-scale-val")) $("force-scale-val").textContent = `${(forceVectorScale * 1000).toFixed(1)} mm/N`;
    }
    if (Number.isFinite(state.forceThreshold)) {
      forceThreshold = state.forceThreshold;
      if ($("force-threshold-slider")) $("force-threshold-slider").value = String(forceThreshold);
      if ($("force-threshold-val")) $("force-threshold-val").textContent = `${forceThreshold} N`;
    }
    if (state.speed && $("speed")) $("speed").value = state.speed;
    if (Number.isFinite(state.rateHz) && state.rateHz > 0) {
      trial.rate_hz = state.rateHz;
      if ($("rate")) $("rate").value = String(state.rateHz);
    }
    if (state.theme && (state.theme === "light" || state.theme === "dark")) {
      setTheme(state.theme);
    }
    if (Number.isFinite(state.markerSize)) {
      markerSize = Math.max(1, Math.min(15, Number(state.markerSize) || 3.5));
    }
    if (state.markerSizeOverrides && typeof state.markerSizeOverrides === "object") {
      markerSizeOverrides = {};
      for (const [label, value] of Object.entries(state.markerSizeOverrides)) {
        const n = Number(value);
        if (Number.isFinite(n)) markerSizeOverrides[label] = Math.max(1, Math.min(15, n));
      }
    }
    syncMarkerSizeUI();
    if (typeof state.markerColor === "string") {
      markerColor = state.markerColor;
    }
    if (state.markerColorOverrides && typeof state.markerColorOverrides === "object") {
      markerColorOverrides = {};
      for (const [label, value] of Object.entries(state.markerColorOverrides)) {
        if (typeof value === "string" && value) markerColorOverrides[label] = value;
      }
    }
    syncMarkerColorUI();
    if (typeof state.skeletonColor === "string") {
      setSkeletonColor(state.skeletonColor);
    }
    if (state.viewportMode && ["select", "rotate", "pan"].includes(state.viewportMode)) {
      setViewportMode(state.viewportMode);
    }
    if (Array.isArray(state.selectedMarkerIndices) && data && data.labels) {
      const validIndices = state.selectedMarkerIndices.filter(i => Number.isInteger(i) && i >= 0 && i < data.labels.length);
      selectedMarkerIndices = new Set(validIndices.length > 0 ? validIndices : [activeMarkerIndex]);
      syncPointsModal();
      updateTable();
      updateApplyTargetBadge();
      syncMarkerSizeUI();
      syncMarkerColorUI();
    }
    if (Array.isArray(state.pinnedMarkerIndices) && data && data.labels) {
      const validPinned = state.pinnedMarkerIndices.filter(i => Number.isInteger(i) && i >= 0 && i < data.labels.length);
      pinnedMarkerIndices = new Set(validPinned);
    }
    if (Number.isFinite(state.quickFilterCutoff) && state.quickFilterCutoff > 0) {
      quickFilterCutoff = state.quickFilterCutoff;
      if ($("quick-filter-cutoff")) $("quick-filter-cutoff").value = String(quickFilterCutoff);
    }
    if (Array.isArray(state.customSegments)) {
      customSegments = state.customSegments.filter(s => Array.isArray(s) && s.length >= 2 && typeof s[0] === "string" && typeof s[1] === "string");
    }
    if (state.plotHeight && $("windows-container")) {
      $("windows-container").style.setProperty("--plot-height", state.plotHeight);
    }
    if (state.videoColWidth && $("windows-container")) {
      $("windows-container").style.setProperty("--video-col-width", state.videoColWidth);
    }
    if (Number.isFinite(state.videoFrameOffset)) {
      setVideoOffset(state.videoFrameOffset);
    }
    const savedMode = m => (m === "active-speed" ? "active-vel-3d" : m);
    if (state.plot1Mode && $("plot1-mode")) $("plot1-mode").value = savedMode(state.plot1Mode);
    if (state.plot2Mode && $("plot2-mode")) $("plot2-mode").value = savedMode(state.plot2Mode);
    if (state.derivativeMethod === "spline" || state.derivativeMethod === "central") {
      derivMethod = state.derivativeMethod;
      syncDerivMethodUI();
    }
    if (state.plot1CurveVisibility && typeof state.plot1CurveVisibility === "object") {
      plot1CurveVisibility = { ...plot1CurveVisibility, ...state.plot1CurveVisibility };
    }
    if (state.plot2CurveVisibility && typeof state.plot2CurveVisibility === "object") {
      plot2CurveVisibility = { ...plot2CurveVisibility, ...state.plot2CurveVisibility };
    }

    if (state.skeletonByGroup && typeof state.skeletonByGroup === "object" && Object.keys(state.skeletonByGroup).length > 0) {
      skeletonByGroup = {};
      for (const [key, entry] of Object.entries(state.skeletonByGroup)) {
        if (entry && Array.isArray(entry.pairs)) {
          skeletonByGroup[key] = { templateId: entry.templateId || state.activeSkeletonTemplate, pairs: entry.pairs };
        }
      }
      rebuildSkeletonPairs();
      if (state.activeSkeletonTemplate) {
        activeSkeletonTemplate = state.activeSkeletonTemplate;
        if ($("skeleton-template-select")) $("skeleton-template-select").value = state.activeSkeletonTemplate;
      }
    } else if (state.activeSkeletonTemplate && state.activeSkeletonTemplate !== "none") {
      if ($("skeleton-template-select")) $("skeleton-template-select").value = state.activeSkeletonTemplate;
      activeSkeletonTemplate = state.activeSkeletonTemplate;
      if (state.activeSkeletonTemplate === "vicon_squat") {
        applySkeletonTemplate(VICON_SQUAT_TEMPLATE);
      } else if (embeddedTemplates[state.activeSkeletonTemplate]) {
        applySkeletonTemplate(embeddedTemplates[state.activeSkeletonTemplate]);
      }
    }
    updateApplyTargetBadge();
  } catch (e) {
    console.warn("Could not restore session state:", e);
  }
}

function refreshMarkerSelectors() {
  if (!trial) return;
  const sDefaults = {
    "marker-b": trial.labels.length > 1 ? "1" : "0",
    "orientation-x-point": trial.labels.length > 1 ? "1" : "0",
    "orientation-plane-point": trial.labels.length > 2 ? "2" : "0",
    "s1-origin": "0",
    "s1-primary-pt": String(Math.min(1, trial.labels.length - 1)),
    "s1-plane-pt": String(Math.min(2, trial.labels.length - 1)),
    "s2-origin": String(Math.min(3, trial.labels.length - 1)),
    "s2-primary-pt": String(Math.min(4, trial.labels.length - 1)),
    "s2-plane-pt": String(Math.min(5, trial.labels.length - 1)),
    "sg-origin": "0",
    "sg-primary-pt": String(Math.min(1, trial.labels.length - 1)),
    "sg-plane-pt": String(Math.min(2, trial.labels.length - 1)),
    "angle-marker-a": "0",
    "angle-marker-b": trial.labels.length > 1 ? "1" : "0",
    "angle-marker-c": trial.labels.length > 2 ? "2" : "0",
    "angle-v1-a": "0",
    "angle-v1-b": trial.labels.length > 1 ? "1" : "0",
    "angle-v2-c": trial.labels.length > 2 ? "2" : "0",
    "angle-v2-d": trial.labels.length > 3 ? "3" : (trial.labels.length > 1 ? "1" : "0"),
    "angle-abs-a": "0",
    "angle-abs-b": trial.labels.length > 1 ? "1" : "0"
  };

  for (const key of [
    "marker-a", "marker-b", "marker-select",
    "orientation-origin", "orientation-x-point", "orientation-plane-point",
    "s1-origin", "s1-primary-pt", "s1-plane-pt",
    "s2-origin", "s2-primary-pt", "s2-plane-pt",
    "sg-origin", "sg-primary-pt", "sg-plane-pt",
    "angle-marker-a", "angle-marker-b", "angle-marker-c",
    "angle-v1-a", "angle-v1-b", "angle-v2-c", "angle-v2-d",
    "angle-abs-a", "angle-abs-b",
    "vp-csv-replace-marker", "clean-marker-select"
  ]) {
    if (!$(key)) continue;
    const isUserSet = $(key).dataset.userSelected === "true";
    const previous = $(key).value;
    $(key).replaceChildren(...trial.labels.map((label, i) => {
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = label;
      return option;
    }));
    if (isUserSet && previous !== "" && Number(previous) < trial.labels.length) {
      $(key).value = previous;
    } else if (sDefaults[key] !== undefined) {
      $(key).value = sDefaults[key];
    }
  }
  updateKinematicsBasisFeedback();
}

function load(data) {
  if (!switchingLayer) {
    layers = [];
    activeLayerId = null;
    renderLayersPanel();
  }
  const savedViewerState = readSessionState();
  showLabAxes = true;
  groundLevel = "auto";
  trial = data;
  window.trial = data;
  frame = 0;
  pause();
  activeMarkerIndex = 0;
  selectedMarkerIndices = new Set(data.labels && data.labels.length > 0 ? [0] : []);
  skeletonByGroup = {};
  skeletonPairs = [];
  if (!switchingLayer) {
    markerSizeOverrides = {};
    markerColorOverrides = {};
  }
  interpolatedMarkers = {};
  plot1CurveVisibility = { x: true, y: true, z: true };
  plot2CurveVisibility = { x: true, y: true, z: true };

  // Deep copy raw coordinates for lossless LCS and filter transformations
  rawLoadedXYZ = data.xyz.map(f => f.map(p => p ? [p[0], p[1], p[2]] : null));
  currentLCS = { x: "+X", y: "+Y", z: "+Z", tx: 0, ty: 0, tz: 0, ap: "+Y", axial: "+Z" };
  activeFilterConfig = null;
  filterPreviewActive = false;
  filterPreviewSeries = null;
  analysisResults = {};

  $("title").textContent = data.name;
  $("meta").textContent = `${data.xyz.length} frames · ${data.labels.length} markers · ${data.rate_hz} Hz · coordinates in meters`;
  if ($("rate")) $("rate").value = String(data.rate_hz);
  if ($("marker-count-badge")) $("marker-count-badge").textContent = `${data.labels.length} markers`;
  $("welcome").hidden = true;

  refreshMarkerSelectors();
  if ($("marker-b")) $("marker-b").value = String(Math.min(1, data.labels.length - 1));

  for (const id of ["play", "prev", "next", "timeline", "first", "last", "loop-toggle", "btn-load-skeleton", "btn-clear-skeleton", "btn-apply-rate", "btn-create-com", "btn-analyze-orientation", "btn-export-analyses", "export", "snapshot"]) {
    if ($(id)) $(id).disabled = false;
  }
  $("timeline").max = String(data.xyz.length - 1);

  initSkeleton(data.labels);
  updateApplyTargetBadge();
  syncMarkerSizeUI();
  syncMarkerColorUI();
  buildTable();
  syncPointsModal();

  // Handle Force Plates
  rawForcePlates = data.force_plates ? JSON.parse(JSON.stringify(data.force_plates)) : null;
  const hasForcePlates = Array.isArray(data.force_plates) && data.force_plates.length > 0;
  if ($("force-platforms-section")) {
    $("force-platforms-section").hidden = !hasForcePlates;
    if (hasForcePlates && $("force-plate-count-badge")) {
      $("force-plate-count-badge").textContent = `${data.force_plates.length} plates`;
    }
  }

  // Update plot modes dropdowns with force plate options if present
  for (const plotSelectId of ["plot1-mode", "plot2-mode"]) {
    const sel = $(plotSelectId);
    if (!sel) continue;
    Array.from(sel.querySelectorAll(".fp-opt-group, option[value^='fp-']")).forEach(opt => opt.remove());
    if (hasForcePlates) {
      const optGroup = document.createElement("optgroup");
      optGroup.label = "── Force Plates & GRF ──";
      optGroup.className = "fp-opt-group";

      const optFz = document.createElement("option");
      optFz.value = "fp-all-fz";
      optFz.textContent = "Ground Reaction Force · Vertical (Fz - Total & Plates)";
      optGroup.appendChild(optFz);

      data.force_plates.forEach((fp, idx) => {
        const optP = document.createElement("option");
        optP.value = `fp-plate-${idx}`;
        optP.textContent = `${fp.name} · 3D Forces (Fx, Fy, Fz)`;
        optGroup.appendChild(optP);
      });

      const optCop = document.createElement("option");
      optCop.value = "fp-cop";
      optCop.textContent = "Center of Pressure · (COP X & Y)";
      optGroup.appendChild(optCop);

      sel.appendChild(optGroup);
    }
  }
  if ($("plot1-mode")) $("plot1-mode").value = "active-xyz";
  if ($("plot2-mode")) $("plot2-mode").value = "active-z";

  fit();
  measure();
  measureAngle();
  restoreSessionState(data, savedViewerState);
  $("meta").textContent = `${data.xyz.length} frames · ${data.labels.length} markers · ${data.rate_hz} Hz · coordinates in meters`;
  const hasRefTransform = (
    (currentLCS.x && currentLCS.x !== "+X") ||
    (currentLCS.y && currentLCS.y !== "+Y") ||
    (currentLCS.z && currentLCS.z !== "+Z") ||
    Math.abs(currentLCS.tx || 0) > 1e-4 ||
    Math.abs(currentLCS.ty || 0) > 1e-4 ||
    Math.abs(currentLCS.tz || 0) > 1e-4 ||
    (currentLCS.ap && currentLCS.ap !== "+Y") ||
    (currentLCS.axial && currentLCS.axial !== "+Z")
  );
  if (hasRefTransform || activeFilterConfig) {
    recomputeTrialXYZ();
  }
  updateLCSUI();
  updateFilterUI();
  saveSessionState();
  checkCompanionVideos();
  status("File loaded. Coordinates in meters; missing frames are preserved.");
}

function resize() {
  for (const c of [canvas, graph1, $("graph2")]) {
    if (!c) continue;
    const ratio = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (w > 0 && h > 0) {
      c.width = Math.round(w * ratio);
      c.height = Math.round(h * ratio);
      c.getContext("2d").setTransform(ratio, 0, 0, ratio, 0, 0);
    }
  }
  draw();
}
new ResizeObserver(resize).observe($("workspace"));

// Device preference, deliberately independent of saved projects and session state.
const SIDEBAR_WIDTH_DEFAULT = 280;
const SIDEBAR_WIDTH_MIN = 180;
const SIDEBAR_WIDTH_MAX = 480;

function clampSidebarWidth(px, containerWidth) {
  const maxByContainer = Math.max(SIDEBAR_WIDTH_MIN, (containerWidth || 0) - 320);
  const maxWidth = Math.min(SIDEBAR_WIDTH_MAX, maxByContainer);
  return Math.min(maxWidth, Math.max(SIDEBAR_WIDTH_MIN, Math.round(px)));
}

function applySidebarWidth(px, persist = true) {
  const app = $("app-container");
  if (!app) return;
  const width = clampSidebarWidth(px, app.getBoundingClientRect().width);
  app.style.setProperty("--sidebar-width", `${width}px`);
  const splitter = $("sidebar-splitter");
  if (splitter) splitter.setAttribute("aria-valuenow", String(width));
  if (persist) {
    try { localStorage.setItem("mkvis3d_sidebar_width", String(width)); } catch (e) {}
  }
  return width;
}

function setSidebarVisible(visible, persist = true) {
  const sidebar = $("sidebar");
  const toggle = $("btn-toggle-sidebar");
  const splitter = $("sidebar-splitter");
  if (!visible && sidebar.contains(document.activeElement)) toggle.focus();
  sidebar.hidden = !visible;
  sidebar.inert = !visible;
  if (splitter) splitter.hidden = !visible;
  toggle.setAttribute("aria-expanded", String(visible));
  toggle.setAttribute("aria-label", visible ? "Hide sidebar" : "Show sidebar");
  toggle.title = visible ? "Hide sidebar" : "Show sidebar";
  toggle.textContent = visible ? "‹" : "›";
  $("action-win-sidebar").setAttribute("aria-expanded", String(visible));
  $("action-win-sidebar").textContent = (visible ? "✓ " : "") + "Sidebar";
  if (persist) {
    try { localStorage.setItem("mkvis3d_sidebar_visible", String(visible)); } catch (e) {}
  }
  // The workspace ResizeObserver above resizes and redraws the canvases.
}
let sidebarVisible = true;
try { sidebarVisible = localStorage.getItem("mkvis3d_sidebar_visible") !== "false"; } catch (e) {}
let sidebarWidth = SIDEBAR_WIDTH_DEFAULT;
try {
  const stored = parseFloat(localStorage.getItem("mkvis3d_sidebar_width"));
  if (Number.isFinite(stored)) sidebarWidth = stored;
} catch (e) {}
applySidebarWidth(sidebarWidth, false);
setSidebarVisible(sidebarVisible, false);
$("btn-toggle-sidebar").onclick = $("action-win-sidebar").onclick = () => setSidebarVisible($("sidebar").hidden);

function refresh3DViewport() {
  const pane3d = $("panel-3d");
  // 1. Clear stale transforms and sync canvas pixel ratios
  for (const c of [canvas, graph1, $("graph2")]) {
    if (!c) continue;
    const ratio = window.devicePixelRatio || 1;
    const clientW = Math.max(10, c.clientWidth || (pane3d ? pane3d.clientWidth : 600));
    const clientH = Math.max(10, c.clientHeight || (pane3d ? pane3d.clientHeight : 400));
    c.width = Math.round(clientW * ratio);
    c.height = Math.round(clientH * ratio);
    const ctx2d = c.getContext("2d");
    if (ctx2d) {
      ctx2d.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
  }

  // 3. Reset camera angles to standard isometric view and auto-fit bounding box
  yaw = -0.15;
  pitch = 0.22;
  pan = [0, 0];
  zoom = 1;

  fit();
  draw();
  status("3D viewport refreshed and auto-centered.");
}

// Transport & Playback
$("play").onclick = () => {
  if (!trial) return;
  if (playing) pause();
  else {
    const [playLo, playHi] = activePlayRange();
    if (frame >= playHi || frame < playLo) frame = playLo;
    playing = true;
    lastTick = performance.now();
    $("play").textContent = "Pause";

    const video = $("ref-video");
    if (video && refVideoFile && video.duration) {
      const speed = Number($("speed") ? $("speed").value : 1) || 1;
      video.playbackRate = speed;
      const targetTime = Math.max(0, Math.min(video.duration, (frame + videoFrameOffset) / trial.rate_hz));
      if (Math.abs(video.currentTime - targetTime) > 0.02) {
        video.currentTime = targetTime;
      }
      const p = video.play();
      if (p && typeof p.catch === "function") {
        p.catch(err => console.warn("Video play error:", err));
      }
    }
  }
};

function step(delta) {
  if (!trial) return;
  pause();
  frame = Math.max(0, Math.min(trial.xyz.length - 1, frame + delta));
  draw();
  saveSessionState();
}
$("prev").onclick = () => step(-1);
$("next").onclick = () => step(1);
if ($("first")) $("first").onclick = () => { pause(); frame = 0; draw(); saveSessionState(); };
if ($("last")) $("last").onclick = () => { pause(); frame = trial.xyz.length - 1; draw(); saveSessionState(); };
if ($("loop-toggle")) $("loop-toggle").onclick = toggleLoop;

$("timeline").oninput = e => {
  // Read the scrub target's value from the event before pause() (which now
  // calls draw()) resets #timeline.value back to the current frame.
  const target = Number(e.target.value);
  pause();
  frame = target;
  draw();
  saveSessionState();
};

function tick(now) {
  try {
    if (playing && trial) {
      const video = $("ref-video");
      const hasActiveVideo = video && refVideoFile && video.duration && !video.paused;

      if (hasActiveVideo) {
        const currentVidTime = video.currentTime;
        let targetFrame = Math.round(currentVidTime * trial.rate_hz - videoFrameOffset);
        const [playLo, playHi] = activePlayRange();

        if (targetFrame > playHi || video.ended) {
          if ($("loop") && $("loop").checked) {
            frame = playLo;
            video.currentTime = Math.max(0, (playLo + videoFrameOffset) / trial.rate_hz);
            video.play().catch(() => {});
          } else {
            frame = playHi;
            pause();
          }
        } else if (targetFrame < playLo) {
          targetFrame = playLo;
        }

        if (playing && targetFrame !== frame && targetFrame <= playHi) {
          frame = targetFrame;
          draw();
        }
      } else {
        // rAF timestamps can precede the performance.now() taken when Play was clicked:
        // never let a negative step move playback backwards (e.g. to frame -1 or before In).
        elapsed += Math.max(0, now - lastTick) / 1000 * trial.rate_hz * Number($("speed").value);
        const advance = Math.floor(elapsed);
        elapsed -= advance;
        if (advance) {
          const [playLo, playHi] = activePlayRange();
          frame += advance;
          if (frame > playHi) {
            if ($("loop") && $("loop").checked) {
              frame = playLo + ((frame - playLo) % (playHi - playLo + 1));
            } else {
              frame = playHi;
              pause();
            }
          }
          draw();
        }
      }
    }
    if (videoSuper.enabled && playing) syncVideoB();
    const refA = $("ref-video"), refB = $("ref-video-b");
    if (overlayActive()) {
      const moving = (refA && !refA.paused) || (refB && !refB.paused) || superDrag
        || now < videoOverlayHotUntil;
      if (videoOverlayDirty || moving) renderVideoOverlay();
    } else if ($("video-overlay-canvas") && !$("video-overlay-canvas").hidden) {
      renderVideoOverlay();
    }
  } catch (err) {
    console.error("Render loop error:", err);
  } finally {
    lastTick = now;
    requestAnimationFrame(tick);
  }
}
requestAnimationFrame(tick);

// Interactive 3D Orbit, Pan, Zoom & Box/Click-to-Select Marker
let drag = null;
let pointerDownPos = null;

function handleCanvasPointerDown(e) {
  if (e.button === 2) {
    // Right-click: do not initiate drag/box, mark button 2, avoid deselect
    pointerDownButton = 2;
    drag = null;
    selectionBox = null;
    return;
  }
  // Accept Left click (0) and Middle click (1)
  if (e.button !== 0 && e.button !== 1) return;
  pointerDownButton = e.button;
  drag = [e.clientX, e.clientY];
  pointerDownPos = [e.clientX, e.clientY];
  selectionBox = null;
  hideCanvasContextMenu();
  canvas.focus();
  try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
}

function handleCanvasPointerMove(e) {
  if (!drag || !pointerDownPos) return;
  const totalDist = Math.hypot(e.clientX - pointerDownPos[0], e.clientY - pointerDownPos[1]);
  const dx = e.clientX - drag[0], dy = e.clientY - drag[1];
  drag = [e.clientX, e.clientY];

  // Middle mouse button (button 1) unconditionally orbits the camera
  if (pointerDownButton === 1) {
    selectionBox = null;
    yaw -= dx * 0.008;
    pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, pitch - dy * 0.008));
    draw();
    saveSessionState();
    return;
  }

  // Ctrl / Meta + Left drag: Zoom In / Zoom Out (dy < 0 zooms in, dy > 0 zooms out)
  if (e.ctrlKey || e.metaKey) {
    selectionBox = null;
    zoom = Math.max(0.1, Math.min(20, zoom * Math.exp(-dy * 0.01)));
    draw();
    saveSessionState();
    return;
  }

  // Shift + Left drag: Pan scene
  if (e.shiftKey) {
    selectionBox = null;
    pan[0] += dx;
    pan[1] += dy;
    draw();
    saveSessionState();
    return;
  }

  // Alt + Left drag: Marquee Box Selection
  if (e.altKey) {
    if (totalDist >= 5) {
      const rect = canvas.getBoundingClientRect();
      const x1 = Math.min(pointerDownPos[0], e.clientX) - rect.left;
      const y1 = Math.min(pointerDownPos[1], e.clientY) - rect.top;
      const x2 = Math.max(pointerDownPos[0], e.clientX) - rect.left;
      const y2 = Math.max(pointerDownPos[1], e.clientY) - rect.top;
      selectionBox = { x1, y1, x2, y2 };
      draw();
    }
    return;
  }

  // No modifier: follow viewport mode (default is "rotate" = orbit)
  if (viewportMode === "rotate") {
    selectionBox = null;
    yaw -= dx * 0.008;
    pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, pitch - dy * 0.008));
    draw();
    saveSessionState();
    return;
  }

  if (viewportMode === "pan") {
    selectionBox = null;
    pan[0] += dx;
    pan[1] += dy;
    draw();
    saveSessionState();
    return;
  }

  // viewportMode === "select"
  if (totalDist >= 5) {
    const rect = canvas.getBoundingClientRect();
    const x1 = Math.min(pointerDownPos[0], e.clientX) - rect.left;
    const y1 = Math.min(pointerDownPos[1], e.clientY) - rect.top;
    const x2 = Math.max(pointerDownPos[0], e.clientX) - rect.left;
    const y2 = Math.max(pointerDownPos[1], e.clientY) - rect.top;
    selectionBox = { x1, y1, x2, y2 };
    draw();
  }
}

/** Closest valid projected marker within maxDist px; returns { index, dist } or null. */
function closestProjectedMarker(pts, mx, my, w, h, maxDist = 16) {
  let closestIdx = -1, closestD = maxDist;
  if (!pts) return null;
  for (let i = 0; i < pts.length; i++) {
    if (!valid(pts[i])) continue;
    const q = project(pts[i], w, h);
    const d = Math.hypot(q[0] - mx, q[1] - my);
    if (d < closestD) {
      closestD = d;
      closestIdx = i;
    }
  }
  return closestIdx >= 0 ? { index: closestIdx, dist: closestD } : null;
}

/**
 * Pick among the active trial and visible overlay layers.
 * Prefer nearer hits; on equal distance prefer the active layer.
 * Returns { layerId, index, dist, isActive } or null.
 */
function pickMarkerAtScreen(mx, my, w, h, maxDist = 16) {
  if (!trial || !trial.xyz) return null;
  let best = null;
  const activeHit = closestProjectedMarker(trial.xyz[frame] || [], mx, my, w, h, maxDist);
  if (activeHit) {
    best = { layerId: activeLayerId, index: activeHit.index, dist: activeHit.dist, isActive: true };
  }
  for (const layer of overlayLayers()) {
    const pts = layer.data.xyz[layerFrame(layer)] || [];
    const hit = closestProjectedMarker(pts, mx, my, w, h, maxDist);
    if (!hit) continue;
    if (!best || hit.dist < best.dist - 1e-6 || (Math.abs(hit.dist - best.dist) < 1e-6 && !best.isActive)) {
      best = { layerId: layer.id, index: hit.index, dist: hit.dist, isActive: false };
    }
  }
  return best;
}

async function handleCanvasPointerUp(e) {
  if (e.button === 2 || pointerDownButton === 2) {
    // Right-click release: do not alter selection or clear state
    pointerDownButton = 0;
    drag = null;
    selectionBox = null;
    return;
  }
  if (pointerDownPos && trial && trial.xyz && pointerDownButton === 0) {
    const clickDist = Math.hypot(e.clientX - pointerDownPos[0], e.clientY - pointerDownPos[1]);
    const rect = canvas.getBoundingClientRect();
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const pts = trial.xyz[frame] || [];

    if (clickDist < 5) {
      // Direct click on 3D canvas (not a drag) — active trial + overlay layers
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const pick = pickMarkerAtScreen(mx, my, w, h, 16);
      if (pick) {
        if (!pick.isActive && pick.layerId != null) {
          await activateLayer(pick.layerId);
        }
        if (e.shiftKey || e.altKey) {
          toggleMarkerSelection(pick.index);
        } else {
          setSingleSelectedMarker(pick.index);
        }
      } else if (!e.shiftKey && !e.altKey) {
        // Click in empty space clears group selection but preserves active marker
        clearMarkerSelectionGroup();
      }
    } else if (selectionBox && !e.ctrlKey && !e.metaKey) {
      // Marquee box selection ended (active layer only)
      const boxed = [];
      for (let i = 0; i < pts.length; i++) {
        if (!valid(pts[i])) continue;
        const q = project(pts[i], w, h);
        if (q[0] >= selectionBox.x1 && q[0] <= selectionBox.x2 && q[1] >= selectionBox.y1 && q[1] <= selectionBox.y2) {
          boxed.push(i);
        }
      }
      if (boxed.length > 0) {
        if (e.shiftKey) {
          for (const idx of boxed) selectedMarkerIndices.add(idx);
          activeMarkerIndex = boxed[boxed.length - 1];
          syncActiveMarkerUI();
          syncPointsModal();
          updateTable();
          draw();
          saveSessionState();
        } else {
          setSelectedMarkers(boxed, boxed[boxed.length - 1]);
        }
      } else {
        clearMarkerSelectionGroup();
      }
    }
  }
  selectionBox = null;
  drag = null;
  pointerDownPos = null;
  pointerDownButton = 0;
  draw();
  saveSessionState();
}

function showCanvasContextMenu(clientX, clientY) {
  const menu = $("canvas-context-menu");
  if (!menu) return;
  const count = selectedMarkerIndices.size;
  const indices = Array.from(selectedMarkerIndices);
  const labels = trial && trial.labels ? indices.map(i => trial.labels[i]).filter(Boolean) : [];

  if ($("ctx-menu-header")) {
    if (count === 0) {
      $("ctx-menu-header").textContent = "Selected Points (0)";
    } else if (count === 1) {
      $("ctx-menu-header").textContent = `Point: ${labels[0] || "1 selected"}`;
    } else if (count === 2) {
      $("ctx-menu-header").textContent = `2 Points: ${labels.join(" ↔ ")}`;
    } else {
      $("ctx-menu-header").textContent = `${count} Points Selected (${labels.slice(0, 3).join(", ")}${labels.length > 3 ? "..." : ""})`;
    }
  }

  // Segment action: enabled if count >= 2
  if ($("ctx-action-create-segment")) {
    $("ctx-action-create-segment").disabled = count < 2;
    $("ctx-action-create-segment").style.opacity = count >= 2 ? "1" : "0.5";
    if (count === 2 && labels.length === 2) {
      $("ctx-action-create-segment").innerHTML =
        `<span>🦴</span> <span>Create Segment (${escapeHtml(labels[0])} ↔ ${escapeHtml(labels[1])}) (K)</span>`;
    } else {
      $("ctx-action-create-segment").innerHTML = `<span>🦴</span> <span>Create Segment / Bone (K)</span>`;
    }
  }

  // LCS s1 action: enabled if count >= 3
  if ($("ctx-action-create-lcs")) {
    $("ctx-action-create-lcs").disabled = count < 3;
    $("ctx-action-create-lcs").style.opacity = count >= 3 ? "1" : "0.5";
    if (count >= 3 && labels.length >= 3) {
      $("ctx-action-create-lcs").innerHTML =
        `<span>📐</span> <span>Define System / Plane s1 (${escapeHtml(labels[0])}...)</span>`;
    } else {
      $("ctx-action-create-lcs").innerHTML = `<span>📐</span> <span>Define System / Plane s1 (3+ Pts)</span>`;
    }
  }

  // LCS s2 action: enabled if count >= 3
  if ($("ctx-action-create-lcs-s2")) {
    $("ctx-action-create-lcs-s2").disabled = count < 3;
    $("ctx-action-create-lcs-s2").style.opacity = count >= 3 ? "1" : "0.5";
    if (count >= 3 && labels.length >= 3) {
      $("ctx-action-create-lcs-s2").innerHTML =
        `<span>📐</span> <span>Define System / Plane s2 (${escapeHtml(labels[0])}...)</span>`;
    } else {
      $("ctx-action-create-lcs-s2").innerHTML = `<span>📐</span> <span>Define System / Plane s2 (3+ Pts)</span>`;
    }
  }

  // Compute Kinematics action: enabled if count >= 3
  if ($("ctx-action-compute-kinematics")) {
    $("ctx-action-compute-kinematics").disabled = count < 3;
    $("ctx-action-compute-kinematics").style.opacity = count >= 3 ? "1" : "0.5";
  }

  // Measure angle: enabled if count >= 2
  if ($("ctx-action-measure-angle")) {
    $("ctx-action-measure-angle").disabled = count < 2;
    $("ctx-action-measure-angle").style.opacity = count >= 2 ? "1" : "0.5";
    if (count === 2) {
      $("ctx-action-measure-angle").innerHTML = `<span>📐</span> <span>Measure Absolute Angle (SG)</span>`;
    } else if (count === 3) {
      $("ctx-action-measure-angle").innerHTML = `<span>📐</span> <span>Measure 3-Point Angle</span>`;
    } else if (count >= 4) {
      $("ctx-action-measure-angle").innerHTML = `<span>📐</span> <span>Measure 4-Point Angle</span>`;
    } else {
      $("ctx-action-measure-angle").innerHTML = `<span>📐</span> <span>Measure Angle (2+ Pts)</span>`;
    }
  }

  // Pin / unpin: enabled if count >= 1
  if ($("ctx-action-pin-points")) {
    $("ctx-action-pin-points").disabled = count < 1;
    $("ctx-action-pin-points").style.opacity = count >= 1 ? "1" : "0.5";
    const allPinned = count > 0 && Array.from(selectedMarkerIndices).every(i => pinnedMarkerIndices.has(i));
    $("ctx-action-pin-points").innerHTML = `<span>📌</span> <span>${allPinned ? "Unpin Selected Markers (M)" : "Pin Selected Markers (M)"}</span>`;
  }

  // Export CSV: enabled if count >= 1
  if ($("ctx-action-export-csv")) {
    $("ctx-action-export-csv").disabled = count < 1;
    $("ctx-action-export-csv").style.opacity = count >= 1 ? "1" : "0.5";
  }

  // Clear selection: enabled if count >= 1
  if ($("ctx-action-clear-selection")) {
    $("ctx-action-clear-selection").disabled = count < 1;
    $("ctx-action-clear-selection").style.opacity = count >= 1 ? "1" : "0.5";
  }

  menu.hidden = false;
  menu.style.display = "block";
  menu.style.left = "0px";
  menu.style.top = "0px";
  const menuW = menu.offsetWidth || 240;
  const menuH = menu.offsetHeight || 260;
  const posX = Math.min(clientX, window.innerWidth - menuW - 10);
  const posY = Math.min(clientY, window.innerHeight - menuH - 10);
  menu.style.left = `${Math.max(10, posX)}px`;
  menu.style.top = `${Math.max(10, posY)}px`;
}

function hideCanvasContextMenu() {
  const menu = $("canvas-context-menu");
  if (menu) {
    menu.hidden = true;
    menu.style.display = "none";
  }
}

canvas.onpointerdown = handleCanvasPointerDown;
canvas.onpointermove = handleCanvasPointerMove;
canvas.onpointerup = handleCanvasPointerUp;
canvas.onpointercancel = () => { drag = null; pointerDownPos = null; pointerDownButton = 0; selectionBox = null; draw(); };
canvas.oncontextmenu = e => {
  e.preventDefault();
  if (!trial || !trial.xyz) return;
  const rect = canvas.getBoundingClientRect();
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const pts = trial.xyz[frame] || [];
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  let closestIdx = -1, closestD = 18;
  for (let i = 0; i < pts.length; i++) {
    if (!valid(pts[i])) continue;
    const q = project(pts[i], w, h);
    const d = Math.hypot(q[0] - mx, q[1] - my);
    if (d < closestD) {
      closestD = d;
      closestIdx = i;
    }
  }
  if (closestIdx >= 0) {
    if (!selectedMarkerIndices.has(closestIdx)) {
      if (selectedMarkerIndices.size === 0) {
        selectActiveMarker(closestIdx);
      } else {
        selectedMarkerIndices.add(closestIdx);
        activeMarkerIndex = closestIdx;
        syncActiveMarkerUI();
        syncPointsModal();
        updateTable();
        draw();
        saveSessionState();
      }
    }
  } else if (selectedMarkerIndices.size === 0 && activeMarkerIndex >= 0) {
    selectedMarkerIndices.add(activeMarkerIndex);
    syncActiveMarkerUI();
    syncPointsModal();
    draw();
  }

  showCanvasContextMenu(e.clientX, e.clientY);
};

document.addEventListener("pointerdown", e => {
  const menu = $("canvas-context-menu");
  if (menu && !menu.hidden && !menu.contains(e.target) && e.button !== 2) {
    hideCanvasContextMenu();
  }
});
canvas.onwheel = e => {
  e.preventDefault();
  zoom = Math.max(0.1, Math.min(20, zoom * Math.exp(-e.deltaY * 0.001)));
  draw();
  saveSessionState();
};

// Interactive Chart Click-to-Seek & Drag-to-Scrub
function setupChartSeek(canvasEl) {
  if (!canvasEl) return;
  let isPlotDragging = false;

  const seekFromChart = e => {
    if (!trial) return;
    const rect = canvasEl.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const usableW = canvasEl.clientWidth - 65;
    const norm = Math.max(0, Math.min(1, (clickX - 50) / usableW));
    pause();
    frame = Math.round(norm * (trial.xyz.length - 1));
    draw();
    saveSessionState();
  };

  canvasEl.addEventListener("pointerdown", e => {
    isPlotDragging = true;
    seekFromChart(e);
    try { canvasEl.setPointerCapture(e.pointerId); } catch (_) {}
  });
  canvasEl.addEventListener("pointermove", e => {
    if (isPlotDragging) seekFromChart(e);
  });
  const stopPlotDrag = e => {
    if (isPlotDragging) {
      isPlotDragging = false;
      try { canvasEl.releasePointerCapture(e.pointerId); } catch (_) {}
    }
  };
  canvasEl.addEventListener("pointerup", stopPlotDrag);
  canvasEl.addEventListener("pointercancel", stopPlotDrag);
}
setupChartSeek(graph1);
if ($("graph2")) setupChartSeek($("graph2"));

// Camera View Presets
$("front").onclick = () => { yaw = 0; pitch = 0; draw(); saveSessionState(); };
$("side").onclick = () => { yaw = -Math.PI / 2; pitch = 0; draw(); saveSessionState(); };
$("top").onclick = () => { yaw = 0; pitch = Math.PI / 2 - 0.01; draw(); saveSessionState(); };
$("reset").onclick = () => { refresh3DViewport(); saveSessionState(); };

if ($("up")) $("up").onchange = () => {
  const v = $("up").value;
  if (v === "y") {
    currentLCS = { ...currentLCS, x: "-X", y: "+Z", z: "+Y" };
  } else if (v === "x") {
    currentLCS = { ...currentLCS, x: "+Y", y: "+Z", z: "+X" };
  } else {
    currentLCS = { ...currentLCS, x: "+X", y: "+Y", z: "+Z" };
  }
  recomputeTrialXYZ();
  updateLCSUI();
  refresh3DViewport();
  syncSceneMenu();
  saveSessionState();
};
for (const id of ["labels", "trail", "grid", "bones", "loop"]) {
  if ($(id)) $(id).onchange = () => {
    if (id === "loop") syncLoopToggleButton();
    draw();
    saveSessionState();
  };
}
syncLoopToggleButton();
if ($("speed")) $("speed").onchange = saveSessionState;
for (const id of ["marker-a", "marker-b"]) {
  if ($(id)) $(id).onchange = measure;
}
if ($("marker-select")) {
  $("marker-select").onchange = () => selectActiveMarker(Number($("marker-select").value));
}
if ($("plot1-mode")) $("plot1-mode").onchange = draw;
if ($("plot2-mode")) $("plot2-mode").onchange = draw;

if ($("show-force-plates")) {
  $("show-force-plates").onchange = e => {
    showForcePlates = e.target.checked;
    draw();
    saveSessionState();
  };
}
if ($("show-force-vectors")) {
  $("show-force-vectors").onchange = e => {
    showForceVectors = e.target.checked;
    draw();
    saveSessionState();
  };
}
if ($("force-scale-slider")) {
  $("force-scale-slider").oninput = e => {
    const val = Number(e.target.value);
    forceVectorScale = val * 0.001;
    if ($("force-scale-val")) $("force-scale-val").textContent = `${val.toFixed(1)} mm/N`;
    draw();
  };
  $("force-scale-slider").onchange = saveSessionState;
}
if ($("force-threshold-slider")) {
  $("force-threshold-slider").oninput = e => {
    const val = Number(e.target.value);
    forceThreshold = val;
    if ($("force-threshold-val")) $("force-threshold-val").textContent = `${val} N`;
    draw();
  };
  $("force-threshold-slider").onchange = saveSessionState;
}

// Layout Presets
function setLayout(name) {
  const container = $("windows-container");
  container.className = `layout-${name}`;
  const splitter = $("vertical-splitter");
  $("panel-plot1").hidden = name === "3d";
  if (name === "dual") {
    $("panel-plot2").hidden = false;
    $("panel-table").hidden = true;
    if (splitter) splitter.hidden = false;
  } else if (name === "full") {
    $("panel-plot2").hidden = true;
    $("panel-table").hidden = false;
    if (splitter) splitter.hidden = false;
  } else if (name === "3d") {
    $("panel-plot1").hidden = true;
    $("panel-plot2").hidden = true;
    $("panel-table").hidden = true;
    if (splitter) splitter.hidden = true;
  } else if (name === "video") {
    $("panel-plot1").hidden = false;
    $("panel-plot2").hidden = true;
    $("panel-table").hidden = true;
    if (splitter) splitter.hidden = false;
  } else {
    $("panel-plot1").hidden = false;
    $("panel-plot2").hidden = true;
    $("panel-table").hidden = true;
    if (splitter) splitter.hidden = false;
  }
  // panel-video has a grid slot only in the "video" preset (see #windows-
  // container.layout-video in the CSS); every other preset hides it, same
  // as plot2/table hiding outside the presets that place them. dockPane()
  // clears any leftover floating-pane state (position/size/inline styles)
  // from a prior manual float, same object either way — never
  // re-created, so the WebGL/canvas context in panel-3d is untouched.
  if ($("panel-video")) {
    dockPane("panel-video");
    $("panel-video").hidden = name !== "video";
  }
  resize();
}
if ($("preset-default")) $("preset-default").onclick = () => setLayout("default");
if ($("preset-dual")) $("preset-dual").onclick = () => setLayout("dual");
if ($("preset-full")) $("preset-full").onclick = () => setLayout("full");
if ($("preset-video")) $("preset-video").onclick = () => setLayout("video");
if ($("preset-3d")) $("preset-3d").onclick = () => setLayout("3d");

if ($("btn-close-plot2")) $("btn-close-plot2").onclick = () => setLayout("default");
if ($("btn-close-table")) $("btn-close-table").onclick = () => setLayout("default");

// Skeleton Template Loading
async function loadSelectedSkeleton() {
  if (!trial) {
    status("Load a file before loading the skeleton.", true);
    return;
  }
  const select = $("skeleton-template-select");
  const val = select ? select.value : "none";
  if (val === "none") {
    clearAllSkeletons();
    syncActiveLayerSkeletonState();
    if ($("skeleton-template-select")) $("skeleton-template-select").value = "none";
    draw();
    saveSessionState();
    status("No skeleton model selected.");
    return;
  }
  if (val === "custom") {
    if (loadedCustomTemplate) {
      activeSkeletonTemplate = "custom";
      const target = activeApplyGroupKey();
      const count = applySkeletonTemplate(loadedCustomTemplate, target);
      saveSessionState();
      const targetName = target === SKELETON_ALL_GROUP ? "whole trial" : target;
      status(`Custom skeleton on ${targetName} (${count} connections; ${skeletonPairs.length} total).`);
    } else {
      if ($("file-skeleton-custom")) $("file-skeleton-custom").click();
    }
    return;
  }
  if (val === "vicon_squat") {
    activeSkeletonTemplate = "vicon_squat";
    const target = activeApplyGroupKey();
    const count = applySkeletonTemplate(VICON_SQUAT_TEMPLATE, target);
    saveSessionState();
    const targetName = target === SKELETON_ALL_GROUP ? "whole trial" : target;
    status(`Lower Body Squat on ${targetName} (${count} connections; ${skeletonPairs.length} total).`);
    return;
  }

  let tObj = embeddedTemplates[val];
  if (!tObj && boot.server) {
    try {
      const resp = await fetch(`/api/skeleton_template?name=${encodeURIComponent(val)}`);
      if (resp.ok) tObj = await resp.json();
    } catch (e) {
      console.warn("Could not fetch skeleton template:", e);
    }
  }

  if (tObj) {
    activeSkeletonTemplate = val;
    const target = activeApplyGroupKey();
    const count = applySkeletonTemplate(tObj, target);
    saveSessionState();
    const targetName = target === SKELETON_ALL_GROUP ? "whole trial" : target;
    status(`Skeleton ${tObj.schema || val} on ${targetName} (${count} connections; ${skeletonPairs.length} total).`);
  } else {
    status(`Template '${val}' not found.`, true);
  }
}

if ($("btn-load-skeleton")) $("btn-load-skeleton").onclick = loadSelectedSkeleton;
if ($("btn-create-com")) $("btn-create-com").onclick = createDeLevaCOM;
if ($("btn-clear-skeleton")) {
  $("btn-clear-skeleton").onclick = () => {
    clearAllSkeletons();
    syncActiveLayerSkeletonState();
    if ($("skeleton-template-select")) $("skeleton-template-select").value = "none";
    saveSessionState();
    draw();
    status("Skeleton cleared.");
  };
}

if ($("file-skeleton-custom")) {
  $("file-skeleton-custom").onchange = e => {
    const f = e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = evt => {
      try {
        const json = JSON.parse(evt.target.result);
        loadedCustomTemplate = json;
        activeSkeletonTemplate = "custom";
        if ($("skeleton-template-select")) $("skeleton-template-select").value = "custom";
        const target = activeApplyGroupKey();
        const count = applySkeletonTemplate(json, target);
        saveSessionState();
        const targetName = target === SKELETON_ALL_GROUP ? "whole trial" : target;
        status(`Template '${f.name}' on ${targetName} (${count} connections; ${skeletonPairs.length} total).`);
      } catch (err) {
        status("Invalid skeleton JSON file.", true);
      }
    };
    reader.readAsText(f);
  };
}

// Menu Bar Interactivity
function closeMenus() {
  document.querySelectorAll(".menu-item").forEach(item => {
    item.classList.remove("open");
    item.querySelector(".menu-btn").setAttribute("aria-expanded", "false");
  });
  document.querySelectorAll(".dropdown-submenu").forEach(item => {
    item.classList.remove("open");
  });
}
document.querySelectorAll(".dropdown-submenu .submenu-toggle").forEach(btn => {
  btn.onclick = e => {
    e.stopPropagation();
    const parent = btn.closest(".dropdown-submenu");
    if (parent) parent.classList.toggle("open");
  };
});
document.querySelectorAll(".menu-item").forEach(item => {
  const btn = item.querySelector(".menu-btn");
  btn.setAttribute("aria-expanded", "false");
  btn.onclick = e => {
    e.stopPropagation();
    const isOpen = item.classList.contains("open");
    closeMenus();
    if (!isOpen) {
      item.classList.add("open");
      btn.setAttribute("aria-expanded", "true");
    }
  };
  item.addEventListener("keydown", e => {
    if (e.key === "Escape") { closeMenus(); btn.focus(); }
  });
  item.addEventListener("focusout", e => {
    if (!item.contains(e.relatedTarget)) {
      item.classList.remove("open");
      btn.setAttribute("aria-expanded", "false");
    }
  });
});
document.addEventListener("click", closeMenus);

// File Menu Actions
if ($("action-open-file")) $("action-open-file").onclick = () => $("file").click();
if ($("action-export-distance-csv")) $("action-export-distance-csv").onclick = () => exportDistanceCsv();
if ($("action-export-angle-csv")) $("action-export-angle-csv").onclick = () => exportAngleCsv();
if ($("action-export-combined-analyses-csv")) $("action-export-combined-analyses-csv").onclick = () => exportCombinedAnalysesCsv();
if ($("action-export-plot")) $("action-export-plot").onclick = () => exportPlotCsv("plot1");
if ($("action-export-html")) $("action-export-html").onclick = () => saveStandaloneHtmlSnapshot();
if ($("export")) $("export").onclick = () => exportPlotCsv("plot1");
if ($("snapshot")) $("snapshot").onclick = () => saveStandaloneHtmlSnapshot();
if (boot.server && $("action-shutdown")) {
  $("shutdown-divider").hidden = false;
  $("action-shutdown").hidden = false;
  $("action-shutdown").onclick = async () => {
    if (!window.confirm("Shut down mkvis3d?")) return;
    try {
      const response = await fetch("/api/shutdown", {
        method: "POST",
        headers: { "Authorization": `Bearer ${token}` }
      });
      if (!response.ok) throw new Error("Application rejected shutdown request.");
      document.title = "mkvis3d shut down";
      document.body.innerHTML = [
        '<main style="font:16px system-ui;max-width:560px;margin:15vh auto;padding:24px;">',
        "<h1>mkvis3d shut down</h1>",
        "<p>You can now close this browser tab.</p>",
        "</main>"
      ].join("");
    } catch (error) {
      status(`Could not shut down: ${error.message}`, true);
    }
  };
}

function allTrajectoriesCsvText() {
  const header = ["frame", "time"];
  trial.labels.forEach(lbl => {
    header.push(`${lbl}_x`, `${lbl}_y`, `${lbl}_z`);
  });
  const rows = [header.join(",")];
  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100.0;
  trial.xyz.forEach((framePts, f) => {
    const row = [f, (f / rate).toFixed(5)];
    framePts.forEach(pt => {
      if (valid(pt)) row.push(pt[0], pt[1], pt[2]);
      else row.push("", "", "");
    });
    rows.push(row.join(","));
  });
  return rows.join("\n") + "\n";
}

function downloadAllTrajectoriesCsv() {
  if (!trial) {
    status("Load a trial before exporting CSV.", true);
    return;
  }
  const stem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[\\/]/g, "_");
  download(allTrajectoriesCsvText(), `${stem}.csv`, "text/csv");
  status(`Exported all trajectories to ${stem}.csv.`);
}

function downloadAllTrajectories3d() {
  if (!trial) {
    status("Load a trial before exporting 3D.", true);
    return;
  }
  const stem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[\\/]/g, "_");
  download(allTrajectoriesCsvText(), `${stem}.3d`, "text/plain");
  status(`Exported all trajectories to ${stem}.3d.`);
}

if ($("action-export-all-csv")) {
  $("action-export-all-csv").onclick = () => saveAsFiles(["csv"]);
}
if ($("action-export-all-3d")) {
  $("action-export-all-3d").onclick = () => saveAsFiles(["3d"]);
}

// Sample file loaders
document.querySelectorAll("[data-example]").forEach(item => {
  item.onclick = async () => {
    const filename = item.dataset.example;
    pause();
    status(`Loading sample ${filename}...`);
    try {
      const resp = await fetch(`/api/example?name=${encodeURIComponent(filename)}`, {
        headers: sessionAuthHeaders(),
      });
      if (!resp.ok) throw new Error("Could not load example from server.");
      const data = await resp.json();
      load(data);
    } catch (err) {
      status(err.message, true);
    }
  };
});

// View Menu Toggles
if ($("action-view-front")) $("action-view-front").onclick = () => $("front").click();
if ($("action-view-side")) $("action-view-side").onclick = () => $("side").click();
if ($("action-view-top")) $("action-view-top").onclick = () => $("top").click();
if ($("action-view-reset")) $("action-view-reset").onclick = () => $("reset").click();

function bindToggle(menuId, inputId) {
  const el = $(menuId), input = $(inputId);
  if (!el || !input) return;
  el.onclick = () => {
    input.checked = !input.checked;
    el.textContent = (input.checked ? "✓ " : "  ") + el.textContent.replace(/^[✓\s]+/, "");
    input.dispatchEvent(new Event("change"));
  };
}
bindToggle("action-toggle-grid", "grid");
bindToggle("action-toggle-labels", "labels");
bindToggle("action-toggle-trails", "trail");
bindToggle("action-toggle-bones", "bones");
bindToggle("action-toggle-loop", "loop");

function syncSceneMenu() {
  $("action-toggle-axes").textContent = (showLabAxes ? "✓ " : "") + "Lab Coordinate Axes";
  document.querySelectorAll("[data-up], [data-floor]").forEach(item => {
    const selected = item.dataset.up ? item.dataset.up === $("up").value : item.dataset.floor === groundLevel;
    item.textContent = (selected ? "✓ " : "") + item.textContent.replace(/^[✓\s]+/, "");
    item.setAttribute("aria-pressed", String(selected));
  });
}
$("action-toggle-axes").onclick = () => {
  showLabAxes = !showLabAxes;
  syncSceneMenu(); draw(); saveSessionState();
};
document.querySelectorAll("[data-up]").forEach(item => {
  item.onclick = () => {
    $("up").value = item.dataset.up;
    $("up").dispatchEvent(new Event("change"));
  };
});
document.querySelectorAll("[data-floor]").forEach(item => {
  item.onclick = () => {
    groundLevel = item.dataset.floor;
    syncSceneMenu(); draw(); saveSessionState();
  };
});
syncSceneMenu();

// Theme toggles
if ($("btn-toggle-theme")) $("btn-toggle-theme").onclick = toggleTheme;
if ($("action-theme-dark")) $("action-theme-dark").onclick = () => setTheme("dark");
if ($("action-theme-light")) $("action-theme-light").onclick = () => setTheme("light");

// Distance Measurement Toggle
function setDistanceVisible(visible) {
  showDistance = Boolean(visible);
  if ($("chk-show-distance")) $("chk-show-distance").checked = showDistance;
  if ($("txt-show-distance")) {
    $("txt-show-distance").textContent = showDistance ? "Shown" : "Hidden";
    $("txt-show-distance").style.color = showDistance ? "var(--accent)" : "var(--text-muted)";
  }
  if ($("btn-toggle-distance")) {
    $("btn-toggle-distance").textContent = showDistance ? "Disable" : "Enable";
  }
  if ($("action-toggle-distance")) {
    $("action-toggle-distance").textContent = (showDistance ? "✓ " : "  ") + "Distance Line (A–B)  D";
  }
  saveSessionState();
  draw();
}

if ($("chk-show-distance")) {
  $("chk-show-distance").onchange = e => setDistanceVisible(e.target.checked);
}
if ($("btn-toggle-distance")) {
  $("btn-toggle-distance").onclick = () => setDistanceVisible(!showDistance);
}
if ($("action-toggle-distance")) {
  $("action-toggle-distance").onclick = () => setDistanceVisible(!showDistance);
}

if ($("btn-distance-export-csv")) {
  $("btn-distance-export-csv").onclick = () => exportDistanceCsv();
}

// Vector Angle Measurement (Dot Product) Toggle & Mode
function setAngleVisible(visible) {
  showAngle = Boolean(visible);
  if ($("chk-show-angle")) $("chk-show-angle").checked = showAngle;
  if ($("txt-show-angle")) {
    $("txt-show-angle").textContent = showAngle ? "Shown" : "Hidden";
    $("txt-show-angle").style.color = showAngle ? "var(--accent)" : "var(--text-muted)";
  }
  if ($("btn-toggle-angle")) {
    $("btn-toggle-angle").textContent = showAngle ? "Disable" : "Enable";
  }
  saveSessionState();
  draw();
}

function setAngleMode(mode) {
  angleMode = mode;
  const is3pt = mode === "3pt";
  const is4pt = mode === "4pt";
  const isAbs = mode === "abs";
  if ($("btn-angle-mode-3pt")) {
    $("btn-angle-mode-3pt").classList.toggle("active", is3pt);
    $("btn-angle-mode-3pt").style.background = is3pt ? "var(--accent)" : "var(--bg-canvas)";
    $("btn-angle-mode-3pt").style.color = is3pt ? "#fff" : "var(--text-normal)";
  }
  if ($("btn-angle-mode-4pt")) {
    $("btn-angle-mode-4pt").classList.toggle("active", is4pt);
    $("btn-angle-mode-4pt").style.background = is4pt ? "var(--accent)" : "var(--bg-canvas)";
    $("btn-angle-mode-4pt").style.color = is4pt ? "#fff" : "var(--text-normal)";
  }
  if ($("btn-angle-mode-abs")) {
    $("btn-angle-mode-abs").classList.toggle("active", isAbs);
    $("btn-angle-mode-abs").style.background = isAbs ? "var(--accent)" : "var(--bg-canvas)";
    $("btn-angle-mode-abs").style.color = isAbs ? "#fff" : "var(--text-normal)";
  }
  if ($("angle-3pt-container")) $("angle-3pt-container").style.display = is3pt ? "block" : "none";
  if ($("angle-4pt-container")) $("angle-4pt-container").style.display = is4pt ? "block" : "none";
  if ($("angle-abs-container")) $("angle-abs-container").style.display = isAbs ? "block" : "none";
  measureAngle();
}

if ($("chk-show-angle")) {
  $("chk-show-angle").onchange = e => setAngleVisible(e.target.checked);
}
if ($("btn-toggle-angle")) {
  $("btn-toggle-angle").onclick = () => setAngleVisible(!showAngle);
}
if ($("btn-angle-mode-3pt")) {
  $("btn-angle-mode-3pt").onclick = () => setAngleMode("3pt");
}
if ($("btn-angle-mode-4pt")) {
  $("btn-angle-mode-4pt").onclick = () => setAngleMode("4pt");
}
if ($("btn-angle-mode-abs")) {
  $("btn-angle-mode-abs").onclick = () => setAngleMode("abs");
}
if ($("btn-plot-angle-curve")) {
  $("btn-plot-angle-curve").onclick = () => {
    if ($("plot1-mode")) {
      $("plot1-mode").value = "angle-dot-product";
      drawPlot1();
      status("Plotted Vector Angle (Dot Product °) on Plot 1.");
    }
  };
}
if ($("btn-angle-export-csv")) {
  $("btn-angle-export-csv").onclick = () => exportAngleCsv();
}
if ($("btn-export-plot1-csv")) {
  $("btn-export-plot1-csv").onclick = () => exportPlotCsv("plot1");
}
if ($("btn-export-plot2-csv")) {
  $("btn-export-plot2-csv").onclick = () => exportPlotCsv("plot2");
}
for (const id of ["angle-marker-a", "angle-marker-b", "angle-marker-c", "angle-v1-a", "angle-v1-b", "angle-v2-c", "angle-v2-d", "angle-abs-a", "angle-abs-b", "angle-abs-axis"]) {
  if ($(id)) $(id).onchange = measureAngle;
}

// ==========================================
// Subwindows Floating & Pop-out Manager
// ==========================================
let activeFloatingPanes = new Set();
window.activeFloatingPanes = activeFloatingPanes;
window.floatPane = floatPane;
window.dockPane = dockPane;
window.dockAllPanes = dockAllPanes;
window.popoutPane = popoutPane;

function toggleFloatPane(paneId) {
  if (activeFloatingPanes.has(paneId)) {
    dockPane(paneId);
  } else {
    floatPane(paneId);
  }
}

function floatPane(paneId) {
  const pane = $(paneId);
  if (!pane) return;
  pane.hidden = false;
  pane.classList.add("floating-pane");
  activeFloatingPanes.add(paneId);

  if (!pane.style.top || pane.style.top === "0px") {
    const count = activeFloatingPanes.size;
    pane.style.top = `${80 + count * 35}px`;
    pane.style.left = `${340 + count * 35}px`;
  }

  // Keep the title bar and dialog controls reachable on smaller workspaces.
  const bounds = pane.getBoundingClientRect();
  pane.style.left = `${Math.max(0, Math.min(bounds.left, window.innerWidth - bounds.width))}px`;
  pane.style.top = `${Math.max(0, Math.min(bounds.top, window.innerHeight - bounds.height))}px`;

  const floatBtn = pane.querySelector(".btn-float");
  if (floatBtn) {
    floatBtn.textContent = "↙";
    floatBtn.title = "Dock / Redock to grid";
  }
  initDraggablePane(pane);

  if (!pane._paneResizeObs) {
    pane._paneResizeObs = new ResizeObserver(() => {
      if (pane.classList.contains("floating-pane")) resize();
    });
    pane._paneResizeObs.observe(pane);
  }

  resize();
}

function dockPane(paneId) {
  const pane = $(paneId);
  if (!pane) return;
  pane.classList.remove("floating-pane");
  pane.style.top = "";
  pane.style.left = "";
  pane.style.width = "";
  pane.style.height = "";
  activeFloatingPanes.delete(paneId);

  const floatBtn = pane.querySelector(".btn-float");
  if (floatBtn) {
    floatBtn.textContent = "↗";
    floatBtn.title = "Floating Window (Draggable / Resizable)";
  }
  resize();
}

function dockAllPanes() {
  for (const paneId of Array.from(activeFloatingPanes)) {
    dockPane(paneId);
  }
  for (const paneId of Object.keys(popoutWindows)) {
    restorePoppedOutPane(paneId);
  }
}

// Opens `count` independent, frame-synced 3D-view pop-out windows tiled
// side by side across the available screen (2-up: left/right halves;
// 4-up: 2x2 grid). Each tile is a keyed instance ("panel-3d#1", "panel-3d#2",
// ...) of the same panel-3d pop-out content used by popoutPane() — they
// have no backing DOM pane (see paneBaseType()) and stay in sync purely
// through the existing per-frame syncPopoutContent() broadcast in draw().
function tileMosaicViews(count = 2) {
  if (!trial) {
    status("No trial loaded to open the window mosaic.", true);
    return;
  }
  const cols = count <= 2 ? count : 2;
  const rows = Math.ceil(count / cols);
  const availW = screen.availWidth || window.screen.width || 1600;
  const availH = screen.availHeight || window.screen.height || 900;
  const tileW = Math.floor(availW / cols);
  const tileH = Math.floor(availH / rows);
  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const placement = { left: col * tileW, top: row * tileH, width: tileW, height: tileH };
    popoutPane(`panel-3d#${i + 1}`, placement);
  }
}

function initDraggablePane(pane) {
  const header = pane.querySelector(".pane-header");
  if (!header || header.dataset.dragInit) return;
  header.dataset.dragInit = "true";

  let startX = 0, startY = 0, initialLeft = 0, initialTop = 0, dragging = false;

  header.addEventListener("pointerdown", e => {
    if (!pane.classList.contains("floating-pane")) return;
    if (["BUTTON", "SELECT", "INPUT"].includes(e.target.tagName)) return;
    dragging = true;
    pane.classList.add("is-dragging");
    startX = e.clientX;
    startY = e.clientY;
    const rect = pane.getBoundingClientRect();
    initialLeft = rect.left;
    initialTop = rect.top;
    header.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  header.addEventListener("pointermove", e => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const newLeft = Math.max(10, Math.min(window.innerWidth - 100, initialLeft + dx));
    const newTop = Math.max(10, Math.min(window.innerHeight - 60, initialTop + dy));
    pane.style.left = `${newLeft}px`;
    pane.style.top = `${newTop}px`;
  });

  const stopDrag = e => {
    if (dragging) {
      dragging = false;
      pane.classList.remove("is-dragging");
      try { header.releasePointerCapture(e.pointerId); } catch (_) {}
    }
  };
  header.addEventListener("pointerup", stopDrag);
  header.addEventListener("pointercancel", stopDrag);
}

// Pane ids can be a plain pane ("panel-3d") backed by a real DOM element, or
// a keyed extra instance ("panel-3d#1", "panel-3d#2", ...) used by
// tileMosaicViews() for mosaic tiling — those share the same window content
// (canvas type, controls) as their base type but have no backing DOM pane
// to detach/restore.
function paneBaseType(paneId) {
  return paneId.split("#")[0];
}

function popoutPane(paneId, placement = null) {
  const baseType = paneBaseType(paneId);
  const isPrimaryInstance = paneId === baseType;

  if (isPrimaryInstance && activeFloatingPanes.has(paneId)) {
    dockPane(paneId);
  }
  const pane = isPrimaryInstance ? $(paneId) : null;
  if (isPrimaryInstance && !pane) return;

  if (popoutWindows[paneId] && !popoutWindows[paneId].closed) {
    popoutWindows[paneId].focus();
    return;
  }

  const titleText = pane && pane.querySelector(".pane-title")
    ? pane.querySelector(".pane-title").innerText.replace(/^[●\s]+/, "")
    : (baseType === "panel-3d" ? `3D View · ${paneId}` : paneId);

  const features = placement
    ? `left=${placement.left},top=${placement.top},width=${placement.width},height=${placement.height},resizable=yes,scrollbars=yes`
    : "width=820,height=520,resizable=yes,scrollbars=yes";
  const popWin = window.open("", `mkvis3d_popout_${paneId}`, features);
  if (!popWin) {
    status("Pop-up blocked by the browser. Opening in an internal floating window instead.");
    if (isPrimaryInstance) floatPane(paneId);
    return;
  }

  popoutWindows[paneId] = popWin;

  const doc = popWin.document;
  doc.open();
  doc.write(`<!DOCTYPE html>
<html data-theme="${currentTheme}">
<head>
  <meta charset="utf-8">
  <title>mkvis3d — ${titleText}</title>
  <link rel="icon" href="/favicon.ico">
  <style>
    :root, [data-theme="dark"] {
      color-scheme: dark;
      --bg-dark: #0e151e; --bg-surface: #141f2d; --bg-panel: #111a24; --bg-panel-alt: #162231;
      --accent: #59dec3; --accent-hover: #7be4ce; --accent-text: #081a17;
      --text: #e4edf5; --text-muted: #8295a8; --border-color: rgba(255, 255, 255, 0.08);
      --input-bg: #0e151e; --btn-bg: #141f2d; --btn-hover-bg: #1a283a;
    }
    [data-theme="light"] {
      color-scheme: light;
      --bg-dark: #f0f4f8; --bg-surface: #e2e8f0; --bg-panel: #ffffff; --bg-panel-alt: #f8fafc;
      --accent: #0f766e; --accent-hover: #115e59; --accent-text: #ffffff;
      --text: #1e293b; --text-muted: #64748b; --border-color: #cbd5e1;
      --input-bg: #ffffff; --btn-bg: #ffffff; --btn-hover-bg: #e2e8f0;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg-dark); color: var(--text);
      display: flex; flex-direction: column; height: 100vh; overflow: hidden; user-select: none;
    }
    .pop-header {
      min-height: 40px; background: var(--bg-panel-alt); border-bottom: 1px solid var(--border-color);
      display: flex; align-items: center; justify-content: space-between; padding: 4px 12px;
      font-size: 12px; font-weight: 600; gap: 10px; flex-wrap: wrap;
    }
    .pop-header-left, .pop-header-center, .pop-header-right {
      display: flex; align-items: center; gap: 8px;
    }
    .pop-title { color: var(--text); font-weight: 700; white-space: nowrap; }
    .pop-select {
      background: var(--input-bg); color: var(--accent); border: 1px solid var(--border-color);
      border-radius: 4px; padding: 3px 6px; font-size: 11px; font-weight: 600; cursor: pointer;
    }
    .pop-tool-btn {
      background: var(--btn-bg); color: var(--text); border: 1px solid var(--border-color);
      border-radius: 4px; padding: 3px 8px; font-size: 11px; font-weight: 600; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
    }
    .pop-tool-btn:hover { border-color: var(--accent); color: var(--accent); }
    .pop-play-btn { background: var(--accent); color: var(--accent-text); border: none; }
    .pop-play-btn:hover { background: var(--accent-hover); color: var(--accent-text); }
    .pop-timeline-range {
      width: 140px; accent-color: var(--accent); cursor: pointer;
    }
    .pop-frame-badge {
      font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; white-space: nowrap;
    }
    .pop-readout-text {
      font-size: 11px; color: var(--accent); font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap;
    }
    .btn-redock {
      background: var(--btn-bg); color: var(--accent); border: 1px solid var(--border-color);
      border-radius: 4px; padding: 4px 10px; font-weight: 600; cursor: pointer; font-size: 11px; white-space: nowrap;
    }
    .btn-redock:hover { background: var(--accent); color: var(--accent-text); }
    .pop-body { flex: 1; position: relative; overflow: auto; display: flex; min-height: 0; }
    canvas { display: block; width: 100%; height: 100%; }
    .table-wrap { width: 100%; height: 100%; overflow: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th, td { padding: 5px 8px; text-align: left; border-bottom: 1px solid var(--border-color); font-variant-numeric: tabular-nums; }
    th { background: var(--bg-panel-alt); position: sticky; top: 0; color: var(--text-muted); font-weight: 600; z-index: 1; }
    tr:hover { background: rgba(89, 222, 195, 0.08); cursor: pointer; }
    tr.selected { background: rgba(89, 222, 195, 0.2); font-weight: 600; color: var(--accent); }
  </style>
</head>
<body>
  <div class="pop-header">
    <div class="pop-header-left">
      <span class="pop-title">● ${titleText}</span>
      ${baseType === "panel-plot1" || baseType === "panel-plot2" ? `
        <select id="pop-plot-mode" class="pop-select" title="Plot Mode">
          <option value="distance">Distance (Marker A to B)</option>
          <option value="active-z">Active Marker · Z Position (Height)</option>
          <option value="active-xyz">Active Markers X, Y, Z</option>
          <option value="active-speed">Active Marker · 3D Velocity / Speed</option>
        </select>
      ` : ""}
    </div>
    <div class="pop-header-center">
      <button id="pop-btn-prev" class="pop-tool-btn" title="Previous Frame (←)">◀</button>
      <button id="pop-btn-play" class="pop-tool-btn pop-play-btn" title="Play / Pause (Space)">Play</button>
      <button id="pop-btn-next" class="pop-tool-btn" title="Next Frame (→)">▶</button>
      <input type="range" id="pop-timeline" class="pop-timeline-range" min="0" max="0" value="0" title="Scrub Timeline">
      <span id="pop-frame" class="pop-frame-badge">0 / 0</span>
    </div>
    <div class="pop-header-right">
      <span id="pop-readout" class="pop-readout-text"></span>
      <button class="btn-redock" id="btn-pop-redock">↙ Redock</button>
    </div>
  </div>
  <div class="pop-body" id="pop-body-container"></div>
</body>
</html>`);
  doc.close();

  const container = doc.getElementById("pop-body-container");
  if (baseType === "panel-plot1" || baseType === "panel-plot2") {
    const popCanvas = doc.createElement("canvas");
    popCanvas.id = "pop-canvas";
    popCanvas.className = "plot-canvas";
    popCanvas.style.cursor = "crosshair";
    container.appendChild(popCanvas);

    // Timeline scrubbing by clicking/dragging on the plot canvas in the popout window
    let isScrubbing = false;
    const seekFromPop = e => {
      if (!trial) return;
      const rect = popCanvas.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - 50) / Math.max(1, rect.width - 65)));
      pause();
      frame = Math.round(frac * (trial.xyz.length - 1));
      draw();
      saveSessionState();
    };
    popCanvas.addEventListener("pointerdown", e => {
      isScrubbing = true;
      seekFromPop(e);
      popCanvas.setPointerCapture(e.pointerId);
    });
    popCanvas.addEventListener("pointermove", e => {
      if (isScrubbing) seekFromPop(e);
    });
    const stopPopScrub = e => {
      if (isScrubbing) {
        isScrubbing = false;
        try { popCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
      }
    };
    popCanvas.addEventListener("pointerup", stopPopScrub);
    popCanvas.addEventListener("pointercancel", stopPopScrub);

    // Link mode selector
    const popMode = doc.getElementById("pop-plot-mode");
    const origMode = baseType === "panel-plot1" ? $("plot1-mode") : $("plot2-mode");
    if (popMode && origMode) {
      popMode.value = origMode.value;
      popMode.onchange = () => {
        origMode.value = popMode.value;
        draw();
        saveSessionState();
      };
    }
  } else if (baseType === "panel-3d") {
    const pop3d = doc.createElement("canvas");
    pop3d.id = "pop-3d-canvas";
    pop3d.style.display = "block";
    pop3d.style.width = "100%";
    pop3d.style.height = "100%";
    pop3d.style.cursor = "grab";
    container.appendChild(pop3d);

    let popDrag = null;
    let popDragButton = 0;
    pop3d.addEventListener("pointerdown", e => {
      if (e.button !== 0 && e.button !== 1) return;
      popDragButton = e.button;
      popDrag = [e.clientX, e.clientY];
      try { pop3d.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    pop3d.addEventListener("pointermove", e => {
      if (!popDrag) return;
      const dx = e.clientX - popDrag[0], dy = e.clientY - popDrag[1];
      popDrag = [e.clientX, e.clientY];
      if (popDragButton === 1) {
        yaw -= dx * 0.008;
        pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, pitch - dy * 0.008));
      } else if (e.ctrlKey || e.metaKey) {
        zoom = Math.max(0.1, Math.min(20, zoom * Math.exp(-dy * 0.01)));
      } else if (e.shiftKey) {
        pan[0] += dx;
        pan[1] += dy;
      } else if (e.altKey || viewportMode === "rotate") {
        yaw -= dx * 0.008;
        pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, pitch - dy * 0.008));
      } else if (viewportMode === "pan") {
        pan[0] += dx;
        pan[1] += dy;
      }
      draw();
      saveSessionState();
    });
    const stop3d = e => {
      popDrag = null;
      popDragButton = 0;
      try { pop3d.releasePointerCapture(e.pointerId); } catch (_) {}
    };
    pop3d.addEventListener("pointerup", stop3d);
    pop3d.addEventListener("pointercancel", stop3d);
    pop3d.addEventListener("wheel", e => {
      e.preventDefault();
      zoom = Math.max(0.1, Math.min(20, zoom * Math.exp(-e.deltaY * 0.001)));
      draw();
      saveSessionState();
    }, { passive: false });
  } else if (baseType === "panel-table") {
    const wrap = doc.createElement("div");
    wrap.className = "table-wrap";
    wrap.innerHTML = `
      <table class="marker-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Marker</th>
            <th>Status</th>
            <th>X (m)</th>
            <th>Y (m)</th>
            <th>Z (m)</th>
          </tr>
        </thead>
        <tbody id="pop-marker-table-body"></tbody>
      </table>
    `;
    container.appendChild(wrap);
  } else if (baseType === "panel-video") {
    const popVideo = doc.createElement("video");
    popVideo.id = "pop-video";
    popVideo.style.width = "100%";
    popVideo.style.height = "100%";
    popVideo.style.objectFit = "contain";
    popVideo.style.background = "#000";
    popVideo.muted = true;
    popVideo.playsInline = true;
    popVideo.controls = false;
    const mainVideo = $("ref-video");
    if (mainVideo && mainVideo.src) popVideo.src = mainVideo.src;
    container.appendChild(popVideo);
  }

  // Transport controls in popout window
  const popPlay = doc.getElementById("pop-btn-play");
  if (popPlay) {
    popPlay.onclick = () => {
      if ($("play")) $("play").click();
    };
  }
  const popPrev = doc.getElementById("pop-btn-prev");
  if (popPrev) popPrev.onclick = () => step(-1);
  const popNext = doc.getElementById("pop-btn-next");
  if (popNext) popNext.onclick = () => step(1);
  const popTimeline = doc.getElementById("pop-timeline");
  if (popTimeline) {
    popTimeline.oninput = e => {
      if (!trial) return;
      pause();
      frame = Math.max(0, Math.min(trial.xyz.length - 1, Number(e.target.value)));
      draw();
      saveSessionState();
    };
  }

  // Keyboard navigation inside popout window
  popWin.addEventListener("keydown", e => {
    if (e.code === "Space") {
      e.preventDefault();
      if ($("play")) $("play").click();
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      step(-1);
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      step(1);
    } else if (e.key === "c" || e.key === "C") {
      cycleMarkerColor();
    } else if (e.key === "+" || e.key === "=") {
      adjustMarkerSize(0.5);
    } else if (e.key === "-") {
      adjustMarkerSize(-0.5);
    }
  });

  popWin.addEventListener("resize", () => {
    syncPopoutContent(paneId);
  });

  if (pane) {
    pane.classList.add("detached-pane");
    const origBody = pane.querySelector(".pane-body");
    let ph = pane.querySelector(".detached-placeholder");
    if (!ph) {
      ph = document.createElement("div");
      ph.className = "detached-placeholder";
      ph.id = `detached-ph-${paneId}`;
      ph.innerHTML = `
        <p><strong>${titleText}</strong> is detached in an independent window.</p>
        <button type="button" onclick="restorePoppedOutPane('${paneId}')">↙ Redock</button>
      `;
      pane.appendChild(ph);
    }
    if (origBody) origBody.style.display = "none";
  }

  const reDockBtn = doc.getElementById("btn-pop-redock");
  if (reDockBtn) {
    reDockBtn.onclick = () => {
      restorePoppedOutPane(paneId);
    };
  }

  popWin.onbeforeunload = () => {
    restorePoppedOutPane(paneId);
  };

  syncPopoutContent(paneId);
}

function restorePoppedOutPane(paneId) {
  // Keyed mosaic instances (e.g. "panel-3d#1") have no backing DOM pane to
  // restore, but their popup window must still be closed unconditionally.
  const pane = $(paneId);
  if (pane) {
    pane.classList.remove("detached-pane");
    const ph = $(`detached-ph-${paneId}`);
    if (ph) ph.remove();
    const origBody = pane.querySelector(".pane-body");
    if (origBody) origBody.style.display = "";
  }
  if (popoutWindows[paneId] && !popoutWindows[paneId].closed) {
    try { popoutWindows[paneId].close(); } catch (_) {}
  }
  delete popoutWindows[paneId];
  resize();
}

function syncPopoutContent(paneId) {
  const popWin = popoutWindows[paneId];
  if (!popWin || popWin.closed || !popWin.document) return;
  const doc = popWin.document;
  const baseType = paneBaseType(paneId);

  // Sync player transport
  if (trial) {
    const popTimeline = doc.getElementById("pop-timeline");
    if (popTimeline) {
      popTimeline.max = trial.xyz.length - 1;
      popTimeline.value = frame;
    }
    const popPlay = doc.getElementById("pop-btn-play");
    if (popPlay) {
      popPlay.textContent = playing ? "⏸ Pause" : "▶ Play";
    }
    const popFrame = doc.getElementById("pop-frame");
    if (popFrame) {
      const curTime = (frame / trial.rate_hz).toFixed(3);
      const totalTime = ((trial.xyz.length - 1) / trial.rate_hz).toFixed(3);
      popFrame.textContent = `${frame + 1} / ${trial.xyz.length} · ${curTime}s / ${totalTime}s`;
    }
  }

  if (baseType === "panel-plot1" || baseType === "panel-plot2") {
    const popCanvas = doc.getElementById("pop-canvas");
    const popReadout = doc.getElementById("pop-readout");
    const origModeEl = baseType === "panel-plot1" ? $("plot1-mode") : $("plot2-mode");
    const mode = origModeEl ? origModeEl.value : "distance";
    const popMode = doc.getElementById("pop-plot-mode");
    if (popMode && popMode.value !== mode) {
      popMode.value = mode;
    }
    if (popCanvas && popCanvas.parentElement) {
      const rect = popCanvas.parentElement.getBoundingClientRect();
      const ratio = popWin.devicePixelRatio || 1;
      if (rect.width > 0 && rect.height > 0) {
        if (popCanvas.width !== Math.round(rect.width * ratio) || popCanvas.height !== Math.round(rect.height * ratio)) {
          popCanvas.width = Math.round(rect.width * ratio);
          popCanvas.height = Math.round(rect.height * ratio);
        }
        const popCtx = popCanvas.getContext("2d");
        popCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
        drawSinglePlot(popCanvas, popCtx, mode, popReadout, paneId);
      }
    }
  } else if (baseType === "panel-3d") {
    const pop3d = doc.getElementById("pop-3d-canvas");
    if (pop3d && pop3d.parentElement && trial) {
      const rect = pop3d.parentElement.getBoundingClientRect();
      const ratio = popWin.devicePixelRatio || 1;
      if (rect.width > 0 && rect.height > 0) {
        if (pop3d.width !== Math.round(rect.width * ratio) || pop3d.height !== Math.round(rect.height * ratio)) {
          pop3d.width = Math.round(rect.width * ratio);
          pop3d.height = Math.round(rect.height * ratio);
        }
        const popCtx = pop3d.getContext("2d");
        popCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
        drawSceneToContext(popCtx, rect.width, rect.height);
      }
    }
  } else if (baseType === "panel-table") {
    const tbody = doc.getElementById("pop-marker-table-body");
    if (tbody && trial) {
      const pts = trial.xyz[frame] || [];
      const isLight = currentTheme === "light";
      const okColor = isLight ? "#0f766e" : "#59dec3";
      const errColor = isLight ? "#dc2626" : "#ef8686";
      if (tbody.children.length !== trial.labels.length) {
        tbody.innerHTML = "";
        for (let i = 0; i < trial.labels.length; i++) {
          const tr = doc.createElement("tr");
          const tdIdx = doc.createElement("td");
          tdIdx.textContent = String(i + 1);
          const tdName = doc.createElement("td");
          tdName.textContent = trial.labels[i];
          tr.append(tdIdx, tdName, doc.createElement("td"), doc.createElement("td"), doc.createElement("td"), doc.createElement("td"));
          const mIdx = i;
          tr.onclick = () => selectActiveMarker(mIdx);
          tbody.appendChild(tr);
        }
      }
      for (let i = 0; i < trial.labels.length; i++) {
        const row = tbody.children[i];
        if (!row) continue;
        const p = pts[i];
        const isOk = valid(p);
        row.classList.toggle("selected", i === activeMarkerIndex);
        row.cells[2].textContent = isOk ? "OK" : "Missing";
        row.cells[2].style.color = isOk ? okColor : errColor;
        row.cells[3].textContent = isOk ? p[0].toFixed(3) : "—";
        row.cells[4].textContent = isOk ? p[1].toFixed(3) : "—";
        row.cells[5].textContent = isOk ? p[2].toFixed(3) : "—";
      }
    }
  } else if (baseType === "panel-video") {
    const popVideo = doc.getElementById("pop-video");
    const mainVideo = $("ref-video");
    if (popVideo && mainVideo && mainVideo.src && trial && mainVideo.duration) {
      if (popVideo.src !== mainVideo.src) popVideo.src = mainVideo.src;
      const targetTime = Math.max(0, Math.min(mainVideo.duration, (frame + videoFrameOffset) / trial.rate_hz));
      // Seek tightly while paused; while playing only correct real drift (seeks stutter).
      const tolerance = playing ? 0.25 : 0.02;
      if (Math.abs(popVideo.currentTime - targetTime) > tolerance) popVideo.currentTime = targetTime;
      const speed = Number($("speed") ? $("speed").value : 1) || 1;
      if (Math.abs(popVideo.playbackRate - speed) > 1e-6) popVideo.playbackRate = speed;
      if (playing && popVideo.paused) popVideo.play().catch(() => {});
      else if (!playing && !popVideo.paused) popVideo.pause();
    }
  }
}

// Attach listener to all btn-float and btn-popout buttons
document.querySelectorAll(".btn-float").forEach(btn => {
  btn.onclick = e => {
    e.stopPropagation();
    const paneId = btn.dataset.pane;
    if (paneId) toggleFloatPane(paneId);
  };
});

document.querySelectorAll(".btn-popout").forEach(btn => {
  btn.onclick = e => {
    e.stopPropagation();
    const paneId = btn.dataset.pane;
    if (paneId) popoutPane(paneId);
  };
});

if ($("action-float-plot1")) $("action-float-plot1").onclick = () => toggleFloatPane("panel-plot1");
if ($("action-popout-plot1")) $("action-popout-plot1").onclick = () => popoutPane("panel-plot1");
if ($("action-float-plot2")) $("action-float-plot2").onclick = () => toggleFloatPane("panel-plot2");
if ($("action-popout-plot2")) $("action-popout-plot2").onclick = () => popoutPane("panel-plot2");
if ($("action-float-table")) $("action-float-table").onclick = () => toggleFloatPane("panel-table");
if ($("action-popout-table")) $("action-popout-table").onclick = () => popoutPane("panel-table");
if ($("action-float-video")) $("action-float-video").onclick = () => toggleFloatPane("panel-video");
if ($("action-popout-video")) $("action-popout-video").onclick = () => popoutPane("panel-video");
if ($("action-dock-all")) $("action-dock-all").onclick = dockAllPanes;
if ($("action-mosaic-2")) $("action-mosaic-2").onclick = () => tileMosaicViews(2);
if ($("action-mosaic-4")) $("action-mosaic-4").onclick = () => tileMosaicViews(4);

// Blender and BVH exports
function exportBlenderPythonScript() {
  if (!trial) {
    status("No trial loaded to export to Blender.", true);
    return;
  }
  status("Generating Blender Python script...");
  const trialName = $("title") ? $("title").textContent.replace(/[^a-zA-Z0-9_-]/g, "_") : "trial";
  
  const bones = skeletonPairs.map(p => [trial.labels[p[0]], trial.labels[p[1]]]);
  
  const cleanXyz = trial.xyz.map(framePts =>
    framePts.map(pt => valid(pt) ? [Number(pt[0].toFixed(5)), Number(pt[1].toFixed(5)), Number(pt[2].toFixed(5))] : null)
  );

  const fps = Math.round(trial.rate_hz) || 100;
  const scriptContent = `# OpenBiomech (mkvis3d) -> Blender Generator Script
import bpy
import mathutils

def build_openbiomech():
    scene = bpy.context.scene
    scene.render.fps = ${fps}
    scene.frame_start = 1
    scene.frame_end = ${trial.xyz.length}
    scene.unit_settings.system = 'METRIC'
    
    coll_name = "OpenBiomech_${trialName}"
    coll = bpy.data.collections.get(coll_name) or bpy.data.collections.new(coll_name)
    if coll_name not in scene.collection.children:
        scene.collection.children.link(coll)
        
    labels = ${JSON.stringify(trial.labels)}
    trajectory = ${JSON.stringify(cleanXyz)}
    
    marker_objs = {}
    for idx, lbl in enumerate(labels):
        obj = bpy.data.objects.get(f"OB_{lbl}") or bpy.data.objects.new(f"OB_{lbl}", None)
        obj.empty_display_type = 'SPHERE'
        obj.empty_display_size = 0.015
        if f"OB_{lbl}" not in coll.objects:
            coll.objects.link(obj)
        marker_objs[lbl] = obj
        marker_objs[f"p{idx+1}"] = obj

    for f_idx, pts in enumerate(trajectory):
        fr = f_idx + 1
        for m_idx, pt in enumerate(pts):
            if pt is not None:
                lbl = labels[m_idx]
                obj = marker_objs[lbl]
                obj.location = (pt[0], pt[1], pt[2])
                obj.keyframe_insert(data_path="location", frame=fr)

    bones_list = ${JSON.stringify(bones)}
    if bones_list:
        arm_data = bpy.data.armatures.new("Armature_${trialName}")
        arm_obj = bpy.data.objects.new("Armature_${trialName}", arm_data)
        coll.objects.link(arm_obj)
        bpy.context.view_layer.objects.active = arm_obj
        bpy.ops.object.mode_set(mode='EDIT')
        
        created = []
        for (ja, jb) in bones_list:
            if ja in marker_objs and jb in marker_objs:
                oa = marker_objs[ja]
                ob = marker_objs[jb]
                b = arm_data.edit_bones.new(f"Bone_{ja}_{jb}")
                b.head = oa.location
                b.tail = ob.location
                created.append((b.name, ja, jb))
                
        bpy.ops.object.mode_set(mode='POSE')
        for (bname, ja, jb) in created:
            pb = arm_obj.pose.bones.get(bname)
            if pb:
                c1 = pb.constraints.new(type='COPY_LOCATION')
                c1.target = marker_objs[ja]
                c2 = pb.constraints.new(type='STRETCH_TO')
                c2.target = marker_objs[jb]

    print("[OpenBiomech] Import complete! Press Space in Blender to play.")

if __name__ == "__main__":
    build_openbiomech()
`;
  download(scriptContent, `${trialName}_blender.py`, "text/x-python");
  status("Blender script (.py) exported successfully!");
}

function exportBVHMotionFile() {
  if (!trial) {
    status("No trial loaded to export to BVH.", true);
    return;
  }
  status("Generating BVH file...");
  const trialName = $("title") ? $("title").textContent.replace(/[^a-zA-Z0-9_-]/g, "_") : "trial";
  const rateHz = trial.rate_hz > 0 ? trial.rate_hz : 100;
  const frameTime = (1 / rateHz).toFixed(8);

  const lines = ["HIERARCHY"];
  for (const label of trial.labels) {
    lines.push(`ROOT ${label}`);
    lines.push("{");
    lines.push("\tOFFSET 0.000000 0.000000 0.000000");
    lines.push("\tCHANNELS 3 Xposition Yposition Zposition");
    lines.push("\tEnd Site");
    lines.push("\t{");
    lines.push("\t\tOFFSET 0.000000 0.000000 0.000000");
    lines.push("\t}");
    lines.push("}");
  }
  lines.push("MOTION");
  lines.push(`Frames: ${trial.xyz.length}`);
  lines.push(`Frame Time: ${frameTime}`);

  const lastValid = trial.labels.map(() => [0, 0, 0]);
  for (const framePts of trial.xyz) {
    const vals = [];
    for (let i = 0; i < framePts.length; i++) {
      const pt = framePts[i];
      if (valid(pt)) {
        lastValid[i] = pt;
      }
      const p = lastValid[i];
      vals.push(p[0].toFixed(6), p[1].toFixed(6), p[2].toFixed(6));
    }
    lines.push(vals.join(" "));
  }

  download(lines.join("\n") + "\n", `${trialName}.bvh`, "text/plain");
  status("BVH file (.bvh) exported successfully!");
}

if ($("action-export-blender")) $("action-export-blender").onclick = exportBlenderPythonScript;
if ($("action-export-bvh")) $("action-export-bvh").onclick = exportBVHMotionFile;

// Reference video sync & multi-camera system (Master-Clock Pattern)
function updateCameraSelectorUI() {
  const sel = $("video-camera-select");
  if (!sel) return;
  if (refVideosList.length > 1) {
    sel.hidden = false;
    sel.replaceChildren(...refVideosList.map((v, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `Cam ${idx + 1}: ${v.name}`;
      return opt;
    }));
    sel.value = String(activeVideoIndex >= 0 ? activeVideoIndex : 0);
  } else {
    sel.hidden = true;
  }
}

function addVideoSource(source) {
  const existingIdx = refVideosList.findIndex(v => v.name === source.name);
  if (existingIdx >= 0) {
    if (refVideosList[existingIdx].url && refVideosList[existingIdx].url.startsWith("blob:") && refVideosList[existingIdx].url !== source.url) {
      try { URL.revokeObjectURL(refVideosList[existingIdx].url); } catch (_) {}
    }
    refVideosList[existingIdx] = source;
    return existingIdx;
  }
  refVideosList.push(source);
  return refVideosList.length - 1;
}

function sessionAuthHeaders() {
  const headers = {};
  // Session token lives in location.hash (see `const token` at top), not boot.token.
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function ensureServerBrowserVideo(item) {
  if (!boot.server || !item || !item.name) return null;
  status(`Checking browser codec for "${item.name}"…`);
  const resp = await fetch(`/api/ensure_browser_video?name=${encodeURIComponent(item.name)}`, {
    headers: sessionAuthHeaders(),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `ensure_browser_video failed (${resp.status})`);
  }
  if (data.transcoded) {
    status(`Saved H.264 as "${data.name}" and loaded it for playback.`);
  }
  return data;
}

async function transcodeUploadedVideo(item) {
  if (!boot.server || !item || !item.file) return null;
  status(`Compressing "${item.name}" to H.264 (*_compress.mp4)…`);
  const url = `/api/transcode_upload?name=${encodeURIComponent(item.name)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      ...sessionAuthHeaders(),
      "Content-Type": item.file.type || "application/octet-stream",
    },
    body: item.file,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `transcode_upload failed (${resp.status})`);
  }
  return data;
}

async function pickAndEnsureVideo() {
  if (!boot.server) {
    if ($("video-file-input")) $("video-file-input").click();
    return;
  }
  if (!trial) {
    status("Load a trial before loading reference video.", true);
    return;
  }
  status("Choose a reference video (host file dialog)…");
  try {
    const resp = await fetch("/api/pick_and_ensure_video", {
      method: "POST",
      headers: sessionAuthHeaders(),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `pick_and_ensure_video failed (${resp.status})`);
    }
    const idx = addVideoSource({
      name: data.name,
      url: data.url,
      file: null,
      isServer: true,
      transcodedFrom: data.original_name || null,
      fps: data.fps,
      path: data.path,
    });
    updateCameraSelectorUI();
    if (data.transcoded) {
      status(`Compressed to "${data.name}" beside the original and loaded it.`);
    }
    await switchVideoCamera(idx, { skipEnsure: true, allowRecover: false });
  } catch (err) {
    status(`Could not load video: ${err.message || err}`, true);
  }
}

function applyPlayableVideoSource(item, data) {
  if (!data || !data.url) return;
  if (item.url && String(item.url).startsWith("blob:")) {
    try { URL.revokeObjectURL(item.url); } catch (_) {}
  }
  item.url = data.url;
  item.name = data.name || item.name;
  item.isServer = true;
  item.file = null;
  if (Number.isFinite(data.fps) && data.fps > 0) item.fps = data.fps;
  if (data.path) item.path = data.path;
  item.transcodedFrom = data.original_name || item.transcodedFrom || null;
}

async function switchVideoCamera(index, opts = {}) {
  if (index < 0 || index >= refVideosList.length) return;
  activeVideoIndex = index;
  const item = refVideosList[index];
  refVideoFile = item;

  const video = $("ref-video");
  if (!video) return;

  const wasPlaying = playing;
  const allowRecover = opts.allowRecover !== false;
  // A slower ensure for an earlier selection must not overwrite a newer one.
  const myToken = ++videoSwitchToken;

  if ($("video-mismatch-panel")) $("video-mismatch-panel").hidden = true;

  if (boot.server && item.isServer && !opts.skipEnsure) {
    try {
      const ensured = await ensureServerBrowserVideo(item);
      if (myToken !== videoSwitchToken) return;
      if (ensured) applyPlayableVideoSource(item, ensured);
    } catch (err) {
      if (myToken !== videoSwitchToken) return;
      status(
        `Could not prepare "${item.name}" for browser playback. ${err.message || err}`,
        true
      );
    }
  }
  if (myToken !== videoSwitchToken) return;
  const currentMocapTime = trial && trial.rate_hz ? frame / trial.rate_hz : 0;

  video.onerror = () => {
    if (allowRecover && boot.server && item.file) {
      status(`Browser rejected "${item.name}". Compressing to *_compress.mp4…`);
      transcodeUploadedVideo(item).then(data => {
        applyPlayableVideoSource(item, data);
        switchVideoCamera(index, { allowRecover: false, skipEnsure: true });
      }).catch(err => {
        status(`Could not compress "${item.name}": ${err.message || err}`, true);
      });
      return;
    }
    status(`Could not decode "${item.name}".`, true);
  };

  video.onloadedmetadata = () => {
    if (myToken !== videoSwitchToken) return;
    const targetTime = Math.max(0, Math.min(video.duration, currentMocapTime + (videoFrameOffset / (trial ? trial.rate_hz : 100))));
    video.currentTime = targetTime;
    const speed = Number($("speed") ? $("speed").value : 1) || 1;
    video.playbackRate = speed;

    const container = $("windows-container");
    if (!container || !container.classList.contains("layout-video")) setLayout("video");

    status(`Video loaded [${index + 1}/${refVideosList.length}]: ${item.name} (${video.duration.toFixed(2)}s, ${video.videoWidth}×${video.videoHeight}).`);
    checkVideoTrialMismatch(video);
    updateVideoReadout();

    if (wasPlaying) {
      video.play().catch(() => {});
    }
  };

  video.src = item.url;
  video.load();
  updateCameraSelectorUI();
  updateSuperUI();
  markVideoOverlayDirty();
}

async function loadVideoFiles(fileList) {
  if (!trial) {
    status("Load a trial before loading reference video.", true);
    return;
  }
  const files = Array.from(fileList || []).filter(f => {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    return ["mp4", "mov", "mkv", "avi", "webm", "m4v"].includes(ext);
  });
  if (!files.length) {
    status("No valid video files selected (.mp4, .mov, .mkv, .webm).", true);
    return;
  }

  // In GUI server mode: never play raw blobs — probe/compress on the host and
  // load the playable URL (writes *_compress.mp4 when needed).
  if (boot.server) {
    let firstIdx = -1;
    for (const f of files) {
      try {
        const data = await transcodeUploadedVideo({ name: f.name, file: f });
        const idx = addVideoSource({
          name: data.name,
          url: data.url,
          file: null,
          isServer: true,
          transcodedFrom: data.original_name || f.name,
          fps: data.fps,
          path: data.path,
        });
        if (firstIdx === -1) firstIdx = idx;
        if (data.transcoded) {
          status(`Saved "${data.name}" and loaded it for playback.`);
        }
      } catch (err) {
        status(`Could not prepare "${f.name}": ${err.message || err}`, true);
      }
    }
    updateCameraSelectorUI();
    if (firstIdx >= 0) await switchVideoCamera(firstIdx, { skipEnsure: true, allowRecover: false });
    return;
  }

  let firstIdx = -1;
  files.forEach(f => {
    const url = URL.createObjectURL(f);
    const idx = addVideoSource({ name: f.name, url, file: f, isServer: false });
    if (firstIdx === -1) firstIdx = idx;
  });

  updateCameraSelectorUI();
  if (firstIdx >= 0) switchVideoCamera(firstIdx);
}

function loadVideoFile(file) {
  loadVideoFiles([file]);
}

function setVideoOffset(offsetFrames) {
  videoFrameOffset = Math.round(offsetFrames);
  const valEl = $("video-offset-val");
  if (valEl) {
    valEl.textContent = `${videoFrameOffset > 0 ? "+" : ""}${videoFrameOffset} f`;
  }
  const video = $("ref-video");
  if (video && !playing && trial && video.duration) {
    const targetTime = Math.max(0, Math.min(video.duration, (frame + videoFrameOffset) / trial.rate_hz));
    video.currentTime = targetTime;
  }
  updateVideoReadout();
  saveSessionState();
}

function updateVideoReadout() {
  const info = $("video-frame-info");
  const badge = $("video-sync-badge");
  const video = $("ref-video");
  if (!trial) return;

  const vidSec = video && video.duration ? video.currentTime.toFixed(3) : (frame / trial.rate_hz).toFixed(3);
  if (info) {
    info.textContent = `${frame + 1} / ${trial.xyz.length} · ${vidSec}s`;
  }
  if (badge) {
    const isSynced = refVideoFile != null;
    badge.textContent = isSynced ? (playing ? "Live Sync" : "Synced") : "No Video";
    badge.style.background = isSynced ? "rgba(34,197,94,0.15)" : "rgba(148,163,184,0.15)";
    badge.style.color = isSynced ? "#22c55e" : "#94a3b8";
  }
}

async function checkCompanionVideos() {
  if (!boot.server) return;
  try {
    const resp = await fetch("/api/companion_videos", { headers: sessionAuthHeaders() });
    if (!resp.ok) return;
    const data = await resp.json();
    if (data && Array.isArray(data.videos) && data.videos.length > 0) {
      let addedAny = false;
      data.videos.forEach(v => {
        const url = `/api/video?name=${encodeURIComponent(v.name)}`;
        addVideoSource({ name: v.name, url, file: null, isServer: true, path: v.path || null });
        addedAny = true;
      });
      if (addedAny) {
        updateCameraSelectorUI();
        if (activeVideoIndex < 0 && refVideosList.length > 0) {
          switchVideoCamera(0);
        }
      }
    }
  } catch (e) {
    console.warn("Could not check companion videos:", e);
  }
}

if ($("action-load-video")) $("action-load-video").onclick = () => pickAndEnsureVideo();
if ($("video-file-input")) {
  $("video-file-input").onchange = e => {
    if (e.target.files && e.target.files.length) loadVideoFiles(e.target.files);
    e.target.value = "";
  };
}
if ($("btn-add-video")) {
  $("btn-add-video").onclick = () => pickAndEnsureVideo();
}
if ($("video-camera-select")) {
  $("video-camera-select").onchange = e => {
    switchVideoCamera(Number(e.target.value));
  };
}
if ($("btn-offset-dec")) $("btn-offset-dec").onclick = () => setVideoOffset(videoFrameOffset - 1);
if ($("btn-offset-inc")) $("btn-offset-inc").onclick = () => setVideoOffset(videoFrameOffset + 1);
if ($("btn-offset-reset")) $("btn-offset-reset").onclick = () => setVideoOffset(0);

if ($("ref-video")) {
  $("ref-video").onclick = () => {
    $("play").click();
    const overlay = $("video-overlay-play");
    if (overlay) {
      overlay.textContent = playing ? "▶" : "⏸";
      overlay.style.opacity = "1";
      setTimeout(() => { overlay.style.opacity = "0"; }, 300);
    }
  };
}

if ($("btn-close-video")) {
  $("btn-close-video").onclick = () => {
    const video = $("ref-video");
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    refVideosList.forEach(item => {
      if (item.url && item.url.startsWith("blob:")) {
        try { URL.revokeObjectURL(item.url); } catch (_) {}
      }
    });
    setVideoSuperEnabled(false);
    videoSuper = defaultVideoSuper();
    dltProj = null;
    updateDltBar();
    refVideosList = [];
    activeVideoIndex = -1;
    refVideoFile = null;
    refVideoInfo = null;
    updateCameraSelectorUI();
    updateVideoReadout();
    if ($("video-mismatch-panel")) $("video-mismatch-panel").hidden = true;
    const container = $("windows-container");
    if (container && container.classList.contains("layout-video")) setLayout("default");
    else if ($("panel-video")) $("panel-video").hidden = true;
    resize();
  };
}

// Compares the video's expected frame count (duration * trial rate) against the
// loaded trial, and shows/hides the mismatch warning panel with concrete numbers.
function checkVideoTrialMismatch(video, estimatedFps = null) {
  if (!trial) return;
  const expectedFrames = Math.round(video.duration * trial.rate_hz);
  const frameDiff = Math.abs(expectedFrames - trial.xyz.length);
  const frameTolerance = Math.max(2, Math.round(trial.xyz.length * 0.03));
  refVideoInfo = { estimatedFps: estimatedFps || trial.rate_hz, durationSec: video.duration, expectedFrames };

  const panel = $("video-mismatch-panel");
  if (!panel) return;
  if (frameDiff <= frameTolerance) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  $("video-mismatch-text").textContent =
    `Video: ${video.duration.toFixed(2)}s · ${expectedFrames} frames expected at ${trial.rate_hz.toFixed(2)} Hz. ` +
    `Trial: ${trial.rate_hz.toFixed(2)} fps · ${trial.xyz.length} frames (diff: ${frameDiff} frames).`;
}

// Builds a standalone marker-trial payload from the current trial with new xyz/rate_hz,
// and exports it as CSV (always, no server needed) plus C3D (when the local GUI server is running).
async function exportVideoSyncTrial(newTrial, description) {
  const header = ["frame", "time_s"];
  newTrial.labels.forEach(lbl => header.push(`${lbl}_x`, `${lbl}_y`, `${lbl}_z`));
  const rows = [header.join(",")];
  newTrial.xyz.forEach((framePts, f) => {
    const row = [f, (f / newTrial.rate_hz).toFixed(5)];
    framePts.forEach(pt => {
      if (valid(pt)) row.push(pt[0], pt[1], pt[2]);
      else row.push("", "", "");
    });
    rows.push(row.join(","));
  });
  download(rows.join("\n") + "\n", `${newTrial.name}.csv`, "text/csv");
  status(`CSV exported (${description}): ${newTrial.name}.csv`);

  if (!boot.server) return;
  try {
    const response = await fetch("/api/export/c3d", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(newTrial),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || "Failed to export C3D.");
    }
    downloadBlob(await response.blob(), `${newTrial.name}.c3d`);
    status(`C3D also exported (${description}): ${newTrial.name}.c3d`);
  } catch (error) {
    status(`CSV exported, but C3D failed: ${error.message}`, true);
  }
}

function trimTrialToVideoDuration() {
  if (!trial || !refVideoInfo) return;
  const endFrame = Math.max(1, Math.min(trial.xyz.length, refVideoInfo.expectedFrames));
  const newTrial = {
    name: `${(trial.name || "trial").replace(/\.[^.]+$/, "")}_trim_video`,
    rate_hz: trial.rate_hz,
    labels: trial.labels.slice(),
    xyz: trial.xyz.slice(0, endFrame),
  };
  exportVideoSyncTrial(newTrial, `trimmed to ${endFrame} frames (${refVideoInfo.durationSec.toFixed(2)}s of video)`);
}

function interpolateTrialToVideoFps() {
  if (!trial || !refVideoInfo || !refVideoInfo.estimatedFps) {
    status("Video FPS could not be estimated; cannot resample.", true);
    return;
  }
  const targetFps = refVideoInfo.estimatedFps;
  const targetFrameCount = Math.max(2, Math.round(refVideoInfo.durationSec * targetFps));
  const srcLen = trial.xyz.length;
  const nMarkers = trial.labels.length;
  const newXyz = new Array(targetFrameCount);
  for (let f = 0; f < targetFrameCount; f++) {
    const srcPos = Math.max(0, Math.min(srcLen - 1, (f / targetFps) * trial.rate_hz));
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(srcLen - 1, i0 + 1);
    const frac = srcPos - i0;
    const framePts = new Array(nMarkers);
    for (let m = 0; m < nMarkers; m++) {
      const p0 = trial.xyz[i0][m], p1 = trial.xyz[i1][m];
      if (valid(p0) && valid(p1)) {
        framePts[m] = [0, 1, 2].map(j => p0[j] + (p1[j] - p0[j]) * frac);
      } else if (valid(p0)) {
        framePts[m] = p0.slice();
      } else if (valid(p1)) {
        framePts[m] = p1.slice();
      } else {
        framePts[m] = [null, null, null];
      }
    }
    newXyz[f] = framePts;
  }
  const newTrial = {
    name: `${(trial.name || "trial").replace(/\.[^.]+$/, "")}_resampled_video`,
    rate_hz: targetFps,
    labels: trial.labels.slice(),
    xyz: newXyz,
  };
  exportVideoSyncTrial(newTrial, `resampled from ${trial.rate_hz.toFixed(2)} to ${targetFps.toFixed(2)} fps`);
}

if ($("btn-video-trim")) $("btn-video-trim").onclick = trimTrialToVideoDuration;
if ($("btn-video-interp")) $("btn-video-interp").onclick = interpolateTrialToVideoFps;

// Synchronizes the reference video element with the mocap playback.
// When PLAYING, the video element is the master clock and tick() advances the mocap frames;
// this function only ensures playbackRate is aligned.
// When PAUSED / SCRUBBING / STEPPING, this seeks the video to the exact frame.
function syncRefVideo() {
  const video = $("ref-video");
  if (!video || !refVideoFile || !trial || !video.duration) {
    updateVideoReadout();
    return;
  }
  const speed = Number($("speed") ? $("speed").value : 1) || 1;
  if (Math.abs(video.playbackRate - speed) > 1e-6) {
    video.playbackRate = speed;
  }

  if (playing) {
    // Never restart an ended video from 0 while mocap keeps playing.
    const videoTime = (frame + videoFrameOffset) / trial.rate_hz;
    if (video.paused && !video.ended && videoTime < video.duration) {
      video.play().catch(() => {});
    }
  } else {
    if (!video.paused) {
      video.pause();
    }
    const rawTime = Math.max(0, Math.min(video.duration, (frame + videoFrameOffset) / trial.rate_hz));
    // With a known frame rate, park on the middle of the video frame: a time on
    // a frame boundary is shown as either neighbour depending on the browser.
    const fpsA = refVideoFile && (refVideoFile.fps > 0 ? refVideoFile.fps : refVideoFile.estFps);
    const targetTime = fpsA > 0
      ? Math.min(Math.max(0, video.duration - 1e-3), (Math.floor(rawTime * fpsA + 1e-3) + 0.5) / fpsA)
      : rawTime;
    const tolerance = fpsA > 0 ? 0.25 / fpsA : 0.015;
    if (Math.abs(video.currentTime - targetTime) > tolerance) {
      video.currentTime = targetTime;
    }
  }
  syncVideoB();
  if (dltProj) markVideoOverlayDirty();
  updateVideoReadout();
}

// ---------------------------------------------------------------------------
// Video superposition (A + B) and DLT3D projection onto video A
//
// Video A is #ref-video (the master clock that drives mocap playback). Video B
// is #ref-video-b; it may be the same file as A. Both are composited on
// #video-overlay-canvas in A's pixel space, so the live view, the PNG snapshot
// and the server MP4 export (openbiomech/video_superpose.py) share one model:
//   matrix  M = superMatrix(state) maps B pixels -> A pixels (canvas order
//           [a, b, c, d, e, f]); a similarity: scale, rotation, mirror, shift.
//   time    B time = A time + bOffsetFrames / fps(B).
//   blend   normal | difference | screen (canvas globalCompositeOperation,
//           weighted by opacity) | wipe (A left of the line, B over A right).
// ---------------------------------------------------------------------------

const SUPER_COMPOSITE = { normal: "source-over", difference: "difference", screen: "screen", wipe: "source-over" };

function defaultVideoSuper() {
  return {
    enabled: false, bIndex: -1, opacity: 0.5, blend: "normal", wipe: 0.5,
    bOffsetFrames: 0, scale: 1, rotDeg: 0, tx: 0, ty: 0, flip: false, showB: true,
  };
}

function superFitScale(aW, aH, bW, bH) {
  return Math.min(aW / bW, aH / bH);
}

/** B pixel -> A pixel affine for a superposition state (B starts contain-fitted, centred). */
function superMatrix(st, aW, aH, bW, bH) {
  const k = superFitScale(aW, aH, bW, bH);
  const th = (st.rotDeg || 0) * Math.PI / 180;
  const s = (st.scale || 1) * k;
  const sx = st.flip ? -s : s;
  const cos = Math.cos(th), sin = Math.sin(th);
  const a = cos * sx, b = sin * sx, c = -sin * s, d = cos * s;
  const cx = aW / 2 + (st.tx || 0), cy = aH / 2 + (st.ty || 0);
  return [a, b, c, d, cx - (a * bW / 2 + c * bH / 2), cy - (b * bW / 2 + d * bH / 2)];
}

/** Inverse of superMatrix for a similarity with known mirror flag. */
function superStateFromMatrix(m, flip, aW, aH, bW, bH) {
  const [a, b, c, d, e, f] = m;
  const rho = Math.hypot(c, d);
  const th = Math.atan2(-c, d);
  const mx = a * bW / 2 + c * bH / 2 + e;
  const my = b * bW / 2 + d * bH / 2 + f;
  return { scale: rho / superFitScale(aW, aH, bW, bH), rotDeg: th * 180 / Math.PI, tx: mx - aW / 2, ty: my - aH / 2, flip: !!flip };
}

function affineApply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** m1 after m2 (apply m2 first). */
function affineMul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function affineInvert(m) {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

/** Similarity (optionally mirrored) taking B points p1, p2 onto A points q1, q2. */
function similarityFromPairs(p1, p2, q1, q2, flip) {
  const fx = flip ? -1 : 1;
  const ux = fx * (p2[0] - p1[0]), uy = p2[1] - p1[1];
  const vx = q2[0] - q1[0], vy = q2[1] - q1[1];
  const nu = Math.hypot(ux, uy), nv = Math.hypot(vx, vy);
  if (nu < 1e-9 || nv < 1e-9) return null;
  const rho = nv / nu;
  const th = Math.atan2(vy, vx) - Math.atan2(uy, ux);
  const cos = Math.cos(th), sin = Math.sin(th);
  const a = cos * rho * fx, b = sin * rho * fx, c = -sin * rho, d = cos * rho;
  return [a, b, c, d, q1[0] - (a * p1[0] + c * p1[1]), q1[1] - (b * p1[0] + d * p1[1])];
}

/** Frame rate of a reference video item: server ffprobe, else estimated, else 30. */
function videoItemFps(item) {
  if (item && Number.isFinite(item.fps) && item.fps > 0) return item.fps;
  if (item && Number.isFinite(item.estFps) && item.estFps > 0) return item.estFps;
  return 30;
}

/** Estimate fps from presented frames (requestVideoFrameCallback; absent -> no-op). */
function startFpsEstimate(videoEl, item) {
  if (!videoEl || !item || (Number.isFinite(item.fps) && item.fps > 0) || item.estFps) return;
  if (typeof videoEl.requestVideoFrameCallback !== "function") return;
  const times = [];
  const onFrame = (_now, meta) => {
    if (videoEl.src !== item.url && !String(videoEl.src).endsWith(item.url)) return;
    times.push(meta.mediaTime);
    if (times.length < 16) {
      videoEl.requestVideoFrameCallback(onFrame);
      return;
    }
    const deltas = [];
    for (let i = 1; i < times.length; i++) {
      const dt = times[i] - times[i - 1];
      if (dt > 1e-4 && dt < 0.5) deltas.push(dt);
    }
    if (deltas.length >= 5) {
      deltas.sort((x, y) => x - y);
      item.estFps = 1 / deltas[Math.floor(deltas.length / 2)];
    }
  };
  videoEl.requestVideoFrameCallback(onFrame);
}

function superBItem() {
  return videoSuper.bIndex >= 0 ? refVideosList[videoSuper.bIndex] || null : null;
}

function superActive() {
  const A = $("ref-video");
  return !!(videoSuper.enabled && A && A.videoWidth && refVideoFile);
}

function dltActive() {
  const A = $("ref-video");
  return !!(dltProj && A && A.videoWidth && refVideoFile);
}

function overlayActive() {
  return superActive() || dltActive() || superMode !== null;
}

function markVideoOverlayDirty() {
  videoOverlayDirty = true;
}

/** Keep redrawing for a short while: after a seek, Firefox can hand drawImage
 * the previous frame until the new one is presented. */
function heatVideoOverlay(ms = 250) {
  videoOverlayDirty = true;
  videoOverlayHotUntil = Math.max(videoOverlayHotUntil, performance.now() + ms);
}

/** Redraw whenever a new video frame is presented (requestVideoFrameCallback). */
function watchPresentedFrames(el) {
  if (!el || typeof el.requestVideoFrameCallback !== "function") return;
  const onFrame = () => {
    markVideoOverlayDirty();
    el.requestVideoFrameCallback(onFrame);
  };
  el.requestVideoFrameCallback(onFrame);
}

/** Device-pixel view transform of A's contain-fitted rect inside the overlay canvas. */
function overlayView(canvasEl, aW, aH) {
  const cw = canvasEl.width, ch = canvasEl.height;
  const ds = Math.min(cw / aW, ch / aH);
  return [ds, 0, 0, ds, (cw - aW * ds) / 2, (ch - aH * ds) / 2];
}

function resizeOverlayCanvas(canvasEl) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvasEl.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvasEl.clientHeight * dpr));
  if (canvasEl.width !== w || canvasEl.height !== h) {
    canvasEl.width = w;
    canvasEl.height = h;
  }
}

/** Draw A, then B with the superposition transform/blend, into ctx2 under `view`. */
function drawSuperComposite(ctx2, view, A, B, st, opts = {}) {
  const aW = A.videoWidth, aH = A.videoHeight;
  ctx2.save();
  ctx2.setTransform(...view);
  if (opts.hideA) {
    ctx2.fillStyle = "#000";
    ctx2.fillRect(0, 0, aW, aH);
  } else {
    ctx2.drawImage(A, 0, 0, aW, aH);
  }
  const showB = opts.forceB || (st.showB && !opts.hideB);
  if (B && showB && B.readyState >= 2 && B.videoWidth) {
    const bW = B.videoWidth, bH = B.videoHeight;
    const M = superMatrix(st, aW, aH, bW, bH);
    const blend = opts.forceB ? "normal" : st.blend;
    ctx2.beginPath();
    if (blend === "wipe") ctx2.rect(st.wipe * aW, 0, aW - st.wipe * aW, aH);
    else ctx2.rect(0, 0, aW, aH);
    ctx2.clip();
    ctx2.globalAlpha = opts.forceB ? 1 : Math.max(0, Math.min(1, st.opacity));
    ctx2.globalCompositeOperation = SUPER_COMPOSITE[blend] || "source-over";
    ctx2.setTransform(...affineMul(view, M));
    ctx2.drawImage(B, 0, 0, bW, bH);
  }
  ctx2.restore();
  if (st.blend === "wipe" && !opts.forceB && !opts.hideB) {
    ctx2.save();
    ctx2.setTransform(...view);
    ctx2.strokeStyle = "rgba(255,255,255,0.85)";
    ctx2.lineWidth = 2 / view[0];
    ctx2.beginPath();
    ctx2.moveTo(st.wipe * aW, 0);
    ctx2.lineTo(st.wipe * aW, aH);
    ctx2.stroke();
    ctx2.restore();
  }
}

// --- DLT3D ------------------------------------------------------------------

/** Parse a vailá .dlt3d/.dlt2d (header frame,dlt_param_1..N) or bare parameter list. */
function parseDltText(text) {
  const rows = [];
  let headerFrame = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const cells = line.split(/[,;\t ]+/).filter(Boolean);
    const nums = cells.map(Number);
    if (nums.some(v => !Number.isFinite(v))) {
      headerFrame = cells[0].toLowerCase() === "frame";
      continue;
    }
    rows.push(nums);
  }
  if (!rows.length) throw new Error("no DLT parameters found");
  let table = rows;
  if (rows.every(r => r.length === 1)) table = [rows.map(r => r[0])];
  const width = table[0].length;
  if (table.some(r => r.length !== width)) throw new Error("DLT rows have different lengths");
  const hasFrame = headerFrame || width === 12 || width === 9;
  const frames = table.map(r => (hasFrame ? Math.round(r[0]) : 0));
  const params = table.map(r => (hasFrame ? r.slice(1) : r.slice()));
  const n = params[0].length;
  if (n !== 11 && n !== 8) throw new Error(`expected 11 (DLT3D) or 8 (DLT2D) parameters, got ${n}`);
  return { frames, params, kind: n === 11 ? 3 : 2 };
}

/** u, v pixels of world point (X, Y, Z) for 11 DLT3D parameters; null if undefined. */
function dlt3dProjectPoint(L, X, Y, Z) {
  const w = L[8] * X + L[9] * Y + L[10] * Z + 1;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null;
  return [(L[0] * X + L[1] * Y + L[2] * Z + L[3]) / w, (L[4] * X + L[5] * Y + L[6] * Z + L[7]) / w];
}

/** u, v pixels of floor point (X, Y, 0) for 8 DLT2D parameters. */
function dlt2dProjectPoint(L, X, Y) {
  const w = L[6] * X + L[7] * Y + 1;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null;
  return [(L[0] * X + L[1] * Y + L[2]) / w, (L[3] * X + L[4] * Y + L[5]) / w];
}

/** Parameter row for a video frame: last row whose frame <= videoFrame (static camera: row 0). */
function dltParamsForFrame(proj, videoFrame) {
  let best = 0;
  for (let i = 0; i < proj.frames.length; i++) {
    if (proj.frames[i] <= videoFrame) best = i;
    else break;
  }
  return proj.params[best];
}

/** Project the trial's file-frame coordinates (before LCS/filter) of mocap frame f to A pixels. */
function dltProjectFrame(proj, f, videoFrame) {
  const source = rawLoadedXYZ || (trial && trial.xyz);
  if (!source || !source[f]) return [];
  const L = dltParamsForFrame(proj, videoFrame);
  const k = Number(proj.units) || 1;
  return source[f].map(p => {
    if (!p || !valid(p)) return null;
    return proj.kind === 3
      ? dlt3dProjectPoint(L, p[0] * k, p[1] * k, p[2] * k)
      : dlt2dProjectPoint(L, p[0] * k, p[1] * k);
  });
}

function drawDltProjection(ctx2, view, A, opts = {}) {
  if (!dltProj || !trial) return;
  const fpsA = videoItemFps(refVideoFile);
  const videoFrame = Math.max(0, Math.floor(A.currentTime * fpsA + 1e-3));
  const uv = dltProjectFrame(dltProj, frame, videoFrame);
  const sc = view[0];
  const toCanvas = p => [p[0] * sc + view[4], p[1] * sc + view[5]];
  const aW = A.videoWidth, aH = A.videoHeight;
  let inside = 0, total = 0;
  ctx2.save();
  ctx2.setTransform(1, 0, 0, 1, 0, 0);
  // Marker size in output pixels: device pixels live, ~1080p-relative in a snapshot.
  const dpr = opts.pixelScale || Math.max(1, window.devicePixelRatio || 1);
  if (dltProj.showBones && skeletonPairs.length) {
    ctx2.lineWidth = 2 * dpr;
    for (const pair of skeletonPairs) {
      const p = uv[pair[0]], q = uv[pair[1]];
      if (!p || !q) continue;
      const a = toCanvas(p), b = toCanvas(q);
      ctx2.strokeStyle = skeletonColor === "auto" ? (pair[3] || getBoneColor(pair[0], pair[1])) : skeletonColor;
      ctx2.beginPath();
      ctx2.moveTo(a[0], a[1]);
      ctx2.lineTo(b[0], b[1]);
      ctx2.stroke();
    }
  }
  for (let i = 0; i < uv.length; i++) {
    const p = uv[i];
    if (!p) continue;
    total++;
    if (p[0] >= 0 && p[0] <= aW && p[1] >= 0 && p[1] <= aH) inside++;
    if (!dltProj.showMarkers && !dltProj.showLabels) continue;
    const c = toCanvas(p);
    if (dltProj.showMarkers) {
      ctx2.fillStyle = i === activeMarkerIndex ? "#facc15" : "#22d3ee";
      ctx2.strokeStyle = "rgba(0,0,0,0.8)";
      ctx2.lineWidth = 1 * dpr;
      ctx2.beginPath();
      ctx2.arc(c[0], c[1], 3.5 * dpr, 0, Math.PI * 2);
      ctx2.fill();
      ctx2.stroke();
    }
    if (dltProj.showLabels && trial.labels && trial.labels[i]) {
      ctx2.fillStyle = "#fff";
      ctx2.font = `${11 * dpr}px sans-serif`;
      ctx2.fillText(String(trial.labels[i]), c[0] + 5 * dpr, c[1] - 5 * dpr);
    }
  }
  ctx2.restore();
  dltProj.lastInside = inside;
  dltProj.lastTotal = total;
}

function updateDltBar() {
  const bar = $("video-dlt-bar");
  if (bar) bar.hidden = !dltProj;
  if ($("btn-video-dlt")) $("btn-video-dlt").classList.toggle("active", !!dltProj);
  if (!dltProj) return;
  if ($("dlt-name")) $("dlt-name").textContent = `${dltProj.name}${dltProj.kind === 2 ? " (DLT2D: floor Z=0)" : ""}`;
  if ($("dlt-show-markers")) $("dlt-show-markers").checked = dltProj.showMarkers;
  if ($("dlt-show-bones")) $("dlt-show-bones").checked = dltProj.showBones;
  if ($("dlt-show-labels")) $("dlt-show-labels").checked = dltProj.showLabels;
  if ($("dlt-units")) $("dlt-units").value = String(dltProj.units);
}

function setDltProjection(name, parsed, opts = {}) {
  dltProj = {
    name, frames: parsed.frames, params: parsed.params, kind: parsed.kind,
    units: Number(opts.units) || 1,
    showMarkers: opts.showMarkers !== false,
    showBones: opts.showBones !== false,
    showLabels: !!opts.showLabels,
    lastInside: 0, lastTotal: 0,
  };
  updateDltBar();
  showVideoOverlayCanvas();
  markVideoOverlayDirty();
  saveSessionState();
}

async function loadDltFile(file) {
  try {
    const parsed = parseDltText(await file.text());
    setDltProjection(file.name, parsed);
    if (parsed.kind === 2) {
      status(`${file.name}: DLT2D maps only the floor plane (Z = 0); markers are drawn at their floor footprint. Use a .dlt3d for 3D projection.`);
    } else {
      status(`DLT3D ${file.name} loaded (${parsed.params.length} row${parsed.params.length > 1 ? "s" : ""}): markers projected onto video A.`);
    }
  } catch (err) {
    status(`Could not read DLT file "${file.name}": ${err.message || err}`, true);
  }
}

// --- Overlay rendering --------------------------------------------------------

function showVideoOverlayCanvas() {
  const cv = $("video-overlay-canvas");
  if (cv) cv.hidden = !overlayActive();
}

function renderVideoOverlay() {
  const cv = $("video-overlay-canvas");
  const A = $("ref-video");
  if (!cv || !A) return;
  const active = overlayActive();
  cv.hidden = !active;
  videoOverlayDirty = false;
  if (!active || !A.videoWidth) return;
  resizeOverlayCanvas(cv);
  const ctx2 = cv.getContext("2d");
  ctx2.setTransform(1, 0, 0, 1, 0, 0);
  ctx2.clearRect(0, 0, cv.width, cv.height);
  const view = overlayView(cv, A.videoWidth, A.videoHeight);
  const B = $("ref-video-b");
  const aligning = superMode && superMode.kind === "align";
  if (superActive() || aligning) {
    ctx2.fillStyle = "#000";
    ctx2.fillRect(0, 0, cv.width, cv.height);
    drawSuperComposite(ctx2, view, A, B, videoSuper, {
      hideB: aligning && superMode.stage < 2,
      hideA: aligning && superMode.stage >= 2,
      forceB: aligning && superMode.stage >= 2,
    });
  }
  if (dltActive() && !aligning) drawDltProjection(ctx2, view, A);
  if (aligning) drawAlignPicks(ctx2, view, A, B);
  if (dltProj && $("dlt-status")) {
    $("dlt-status").textContent = dltProj.lastTotal ? `${dltProj.lastInside}/${dltProj.lastTotal} in frame` : "";
  }
}

function drawAlignPicks(ctx2, view, A, B) {
  const picks = superMode.stage < 2 ? superMode.a : superMode.b;
  let m = view;
  if (superMode.stage >= 2 && B && B.videoWidth) {
    m = affineMul(view, superMatrix(videoSuper, A.videoWidth, A.videoHeight, B.videoWidth, B.videoHeight));
  }
  ctx2.save();
  ctx2.setTransform(1, 0, 0, 1, 0, 0);
  const r = 7 * (window.devicePixelRatio || 1);
  picks.forEach((p, i) => {
    const c = affineApply(m, p[0], p[1]);
    ctx2.strokeStyle = i === 0 ? "#f97316" : "#22d3ee";
    ctx2.lineWidth = 2;
    ctx2.beginPath();
    ctx2.arc(c[0], c[1], r, 0, Math.PI * 2);
    ctx2.moveTo(c[0] - r * 1.6, c[1]);
    ctx2.lineTo(c[0] + r * 1.6, c[1]);
    ctx2.moveTo(c[0], c[1] - r * 1.6);
    ctx2.lineTo(c[0], c[1] + r * 1.6);
    ctx2.stroke();
  });
  ctx2.restore();
}

// --- B synchronisation ------------------------------------------------------

/** Keep B on A's clock (+ B offset). Paused: seek to B's mid-frame; playing: rate-nudge, hard-seek past 2 frames. */
function syncVideoB() {
  if (!videoSuper.enabled) return;
  const A = $("ref-video"), B = $("ref-video-b");
  const item = superBItem();
  if (!A || !B || !item || !B.duration || !A.duration) return;
  const fpsB = videoItemFps(item);
  const raw = A.currentTime + videoSuper.bOffsetFrames / fpsB;
  const outside = raw < 0 || raw >= B.duration;
  const target = Math.max(0, Math.min(B.duration - 0.5 / fpsB, raw));
  const aPlaying = !A.paused && !A.ended;
  if (aPlaying && !outside) {
    const err = B.currentTime - target;
    if (B.paused) {
      B.currentTime = target;
      B.playbackRate = A.playbackRate;
      B.play().catch(() => {});
    } else if (Math.abs(err) > 2 / fpsB) {
      B.currentTime = target;
    } else {
      const nudge = Math.max(-0.1, Math.min(0.1, err * 2));
      B.playbackRate = Math.max(0.0625, A.playbackRate * (1 - nudge));
    }
    return;
  }
  if (!B.paused) B.pause();
  if (Math.abs(B.playbackRate - A.playbackRate) > 1e-6) B.playbackRate = A.playbackRate;
  const mid = (Math.floor(target * fpsB + 1e-3) + 0.5) / fpsB;
  const goal = Math.min(B.duration, mid);
  if (Math.abs(B.currentTime - goal) > 0.25 / fpsB && !B.seeking) {
    B.currentTime = goal;
  }
}

async function setSuperB(index) {
  if (index < 0 || index >= refVideosList.length) return;
  videoSuper.bIndex = index;
  const item = refVideosList[index];
  const myToken = ++superBToken;
  if (boot.server && item.isServer && !(item.fps > 0)) {
    try {
      const ensured = await ensureServerBrowserVideo(item);
      if (myToken !== superBToken) return;
      if (ensured) applyPlayableVideoSource(item, ensured);
    } catch (err) {
      status(`Could not prepare "${item.name}" as video B: ${err.message || err}`, true);
    }
  }
  if (myToken !== superBToken) return;
  const B = $("ref-video-b");
  if (!B) return;
  B.hidden = false;
  if (!String(B.src).endsWith(item.url)) {
    B.src = item.url;
    B.load();
  } else {
    applyPendingSuperMatrix();
    syncVideoB();
  }
  updateSuperUI();
  markVideoOverlayDirty();
}

function setVideoSuperEnabled(on) {
  const A = $("ref-video"), B = $("ref-video-b");
  if (on && (!refVideoFile || !A || !A.videoWidth)) {
    status("Load a reference video (A) before turning on superposition.", true);
    return;
  }
  videoSuper.enabled = !!on;
  if (on) {
    let idx = videoSuper.bIndex;
    if (idx < 0 || idx >= refVideosList.length) {
      // Default B: another camera when there is one, else the same video twice.
      idx = refVideosList.findIndex((_, i) => i !== activeVideoIndex);
      if (idx < 0) idx = activeVideoIndex;
    }
    setSuperB(idx);
    status("Superposition on: B is drawn over A. Use B sync to align events, ✥ Move or ⌖ 2-pt to align the images.");
  } else {
    cancelSuperMode();
    if (B) {
      B.pause();
      B.removeAttribute("src");
      B.load();
      B.hidden = true;
    }
  }
  updateSuperUI();
  showVideoOverlayCanvas();
  markVideoOverlayDirty();
  saveSessionState();
}

function updateSuperUI() {
  if ($("btn-video-super")) $("btn-video-super").classList.toggle("active", videoSuper.enabled);
  const bar = $("video-super-bar");
  if (bar) bar.hidden = !videoSuper.enabled;
  const sel = $("super-b-select");
  if (sel) {
    sel.replaceChildren(...refVideosList.map((v, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${idx === activeVideoIndex ? "A = " : ""}${v.name}`;
      return opt;
    }));
    if (videoSuper.bIndex >= 0) sel.value = String(videoSuper.bIndex);
  }
  const pct = Math.round(videoSuper.opacity * 100);
  if ($("super-opacity")) $("super-opacity").value = String(pct);
  if ($("super-opacity-val")) $("super-opacity-val").textContent = `${pct}%`;
  if ($("super-blend")) $("super-blend").value = videoSuper.blend;
  if ($("super-wipe")) {
    $("super-wipe").hidden = videoSuper.blend !== "wipe";
    $("super-wipe").value = String(Math.round(videoSuper.wipe * 100));
  }
  const off = videoSuper.bOffsetFrames;
  if ($("super-offset-val")) $("super-offset-val").textContent = `${off > 0 ? "+" : ""}${off} f`;
  if ($("super-show-b")) $("super-show-b").classList.toggle("active", videoSuper.showB);
  if ($("super-flip")) $("super-flip").classList.toggle("active", videoSuper.flip);
  if ($("super-adjust")) $("super-adjust").classList.toggle("active", superMode && superMode.kind === "adjust");
  if ($("super-align")) $("super-align").classList.toggle("active", superMode && superMode.kind === "align");
  if ($("super-export")) $("super-export").disabled = !boot.server;
}

function setSuperOffset(frames) {
  videoSuper.bOffsetFrames = Math.round(frames);
  updateSuperUI();
  syncVideoB();
  markVideoOverlayDirty();
  saveSessionState();
}

function superDims() {
  const A = $("ref-video"), B = $("ref-video-b");
  if (!A || !B || !A.videoWidth || !B.videoWidth) return null;
  return [A.videoWidth, A.videoHeight, B.videoWidth, B.videoHeight];
}

function applySuperMatrix(m) {
  const dims = superDims();
  if (!dims || !m) return;
  Object.assign(videoSuper, superStateFromMatrix(m, videoSuper.flip, ...dims));
  markVideoOverlayDirty();
}

// --- Move / 2-point align interaction -----------------------------------------

function setSuperHint(text) {
  const hint = $("video-super-hint");
  if (!hint) return;
  hint.hidden = !text;
  hint.textContent = text || "";
}

function setSuperMode(mode) {
  superMode = mode;
  const cv = $("video-overlay-canvas");
  if (cv) {
    cv.style.pointerEvents = mode ? "auto" : "none";
    cv.style.cursor = mode ? (mode.kind === "adjust" ? "move" : "crosshair") : "";
  }
  if (!mode) setSuperHint("");
  else if (mode.kind === "adjust") setSuperHint("Drag: move B · Shift+drag: rotate · Wheel: scale · Esc: done");
  else setSuperHint(["Click landmark 1 on A", "Click landmark 2 on A", "Click the same landmark 1 on B", "Click the same landmark 2 on B"][mode.stage] + " · Esc: cancel");
  updateSuperUI();
  showVideoOverlayCanvas();
  markVideoOverlayDirty();
}

function cancelSuperMode() {
  if (superMode) setSuperMode(null);
}

function overlayPointerToA(e) {
  const cv = $("video-overlay-canvas"), A = $("ref-video");
  const rect = cv.getBoundingClientRect();
  const dpr = cv.width / Math.max(1, rect.width);
  const view = overlayView(cv, A.videoWidth, A.videoHeight);
  const x = (e.clientX - rect.left) * dpr, y = (e.clientY - rect.top) * dpr;
  return [(x - view[4]) / view[0], (y - view[5]) / view[0]];
}

function onOverlayPointerDown(e) {
  if (!superMode) return;
  const dims = superDims();
  if (!dims) return;
  e.preventDefault();
  const pA = overlayPointerToA(e);
  if (superMode.kind === "align") {
    if (superMode.stage < 2) {
      superMode.a.push(pA);
    } else {
      const M = superMatrix(videoSuper, ...dims);
      superMode.b.push(affineApply(affineInvert(M), pA[0], pA[1]));
    }
    superMode.stage += 1;
    if (superMode.stage >= 4) {
      const m = similarityFromPairs(superMode.b[0], superMode.b[1], superMode.a[0], superMode.a[1], videoSuper.flip);
      setSuperMode(null);
      if (m) {
        applySuperMatrix(m);
        status(`B aligned to A: scale ${videoSuper.scale.toFixed(3)}, rotation ${videoSuper.rotDeg.toFixed(1)}°.`);
        saveSessionState();
      } else {
        status("Alignment needs two distinct landmarks on each video.", true);
      }
    } else {
      setSuperMode(superMode);
    }
    return;
  }
  // adjust: drag to move, Shift+drag to rotate about B's centre
  const cv = $("video-overlay-canvas");
  cv.setPointerCapture(e.pointerId);
  const M = superMatrix(videoSuper, ...dims);
  const centre = affineApply(M, dims[2] / 2, dims[3] / 2);
  superDrag = { start: pA, state: { ...videoSuper }, centre, rotate: e.shiftKey };
}

function onOverlayPointerMove(e) {
  if (!superDrag || !superMode || superMode.kind !== "adjust") return;
  const p = overlayPointerToA(e);
  const s0 = superDrag.state;
  if (superDrag.rotate) {
    const c = superDrag.centre;
    const a0 = Math.atan2(superDrag.start[1] - c[1], superDrag.start[0] - c[0]);
    const a1 = Math.atan2(p[1] - c[1], p[0] - c[0]);
    videoSuper.rotDeg = s0.rotDeg + (a1 - a0) * 180 / Math.PI;
  } else {
    videoSuper.tx = s0.tx + (p[0] - superDrag.start[0]);
    videoSuper.ty = s0.ty + (p[1] - superDrag.start[1]);
  }
  markVideoOverlayDirty();
}

function onOverlayPointerUp() {
  if (superDrag) {
    superDrag = null;
    saveSessionState();
  }
}

function onOverlayWheel(e) {
  if (!superMode || superMode.kind !== "adjust") return;
  const dims = superDims();
  if (!dims) return;
  e.preventDefault();
  const factor = Math.exp(-e.deltaY * 0.0015);
  const P = overlayPointerToA(e);
  // Scale about the cursor: T(P) S(f) T(-P) M
  const M = superMatrix(videoSuper, ...dims);
  const S = [factor, 0, 0, factor, P[0] * (1 - factor), P[1] * (1 - factor)];
  applySuperMatrix(affineMul(S, M));
  saveSessionState();
}

function swapSuperAB() {
  const dims = superDims();
  const itemA = refVideoFile, itemB = superBItem();
  if (!dims || !itemA || !itemB || !trial) return;
  const fpsA = videoItemFps(itemA), fpsB = videoItemFps(itemB);
  const [aW, aH, bW, bH] = dims;
  const Minv = affineInvert(superMatrix(videoSuper, aW, aH, bW, bH));
  // Old A becomes B: refit the inverse map from two of old-A's corners.
  const p1 = [0, 0], p2 = [aW, aH];
  const q1 = affineApply(Minv, ...p1), q2 = affineApply(Minv, ...p2);
  const m = similarityFromPairs(p1, p2, q1, q2, videoSuper.flip);
  const offsetS = videoSuper.bOffsetFrames / fpsB;
  const oldA = activeVideoIndex;
  const newOffsetA = Math.round(videoFrameOffset + offsetS * trial.rate_hz);
  videoSuper.bIndex = oldA;
  videoSuper.bOffsetFrames = Math.round(-offsetS * fpsA);
  pendingSuperMatrix = m ? { m, flip: videoSuper.flip } : null;
  switchVideoCamera(refVideosList.indexOf(itemB)).then(() => {
    setVideoOffset(newOffsetA);
    setSuperB(oldA);
  });
}

/** After a swap, apply the refitted B->A map once both new videos report their size. */
function applyPendingSuperMatrix() {
  if (!pendingSuperMatrix) return;
  const A = $("ref-video"), B = $("ref-video-b"), itemB = superBItem();
  if (!A || !B || !refVideoFile || !itemB || !A.videoWidth || !B.videoWidth) return;
  if (!String(A.src).endsWith(refVideoFile.url) || !String(B.src).endsWith(itemB.url)) return;
  const { m, flip } = pendingSuperMatrix;
  pendingSuperMatrix = null;
  videoSuper.flip = flip;
  applySuperMatrix(m);
  updateSuperUI();
}

function superSnapshotName(ext) {
  const stem = n => String(n || "video").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const a = stem(refVideoFile && refVideoFile.name);
  const b = superBItem() ? stem(superBItem().name) : "";
  return `${a}${b && b !== a ? `__${b}` : ""}_superposed_f${frame + 1}.${ext}`;
}

function saveSuperSnapshot() {
  const A = $("ref-video");
  if (!A || !A.videoWidth) return;
  const off = document.createElement("canvas");
  off.width = A.videoWidth;
  off.height = A.videoHeight;
  const ctx2 = off.getContext("2d");
  const view = [1, 0, 0, 1, 0, 0];
  if (superActive()) drawSuperComposite(ctx2, view, A, $("ref-video-b"), videoSuper);
  else ctx2.drawImage(A, 0, 0);
  if (dltActive()) drawDltProjection(ctx2, view, A, { pixelScale: Math.max(1, A.videoHeight / 540) });
  off.toBlob(blob => {
    if (!blob) return;
    downloadBlob(blob, superSnapshotName("png"));
    status(`Saved ${superSnapshotName("png")}.`);
  }, "image/png");
}

async function exportSuperVideo() {
  if (!boot.server) {
    status("MP4 export of the superposition requires the local GUI session (mkvis3d gui).", true);
    return;
  }
  const dims = superDims();
  const itemA = refVideoFile, itemB = superBItem();
  if (!dims || !itemA || !itemB) {
    status("Turn on superposition with videos A and B loaded first.", true);
    return;
  }
  const [aW, aH, bW, bH] = dims;
  const body = {
    a_name: itemA.name,
    b_name: itemB.name,
    matrix: superMatrix(videoSuper, aW, aH, bW, bH),
    b_offset_s: videoSuper.bOffsetFrames / videoItemFps(itemB),
    opacity: videoSuper.showB ? videoSuper.opacity : 0,
    blend: videoSuper.blend,
    wipe: videoSuper.wipe,
    a_size: [aW, aH],
    b_size: [bW, bH],
  };
  if ($("super-export")) $("super-export").disabled = true;
  status("Rendering superposition to MP4 with ffmpeg… (frame-exact, may take a while)");
  try {
    const resp = await fetch("/api/export_superposition", {
      method: "POST",
      headers: { ...sessionAuthHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `export failed (${resp.status})`);
    addVideoSource({ name: data.name, url: data.url, file: null, isServer: true, fps: data.fps, path: data.path });
    updateCameraSelectorUI();
    updateSuperUI();
    status(`Saved ${data.name} beside video A (${data.path}); it is now in the camera list and opens as a single video.`);
  } catch (err) {
    status(`Superposition export failed: ${err.message || err}`, true);
  } finally {
    if ($("super-export")) $("super-export").disabled = !boot.server;
  }
}

// --- .vaila persistence -------------------------------------------------------

/** Resolve once a <video> knows its size (or after timeoutMs). */
function waitForVideoMetadata(el, timeoutMs = 15000) {
  return new Promise(resolve => {
    if (!el) return resolve(false);
    if (el.readyState >= 1 && el.videoWidth) return resolve(true);
    const done = ok => {
      clearTimeout(timer);
      el.removeEventListener("loadedmetadata", onMeta);
      resolve(ok);
    };
    const onMeta = () => done(true);
    const timer = setTimeout(() => done(el.readyState >= 1 && !!el.videoWidth), timeoutMs);
    el.addEventListener("loadedmetadata", onMeta);
  });
}

function collectReferenceVideoState() {
  if (!refVideosList.length && !dltProj) return null;
  return {
    sources: refVideosList.map(v => ({ name: v.name, path: v.path || null, fps: Number.isFinite(v.fps) ? v.fps : null })),
    activeIndex: activeVideoIndex,
    superposition: { ...videoSuper },
    dlt: dltProj ? {
      name: dltProj.name, frames: dltProj.frames, params: dltProj.params, kind: dltProj.kind,
      units: dltProj.units, showMarkers: dltProj.showMarkers, showBones: dltProj.showBones, showLabels: dltProj.showLabels,
    } : null,
  };
}

async function restoreReferenceVideoState(saved) {
  if (!saved || typeof saved !== "object") return;
  if (saved.dlt && Array.isArray(saved.dlt.params) && saved.dlt.params.length) {
    const params = saved.dlt.params;
    const kind = params[0].length === 11 ? 3 : 2;
    setDltProjection(String(saved.dlt.name || "calibration.dlt3d"), {
      frames: Array.isArray(saved.dlt.frames) ? saved.dlt.frames : params.map(() => 0), params, kind,
    }, saved.dlt);
  }
  const sources = Array.isArray(saved.sources) ? saved.sources : [];
  const paths = sources.map(s => s && s.path).filter(Boolean);
  if (!boot.server || !paths.length) return;
  try {
    const resp = await fetch("/api/register_videos", {
      method: "POST",
      headers: { ...sessionAuthHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ paths }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `register_videos failed (${resp.status})`);
    const byPath = new Map((data.videos || []).map(v => [v.path, v]));
    const indexBySaved = [];
    for (const s of sources) {
      const v = s && s.path ? byPath.get(s.path) : null;
      indexBySaved.push(v ? addVideoSource({ name: v.name, url: v.url, file: null, isServer: true, fps: v.fps, path: v.path }) : -1);
    }
    updateCameraSelectorUI();
    const aIdx = indexBySaved[saved.activeIndex] ?? -1;
    if (aIdx >= 0) {
      await switchVideoCamera(aIdx);
      // switchVideoCamera returns after load(); superposition needs A's size.
      await waitForVideoMetadata($("ref-video"));
    }
    const sup = saved.superposition;
    if (sup && aIdx >= 0) {
      const bIdx = indexBySaved[sup.bIndex] ?? -1;
      Object.assign(videoSuper, defaultVideoSuper(), sup, { enabled: false, bIndex: bIdx });
      if (sup.enabled && bIdx >= 0) setVideoSuperEnabled(true);
      updateSuperUI();
    }
    if (data.missing && data.missing.length) {
      status(`Reference video not found on this computer: ${data.missing.join(", ")}`, true);
    }
  } catch (err) {
    status(`Could not reopen reference videos: ${err.message || err}`, true);
  }
}

// --- Wiring -----------------------------------------------------------------

(function wireVideoSuperposition() {
  const A = $("ref-video"), B = $("ref-video-b"), cv = $("video-overlay-canvas");
  ["seeked", "loadeddata", "loadedmetadata", "playing", "pause"].forEach(ev => {
    if (A) A.addEventListener(ev, () => { heatVideoOverlay(); if (ev !== "loadedmetadata") syncVideoB(); });
    if (B) B.addEventListener(ev, () => heatVideoOverlay());
  });
  watchPresentedFrames(A);
  watchPresentedFrames(B);
  if (A) A.addEventListener("playing", () => startFpsEstimate(A, refVideoFile));
  if (A) A.addEventListener("loadedmetadata", applyPendingSuperMatrix);
  if (B) {
    B.addEventListener("loadedmetadata", () => {
      applyPendingSuperMatrix();
      syncVideoB();
    });
    B.addEventListener("playing", () => startFpsEstimate(B, superBItem()));
    // Offset clicks arrive while B is still seeking; re-check once it lands.
    B.addEventListener("seeked", syncVideoB);
    B.addEventListener("error", () => {
      const item = superBItem();
      if (videoSuper.enabled && item) status(`Could not decode video B "${item.name}".`, true);
    });
  }
  if (cv) {
    cv.addEventListener("pointerdown", onOverlayPointerDown);
    cv.addEventListener("pointermove", onOverlayPointerMove);
    cv.addEventListener("pointerup", onOverlayPointerUp);
    cv.addEventListener("pointercancel", onOverlayPointerUp);
    cv.addEventListener("wheel", onOverlayWheel, { passive: false });
  }
  window.addEventListener("resize", markVideoOverlayDirty);
  const on = (id, ev, fn) => { if ($(id)) $(id).addEventListener(ev, fn); };
  on("btn-video-super", "click", () => setVideoSuperEnabled(!videoSuper.enabled));
  on("super-b-select", "change", e => setSuperB(Number(e.target.value)));
  on("super-opacity", "input", e => {
    videoSuper.opacity = Number(e.target.value) / 100;
    updateSuperUI();
    markVideoOverlayDirty();
  });
  on("super-opacity", "change", saveSessionState);
  on("super-blend", "change", e => {
    videoSuper.blend = e.target.value;
    if (videoSuper.blend === "wipe" && videoSuper.opacity < 0.99) videoSuper.opacity = 1;
    updateSuperUI();
    markVideoOverlayDirty();
    saveSessionState();
  });
  on("super-wipe", "input", e => {
    videoSuper.wipe = Number(e.target.value) / 100;
    markVideoOverlayDirty();
  });
  on("super-off-m10", "click", () => setSuperOffset(videoSuper.bOffsetFrames - 10));
  on("super-off-m1", "click", () => setSuperOffset(videoSuper.bOffsetFrames - 1));
  on("super-off-p1", "click", () => setSuperOffset(videoSuper.bOffsetFrames + 1));
  on("super-off-p10", "click", () => setSuperOffset(videoSuper.bOffsetFrames + 10));
  on("super-show-b", "click", () => {
    videoSuper.showB = !videoSuper.showB;
    updateSuperUI();
    markVideoOverlayDirty();
  });
  on("super-flip", "click", () => {
    const dims = superDims();
    if (!dims) return;
    // Mirror B about its own vertical centre line, keeping it where it is.
    const M = superMatrix(videoSuper, ...dims);
    const F = [-1, 0, 0, 1, dims[2], 0];
    videoSuper.flip = !videoSuper.flip;
    applySuperMatrix(affineMul(M, F));
    updateSuperUI();
    saveSessionState();
  });
  on("super-adjust", "click", () => setSuperMode(superMode && superMode.kind === "adjust" ? null : { kind: "adjust" }));
  on("super-align", "click", () => setSuperMode(superMode && superMode.kind === "align" ? null : { kind: "align", stage: 0, a: [], b: [] }));
  on("super-reset", "click", () => {
    Object.assign(videoSuper, { scale: 1, rotDeg: 0, tx: 0, ty: 0, flip: false });
    updateSuperUI();
    markVideoOverlayDirty();
    saveSessionState();
  });
  on("super-swap", "click", swapSuperAB);
  on("super-snapshot", "click", saveSuperSnapshot);
  on("super-export", "click", exportSuperVideo);
  on("btn-video-dlt", "click", () => {
    if (!refVideoFile) {
      status("Load reference video A before a DLT3D calibration.", true);
      return;
    }
    if ($("dlt-file-input")) $("dlt-file-input").click();
  });
  on("dlt-file-input", "change", e => {
    const file = e.target.files && e.target.files[0];
    if (file) loadDltFile(file);
    e.target.value = "";
  });
  on("dlt-show-markers", "change", e => { if (dltProj) { dltProj.showMarkers = e.target.checked; markVideoOverlayDirty(); } });
  on("dlt-show-bones", "change", e => { if (dltProj) { dltProj.showBones = e.target.checked; markVideoOverlayDirty(); } });
  on("dlt-show-labels", "change", e => { if (dltProj) { dltProj.showLabels = e.target.checked; markVideoOverlayDirty(); } });
  on("dlt-units", "change", e => { if (dltProj) { dltProj.units = Number(e.target.value) || 1; markVideoOverlayDirty(); saveSessionState(); } });
  on("dlt-close", "click", () => {
    dltProj = null;
    updateDltBar();
    showVideoOverlayCanvas();
    markVideoOverlayDirty();
    saveSessionState();
  });
  updateSuperUI();
})();

// Windows Menu Actions
if ($("action-win-3d")) $("action-win-3d").onclick = () => {
  const p = $("panel-3d"); p.hidden = !p.hidden; resize();
};
if ($("action-win-plot1")) $("action-win-plot1").onclick = () => {
  const p = $("panel-plot1"); p.hidden = !p.hidden; resize();
};
if ($("action-win-plot2")) $("action-win-plot2").onclick = () => {
  const p = $("panel-plot2"); p.hidden = !p.hidden; resize();
};
if ($("action-win-table")) $("action-win-table").onclick = () => {
  const p = $("panel-table"); p.hidden = !p.hidden; resize();
};
// panel-video's visibility is gated by the layout-video grid preset (it has
// no grid slot in any other preset), not just .hidden — reuse the same
// setLayout dispatch as loadVideoFile()/btn-close-video instead of a plain
// toggle so the pane actually appears/disappears in the grid.
if ($("action-win-video")) $("action-win-video").onclick = () => {
  const container = $("windows-container");
  if (!container) return;
  if (container.classList.contains("layout-video")) setLayout("default");
  else setLayout("video");
  resize();
};

// Operations on Selected Markers (Context Menu & Modal)
function togglePinSelectedMarkers() {
  if (!trial || !trial.labels) return;
  const indices = Array.from(selectedMarkerIndices);
  if (indices.length === 0) {
    status("No markers selected to pin/unpin.", true);
    return;
  }
  const allPinned = indices.every(i => pinnedMarkerIndices.has(i));
  if (allPinned) {
    indices.forEach(i => pinnedMarkerIndices.delete(i));
    status(`Unpinned ${indices.length} marker(s).`);
  } else {
    indices.forEach(i => pinnedMarkerIndices.add(i));
    status(`Pinned ${indices.length} marker(s) with persistent halos and labels.`);
  }
  syncPointsModal();
  draw();
  saveSessionState();
}

function exportSelectedMarkersCsv() {
  if (!trial) return;
  const indices = Array.from(selectedMarkerIndices);
  if (indices.length === 0) {
    status("No markers selected to export.", true);
    return;
  }
  const header = ["frame", "time_s"];
  indices.forEach(i => {
    const lbl = trial.labels[i] || `M${i + 1}`;
    header.push(`${lbl}_x`, `${lbl}_y`, `${lbl}_z`);
  });
  const rows = [header.join(",")];
  const rate = trial.rate_hz || 100.0;
  trial.xyz.forEach((framePts, f) => {
    const row = [f, (f / rate).toFixed(5)];
    indices.forEach(i => {
      const pt = framePts[i];
      if (valid(pt)) row.push(pt[0], pt[1], pt[2]);
      else row.push("", "", "");
    });
    rows.push(row.join(","));
  });
  download(rows.join("\n") + "\n", `${trial.name}_selected_markers.csv`, "text/csv");
  status(`Exported ${indices.length} selected markers to CSV.`);
}

function promptName(message, defaultValue) {
  if (typeof navigator !== "undefined" && navigator.webdriver) {
    return defaultValue;
  }
  try {
    return window.prompt(message, defaultValue);
  } catch (_) {
    return defaultValue;
  }
}

function createSegmentFromSelected(customName = null) {
  if (!trial || !trial.labels) return;
  const indices = Array.from(selectedMarkerIndices);
  if (indices.length < 2) {
    status("Please select at least 2 markers (Alt + drag or click) to create a segment.", true);
    return;
  }
  const iA = indices[0], iB = indices[1];
  const lblA = trial.labels[iA];
  const lblB = trial.labels[iB];
  let segName = customName;
  if (segName === null || segName === undefined) {
    const suggested = `${lblA}_${lblB}`;
    segName = promptName(`Enter a name for the new segment connecting "${lblA}" and "${lblB}":`, suggested);
    if (segName === null) return; // User cancelled
    segName = segName.trim() || suggested;
  }
  const exists = skeletonPairs.some(p => (p[0] === iA && p[1] === iB) || (p[0] === iB && p[1] === iA));
  if (!exists) {
    const sideA = getMarkerAnatomicalSide(iA);
    const sideB = getMarkerAnatomicalSide(iB);
    const boneSide = getBoneSide(sideA, sideB);
    const boneColor = SKELETON_SIDE_COLORS[boneSide] || SKELETON_SIDE_COLORS.center;
    skeletonPairs.push([Math.min(iA, iB), Math.max(iA, iB), boneSide, boneColor]);
    customSegments.push([lblA, lblB, segName]);
  }
  if ($("bones")) $("bones").checked = true;
  const badge = $("skeleton-status-badge");
  if (badge) {
    badge.textContent = `${skeletonPairs.length} connections`;
    badge.style.color = "var(--accent)";
  }
  draw();
  saveSessionState();
  status(`Created segment "${segName}" between "${lblA}" and "${lblB}".`);
}

function createLCSFromSelected(customName = null, targetSystem = "s1") {
  if (!trial || !trial.labels) return;
  const indices = Array.from(selectedMarkerIndices);
  if (indices.length < 3) {
    status("Please select at least 3 markers to define a Local Reference System (LCS) plane.", true);
    return;
  }
  const prefix = targetSystem === "s2" ? "s2" : "s1";
  const lbl0 = trial.labels[indices[0]], lbl1 = trial.labels[indices[1]], lbl2 = trial.labels[indices[2]];
  let sysName = customName;
  if (sysName === null || sysName === undefined) {
    const defaultName = `${lbl0}_plane`;
    sysName = promptName(`Enter name for Local System ${targetSystem.toUpperCase()} (${lbl0}, ${lbl1}, ${lbl2}):`, $(`${prefix}-name`)?.value || defaultName);
    if (sysName === null) return;
    sysName = sysName.trim() || defaultName;
  }
  if ($(`${prefix}-name`)) $(`${prefix}-name`).value = sysName;
  if ($(`${prefix}-origin`)) $(`${prefix}-origin`).value = String(indices[0]);
  if ($(`${prefix}-primary-pt`)) $(`${prefix}-primary-pt`).value = String(indices[1]);
  if ($(`${prefix}-plane-pt`)) $(`${prefix}-plane-pt`).value = String(indices[2]);
  openKinematicsModal();
  updateKinematicsBasisFeedback();
  status(`Defined LCS plane "${sysName}" (${targetSystem.toUpperCase()}) from markers: ${lbl0}, ${lbl1}, ${lbl2}.`);
}

async function computeKinematicsFromSelected(customName = null, targetSystem = "s1") {
  if (!trial || !trial.labels) return;
  const indices = Array.from(selectedMarkerIndices);
  if (indices.length < 3) {
    status("Please select at least 3 markers to define a plane and compute kinematics.", true);
    return;
  }
  const prefix = targetSystem === "s2" ? "s2" : "s1";
  const lbl0 = trial.labels[indices[0]], lbl1 = trial.labels[indices[1]], lbl2 = trial.labels[indices[2]];
  let sysName = customName;
  if (sysName === null || sysName === undefined) {
    const defaultName = `${lbl0}_LCS`;
    sysName = promptName(`Enter name for Local System ${targetSystem.toUpperCase()} (${lbl0}, ${lbl1}, ${lbl2}):`, $(`${prefix}-name`)?.value || defaultName);
    if (sysName === null) return;
    sysName = sysName.trim() || defaultName;
  }
  if ($(`${prefix}-name`)) $(`${prefix}-name`).value = sysName;
  if ($(`${prefix}-origin`)) $(`${prefix}-origin`).value = String(indices[0]);
  if ($(`${prefix}-primary-pt`)) $(`${prefix}-primary-pt`).value = String(indices[1]);
  if ($(`${prefix}-plane-pt`)) $(`${prefix}-plane-pt`).value = String(indices[2]);

  kinematicsConfig.showTriads = true;
  if ($("chk-show-kinematics-triads")) $("chk-show-kinematics-triads").checked = true;

  openKinematicsModal();
  updateKinematicsBasisFeedback();
  await computeKinematics();
  status(`Computed kinematics for "${sysName}" (Euler angles, MR, and Quaternions live).`);
}

function setAngleMeasurementFromSelected() {
  if (!trial || !trial.labels) return;
  const indices = Array.from(selectedMarkerIndices);
  if (indices.length === 2) {
    setAngleMode("abs");
    if ($("angle-abs-a")) $("angle-abs-a").value = String(indices[0]);
    if ($("angle-abs-b")) $("angle-abs-b").value = String(indices[1]);
    setAngleVisible(true);
    measureAngle();
    status(`Measuring absolute angle for segment ${trial.labels[indices[0]]} → ${trial.labels[indices[1]]}.`);
  } else if (indices.length === 3) {
    setAngleMode("3pt");
    if ($("angle-marker-a")) $("angle-marker-a").value = String(indices[0]);
    if ($("angle-marker-b")) $("angle-marker-b").value = String(indices[1]);
    if ($("angle-marker-c")) $("angle-marker-c").value = String(indices[2]);
    setAngleVisible(true);
    measureAngle();
    status(`Measuring 3-point vertex angle at ${trial.labels[indices[1]]}.`);
  } else if (indices.length >= 4) {
    setAngleMode("4pt");
    if ($("angle-v1-a")) $("angle-v1-a").value = String(indices[0]);
    if ($("angle-v1-b")) $("angle-v1-b").value = String(indices[1]);
    if ($("angle-v2-c")) $("angle-v2-c").value = String(indices[2]);
    if ($("angle-v2-d")) $("angle-v2-d").value = String(indices[3]);
    setAngleVisible(true);
    measureAngle();
    status("Measuring 4-point angle between V1 and V2.");
  } else {
    status("Please select 2 or more markers to measure angles.", true);
  }
}

// Context Menu Action Listeners
if ($("ctx-action-create-segment")) {
  $("ctx-action-create-segment").onclick = () => { createSegmentFromSelected(); hideCanvasContextMenu(); };
}
if ($("ctx-action-create-lcs")) {
  $("ctx-action-create-lcs").onclick = () => { createLCSFromSelected(null, "s1"); hideCanvasContextMenu(); };
}
if ($("ctx-action-create-lcs-s2")) {
  $("ctx-action-create-lcs-s2").onclick = () => { createLCSFromSelected(null, "s2"); hideCanvasContextMenu(); };
}
if ($("ctx-action-compute-kinematics")) {
  $("ctx-action-compute-kinematics").onclick = () => { computeKinematicsFromSelected(null, "s1"); hideCanvasContextMenu(); };
}
if ($("ctx-action-measure-angle")) {
  $("ctx-action-measure-angle").onclick = () => { setAngleMeasurementFromSelected(); hideCanvasContextMenu(); };
}
if ($("ctx-action-pin-points")) {
  $("ctx-action-pin-points").onclick = () => { togglePinSelectedMarkers(); hideCanvasContextMenu(); };
}
if ($("ctx-action-export-csv")) {
  $("ctx-action-export-csv").onclick = () => { exportSelectedMarkersCsv(); hideCanvasContextMenu(); };
}
if ($("ctx-action-clear-selection")) {
  $("ctx-action-clear-selection").onclick = () => { clearMarkerSelectionGroup(); hideCanvasContextMenu(); };
}

// Select Points Modal (WAI-ARIA APG Multi-Select Listbox)
let pointsModalFocusedIndex = 0;
let pointsModalAnchorIndex = 0;
let pointsFilterQuery = "";
let isPointsListDragging = false;

function openPointsModal() {
  const modal = $("modal-points");
  if (!modal) return;
  modal.hidden = false;
  floatPane("modal-points");
  syncPointsModal();
  if ($("points-search-input")) {
    $("points-search-input").focus();
  }
}

function closePointsModal() {
  const modal = $("modal-points");
  if (!modal) return;
  if (document.activeElement && document.activeElement.closest("#modal-points")) {
    document.activeElement.blur();
  }
  dockPane("modal-points");
  modal.hidden = true;
}

function getFilteredMarkerList() {
  if (!trial || !trial.labels) return [];
  const query = (pointsFilterQuery || "").trim().toLowerCase();
  const list = [];
  for (let i = 0; i < trial.labels.length; i++) {
    const name = trial.labels[i] || `Marker ${i + 1}`;
    if (!query || name.toLowerCase().includes(query)) {
      list.push({ index: i, name });
    }
  }
  return list;
}

function syncPointsModal() {
  const listbox = $("points-listbox");
  const countEl = $("points-selection-count");
  if (!trial || !trial.labels) {
    if (countEl) countEl.textContent = "0 of 0 selected";
    if (listbox) listbox.innerHTML = '<div style="padding: 12px; color: var(--text-muted); font-size: 11px;">No trial loaded</div>';
    return;
  }

  const total = trial.labels.length;
  const selCount = selectedMarkerIndices.size;
  if (countEl) {
    countEl.textContent = `${selCount} of ${total} selected`;
  }

  const btnPin = $("btn-points-pin-selected");
  if (btnPin) {
    const allPinned = selCount > 0 && Array.from(selectedMarkerIndices).every(i => pinnedMarkerIndices.has(i));
    btnPin.textContent = allPinned ? "Unpin Selected" : "📌 Pin Selected";
    btnPin.disabled = selCount === 0;
  }
  const btnExportCsv = $("btn-points-export-csv");
  if (btnExportCsv) {
    btnExportCsv.disabled = selCount === 0;
  }

  if (!listbox) return;
  const filtered = getFilteredMarkerList();

  if (filtered.length === 0) {
    listbox.innerHTML = '<div style="padding: 12px; color: var(--text-muted); font-size: 11px;">No matching markers</div>';
    return;
  }

  const pts = (trial.xyz && trial.xyz[frame]) ? trial.xyz[frame] : null;

  listbox.replaceChildren(...filtered.map((item, fIdx) => {
    const i = item.index;
    const isSelected = selectedMarkerIndices.has(i);
    const isActive = i === activeMarkerIndex;
    const isFocused = fIdx === pointsModalFocusedIndex;
    const isCOM = isComLabel(item.name);
    const isPinned = pinnedMarkerIndices.has(i);
    const hasCoords = pts && valid(pts[i]);

    const opt = document.createElement("div");
    opt.id = `point-opt-${i}`;
    opt.className = "point-option" +
      (isSelected ? " selected" : "") +
      (isActive ? " active-point" : "") +
      (isFocused ? " focused" : "");
    opt.setAttribute("role", "option");
    opt.setAttribute("aria-selected", isSelected ? "true" : "false");
    opt.setAttribute("tabindex", isFocused ? "0" : "-1");
    opt.dataset.index = String(i);
    opt.dataset.filteredIndex = String(fIdx);

    const statusTag = isCOM ? '<span style="font-size: 9px; padding: 1px 4px; border-radius: 2px; color: #ec4899; font-weight: 600;">CoM</span>'
      : (hasCoords ? '<span style="font-size: 9px; padding: 1px 4px; border-radius: 2px; color: var(--accent); font-weight: 600;">OK</span>'
      : '<span style="font-size: 9px; padding: 1px 4px; border-radius: 2px; color: var(--text-muted);">Missing</span>');

    opt.innerHTML = `
      <input type="checkbox" class="point-checkbox" style="pointer-events: none; accent-color: var(--accent);" ${isSelected ? "checked" : ""}>
      <span style="flex: 1; font-family: monospace;">${escapeHtml(item.name)}</span>
      ${isPinned ? '<span style="font-size: 10px; margin-right: 3px;" title="Pinned">📌</span>' : ""}
      ${isActive ? '<span style="font-size: 10px; color: var(--accent); font-weight: 700; margin-right: 4px;">★ Active</span>' : ""}
      ${statusTag}
    `;

    let lastHandledTime = 0;
    opt.onpointerdown = e => {
      isPointsListDragging = true;
      lastHandledTime = Date.now();
      handlePointOptionSelect(i, fIdx, e);
    };

    opt.onclick = e => {
      if (Date.now() - lastHandledTime > 300) {
        handlePointOptionSelect(i, fIdx, e);
      }
    };

    opt.onpointerenter = e => {
      if (isPointsListDragging && e.buttons === 1) {
        handlePointOptionDragRange(fIdx);
      }
    };

    return opt;
  }));

  const focusedEl = listbox.querySelector(".point-option.focused");
  if (focusedEl) {
    focusedEl.scrollIntoView({ block: "nearest" });
  }
}

function handlePointOptionSelect(index, filteredIndex, e) {
  const filtered = getFilteredMarkerList();
  if (e.shiftKey) {
    const start = Math.min(pointsModalAnchorIndex, filteredIndex);
    const end = Math.max(pointsModalAnchorIndex, filteredIndex);
    for (let k = start; k <= end; k++) {
      if (filtered[k]) selectedMarkerIndices.add(filtered[k].index);
    }
    activeMarkerIndex = index;
    pointsModalFocusedIndex = filteredIndex;
  } else if (e.ctrlKey || e.metaKey) {
    if (selectedMarkerIndices.has(index)) {
      selectedMarkerIndices.delete(index);
    } else {
      selectedMarkerIndices.add(index);
      activeMarkerIndex = index;
    }
    pointsModalAnchorIndex = filteredIndex;
    pointsModalFocusedIndex = filteredIndex;
  } else {
    selectedMarkerIndices = new Set([index]);
    activeMarkerIndex = index;
    pointsModalAnchorIndex = filteredIndex;
    pointsModalFocusedIndex = filteredIndex;
  }
  syncActiveMarkerUI();
  syncPointsModal();
  updateTable();
  draw();
  saveSessionState();
}

function handlePointOptionDragRange(filteredIndex) {
  const filtered = getFilteredMarkerList();
  const start = Math.min(pointsModalAnchorIndex, filteredIndex);
  const end = Math.max(pointsModalAnchorIndex, filteredIndex);
  for (let k = start; k <= end; k++) {
    if (filtered[k]) selectedMarkerIndices.add(filtered[k].index);
  }
  pointsModalFocusedIndex = filteredIndex;
  if (filtered[filteredIndex]) {
    activeMarkerIndex = filtered[filteredIndex].index;
  }
  syncActiveMarkerUI();
  syncPointsModal();
  updateTable();
  draw();
  saveSessionState();
}

window.addEventListener("pointerup", () => {
  isPointsListDragging = false;
});

function initPointsModal() {
  const listbox = $("points-listbox");
  const searchInput = $("points-search-input");
  const btnSelectAll = $("btn-points-select-all");
  const btnUnselectAll = $("btn-points-unselect-all");
  const btnPin = $("btn-points-pin-selected");
  const btnExportCsv = $("btn-points-export-csv");
  const btnClose = $("btn-close-points");
  const btnOpenSidebar = $("btn-open-select-points");
  const btnOpenMenu = $("action-win-select-points");

  if (btnOpenSidebar) btnOpenSidebar.onclick = openPointsModal;
  if (btnOpenMenu) btnOpenMenu.onclick = openPointsModal;
  if (btnClose) btnClose.onclick = closePointsModal;
  if (btnSelectAll) btnSelectAll.onclick = selectAllMarkers;
  if (btnUnselectAll) btnUnselectAll.onclick = unselectAllMarkers;
  if (btnPin) btnPin.onclick = togglePinSelectedMarkers;
  if (btnExportCsv) btnExportCsv.onclick = exportSelectedMarkersCsv;

  if (searchInput) {
    searchInput.addEventListener("input", e => {
      pointsFilterQuery = e.target.value;
      pointsModalFocusedIndex = 0;
      pointsModalAnchorIndex = 0;
      syncPointsModal();
    });
  }

  if (listbox) {
    listbox.addEventListener("keydown", e => {
      const filtered = getFilteredMarkerList();
      if (!filtered.length) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        const nextIdx = Math.min(filtered.length - 1, pointsModalFocusedIndex + 1);
        if (e.shiftKey) {
          const start = Math.min(pointsModalAnchorIndex, nextIdx);
          const end = Math.max(pointsModalAnchorIndex, nextIdx);
          for (let k = start; k <= end; k++) {
            selectedMarkerIndices.add(filtered[k].index);
          }
          activeMarkerIndex = filtered[nextIdx].index;
        }
        pointsModalFocusedIndex = nextIdx;
        syncPointsModal();
        draw();
        saveSessionState();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const prevIdx = Math.max(0, pointsModalFocusedIndex - 1);
        if (e.shiftKey) {
          const start = Math.min(pointsModalAnchorIndex, prevIdx);
          const end = Math.max(pointsModalAnchorIndex, prevIdx);
          for (let k = start; k <= end; k++) {
            selectedMarkerIndices.add(filtered[k].index);
          }
          activeMarkerIndex = filtered[prevIdx].index;
        }
        pointsModalFocusedIndex = prevIdx;
        syncPointsModal();
        draw();
        saveSessionState();
      } else if (e.key === " " || e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        if (filtered[pointsModalFocusedIndex]) {
          const idx = filtered[pointsModalFocusedIndex].index;
          toggleMarkerSelection(idx);
        }
      } else if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        e.stopPropagation();
        selectAllMarkers();
      }
    });
  }
}

function initViewportModeControls() {
  const btnSelect = $("btn-mode-select");
  const btnRotate = $("btn-mode-rotate");
  const btnPan = $("btn-mode-pan");

  if (btnSelect) btnSelect.onclick = () => setViewportMode("select");
  if (btnRotate) btnRotate.onclick = () => setViewportMode("rotate");
  if (btnPan) btnPan.onclick = () => setViewportMode("pan");
}

function initSkeletonStyleControls() {
  const swatchesContainer = $("skeleton-color-swatches");
  const colorPicker = $("skeleton-color-custom");
  const btnReset = $("btn-reset-skeleton-style");

  if (btnReset) btnReset.onclick = resetSkeletonStyle;
  if (colorPicker) {
    colorPicker.oninput = e => setSkeletonColor(e.target.value, e.target.value);
  }

  if (swatchesContainer) {
    swatchesContainer.innerHTML = "";
    // Auto swatch (theme default)
    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = "color-swatch-btn" + (skeletonColor === "auto" ? " selected" : "");
    autoBtn.dataset.color = "auto";
    autoBtn.title = "Default (Left=Green, Right=Orange, Center=Blue)";
    autoBtn.style.background = "linear-gradient(135deg, #00ff00 0%, #3399ff 50%, #ff8000 100%)";
    autoBtn.onclick = () => setSkeletonColor("auto", "Default");
    swatchesContainer.appendChild(autoBtn);

    for (const item of MARKER_PALETTE) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "color-swatch-btn" + (skeletonColor === item.hex ? " selected" : "");
      btn.dataset.color = item.hex;
      btn.title = item.name;
      btn.style.background = item.hex;
      btn.onclick = () => setSkeletonColor(item.hex, item.name);
      swatchesContainer.appendChild(btn);
    }
  }
}

// Help & Shortcuts Modals
function openShortcutsModal() {
  const m = $("modal-shortcuts");
  if (m) m.classList.add("open");
}
function closeShortcutsModal() {
  const m = $("modal-shortcuts");
  if (m) m.classList.remove("open");
}

function openManualModal(targetChapter) {
  const modal = $("modal-manual");
  if (!modal) return;
  modal.hidden = false;
  floatPane("modal-manual");
  if (targetChapter) {
    const el = $(targetChapter) || document.getElementById(targetChapter);
    if (el) {
      el.scrollIntoView({ behavior: "smooth" });
      document.querySelectorAll(".manual-toc-item").forEach(item => {
        item.classList.toggle("active", item.getAttribute("data-target") === targetChapter);
      });
    }
  }
}

function closeManualModal() {
  const modal = $("modal-manual");
  if (!modal) return;
  dockPane("modal-manual");
  modal.hidden = true;
}

if ($("btn-open-manual")) $("btn-open-manual").onclick = () => openManualModal();
if ($("action-help-manual")) $("action-help-manual").onclick = () => openManualModal();
if ($("action-help-theory")) $("action-help-theory").onclick = () => openManualModal("m-ch-6");
if ($("btn-close-manual")) $("btn-close-manual").onclick = closeManualModal;

const manualPopoutBtn = $("btn-manual-popout");
if (manualPopoutBtn) {
  manualPopoutBtn.onclick = () => {
    const win = window.open("", "_blank");
    if (win) {
      const content = $("manual-modal-content") ? $("manual-modal-content").innerHTML : "";
      win.document.write(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>mkvis3d — User Manual & Biomechanics Theory Guide</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 30px; max-width: 900px; margin: 0 auto; line-height: 1.6; color: #1e293b; background: #fff; }
  h1 { font-size: 26px; border-bottom: 2px solid #0284c7; padding-bottom: 8px; }
  h2 { font-size: 20px; border-bottom: 1px solid #cbd5e1; padding-bottom: 6px; margin-top: 30px; color: #0f172a; }
  h3 { color: #0284c7; }
  code { font-family: monospace; background: #f1f5f9; padding: 2px 5px; border-radius: 4px; color: #0284c7; }
  pre { background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px; border-radius: 6px; overflow-x: auto; }
  .math-block { background: #f8fafc; border-left: 3px solid #0284c7; padding: 10px 14px; margin: 12px 0; font-family: "Cambria Math", serif; font-size: 15px; }
  table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13px; }
  th, td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }
  th { background: #f1f5f9; }
  .key-cap { background: #e2e8f0; border: 1px solid #94a3b8; border-radius: 4px; padding: 1px 6px; font-family: monospace; font-size: 11px; }
  @media print { body { padding: 0; } }
</style>
</head>
<body>
  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid #e2e8f0; padding-bottom:10px;">
    <div><strong>mkvis3d · OpenBiomech</strong> — User Manual & Biomechanics Guide</div>
    <button onclick="window.print()" style="padding:6px 12px; cursor:pointer; font-weight:600; border-radius:4px; border:1px solid #cbd5e1; background:#f8fafc;">🖨️ Print / Save PDF</button>
  </div>
  ${content}
</body>
</html>`);
      win.document.close();
    }
  };
}

// Manual TOC click listener
document.querySelectorAll(".manual-toc-item").forEach(item => {
  item.onclick = e => {
    e.preventDefault();
    const targetId = item.getAttribute("data-target");
    if (!targetId) return;
    const targetEl = $(targetId);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: "smooth" });
      document.querySelectorAll(".manual-toc-item").forEach(t => t.classList.remove("active"));
      item.classList.add("active");
    }
  };
});

// Manual Search Filter
const manualSearchInput = $("manual-modal-search-input");
if (manualSearchInput) {
  manualSearchInput.addEventListener("input", e => {
    const q = e.target.value.toLowerCase().trim();
    const chapters = document.querySelectorAll(".manual-modal-chapter");
    const tocItems = document.querySelectorAll(".manual-toc-item");
    if (!q) {
      chapters.forEach(ch => (ch.style.display = ""));
      tocItems.forEach(t => (t.style.display = ""));
      return;
    }
    chapters.forEach(ch => {
      const match = ch.textContent.toLowerCase().includes(q);
      ch.style.display = match ? "" : "none";
    });
    tocItems.forEach(t => {
      const targetId = t.getAttribute("data-target");
      const targetEl = targetId ? $(targetId) : null;
      t.style.display = targetEl && targetEl.style.display !== "none" ? "" : "none";
    });
  });
}

if ($("action-help-shortcuts")) $("action-help-shortcuts").onclick = openShortcutsModal;
if ($("btn-close-shortcuts")) $("btn-close-shortcuts").onclick = closeShortcutsModal;

const shortcutsModalEl = $("modal-shortcuts");
if (shortcutsModalEl) {
  shortcutsModalEl.onclick = e => {
    if (e.target === shortcutsModalEl) closeShortcutsModal();
  };
}

if ($("action-help-about")) {
  $("action-help-about").onclick = () => {
    const ver = ($("app-version") && $("app-version").textContent || "").trim();
    const verLine = ver ? `Version: ${ver}\n` : "";
    alert(
      `OpenBiomech · vailá Multimodal Toolbox (mkvis3d)\n${verLine}` +
      "GitHub: https://github.com/paulopreto/mkvis3d\n" +
      "Modern biomechanical motion viewer & analysis suite\n" +
      "Compatible with standard C3D, CSV, BVH, and .3d formats."
    );
  };
}
if ($("action-help-github")) {
  $("action-help-github").onclick = () => {
    window.open("https://github.com/paulopreto/mkvis3d", "_blank", "noopener,noreferrer");
  };
}

// Keyboard shortcuts
// Alt/Option shortcut test. macOS Option rewrites e.key (Option+K -> "˚"),
// so match the physical key (e.code) and keep e.key for synthetic events.
function altShortcut(e, letter) {
  if (!e.altKey) return false;
  const lower = letter.toLowerCase();
  return e.code === `Key${letter.toUpperCase()}` || String(e.key || "").toLowerCase() === lower;
}

document.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    cancelSuperMode();
    hideCanvasContextMenu();
    document.querySelectorAll(".modal-backdrop.open").forEach(m => m.classList.remove("open"));
    if (!$("modal-filter").hidden) closeFilterModal();
    if (!$("modal-lcs").hidden) closeLCSModal();
    if ($("modal-kinematics") && !$("modal-kinematics").hidden) closeKinematicsModal();
    if ($("modal-manual") && !$("modal-manual").hidden) closeManualModal();
    if ($("modal-points") && !$("modal-points").hidden) closePointsModal();
    return;
  }
  if (altShortcut(e, "k")) {
    e.preventDefault();
    openKinematicsModal();
    return;
  }
  if (altShortcut(e, "l")) {
    e.preventDefault();
    openLCSModal();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "S" || e.key === "s")) {
    e.preventDefault();
    saveAsC3D();
    return;
  }
  if (e.key === "F1") {
    if (!["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      if ($("modal-manual") && !$("modal-manual").hidden) {
        closeManualModal();
      } else {
        openManualModal();
      }
      return;
    }
  }
  if (e.key === "?") {
    if (!["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      openShortcutsModal();
      return;
    }
  }
  if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
  if (document.activeElement && (document.activeElement.id === "points-listbox" || document.activeElement.closest("#modal-points"))) return;
  if (document.activeElement && document.activeElement.tagName === "BUTTON" && (e.code === "Space" || e.key === " ")) return;
  if (e.code === "Space") {
    if (e.repeat) return;
    e.preventDefault();
    $("play").click();
    return;
  }
  if (e.code === "ArrowLeft") { e.preventDefault(); step(-1); return; }
  if (e.code === "ArrowRight") { e.preventDefault(); step(1); return; }
  if (e.code === "ArrowDown") { e.preventDefault(); step(-60); return; }
  if (e.code === "ArrowUp") { e.preventDefault(); step(60); return; }
  if (e.code === "Home") { e.preventDefault(); if ($("first")) $("first").click(); }
  if (e.code === "End") { e.preventDefault(); if ($("last")) $("last").click(); }
  // Leave Cmd/Ctrl+letter to the browser (Cmd+R reload, Cmd+L address bar, ...).
  if (e.metaKey || e.ctrlKey) return;
  if (altShortcut(e, "t")) {
    e.preventDefault();
    toggleTheme();
    return;
  }
  if (altShortcut(e, "f")) {
    e.preventDefault();
    openFilterModal();
    return;
  }
  if (e.altKey) return;
  if ((e.key === "x" || e.key === "X") && videoSuper.enabled) {
    e.preventDefault();
    videoSuper.showB = !videoSuper.showB;
    updateSuperUI();
    markVideoOverlayDirty();
    return;
  }
  if (e.key === "r" || e.key === "R") fit();
  if (e.key === "g" || e.key === "G") {
    if ($("grid")) { $("grid").checked = !$("grid").checked; draw(); saveSessionState(); }
  }
  if (e.key === "l" || e.key === "L") {
    if ($("labels")) { $("labels").checked = !$("labels").checked; draw(); saveSessionState(); }
  }
  if (e.shiftKey && (e.key === "T" || e.key === "t")) {
    e.preventDefault();
    toggleTheme();
    return;
  }
  if (!e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === "t" || e.key === "T")) {
    if ($("trail")) { $("trail").checked = !$("trail").checked; draw(); saveSessionState(); }
  }
  if (e.key === "b" || e.key === "B") {
    if ($("bones")) { $("bones").checked = !$("bones").checked; draw(); saveSessionState(); }
  }
  if (e.key === "d" || e.key === "D") {
    setDistanceVisible(!showDistance);
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (e.key === "a" || e.key === "A") {
      e.preventDefault();
      setAngleVisible(!showAngle);
      return;
    }
    if (e.key === "p" || e.key === "P") {
      e.preventDefault();
      if ($("modal-points") && !$("modal-points").hidden) closePointsModal();
      else openPointsModal();
      return;
    }
    if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      togglePinSelectedMarkers();
      return;
    }
    if (e.key === "s" || e.key === "S") {
      e.preventDefault();
      applyQuickSmoothFilter();
      return;
    }
    if (e.key === "k" || e.key === "K") {
      e.preventDefault();
      createSegmentFromSelected();
      return;
    }
    if (e.key === "e" || e.key === "E") {
      e.preventDefault();
      exportSelectedMarkersCsv();
      return;
    }
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "+" || e.key === "=")) {
    e.preventDefault();
    adjustMarkerSize(0.5);
    return;
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "-" || e.key === "_")) {
    e.preventDefault();
    adjustMarkerSize(-0.5);
    return;
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === "c" || e.key === "C")) {
    e.preventDefault();
    cycleMarkerColor();
    return;
  }
  if (e.key === "[" || e.key === "{") {
    e.preventDefault();
    setVideoOffset(videoFrameOffset - 1);
    return;
  }
  if (e.key === "]" || e.key === "}") {
    e.preventDefault();
    setVideoOffset(videoFrameOffset + 1);
    return;
  }
});

// Download utility
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function download(text, name, type) {
  downloadBlob(new Blob([text], { type }), name);
}

async function exportEditedC3D(customFilename = null) {
  if (!trial) {
    status("Load a trial before exporting C3D.", true);
    return;
  }
  if (!boot.server) {
    status("C3D export requires the local GUI session; CSV, BVH, Blender, and HTML remain available offline.", true);
    return;
  }
  const stem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = customFilename || `${stem}_edited.c3d`;
  status(`Encoding edited trial as C3D (${filename})...`);
  try {
    const response = await fetch("/api/export/c3d", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        trial: trial,
        filename: filename
      })
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || "Failed to export C3D.");
    }
    downloadBlob(await response.blob(), filename);
    status(`Saved ${filename} with all edited trajectories, virtual points, and transformations.`);
  } catch (error) {
    status(error.message, true);
  }
}

async function quickSaveCSV(customFilename = null) {
  if (!trial) {
    status("Load a trial before saving CSV.", true);
    return;
  }
  const stem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = customFilename || `${stem}_edited.csv`;
  if (!boot.server) {
    download(allTrajectoriesCsvText(), filename, "text/csv");
    status(`Saved ${filename}.`);
    return;
  }
  status(`Saving edited trajectories as CSV (${filename})...`);
  try {
    const response = await fetch("/api/export/csv", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        trial: trial,
        filename: filename
      })
    });
    if (!response.ok) {
      download(allTrajectoriesCsvText(), filename, "text/csv");
      status(`Saved ${filename}.`);
      return;
    }
    downloadBlob(await response.blob(), filename);
    status(`Saved ${filename} with all edited trajectories.`);
  } catch (error) {
    download(allTrajectoriesCsvText(), filename, "text/csv");
    status(`Saved ${filename}.`);
  }
}

async function saveAsFiles(formats) {
  if (!trial) {
    status("Load a trial before saving.", true);
    return;
  }
  const wantC3d = formats.includes("c3d");
  const wantCsv = formats.includes("csv");
  const want3d = formats.includes("3d");
  const wantVaila = formats.includes("vaila");

  const labels = [];
  if (wantC3d) labels.push("C3D");
  if (wantCsv) labels.push("CSV");
  if (want3d) labels.push("3D");
  if (wantVaila) labels.push(".vaila");
  const label = labels.join(" and ") || "Files";

  if (boot.server) {
    status(`Choose where to save the ${label}...`);
    try {
      const response = await fetch("/api/export/save_as", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          trial,
          formats,
          viewer_state: collectViewerState(),
          analyses: collectAnalysisResults()
        })
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        const names = [data.c3d, data.csv, data["3d"], data.vaila].filter(Boolean).map(path => path.split(/[/\\]/).pop());
        status(`Saved ${names.join(" and ")} in ${data.directory}`);
        return;
      }
      if (data.cancelled) {
        status("Save As cancelled.");
        return;
      }
    } catch (error) {
      // Fall through to browser download fallback
    }
  }

  // Browser download fallback
  const defaultStem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const stem = (window.prompt(`Save As (${label}) - enter filename stem:`, defaultStem) || "").trim();
  if (!stem) {
    status("Save As cancelled.");
    return;
  }
  if (wantC3d) {
    if (boot.server) {
      await exportEditedC3D(`${stem}.c3d`);
    } else {
      status("C3D export requires the local GUI session; CSV, 3D, and .vaila remain available offline.", true);
    }
  }
  if (wantCsv) {
    download(allTrajectoriesCsvText(), `${stem}.csv`, "text/csv");
  }
  if (want3d) {
    download(allTrajectoriesCsvText(), `${stem}.3d`, "text/plain");
  }
  if (wantVaila) {
    await saveVailaProject();
  }
  status(`Exported ${label} (${stem}).`);
}

async function saveAsC3D() {
  await saveAsFiles(["c3d"]);
}

if ($("action-save-as-c3d")) $("action-save-as-c3d").onclick = () => saveAsFiles(["c3d"]);
if ($("action-save-as-csv")) $("action-save-as-csv").onclick = () => saveAsFiles(["csv"]);
if ($("action-save-as-3d")) $("action-save-as-3d").onclick = () => saveAsFiles(["3d"]);
if ($("action-save-as-both")) $("action-save-as-both").onclick = () => saveAsFiles(["c3d", "csv"]);
if ($("action-export-c3d")) $("action-export-c3d").onclick = () => exportEditedC3D();
if ($("action-quick-save-csv")) $("action-quick-save-csv").onclick = () => quickSaveCSV();
if ($("action-save-vaila")) $("action-save-vaila").onclick = () => saveVailaProject();

function collectAnalysisResults() {
  const results = JSON.parse(JSON.stringify(analysisResults || {}));
  if (trial && trial.labels.length) {
    const markerA = Math.max(0, Number($("marker-a")?.value || 0));
    const markerB = Math.max(0, Number($("marker-b")?.value || 0));
    results.distance = {
      schema_version: 1,
      units: "m",
      rate_hz: trial.rate_hz,
      markers: [trial.labels[markerA], trial.labels[markerB]],
      values: distances.map(value => Number.isFinite(value) ? value : null)
    };
    results.angle = {
      schema_version: 1,
      units: "deg",
      rate_hz: trial.rate_hz,
      mode: angleMode,
      values: angles.map(value => Number.isFinite(value) ? value : null)
    };
  }
  return results;
}

async function analyzeOrientation() {
  if (!trial || !boot.server) {
    status("Orientation analysis requires a loaded trial in the local GUI.", true);
    return;
  }
  const markerAt = id => trial.labels[Number($(id)?.value || 0)];
  const origin = markerAt("orientation-origin");
  const xAxisPoint = markerAt("orientation-x-point");
  const xyPlanePoint = markerAt("orientation-plane-point");
  if (new Set([origin, xAxisPoint, xyPlanePoint]).size !== 3) {
    status("Orientation definition requires three distinct markers.", true);
    return;
  }
  const sequences = Array.from(document.querySelectorAll("#orientation-sequences input:checked"))
    .map(input => input.value);
  if (!sequences.length) {
    status("Select at least one Euler/Cardan sequence.", true);
    return;
  }
  status("Computing marker-frame quaternions and Euler/Cardan sequences...");
  try {
    const response = await fetch("/api/analyze/orientation", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        trial,
        origin,
        x_axis_point: xAxisPoint,
        xy_plane_point: xyPlanePoint,
        sequences
      })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Orientation analysis failed.");
    if (!Array.isArray(analysisResults.orientations)) analysisResults.orientations = [];
    const key = `${origin}|${xAxisPoint}|${xyPlanePoint}`;
    analysisResults.orientations = analysisResults.orientations.filter(
      item => `${item.definition.origin}|${item.definition.x_axis_point}|${item.definition.xy_plane_point}` !== key
    );
    analysisResults.orientations.push(result);
    if ($("orientation-status-badge")) {
      $("orientation-status-badge").textContent = `${sequences.length} sequences`;
      $("orientation-status-badge").style.color = "var(--accent)";
    }
    if ($("btn-export-analyses")) $("btn-export-analyses").disabled = false;
    saveSessionState();
    status(`Orientation saved: scalar-first wxyz quaternions plus ${sequences.join(", ")} Euler/Cardan angles.`);
  } catch (error) {
    status(error.message, true);
  }
}

function exportAnalysesJSON() {
  if (!trial) return;
  const content = {
    schema: "openbiomech-analyses",
    schema_version: 1,
    trial_name: trial.name,
    rate_hz: trial.rate_hz,
    analyses: collectAnalysisResults()
  };
  const stem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  download(JSON.stringify(content, null, 2) + "\n", `${stem}_analyses.json`, "application/json");
}

if ($("btn-analyze-orientation")) $("btn-analyze-orientation").onclick = analyzeOrientation;
if ($("btn-export-analyses")) $("btn-export-analyses").onclick = exportAnalysesJSON;
if ($("btn-attach-analysis")) $("btn-attach-analysis").onclick = () => $("file-analysis")?.click();
if ($("file-analysis")) {
  $("file-analysis").onchange = async () => {
    const file = $("file-analysis").files[0];
    if (!file) return;
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error("Analysis attachment exceeds 64 MiB.");
      const text = await file.text();
      const extension = file.name.toLowerCase().split(".").pop();
      let data;
      let kind = "analysis";
      if (extension === "json") {
        data = JSON.parse(text);
        if (data?.segments && data?.plate) {
          kind = "inverse_dynamics_input";
          if (boot.server) {
            const response = await fetch("/api/analyze/dynamics", {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${token}`,
                "Content-Type": "application/json"
              },
              body: text
            });
            const dynamics = await response.json();
            if (!response.ok) throw new Error(dynamics.error || "Inverse dynamics failed.");
            analysisResults.inverse_dynamics = {
              schema_version: 1,
              units: "SI",
              source: file.name,
              row_count: dynamics.row_count,
              csv: dynamics.csv
            };
          }
        }
        if (data?.analyses?.inverse_dynamics) kind = "inverse_dynamics_results";
      } else {
        data = text;
        const header = text.split(/\r?\n/, 1)[0];
        if (header.includes("Fx_N") && header.includes("Mx_Nm")) kind = "inverse_dynamics_results";
      }
      if (!Array.isArray(analysisResults.attachments)) analysisResults.attachments = [];
      analysisResults.attachments = analysisResults.attachments.filter(item => item.name !== file.name);
      analysisResults.attachments.push({
        name: file.name,
        kind,
        media_type: extension === "json" ? "application/json" : "text/csv",
        data
      });
      if ($("btn-export-analyses")) $("btn-export-analyses").disabled = false;
      status(`Attached ${file.name} (${kind}); it will be preserved in the .vaila project.`);
    } catch (error) {
      status(error.message, true);
    } finally {
      $("file-analysis").value = "";
    }
  };
}

async function saveVailaProject() {
  if (!trial) {
    status("Load a trial before saving a .vaila project.", true);
    return;
  }
  if (!boot.server) {
    status("Complete .vaila project save requires the local GUI session.", true);
    return;
  }
  const viewerState = collectViewerState();
  viewerState.raw_loaded_xyz = rawLoadedXYZ;
  viewerState.raw_force_plates = rawForcePlates;
  viewerState.layers = layers.filter(l => l.id !== activeLayerId).map(l => ({
    name: l.name,
    template: l.template,
    custom_template: l.customTemplate,
    visible: l.visible,
    color: l.color,
    offsetFrames: Number(l.offsetFrames) || 0,
    trimIn: l.trimIn,
    trimOut: l.trimOut,
    data: l.data,
  }));
  const activeSync = activeLayerObj();
  viewerState.activeLayerSync = activeSync
    ? { offsetFrames: Number(activeSync.offsetFrames) || 0, trimIn: activeSync.trimIn, trimOut: activeSync.trimOut }
    : null;
  status("Saving complete open .vaila project...");
  try {
    const response = await fetch("/api/export/vaila", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        trial,
        viewer_state: viewerState,
        analyses: collectAnalysisResults()
      })
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || "Failed to save .vaila project.");
    }
    const stem = (trial.name || "project").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
    downloadBlob(await response.blob(), `${stem}.vaila`);
    status(`Saved ${stem}.vaila with trial, processing state, analyses, analog channels, and source.`);
  } catch (error) {
    status(error.message, true);
  }
}

function loadVailaProject(project) {
  if (!project || !project.trial) throw new Error("Invalid .vaila project response.");
  load(project.trial);
  const state = project.viewer_state && typeof project.viewer_state === "object"
    ? project.viewer_state
    : {};
  if (Array.isArray(state.raw_loaded_xyz)) rawLoadedXYZ = state.raw_loaded_xyz;
  if (Array.isArray(state.raw_force_plates)) rawForcePlates = state.raw_force_plates;
  analysisResults = project.analyses && typeof project.analyses === "object"
    ? project.analyses
    : {};
  if ($("btn-export-analyses")) $("btn-export-analyses").disabled = false;
  if ($("orientation-status-badge") && Array.isArray(analysisResults.orientations)) {
    $("orientation-status-badge").textContent = `${analysisResults.orientations.length} saved`;
    $("orientation-status-badge").style.color = "var(--accent)";
  }
  const restorable = { ...state, trialName: trial.name };
  restoreSessionState(trial, restorable);
  saveSessionState();
  recomputeTrialXYZ();
  updateLCSUI();
  updateFilterUI();
  for (const saved of Array.isArray(state.layers) ? state.layers : []) {
    if (!saved || !saved.data || !Array.isArray(saved.data.labels) || !Array.isArray(saved.data.xyz)) continue;
    const layer = addLayer(saved.data, saved.template === "custom" ? "none" : saved.template);
    if (saved.template === "custom" && saved.custom_template) {
      layer.customTemplate = saved.custom_template;
      setLayerTemplate(layer, "custom");
    }
    layer.visible = saved.visible !== false;
    if (typeof saved.color === "string") layer.color = saved.color;
    restoreLayerSync(layer, saved);
  }
  if (activeLayerObj() && state.activeLayerSync) restoreLayerSync(activeLayerObj(), state.activeLayerSync);
  if (layers.length) {
    fit();
    renderLayersPanel();
  }
  status(`Project ${trial.name} reopened with processing state and saved analyses.`);
  restoreReferenceVideoState(state.referenceVideo);
}

function restoreLayerSync(layer, saved) {
  if (!layer || !saved || typeof saved !== "object") return;
  const num = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
  layer.offsetFrames = num(saved.offsetFrames) || 0;
  layer.trimIn = num(saved.trimIn);
  layer.trimOut = num(saved.trimOut);
}

if ($("action-save-vaila")) $("action-save-vaila").onclick = saveVailaProject;

function exportDistanceCsv() {
  if (!trial) {
    status("Load a trial before exporting distance CSV.", true);
    return;
  }
  const a = Math.max(0, Number($("marker-a") ? $("marker-a").value : 0));
  const b = Math.max(0, Number($("marker-b") ? $("marker-b").value : 0));
  const nameA = (trial.labels && trial.labels[a]) ? trial.labels[a] : `m${a}`;
  const nameB = (trial.labels && trial.labels[b]) ? trial.labels[b] : `m${b}`;
  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100.0;
  const rows = ["frame,time_s,distance_m"];
  distances.forEach((d, i) => {
    const t = (i / rate).toFixed(5);
    const dStr = Number.isFinite(d) ? d.toFixed(6) : "";
    rows.push(`${i},${t},${dStr}`);
  });
  const trialStem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const cleanA = String(nameA).replace(/[^a-zA-Z0-9_-]/g, "_");
  const cleanB = String(nameB).replace(/[^a-zA-Z0-9_-]/g, "_");
  download(rows.join("\n") + "\n", `${trialStem}_distance_${cleanA}_to_${cleanB}.csv`, "text/csv");
  status(`Exported distance CSV between "${nameA}" and "${nameB}" (${distances.length} frames).`);
}

function exportAngleCsv() {
  if (!trial) {
    status("Load a trial before exporting angle CSV.", true);
    return;
  }
  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100.0;
  const is3pt = angleMode === "3pt";
  const isAbs = angleMode === "abs";
  let modeDesc = "";
  let fileSuffix = "";

  if (is3pt) {
    const a = Math.max(0, Number($("angle-marker-a") ? $("angle-marker-a").value : 0));
    const b = Math.max(0, Number($("angle-marker-b") ? $("angle-marker-b").value : 1));
    const c = Math.max(0, Number($("angle-marker-c") ? $("angle-marker-c").value : 2));
    const nameA = (trial.labels && trial.labels[a]) ? trial.labels[a] : `m${a}`;
    const nameB = (trial.labels && trial.labels[b]) ? trial.labels[b] : `m${b}`;
    const nameC = (trial.labels && trial.labels[c]) ? trial.labels[c] : `m${c}`;
    modeDesc = `3-Pt Vertex (${nameA} - ${nameB} - ${nameC})`;
    fileSuffix = `angle_3pt_${nameA}_${nameB}_${nameC}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  } else if (isAbs) {
    const a = Math.max(0, Number($("angle-abs-a") ? $("angle-abs-a").value : 0));
    const b = Math.max(0, Number($("angle-abs-b") ? $("angle-abs-b").value : 1));
    const axis = $("angle-abs-axis") ? $("angle-abs-axis").value : "+Z";
    const nameA = (trial.labels && trial.labels[a]) ? trial.labels[a] : `m${a}`;
    const nameB = (trial.labels && trial.labels[b]) ? trial.labels[b] : `m${b}`;
    modeDesc = `Absolute SG (${nameA}->${nameB} vs ${axis})`;
    fileSuffix = `angle_abs_${nameA}_${nameB}_vs_${axis}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  } else {
    // 4pt
    const v1a = Math.max(0, Number($("angle-v1-a") ? $("angle-v1-a").value : 0));
    const v1b = Math.max(0, Number($("angle-v1-b") ? $("angle-v1-b").value : 1));
    const v2c = Math.max(0, Number($("angle-v2-c") ? $("angle-v2-c").value : 2));
    const v2d = Math.max(0, Number($("angle-v2-d") ? $("angle-v2-d").value : 3));
    const name1A = (trial.labels && trial.labels[v1a]) ? trial.labels[v1a] : `m${v1a}`;
    const name1B = (trial.labels && trial.labels[v1b]) ? trial.labels[v1b] : `m${v1b}`;
    const name2C = (trial.labels && trial.labels[v2c]) ? trial.labels[v2c] : `m${v2c}`;
    const name2D = (trial.labels && trial.labels[v2d]) ? trial.labels[v2d] : `m${v2d}`;
    modeDesc = `2 Vectors (${name1A}->${name1B} vs ${name2C}->${name2D})`;
    fileSuffix = `angle_4pt_${name1A}_${name1B}_to_${name2C}_${name2D}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  const rows = ["frame,time_s,angle_deg"];
  angles.forEach((ang, i) => {
    const t = (i / rate).toFixed(5);
    const aStr = Number.isFinite(ang) ? ang.toFixed(4) : "";
    rows.push(`${i},${t},${aStr}`);
  });
  const trialStem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  download(rows.join("\n") + "\n", `${trialStem}_${fileSuffix}.csv`, "text/csv");
  status(`Exported angle CSV: ${modeDesc} (${angles.length} frames).`);
}

function exportCombinedAnalysesCsv() {
  if (!trial) {
    status("Load a trial before exporting analyses CSV.", true);
    return;
  }
  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100.0;
  const rows = ["frame,time_s,distance_m,angle_deg"];
  const nFrames = trial.xyz ? trial.xyz.length : Math.max(distances.length, angles.length);
  for (let i = 0; i < nFrames; i++) {
    const t = (i / rate).toFixed(5);
    const d = distances[i];
    const a = angles[i];
    const dStr = Number.isFinite(d) ? d.toFixed(6) : "";
    const aStr = Number.isFinite(a) ? a.toFixed(4) : "";
    rows.push(`${i},${t},${dStr},${aStr}`);
  }
  const trialStem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  download(rows.join("\n") + "\n", `${trialStem}_analyses_combined.csv`, "text/csv");
  status(`Exported combined analyses CSV (${nFrames} frames: distance + angle).`);
}

function exportPlotCsv(plotId = "plot1") {
  if (!trial) {
    status("Load a trial before exporting plot CSV.", true);
    return;
  }
  const modeSelect = $(`${plotId}-mode`);
  const mode = modeSelect ? modeSelect.value : "distance";
  if (mode === "distance") {
    exportDistanceCsv();
  } else if (mode === "angle-dot-product") {
    exportAngleCsv();
  } else if (parseDerivMode(mode)) {
    exportPlottedSeriesCsv(mode, plotId === "plot2" ? 2 : 1);
  } else {
    exportSingleMarkerCSV(activeMarkerIndex);
  }
}

function saveStandaloneHtmlSnapshot() {
  if (!trial) return;
  const root = document.documentElement.cloneNode(true);
  root.setAttribute("data-theme", currentTheme);
  root.setAttribute("data-marker-size", String(markerSize));
  root.setAttribute("data-marker-color", markerColor);
  root.setAttribute("data-skeleton-color", skeletonColor);
  root.querySelector("#trial-data").textContent = JSON.stringify({ server: false, trial }).replace(/</g, "\\u003c");
  download("<!doctype html>\n" + root.outerHTML, "movement.html", "text/html");
}

// Drag & Drop File Handling
window.addEventListener("dragover", e => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
window.addEventListener("drop", async e => {
  e.preventDefault();
  const files = Array.from(e.dataTransfer.files || []);
  if (!files.length) return;

  const videoExts = ["mp4", "mov", "mkv", "avi", "webm", "m4v"];
  const mocapExts = ["c3d", "csv", "3d", "vaila", "json"];

  const mocapFile = files.find(f => {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    return mocapExts.includes(ext);
  });

  const videoFiles = files.filter(f => {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    return videoExts.includes(ext);
  });

  if (mocapFile) {
    await uploadFile(mocapFile);
  }

  if (videoFiles.length > 0) {
    loadVideoFiles(videoFiles);
  }
});

// File Upload Handler
function applyTrialRate() {
  if (!trial || !$("rate")) return;
  const rateHz = Number($("rate").value);
  if (!Number.isFinite(rateHz) || rateHz <= 0) {
    $("rate").value = String(trial.rate_hz);
    status("Sampling rate must be a finite positive value in Hz.", true);
    return;
  }
  if (Array.isArray(trial.analog) && trial.analog.length && Array.isArray(trial.analog[0])) {
    trial.analog_rate_hz = rateHz * trial.analog[0].length;
  }
  trial.rate_hz = rateHz;
  if (activeFilterConfig) recomputeTrialXYZ();
  $("meta").textContent = `${trial.xyz.length} frames · ${trial.labels.length} markers · ${trial.rate_hz} Hz · coordinates in meters`;
  measure();
  draw();
  saveSessionState();
  status(`Sampling rate applied: ${rateHz} Hz. Playback, time, filters, and exports now use this FPS.`);
}

function parseWideCsvClient(text, name, rateHz, units) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"));
  if (!lines.length) throw new Error("CSV file is empty.");
  let delim = ",";
  const first = lines[0];
  if (first.includes(";") && (first.match(/;/g) || []).length >= 2) delim = ";";
  else if (first.includes("\t")) delim = "\t";
  else if (!first.includes(",") && /\s{2,}/.test(first)) delim = /\s+/;

  const rawRows = lines.map(l => typeof delim === "string" ? l.split(delim).map(s => s.trim()) : l.split(delim).map(s => s.trim()));
  if (rawRows.length < 2) throw new Error("CSV file has no data rows.");

  let header = rawRows[0];
  let dataRows = rawRows.slice(1);

  if (dataRows.length > 0) {
    const sub = dataRows[0].map(s => s.toLowerCase());
    const xyzCount = sub.filter(s => s === "x" || s === "y" || s === "z").length;
    if (xyzCount >= 3 && xyzCount / Math.max(1, sub.filter(Boolean).length) > 0.5) {
      const newHeader = [];
      let curr = "";
      for (let i = 0; i < header.length; i++) {
        const h = header[i];
        const s = sub[i] || "";
        if (h && !h.startsWith("Unnamed:")) curr = h;
        if ((s === "x" || s === "y" || s === "z") && curr) newHeader.push(`${curr}_${s}`);
        else newHeader.push(h || s);
      }
      header = newHeader;
      dataRows = dataRows.slice(1);
    }
  }

  const markerAxes = {};
  const markerOrder = [];
  const bracketRe = /^(.*?)\s*[\[\(]([xyzXYZ])[\]\)]\s*$/;
  const sepRe = /^(.*)[_.:\s/-]([xyzXYZ])$/;
  const nosepRe = /^(.*?)([xyzXYZ])$/;

  for (let colIdx = 0; colIdx < header.length; colIdx++) {
    const col = header[colIdx];
    if (!col) continue;
    let mName = null, mAxis = null;
    let m = bracketRe.exec(col);
    if (m && m[1].trim()) { mName = m[1].trim(); mAxis = m[2].toLowerCase(); }
    else {
      m = sepRe.exec(col);
      if (m && m[1].trim()) { mName = m[1].trim(); mAxis = m[2].toLowerCase(); }
      else if (["x", "y", "z"].includes(col.toLowerCase())) { mName = "p1"; mAxis = col.toLowerCase(); }
      else {
        m = nosepRe.exec(col);
        if (m && m[1].trim()) { mName = m[1].trim(); mAxis = m[2].toLowerCase(); }
      }
    }
    if (mName && mAxis) {
      if (!markerAxes[mName]) {
        markerAxes[mName] = {};
        markerOrder.push(mName);
      }
      markerAxes[mName][mAxis] = colIdx;
    }
  }

  let validMarkers = markerOrder.filter(m => markerAxes[m].x !== undefined && markerAxes[m].y !== undefined && markerAxes[m].z !== undefined);
  if (!validMarkers.length) throw new Error("No 3D marker coordinate triplets (x, y, z) found in CSV.");

  if (validMarkers.every(m => /^p\d+$/i.test(m))) {
    validMarkers.sort((a, b) => parseInt(a.slice(1), 10) - parseInt(b.slice(1), 10));
  }

  const scale = units === "mm" ? 0.001 : (units === "cm" ? 0.01 : 1.0);
  const nFrames = dataRows.length;
  const nMarkers = validMarkers.length;
  const xyz = [];
  for (let f = 0; f < nFrames; f++) {
    const row = dataRows[f];
    const framePts = [];
    for (let m = 0; m < nMarkers; m++) {
      const marker = validMarkers[m];
      const cX = parseFloat(row[markerAxes[marker].x]);
      const cY = parseFloat(row[markerAxes[marker].y]);
      const cZ = parseFloat(row[markerAxes[marker].z]);
      if (Number.isFinite(cX) && Number.isFinite(cY) && Number.isFinite(cZ)) {
        framePts.push([cX * scale, cY * scale, cZ * scale]);
      } else {
        framePts.push(null);
      }
    }
    xyz.push(framePts);
  }

  return {
    name: name.replace(/\.[^.]+$/, ""),
    labels: validMarkers,
    rate_hz: rateHz,
    xyz: xyz,
    residuals: new Array(nFrames).fill(0).map(() => new Array(nMarkers).fill(0))
  };
}

async function uploadFile(file) {
  pause();
  status(`Uploading and parsing ${file.name}...`);
  if ($("file")) $("file").disabled = true;
  try {
    const params = new URLSearchParams({
      name: file.name,
      rate: $("rate") ? $("rate").value : "100",
      units: $("units") ? $("units").value : "m"
    });
    const response = await fetch(`/api/trial?${params}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/octet-stream"
      },
      body: file
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Failed to open file.");
    if (data.project) loadVailaProject(data.project);
    else load(data);
  } catch (error) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if ((ext === "csv" || ext === "3d") && (!token || error.message.includes("fetch") || error.message.includes("Failed to fetch") || error.message.includes("404") || error.message.includes("Session token required"))) {
      try {
        const text = await file.text();
        const units = $("units") ? $("units").value : "m";
        const rate = $("rate") ? Number($("rate").value) || 100 : 100;
        const trialData = parseWideCsvClient(text, file.name, rate, units);
        load(trialData);
        status(`Loaded "${file.name}" locally (${trialData.labels.length} markers, ${trialData.xyz.length} frames).`);
        return;
      } catch (clientErr) {
        status(`Failed to open file: ${clientErr.message}`, true);
        return;
      }
    }
    status(error.message, true);
  } finally {
    if ($("file")) {
      $("file").disabled = false;
      $("file").value = "";
    }
  }
}

// ── Layers ──────────────────────────────────────────────────────────────────
// Several trials share one scene. The active layer's data *is* `trial` (editing,
// plots, analyses and exports act on it); every other visible layer is drawn as a
// read-only overlay, time-synced to the active trial, with its own skeleton.

function layerTemplateObject(layer, name) {
  if (name === "vicon_squat") return VICON_SQUAT_TEMPLATE;
  if (name === "custom") return layer && layer.customTemplate ? layer.customTemplate : null;
  return embeddedTemplates[name] || null;
}

function setLayerTemplate(layer, name) {
  const tpl = layerTemplateObject(layer, name);
  layer.template = tpl ? name : "none";
  layer.skeletonPairs = resolveSkeletonPairs(tpl, layer.data.labels);
}

/** Active trial's template if it fits the labels, else the one template sized to them. */
function guessLayerTemplate(labels) {
  if (activeSkeletonTemplate !== "none" && activeSkeletonTemplate !== "custom"
    && resolveSkeletonPairs(layerTemplateObject(null, activeSkeletonTemplate), labels).length) {
    return activeSkeletonTemplate;
  }
  const sized = Object.entries(embeddedTemplates).filter(([, t]) =>
    Array.isArray(t.keypoints) && Number(t.num_keypoints || t.keypoints.length) === labels.length).map(([k]) => k);
  if (sized.length === 1) return sized[0];
  // Several templates share a size (e.g. MHR-70 variants): prefer the one curated in the main dropdown.
  const main = $("skeleton-template-select");
  const curated = main ? sized.filter(k => Array.from(main.options).some(o => o.value === k)) : [];
  return curated.length === 1 ? curated[0] : "none";
}

function makeLayer(data) {
  const layer = {
    id: nextLayerId++,
    name: data.name,
    data,
    template: "none",
    customTemplate: null,
    skeletonPairs: [],
    visible: true,
    color: LAYER_COLORS[layers.length % LAYER_COLORS.length],
    stash: null,
    // Time sync, in this layer's own frames (like video B sync): the layer shows
    // frame round(T * rate + offsetFrames) at shared time T. trimIn/trimOut
    // (inclusive, null = file start/end) hide it outside a window; non-destructive.
    offsetFrames: 0,
    trimIn: null,
    trimOut: null,
  };
  return layer;
}

/** Wrap the open trial as layer 0 the first time something is added beside it. */
function ensureActiveLayer() {
  if (!trial || layers.some(l => l.id === activeLayerId)) return;
  const layer = makeLayer(trial);
  layer.template = activeSkeletonTemplate;
  layer.customTemplate = loadedCustomTemplate;
  layers.push(layer);
  activeLayerId = layer.id;
}

function addLayer(data, template = null) {
  ensureActiveLayer();
  const layer = makeLayer(data);
  setLayerTemplate(layer, template || guessLayerTemplate(data.labels));
  layers.push(layer);
  fit();
  renderLayersPanel();
  status(`Layer "${data.name}" added (${data.labels.length} markers, ${data.xyz.length} frames, skeleton: ${layer.template}).`);
  return layer;
}

// ── Layer time sync ─────────────────────────────────────────────────────────
// One shared timeline T in seconds. A layer at rate r with offset o (its own
// frames) shows frame f = round(T * r + o); for the active trial T = (frame - o) / r.

function activeLayerObj() {
  return layers.find(l => l.id === activeLayerId) || null;
}

function layerRate(layer) {
  if (layer && layer.id === activeLayerId && trial) return trial.rate_hz;
  return layer && layer.data.rate_hz > 0 ? layer.data.rate_hz : 0;
}

function layerFrameCount(layer) {
  if (layer && layer.id === activeLayerId && trial) return trial.xyz.length;
  return layer ? layer.data.xyz.length : 0;
}

/** Inclusive [in, out] window of a layer, clamped to its frames. */
function layerRange(layer) {
  const n = layerFrameCount(layer);
  const last = Math.max(0, n - 1);
  const lo = Number.isFinite(layer && layer.trimIn) ? Math.min(last, Math.max(0, Math.round(layer.trimIn))) : 0;
  const hi = Number.isFinite(layer && layer.trimOut) ? Math.min(last, Math.max(lo, Math.round(layer.trimOut))) : last;
  return [lo, hi];
}

/** Shared time (s) of an active-trial frame. */
function sharedTime(f = frame) {
  if (!trial || !(trial.rate_hz > 0)) return 0;
  const a = activeLayerObj();
  return (f - (a ? Number(a.offsetFrames) || 0 : 0)) / trial.rate_hz;
}

/** Layer frame at the shared time, before the window check (may be out of range). */
function layerFrameRaw(layer) {
  return Math.round(sharedTime() * layerRate(layer) + (Number(layer.offsetFrames) || 0));
}

/** Overlay frame at the current shared time, or -1 outside the layer's window (hidden).
 * Static (1-frame) layers such as the field reference always show frame 0. */
function layerFrame(layer) {
  const n = layer.data.xyz.length;
  if (n <= 1 || !trial || !(trial.rate_hz > 0)) return 0;
  const f = layerFrameRaw(layer);
  const [lo, hi] = layerRange(layer);
  return f < lo || f > hi ? -1 : f;
}

/** Playback window of the active trial: its layer in/out, else the whole trial. */
function activePlayRange() {
  if (!trial) return [0, 0];
  const a = activeLayerObj();
  return a ? layerRange(a) : [0, trial.xyz.length - 1];
}

function fmtFrames(v) {
  const n = Number(v) || 0;
  return String(Math.round(n * 1000) / 1000);
}

function setLayerOffset(layer, value) {
  const v = Number(value);
  layer.offsetFrames = Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
  renderLayersPanel();
  draw();
}

function setLayerTrim(layer, which, value) {
  const n = layerFrameCount(layer);
  const v = value === "" || value === null || value === undefined ? null : Number(value);
  const clamped = Number.isFinite(v) ? Math.min(n - 1, Math.max(0, Math.round(v))) : null;
  if (which === "in") layer.trimIn = clamped;
  else layer.trimOut = clamped;
  if (layer.trimIn !== null && layer.trimOut !== null && layer.trimIn > layer.trimOut) {
    if (which === "in") layer.trimOut = layer.trimIn;
    else layer.trimIn = layer.trimOut;
  }
  if (layer.id === activeLayerId) {
    const [lo, hi] = layerRange(layer);
    if (frame < lo || frame > hi) frame = Math.min(hi, Math.max(lo, frame));
  }
  renderLayersPanel();
  draw();
}

/** Frame of this layer under the current shared time, clamped to its file. */
function layerCurrentFrame(layer) {
  if (layer.id === activeLayerId) return frame;
  return Math.min(layer.data.xyz.length - 1, Math.max(0, layerFrameRaw(layer)));
}

/** Shift every other layer so its in-point (or first frame) starts with the active one's. */
function alignLayerStarts() {
  const a = activeLayerObj();
  if (!a || !trial) {
    status("Add a layer first: alignment needs at least two trials.", true);
    return;
  }
  const t0 = sharedTime(layerRange(a)[0]);
  let moved = 0;
  for (const layer of layers) {
    if (layer === a || layer.data.xyz.length <= 1) continue;
    layer.offsetFrames = Math.round((layerRange(layer)[0] - t0 * layerRate(layer)) * 1000) / 1000;
    moved++;
  }
  renderLayersPanel();
  draw();
  status(`Aligned the start of ${moved} layer(s) with ${a.name}.`);
}

function updateLayerFrameReadouts() {
  for (const el of document.querySelectorAll(".layer-frame-readout")) {
    const layer = layers.find(l => String(l.id) === el.dataset.layerId);
    if (!layer) continue;
    if (layer.data.xyz.length <= 1) {
      el.textContent = "static";
      continue;
    }
    const f = layer.id === activeLayerId ? frame : layerFrame(layer);
    el.textContent = f < 0 ? "hidden" : `f ${f + 1}`;
    el.style.color = f < 0 ? "var(--text-muted)" : "";
  }
}

/** Resample one overlay layer to the active trial's rate on the server (markers only). */
async function resampleLayerToActive(layer) {
  if (!boot.server || !token) {
    status("Resampling needs the local GUI session (mkvis3d gui).", true);
    return;
  }
  const target = trial ? trial.rate_hz : 0;
  const source = layerRate(layer);
  if (!(target > 0) || !(source > 0) || layer.id === activeLayerId) return;
  if (Math.abs(target - source) < 1e-9) {
    status(`${layer.name} already runs at ${source} Hz.`);
    return;
  }
  const kind = $("layer-resample-kind") ? $("layer-resample-kind").value : "linear";
  const antialias = $("layer-resample-aa") ? $("layer-resample-aa").checked : true;
  status(`Resampling ${layer.name}: ${source} Hz -> ${target} Hz (${kind})...`);
  try {
    const response = await fetch("/api/resample_trial", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ trial: layer.data, rate_hz: target, kind, antialias }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "Resampling failed.");
    const ratio = target / source;
    const scaleFrame = v => (v === null || v === undefined ? null : Math.round(v * ratio));
    layer.data = body.trial;
    layer.name = body.trial.name;
    layer.offsetFrames = Math.round((Number(layer.offsetFrames) || 0) * ratio * 1000) / 1000;
    layer.trimIn = scaleFrame(layer.trimIn);
    layer.trimOut = scaleFrame(layer.trimOut);
    setLayerTemplate(layer, layer.template);
    renderLayersPanel();
    draw();
    const notes = (body.warnings || []).join(" ");
    status(`${layer.name}: ${body.trial.xyz.length} frames at ${target} Hz. Make it active to export it. ${notes}`.trim());
  } catch (error) {
    status(`${layer.name}: ${error.message}`, true);
  }
}

function overlayLayers() {
  return layers.filter(l => l.visible && l.id !== activeLayerId);
}

function drawLayerOverlays(targetCtx, w, h) {
  for (const layer of overlayLayers()) {
    const pts = layer.data.xyz[layerFrame(layer)] || [];
    drawSkeleton(pts, targetCtx, w, h, layer.skeletonPairs);
    drawSoccerFieldCurves(pts, targetCtx, w, h, { labels: layer.data.labels, template: layer.template });
    targetCtx.fillStyle = layer.color;
    const radius = Math.max(1.5, markerSize * 0.75);
    for (const p of pts) {
      if (!valid(p)) continue;
      const q = project(p, w, h);
      targetCtx.beginPath();
      targetCtx.arc(q[0], q[1], radius, 0, Math.PI * 2);
      targetCtx.fill();
    }
  }
}

function captureActiveLayerState(layer) {
  layer.template = activeSkeletonTemplate;
  layer.customTemplate = loadedCustomTemplate;
  layer.skeletonPairs = skeletonPairs;
  layer.stash = {
    customSegments,
    rawLoadedXYZ,
    currentLCS: { ...currentLCS },
    activeFilterConfig,
    skeletonByGroup: JSON.parse(JSON.stringify(skeletonByGroup)),
    markerSizeOverrides: { ...markerSizeOverrides },
    markerColorOverrides: { ...markerColorOverrides },
  };
}

function restoreActiveLayerState(layer) {
  const st = layer.stash;
  if (st) {
    customSegments = st.customSegments || [];
    if (st.rawLoadedXYZ) rawLoadedXYZ = st.rawLoadedXYZ;
    currentLCS = { ...st.currentLCS };
    activeFilterConfig = st.activeFilterConfig;
    if (st.markerSizeOverrides && typeof st.markerSizeOverrides === "object") {
      markerSizeOverrides = { ...st.markerSizeOverrides };
    }
    if (st.markerColorOverrides && typeof st.markerColorOverrides === "object") {
      markerColorOverrides = { ...st.markerColorOverrides };
    }
    recomputeTrialXYZ();
    updateLCSUI();
    updateFilterUI();
  }
  activeSkeletonTemplate = layer.template;
  loadedCustomTemplate = layer.customTemplate;
  if ($("skeleton-template-select")) $("skeleton-template-select").value = layer.template;
  if (st && st.skeletonByGroup && Object.keys(st.skeletonByGroup).length > 0) {
    skeletonByGroup = st.skeletonByGroup;
    rebuildSkeletonPairs();
    draw();
  } else if (layer.template === "none") {
    clearAllSkeletons();
    draw();
  } else {
    applySkeletonTemplate(layerTemplateObject(layer, layer.template));
  }
  updateApplyTargetBadge();
  syncMarkerSizeUI();
  syncMarkerColorUI();
}

async function activateLayer(id) {
  const target = layers.find(l => l.id === id);
  const current = layers.find(l => l.id === activeLayerId);
  if (!target || target === current) return;
  if (current) captureActiveLayerState(current);
  if (boot.server && token) {
    const params = new URLSearchParams({ name: target.data.name, from: current ? current.data.name : "" });
    try {
      await fetch(`/api/activate_layer?${params}`, { method: "POST", headers: { "Authorization": `Bearer ${token}` } });
    } catch (e) { /* export falls back to a template-less C3D */ }
  }
  const time = sharedTime();
  const oldRate = trial && trial.rate_hz > 0 ? trial.rate_hz : 0;
  const videoTime = refVideoFile && oldRate ? (frame + videoFrameOffset) / oldRate : null;
  const view = { yaw, pitch, zoom, pan: [...pan], center: [...center], span };
  activeLayerId = id;
  switchingLayer = true;
  try {
    load(target.data);
  } finally {
    switchingLayer = false;
  }
  restoreActiveLayerState(target);
  ({ yaw, pitch, zoom, span } = view);
  pan = view.pan;
  center = view.center;
  frame = Math.min(trial.xyz.length - 1, Math.max(0,
    Math.round(time * trial.rate_hz + (Number(target.offsetFrames) || 0))));
  // Keep the reference video on the same instant: its offset counts active-trial frames.
  if (videoTime !== null && trial.rate_hz > 0) setVideoOffset(videoTime * trial.rate_hz - frame);
  renderLayersPanel();
  draw();
  status(`Active layer: ${target.name}.`);
}

function removeLayer(id) {
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  if (layer.id === activeLayerId) {
    status("Make another layer active before removing this one.", true);
    return;
  }
  layers = layers.filter(l => l !== layer);
  if (layers.length === 1) {
    layers = [];
    activeLayerId = null;
  }
  fit();
  renderLayersPanel();
  status(`Layer "${layer.name}" removed.`);
}

function layerTemplateOptions() {
  const opts = [];
  const seen = new Set();
  const main = $("skeleton-template-select");
  if (main) {
    for (const o of main.options) {
      if (o.value === "custom") continue;
      opts.push([o.value, o.textContent]);
      seen.add(o.value);
    }
  }
  for (const key of Object.keys(embeddedTemplates)) {
    if (!seen.has(key)) opts.push([key, key]);
  }
  return opts;
}

function renderLayersPanel() {
  const section = $("layers-section");
  const list = $("layers-list");
  if (!section || !list) return;
  section.hidden = layers.length === 0;
  if ($("layer-count-badge")) $("layer-count-badge").textContent = `${layers.length} layers`;
  list.replaceChildren();
  const options = layerTemplateOptions();
  for (const layer of layers) {
    const isActive = layer.id === activeLayerId;
    const row = document.createElement("div");
    row.setAttribute("role", "listitem");
    row.className = "layer-row";
    row.style.cssText = "display:flex;align-items:center;gap:4px;margin-top:4px;font-size:11px;";

    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "active-layer";
    radio.checked = isActive;
    radio.title = "Make active layer";
    radio.setAttribute("aria-label", `Make ${layer.name} the active layer`);
    radio.onchange = () => activateLayer(layer.id);

    const vis = document.createElement("input");
    vis.type = "checkbox";
    vis.checked = layer.visible || isActive;
    vis.disabled = isActive;
    vis.title = "Show layer";
    vis.setAttribute("aria-label", `Show ${layer.name}`);
    vis.onchange = () => { layer.visible = vis.checked; draw(); };

    const color = document.createElement("input");
    color.type = "color";
    color.value = layer.color;
    color.title = "Overlay marker color";
    color.setAttribute("aria-label", `Marker color of ${layer.name}`);
    color.style.cssText = "width:20px;height:18px;padding:0;border:none;background:transparent;";
    color.oninput = () => { layer.color = color.value; draw(); };

    const name = document.createElement("span");
    name.textContent = layer.name;
    name.title = `${layer.name} · ${layer.data.labels.length} markers · ${layer.data.xyz.length} frames · ${layer.data.rate_hz} Hz`;
    name.style.cssText = `flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${isActive ? "font-weight:700;" : ""}`;

    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `Skeleton template of ${layer.name}`);
    sel.style.cssText = "max-width:96px;font-size:10px;";
    for (const [value, text] of options) {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      sel.appendChild(o);
    }
    const current = isActive ? activeSkeletonTemplate : layer.template;
    if (current === "custom") {
      const o = document.createElement("option");
      o.value = "custom";
      o.textContent = "Custom JSON";
      sel.appendChild(o);
    }
    sel.value = current;
    sel.onchange = () => {
      if (layer.id === activeLayerId) {
        if ($("skeleton-template-select")) $("skeleton-template-select").value = sel.value;
        loadSelectedSkeleton();
      } else {
        setLayerTemplate(layer, sel.value);
        draw();
      }
    };

    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "✕";
    del.title = "Remove layer";
    del.setAttribute("aria-label", `Remove ${layer.name}`);
    del.disabled = isActive;
    del.style.cssText = "padding:0 5px;font-size:10px;";
    del.onclick = () => removeLayer(layer.id);

    row.append(radio, vis, color, name, sel, del);
    list.appendChild(row);
    if (layer.data.xyz.length > 1) list.appendChild(layerSyncRow(layer, isActive));
  }
  updateLayerFrameReadouts();
}

function layerSyncRow(layer, isActive) {
  const row = document.createElement("div");
  row.className = "layer-sync-row";
  const mk = (tag, props) => Object.assign(document.createElement(tag), props);
  const step = d => {
    const b = mk("button", { type: "button", textContent: d > 0 ? `+${d}` : `${d}`, title: `Shift ${layer.name} by ${d} of its frames` });
    b.onclick = () => setLayerOffset(layer, (Number(layer.offsetFrames) || 0) + d);
    return b;
  };
  const off = mk("input", { type: "number", step: "any", value: fmtFrames(layer.offsetFrames), title: "Sync offset in this layer's frames (positive shows later frames)" });
  off.setAttribute("aria-label", `Sync offset of ${layer.name} in its frames`);
  off.onchange = () => setLayerOffset(layer, off.value);

  const trimInput = (which, label) => {
    const value = which === "in" ? layer.trimIn : layer.trimOut;
    const input = mk("input", { type: "number", step: "1", min: "1", max: String(layer.data.xyz.length),
      value: value === null ? "" : String(value + 1),
      placeholder: which === "in" ? "1" : String(layer.data.xyz.length),
      title: `${label} frame of ${layer.name} (1-based; empty = file ${which === "in" ? "start" : "end"})` });
    input.setAttribute("aria-label", `${label} frame of ${layer.name}`);
    input.onchange = () => setLayerTrim(layer, which, input.value === "" ? null : Number(input.value) - 1);
    const here = mk("button", { type: "button", textContent: which === "in" ? "⇤" : "⇥",
      title: `Set ${label.toLowerCase()} to the frame shown now` });
    here.onclick = () => setLayerTrim(layer, which, layerCurrentFrame(layer));
    return [mk("span", { textContent: label.toLowerCase() }), input, here];
  };

  const label = text => mk("span", { textContent: text, className: "layer-sync-label" });
  const line1 = mk("div", { className: "layer-sync-line" });
  line1.append(label("sync"), step(-10), step(-1), off, step(1), step(10));
  const [inLabel, inInput, inHere] = trimInput("in", "In");
  const [outLabel, outInput, outHere] = trimInput("out", "Out");
  inLabel.className = "layer-sync-label";
  const line2 = mk("div", { className: "layer-sync-line" });
  line2.append(inLabel, inInput, inHere, outLabel, outInput, outHere);
  const rate = layerRate(layer);
  const readout = mk("span", { className: "layer-frame-readout layer-sync-readout" });
  readout.dataset.layerId = String(layer.id);
  const line3 = mk("div", { className: "layer-sync-line" });
  line3.append(label(""), readout, mk("span", { textContent: `· ${Math.round(rate * 1000) / 1000} Hz` }));
  if (!isActive) {
    const target = trial ? trial.rate_hz : 0;
    const resample = mk("button", { type: "button", textContent: "⇄ fps", className: "layer-sync-push",
      title: `Resample ${layer.name} from ${rate} Hz to the active trial's ${target} Hz` });
    resample.disabled = !boot.server || !(target > 0) || Math.abs(rate - target) < 1e-9;
    resample.onclick = () => resampleLayerToActive(layer);
    line3.append(resample);
  }
  row.append(line1, line2, line3);
  return row;
}

async function fetchLayerPayload(file) {
  const params = new URLSearchParams({
    name: file.name,
    rate: $("rate") ? $("rate").value : "100",
    units: $("units") ? $("units").value : "m",
    layer: "1",
  });
  try {
    const response = await fetch(`/api/trial?${params}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/octet-stream" },
      body: file,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Failed to open ${file.name}.`);
    return data;
  } catch (error) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (!boot.server && (ext === "csv" || ext === "3d")) {
      const units = $("units") ? $("units").value : "m";
      const rate = $("rate") ? Number($("rate").value) || 100 : 100;
      return parseWideCsvClient(await file.text(), file.name, rate, units);
    }
    throw error;
  }
}

function fileExt(name) {
  return (String(name || "").split(".").pop() || "").toLowerCase();
}

async function addFilesAsLayers(files) {
  for (const file of files) {
    try {
      status(`Adding ${file.name} as a layer...`);
      addLayer(await fetchLayerPayload(file));
    } catch (error) {
      status(`${file.name}: ${error.message}`, true);
    }
  }
}

async function guessAndLoadSkeletonForTrial() {
  const guess = trial && activeSkeletonTemplate === "none" ? guessLayerTemplate(trial.labels) : "none";
  if (guess !== "none" && $("skeleton-template-select")) {
    $("skeleton-template-select").value = guess;
    await loadSelectedSkeleton();
  }
}

/**
 * Open and/or layer motion files.
 * replaceFirst=true (Open File): first file replaces the scene; rest become layers.
 * replaceFirst=false (Add Layers): first becomes base only if no trial; otherwise all are layers.
 */
async function openOrLayerFiles(fileList, { replaceFirst = false } = {}) {
  let files = Array.from(fileList || []);
  if (!files.length) return;

  const vailaFiles = files.filter(f => fileExt(f.name) === "vaila");
  if (vailaFiles.length && files.length > 1) {
    status("Opening .vaila project alone — multi-file mix with layers is not supported.", true);
    files = [vailaFiles[0]];
  }

  pause();
  if (replaceFirst) {
    await uploadFile(files[0]);
    await guessAndLoadSkeletonForTrial();
    await addFilesAsLayers(files.slice(1));
    return;
  }
  if (!trial) {
    await uploadFile(files[0]);
    await guessAndLoadSkeletonForTrial();
    await addFilesAsLayers(files.slice(1));
    return;
  }
  await addFilesAsLayers(files);
}

async function addLayerFiles(fileList) {
  await openOrLayerFiles(fileList, { replaceFirst: false });
}

async function openFiles(fileList) {
  await openOrLayerFiles(fileList, { replaceFirst: true });
}

async function addFieldReference() {
  try {
    const response = await fetch("/api/field_reference", { headers: sessionAuthHeaders() });
    if (!response.ok) throw new Error("Field reference needs the local GUI session.");
    const data = await response.json();
    if (!trial) {
      load(data);
      if ($("skeleton-template-select")) $("skeleton-template-select").value = "soccerfield_kiki49";
      await loadSelectedSkeleton();
      return;
    }
    if (layers.some(l => l.name === data.name)) {
      status("Soccer field reference is already loaded.");
      return;
    }
    addLayer(data, "soccerfield_kiki49");
  } catch (error) {
    status(error.message, true);
  }
}

if ($("action-add-layer-files")) $("action-add-layer-files").onclick = () => $("file-add-layers").click();
if ($("btn-layers-align-starts")) $("btn-layers-align-starts").onclick = alignLayerStarts;
if ($("file-add-layers")) {
  $("file-add-layers").onchange = async () => {
    const input = $("file-add-layers");
    await addLayerFiles(input.files);
    input.value = "";
  };
}
if ($("action-add-field-reference")) $("action-add-field-reference").onclick = addFieldReference;

if ($("file")) {
  $("file").onchange = async () => {
    const input = $("file");
    await openFiles(input.files);
    input.value = "";
  };
}

if ($("btn-apply-rate")) $("btn-apply-rate").onclick = applyTrialRate;
if ($("rate")) {
  $("rate").addEventListener("keydown", e => {
    if (e.key === "Enter" && trial) applyTrialRate();
  });
}

if ($("btn-welcome-select")) {
  $("btn-welcome-select").onclick = () => {
    if ($("file")) $("file").click();
  };
}

function initMarkerControls() {
  const slider = $("marker-size-slider");
  const btnInc = $("btn-inc-marker-size");
  const btnDec = $("btn-dec-marker-size");
  const btnCycle = $("btn-cycle-marker-color");
  const colorPicker = $("marker-color-custom");
  const btnReset = $("btn-reset-marker-style");
  const swatchesContainer = $("marker-color-swatches");

  if (slider) {
    slider.oninput = e => setMarkerSize(Number(e.target.value));
  }
  if (btnInc) btnInc.onclick = () => adjustMarkerSize(0.5);
  if (btnDec) btnDec.onclick = () => adjustMarkerSize(-0.5);
  if (btnCycle) btnCycle.onclick = cycleMarkerColor;
  if (btnReset) btnReset.onclick = resetMarkerStyle;
  if (colorPicker) {
    colorPicker.oninput = e => setMarkerColor(e.target.value, e.target.value);
  }

  // Populate color swatches
  if (swatchesContainer) {
    swatchesContainer.innerHTML = "";
    // Auto swatch (theme default)
    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = "color-swatch-btn" + (markerColor === "auto" ? " selected" : "");
    autoBtn.dataset.color = "auto";
    autoBtn.title = "Default (Theme Color)";
    autoBtn.style.background = currentTheme === "light" ? "#475569" : "#9bbed7";
    autoBtn.onclick = () => setMarkerColor("auto", "Default (Theme)");
    swatchesContainer.appendChild(autoBtn);

    // 11 predefined colors from viewc3d.py
    for (const item of MARKER_PALETTE) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "color-swatch-btn" + (markerColor === item.hex ? " selected" : "");
      btn.dataset.color = item.hex;
      btn.title = item.name;
      btn.style.background = item.hex;
      btn.onclick = () => setMarkerColor(item.hex, item.name);
      swatchesContainer.appendChild(btn);
    }
  }

  // View menu items
  if ($("action-cycle-marker-color")) $("action-cycle-marker-color").onclick = cycleMarkerColor;
  if ($("action-inc-marker-size")) $("action-inc-marker-size").onclick = () => adjustMarkerSize(0.5);
  if ($("action-dec-marker-size")) $("action-dec-marker-size").onclick = () => adjustMarkerSize(-0.5);
  if ($("action-reset-marker-style")) $("action-reset-marker-style").onclick = resetMarkerStyle;
}

function initVerticalSplitter() {
  const splitter = $("vertical-splitter");
  const container = $("windows-container");
  if (!splitter || !container) return;

  let isDragging = false;
  let startY = 0;
  let startHeight = 170;

  splitter.addEventListener("pointerdown", e => {
    isDragging = true;
    startY = e.clientY;
    splitter.classList.add("is-dragging");
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    const currentHeightStr = getComputedStyle(container).getPropertyValue("--plot-height").trim();
    startHeight = parseFloat(currentHeightStr) || 170;
    splitter.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  splitter.addEventListener("pointermove", e => {
    if (!isDragging) return;
    const dy = startY - e.clientY;
    const containerRect = container.getBoundingClientRect();
    const minHeight = 70;
    const maxHeight = Math.max(minHeight, containerRect.height - 100);
    const newHeight = Math.min(maxHeight, Math.max(minHeight, Math.round(startHeight + dy)));
    container.style.setProperty("--plot-height", `${newHeight}px`);
    resize();
  });

  const stopDrag = e => {
    if (isDragging) {
      isDragging = false;
      splitter.classList.remove("is-dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try { splitter.releasePointerCapture(e.pointerId); } catch (_) {}
      saveSessionState();
    }
  };

  splitter.addEventListener("pointerup", stopDrag);
  splitter.addEventListener("pointercancel", stopDrag);

  splitter.addEventListener("dblclick", () => {
    container.style.setProperty("--plot-height", "170px");
    resize();
    saveSessionState();
  });
}

// Drag handle between panel-3d and panel-video (layout-video preset only) —
// resizes --video-col-width, the mirror of initVerticalSplitter()'s
// --plot-height but along the column axis.
function initHorizontalSplitter() {
  const splitter = $("horizontal-splitter");
  const container = $("windows-container");
  if (!splitter || !container) return;

  let isDragging = false;
  let startX = 0;
  let startWidth = 420;

  splitter.addEventListener("pointerdown", e => {
    isDragging = true;
    startX = e.clientX;
    splitter.classList.add("is-dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const currentWidthStr = getComputedStyle(container).getPropertyValue("--video-col-width").trim();
    startWidth = parseFloat(currentWidthStr) || 420;
    splitter.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  splitter.addEventListener("pointermove", e => {
    if (!isDragging) return;
    const dx = startX - e.clientX;
    const containerRect = container.getBoundingClientRect();
    const minWidth = 220;
    const maxWidth = Math.max(minWidth, containerRect.width - 300);
    const newWidth = Math.min(maxWidth, Math.max(minWidth, Math.round(startWidth + dx)));
    container.style.setProperty("--video-col-width", `${newWidth}px`);
    resize();
  });

  const stopDrag = e => {
    if (isDragging) {
      isDragging = false;
      splitter.classList.remove("is-dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try { splitter.releasePointerCapture(e.pointerId); } catch (_) {}
      saveSessionState();
    }
  };

  splitter.addEventListener("pointerup", stopDrag);
  splitter.addEventListener("pointercancel", stopDrag);

  splitter.addEventListener("dblclick", () => {
    container.style.setProperty("--video-col-width", "420px");
    resize();
    saveSessionState();
  });
}

// Drag handle between #sidebar and #sidebar-toggle-rail — resizes
// --sidebar-width on #app-container. Device preference via localStorage
// (same pattern as mkvis3d_sidebar_visible), not project/session state.
function initSidebarSplitter() {
  const splitter = $("sidebar-splitter");
  const app = $("app-container");
  if (!splitter || !app) return;

  splitter.setAttribute("aria-valuemin", String(SIDEBAR_WIDTH_MIN));
  splitter.setAttribute("aria-valuemax", String(SIDEBAR_WIDTH_MAX));
  const current = parseFloat(getComputedStyle(app).getPropertyValue("--sidebar-width")) || SIDEBAR_WIDTH_DEFAULT;
  splitter.setAttribute("aria-valuenow", String(Math.round(current)));

  let isDragging = false;
  let startX = 0;
  let startWidth = SIDEBAR_WIDTH_DEFAULT;

  splitter.addEventListener("pointerdown", e => {
    if (splitter.hidden) return;
    isDragging = true;
    startX = e.clientX;
    splitter.classList.add("is-dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const currentWidthStr = getComputedStyle(app).getPropertyValue("--sidebar-width").trim();
    startWidth = parseFloat(currentWidthStr) || SIDEBAR_WIDTH_DEFAULT;
    splitter.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  splitter.addEventListener("pointermove", e => {
    if (!isDragging) return;
    const dx = e.clientX - startX;
    applySidebarWidth(startWidth + dx, false);
    resize();
  });

  const stopDrag = e => {
    if (isDragging) {
      isDragging = false;
      splitter.classList.remove("is-dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try { splitter.releasePointerCapture(e.pointerId); } catch (_) {}
      const currentWidthStr = getComputedStyle(app).getPropertyValue("--sidebar-width").trim();
      applySidebarWidth(parseFloat(currentWidthStr) || SIDEBAR_WIDTH_DEFAULT, true);
    }
  };

  splitter.addEventListener("pointerup", stopDrag);
  splitter.addEventListener("pointercancel", stopDrag);

  splitter.addEventListener("dblclick", () => {
    applySidebarWidth(SIDEBAR_WIDTH_DEFAULT, true);
    resize();
  });
}

// ============================================================================
// ============================================================================
// Reference System (LCS) & Signal Conditioning Module
// ============================================================================

const DIRECTION_VECTORS = {
  "+X": [1, 0, 0],
  "-X": [-1, 0, 0],
  "+Y": [0, 1, 0],
  "-Y": [0, -1, 0],
  "+Z": [0, 0, 1],
  "-Z": [0, 0, -1]
};

const REF_SYSTEM_PRESETS = {
  swap_xy: { x: "+Y", y: "+X", z: "+Z", label: "Left-Hand Rule (Swap X ↔ Y: Vicon/Blender)" },
  monocular_vaila: { x: "+X", y: "+Z", z: "-Y", label: "Monocular 3D (vailá: Left-Hand Rule)" },
  default_z: { x: "+X", y: "+Y", z: "+Z", label: "Standard Right-Hand (Z-Up)" },
  walkway_x: { x: "-Y", y: "+X", z: "+Z", label: "Walkway along X" },
  reverse_y: { x: "-X", y: "-Y", z: "+Z", label: "Reverse Walk (-Y)" },
  y_up: { x: "-X", y: "+Z", z: "+Y", label: "Y-Up (Vertical Y)" },
  x_up: { x: "+Y", y: "+Z", z: "+X", label: "X-Up (Vertical X)" }
};

const LCS_PRESETS = {
  isb_default: { ap: "+Y", axial: "+Z", label: "Standard ISB (+Z Up, +Y AP)" },
  vicon_left_hand: { ap: "+X", axial: "+Z", label: "Left-Hand Mocap (+Z Up, +X AP: Vicon/Blender)" },
  monocular_vaila: { ap: "+Z", axial: "-Y", label: "Monocular 3D (vailá: Left-Hand: -Y Up, +Z AP)" },
  y_up_bvh: { ap: "+Z", axial: "+Y", label: "BVH / Unity (+Y Up, +Z AP)" },
  y_up_threejs: { ap: "-Z", axial: "+Y", label: "Three.js (+Y Up, -Z AP)" },
  x_up: { ap: "+Y", axial: "+X", label: "X-Up (+X Up, +Y AP)" },
  walkway_x: { ap: "+X", axial: "+Z", label: "Walkway X (+Z Up, +X AP)" },
  reverse_walkway: { ap: "-Y", axial: "+Z", label: "Reverse Walk (-Y AP)" }
};

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

function vectorToDirectionKey(vec) {
  if (!vec) return null;
  for (const [name, v] of Object.entries(DIRECTION_VECTORS)) {
    if (Math.abs(v[0] - vec[0]) < 1e-4 &&
        Math.abs(v[1] - vec[1]) < 1e-4 &&
        Math.abs(v[2] - vec[2]) < 1e-4) {
      return name;
    }
  }
  return null;
}

function computeReferenceSystemMatrix(xKey, yKey, zKey) {
  const vx = DIRECTION_VECTORS[xKey];
  const vy = DIRECTION_VECTORS[yKey];
  const vz = DIRECTION_VECTORS[zKey];
  if (!vx || !vy || !vz) {
    return { valid: false, error: "Invalid vector direction specified." };
  }
  const R = [vx, vy, vz];
  const det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) -
              R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) +
              R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);

  if (Math.abs(det) < 1e-4) {
    return { valid: false, R, det, error: "Axes are not independent (select 3 distinct axes)." };
  }
  return { valid: true, R, det };
}

function computeLCSMatrix(apKey, axialKey) {
  const v_ap = DIRECTION_VECTORS[apKey];
  const v_axial = DIRECTION_VECTORS[axialKey];
  if (!v_ap || !v_axial) {
    return { valid: false, error: "Invalid vector direction specified." };
  }
  const dot = dot3(v_ap, v_axial);
  if (Math.abs(dot) > 1e-4) {
    return { valid: false, error: `AP direction (${apKey}) and Axial direction (${axialKey}) must be orthogonal.` };
  }
  const v_ml = cross3(v_ap, v_axial);
  let mlName = "?";
  for (const [name, vec] of Object.entries(DIRECTION_VECTORS)) {
    if (Math.abs(vec[0] - v_ml[0]) < 1e-4 &&
        Math.abs(vec[1] - v_ml[1]) < 1e-4 &&
        Math.abs(vec[2] - v_ml[2]) < 1e-4) {
      mlName = name;
      break;
    }
  }

  const R = [v_ml, v_ap, v_axial];
  const det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) -
              R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) +
              R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);

  return { valid: true, R, mlName, det };
}

function applyReferenceSystemToXYZ(xyz, R, translation = [0, 0, 0]) {
  const nFrames = xyz.length;
  const out = new Array(nFrames);
  const r00 = R[0][0], r01 = R[0][1], r02 = R[0][2];
  const r10 = R[1][0], r11 = R[1][1], r12 = R[1][2];
  const r20 = R[2][0], r21 = R[2][1], r22 = R[2][2];
  const tx = translation[0] || 0;
  const ty = translation[1] || 0;
  const tz = translation[2] || 0;

  for (let f = 0; f < nFrames; f++) {
    const framePts = xyz[f];
    const nMarkers = framePts.length;
    const newPts = new Array(nMarkers);
    for (let m = 0; m < nMarkers; m++) {
      const p = framePts[m];
      if (p && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])) {
        const x = p[0], y = p[1], z = p[2];
        newPts[m] = [
          r00 * x + r01 * y + r02 * z + tx,
          r10 * x + r11 * y + r12 * z + ty,
          r20 * x + r21 * y + r22 * z + tz
        ];
      } else {
        newPts[m] = null;
      }
    }
    out[f] = newPts;
  }
  return out;
}

function applyLCSToXYZ(xyz, R) {
  return applyReferenceSystemToXYZ(xyz, R, [0, 0, 0]);
}

// ---------------------------------------------------------------------------
// 1D Signal Processing Algorithms (Pure JavaScript, Zero External CDN)
// ---------------------------------------------------------------------------

function gapFill1D(series, method = "linear", maxGap = 0) {
  const n = series.length;
  const out = series.slice();
  let i = 0;
  while (i < n) {
    if (out[i] !== null && Number.isFinite(out[i])) {
      i++;
      continue;
    }
    const gapStart = i;
    while (i < n && (out[i] === null || !Number.isFinite(out[i]))) {
      i++;
    }
    const gapEnd = i - 1;
    const gapLen = gapEnd - gapStart + 1;

    const i0 = gapStart - 1;
    const i1 = gapEnd + 1;
    const hasLeft = i0 >= 0 && out[i0] !== null && Number.isFinite(out[i0]);
    const hasRight = i1 < n && out[i1] !== null && Number.isFinite(out[i1]);

    if (maxGap > 0 && gapLen > maxGap) {
      continue;
    }
    if (!hasLeft && !hasRight) {
      continue;
    }
    if (!hasLeft) {
      for (let k = gapStart; k <= gapEnd; k++) out[k] = out[i1];
      continue;
    }
    if (!hasRight) {
      for (let k = gapStart; k <= gapEnd; k++) out[k] = out[i0];
      continue;
    }

    const y0 = out[i0], y1 = out[i1];
    const dx = i1 - i0;

    if (method === "nearest") {
      const mid = (i0 + i1) / 2;
      for (let k = gapStart; k <= gapEnd; k++) {
        out[k] = k < mid ? y0 : y1;
      }
    } else if (method === "cubic" && i0 > 0 && i1 < n - 1) {
      const prevIdx = i0 > 0 && Number.isFinite(out[i0 - 1]) ? i0 - 1 : i0;
      const nextIdx = i1 < n - 1 && Number.isFinite(out[i1 + 1]) ? i1 + 1 : i1;
      const m0 = (out[i1] - out[prevIdx]) / Math.max(1, i1 - prevIdx);
      const m1 = (out[nextIdx] - out[i0]) / Math.max(1, nextIdx - i0);

      for (let k = gapStart; k <= gapEnd; k++) {
        const t = (k - i0) / dx;
        const t2 = t * t;
        const t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        out[k] = h00 * y0 + h10 * dx * m0 + h01 * y1 + h11 * dx * m1;
      }
    } else {
      // Linear default. Also covers method === "kalman": vailá's own
      // apply_interpolation_1d() treats "kalman" as a lightweight linear
      // fallback for gap-filling (full Kalman only runs in its smoothing
      // path, see kalmanFilter1D below) — mirrored here intentionally.
      for (let k = gapStart; k <= gapEnd; k++) {
        const t = (k - i0) / dx;
        out[k] = y0 + t * (y1 - y0);
      }
    }
  }
  return out;
}

function hampelFilter1D(series, windowSize = 7, nSigmas = 3.0) {
  const n = series.length;
  const out = series.slice();
  const half = Math.floor(windowSize / 2);

  for (let i = 0; i < n; i++) {
    if (out[i] === null || !Number.isFinite(out[i])) continue;
    const windowVals = [];
    const wStart = Math.max(0, i - half);
    const wEnd = Math.min(n - 1, i + half);
    for (let k = wStart; k <= wEnd; k++) {
      if (series[k] !== null && Number.isFinite(series[k])) {
        windowVals.push(series[k]);
      }
    }
    if (windowVals.length < 3) continue;
    windowVals.sort((a, b) => a - b);
    const midIdx = Math.floor(windowVals.length / 2);
    const med = windowVals.length % 2 === 1
      ? windowVals[midIdx]
      : (windowVals[midIdx - 1] + windowVals[midIdx]) / 2;

    const diffs = windowVals.map(v => Math.abs(v - med)).sort((a, b) => a - b);
    const mad = diffs.length % 2 === 1
      ? diffs[midIdx]
      : (diffs[midIdx - 1] + diffs[midIdx]) / 2;

    const threshold = 1.4826 * nSigmas * Math.max(mad, 1e-6);
    if (Math.abs(series[i] - med) > threshold) {
      out[i] = med;
    }
  }
  return out;
}

function medianFilter1D(series, windowSize = 5) {
  const n = series.length;
  const filled = gapFill1D(series, "nearest", 0);
  const out = new Array(n);
  const half = Math.floor(windowSize / 2);

  for (let i = 0; i < n; i++) {
    const vals = [];
    const wStart = Math.max(0, i - half);
    const wEnd = Math.min(n - 1, i + half);
    for (let k = wStart; k <= wEnd; k++) {
      vals.push(filled[k]);
    }
    vals.sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    out[i] = vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  }
  return out;
}

function movingAverage1D(series, windowSize = 5) {
  const n = series.length;
  const filled = gapFill1D(series, "nearest", 0);
  const out = new Array(n);
  const half = Math.floor(windowSize / 2);

  for (let i = 0; i < n; i++) {
    let sum = 0, count = 0;
    const wStart = Math.max(0, i - half);
    const wEnd = Math.min(n - 1, i + half);
    for (let k = wStart; k <= wEnd; k++) {
      sum += filled[k];
      count++;
    }
    out[i] = sum / count;
  }
  return out;
}

function butterworthLowpassZeroPhase(series, fs, cutoff = 6.0) {
  const n = series.length;
  if (n < 6) return series.slice();

  // Gap-fill NaNs linearly before filtering to avoid boundary explosion
  const filled = gapFill1D(series, "linear", 0);

  const nyq = 0.5 * fs;
  const fcClamped = Math.max(0.1, Math.min(cutoff, nyq * 0.95));
  const wa = Math.tan(Math.PI * fcClamped / fs);

  const a0 = 1.0 + Math.SQRT2 * wa + wa * wa;
  const b0 = (wa * wa) / a0;
  const b1 = 2.0 * b0;
  const b2 = b0;
  const a1 = 2.0 * (wa * wa - 1.0) / a0;
  const a2 = (1.0 - Math.SQRT2 * wa + wa * wa) / a0;

  // Odd reflection padding
  const pad = Math.min(30, n - 1);
  const totalLen = n + 2 * pad;
  const padded = new Float64Array(totalLen);

  for (let i = 0; i < pad; i++) {
    padded[i] = 2 * filled[0] - filled[pad - i];
  }
  for (let i = 0; i < n; i++) {
    padded[pad + i] = filled[i];
  }
  for (let i = 0; i < pad; i++) {
    padded[pad + n + i] = 2 * filled[n - 1] - filled[n - 2 - i];
  }

  // Forward pass
  const forward = new Float64Array(totalLen);
  for (let i = 0; i < totalLen; i++) {
    const x0 = padded[i];
    const x1 = i > 0 ? padded[i - 1] : padded[0];
    const x2 = i > 1 ? padded[i - 2] : padded[0];
    const y1 = i > 0 ? forward[i - 1] : padded[0];
    const y2 = i > 1 ? forward[i - 2] : padded[0];
    forward[i] = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
  }

  // Backward pass
  const backward = new Float64Array(totalLen);
  for (let i = totalLen - 1; i >= 0; i--) {
    const x0 = forward[i];
    const x1 = i < totalLen - 1 ? forward[i + 1] : forward[totalLen - 1];
    const x2 = i < totalLen - 2 ? forward[i + 2] : forward[totalLen - 1];
    const y1 = i < totalLen - 1 ? backward[i + 1] : forward[totalLen - 1];
    const y2 = i < totalLen - 2 ? backward[i + 2] : forward[totalLen - 1];
    backward[i] = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
  }

  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = backward[pad + i];
  }
  return out;
}

// Solve a small dense linear system A*x = b via Gaussian elimination with
// partial pivoting. Only used for Savitzky-Golay coefficient generation
// (matrix size = polyorder+1, typically 3-5), so no need for a general
// numerical library.
function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map(row => row.slice());
  const v = b.slice();
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (piv !== col) {
      [M[col], M[piv]] = [M[piv], M[col]];
      [v[col], v[piv]] = [v[piv], v[col]];
    }
    const pivotVal = M[col][col] || 1e-12;
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / pivotVal;
      for (let c = col; c < n; c++) M[r][c] -= factor * M[col][c];
      v[r] -= factor * v[col];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = v[r];
    for (let c = r + 1; c < n; c++) sum -= M[r][c] * x[c];
    x[r] = sum / (M[r][r] || 1e-12);
  }
  return x;
}

// Least-squares Savitzky-Golay smoothing coefficients for the centre point
// of a symmetric window [-halfWindow, +halfWindow], fitting a polynomial of
// the given order (standard formula: c = X (X^T X)^-1 e0, evaluated at 0).
function savgolCoeffs(halfWindow, polyorder) {
  const m = 2 * halfWindow + 1;
  const p = polyorder + 1;
  const XtX = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xt = Array.from({ length: p }, () => new Array(m).fill(0));
  for (let row = 0; row < m; row++) {
    const i = row - halfWindow;
    let val = 1;
    const powers = new Array(p);
    for (let k = 0; k < p; k++) {
      powers[k] = val;
      val *= i;
    }
    for (let a = 0; a < p; a++) {
      Xt[a][row] = powers[a];
      for (let b = 0; b < p; b++) XtX[a][b] += powers[a] * powers[b];
    }
  }
  const e0 = new Array(p).fill(0);
  e0[0] = 1;
  const y = solveLinearSystem(XtX, e0);
  const coeffs = new Array(m);
  for (let row = 0; row < m; row++) {
    let s = 0;
    for (let a = 0; a < p; a++) s += y[a] * Xt[a][row];
    coeffs[row] = s;
  }
  return coeffs;
}

// Savitzky-Golay smoothing (vailá reference: interp_smooth_core.savgol_smooth,
// scipy.signal.savgol_filter). Zero-phase FIR: fits a local polynomial of
// `polyorder` in a symmetric window and evaluates it at the centre frame.
// Odd-reflection padding at the edges mirrors butterworthLowpassZeroPhase.
function savgolFilter1D(series, windowLength = 7, polyorder = 3) {
  const n = series.length;
  if (n < 3) return series.slice();

  let win = Math.min(windowLength, n % 2 === 0 ? n - 1 : n);
  if (win < 3) win = 3;
  if (win % 2 === 0) win += 1;
  const half = Math.floor(win / 2);
  const order = Math.max(1, Math.min(polyorder, win - 1));

  const filled = gapFill1D(series, "linear", 0);

  const totalLen = n + 2 * half;
  const padded = new Array(totalLen);
  for (let i = 0; i < half; i++) padded[i] = 2 * filled[0] - filled[half - i];
  for (let i = 0; i < n; i++) padded[half + i] = filled[i];
  for (let i = 0; i < half; i++) padded[half + n + i] = 2 * filled[n - 1] - filled[n - 2 - i];

  const coeffs = savgolCoeffs(half, order);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < win; k++) sum += coeffs[k] * padded[i + k];
    out[i] = sum;
  }
  return out;
}

// LOWESS smoothing (vailá reference: interp_smooth_core.lowess_smooth,
// statsmodels.nonparametric.smoothers_lowess.lowess). Locally weighted
// linear regression with `iterations` bisquare robustifying passes, same
// frac/it parameterization as the reference (frames are uniformly spaced,
// so the neighbor window is contiguous in index space).
function lowessFilter1D(series, frac = 0.3, iterations = 3) {
  const n = series.length;
  if (n < 3) return series.slice();
  const filled = gapFill1D(series, "linear", 0);
  const k = Math.max(2, Math.min(n, Math.round(frac * n)));

  let robustness = new Array(n).fill(1);
  let fitted = filled.slice();
  const passes = Math.max(1, iterations);

  for (let pass = 0; pass < passes; pass++) {
    const next = new Array(n);
    for (let i = 0; i < n; i++) {
      let lo = Math.max(0, i - Math.floor(k / 2));
      let hi = Math.min(n - 1, lo + k - 1);
      lo = Math.max(0, hi - k + 1);

      let maxDist = 1e-9;
      for (let j = lo; j <= hi; j++) maxDist = Math.max(maxDist, Math.abs(j - i));

      let sw = 0, swx = 0, swy = 0, swxx = 0, swxy = 0;
      for (let j = lo; j <= hi; j++) {
        const d = Math.abs(j - i) / maxDist;
        const tri = d < 1 ? Math.pow(1 - d * d * d, 3) : 0;
        const w = tri * robustness[j];
        const x = j - i;
        sw += w; swx += w * x; swy += w * filled[j];
        swxx += w * x * x; swxy += w * x * filled[j];
      }

      const denom = sw * swxx - swx * swx;
      if (sw <= 1e-9) {
        next[i] = filled[i];
      } else if (Math.abs(denom) < 1e-12) {
        next[i] = swy / sw;
      } else {
        const b = (sw * swxy - swx * swy) / denom;
        const a = (swy - b * swx) / sw;
        next[i] = a; // linear fit evaluated at local x = 0 (i.e. at frame i)
      }
    }
    fitted = next;

    if (pass < passes - 1) {
      const residuals = fitted.map((v, i) => Math.abs(filled[i] - v));
      const sorted = residuals.slice().sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const medAbs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      const s = Math.max(6 * medAbs, 1e-9);
      robustness = residuals.map(r => {
        const u = r / s;
        return u < 1 ? Math.pow(1 - u * u, 2) : 0;
      });
    }
  }
  return fitted;
}

// Minimal 2x2 matrix helpers for kalmanFilter1D's constant-velocity model.
function mat2mul(A, B) {
  return [
    [A[0][0] * B[0][0] + A[0][1] * B[1][0], A[0][0] * B[0][1] + A[0][1] * B[1][1]],
    [A[1][0] * B[0][0] + A[1][1] * B[1][0], A[1][0] * B[0][1] + A[1][1] * B[1][1]],
  ];
}
function mat2add(A, B) {
  return [[A[0][0] + B[0][0], A[0][1] + B[0][1]], [A[1][0] + B[1][0], A[1][1] + B[1][1]]];
}
function mat2sub(A, B) {
  return [[A[0][0] - B[0][0], A[0][1] - B[0][1]], [A[1][0] - B[1][0], A[1][1] - B[1][1]]];
}
function mat2transpose(A) {
  return [[A[0][0], A[1][0]], [A[0][1], A[1][1]]];
}
function mat2inv(A) {
  const det = A[0][0] * A[1][1] - A[0][1] * A[1][0];
  const d = Math.abs(det) < 1e-12 ? 1e-12 : det;
  return [[A[1][1] / d, -A[0][1] / d], [-A[1][0] / d, A[0][0] / d]];
}

// Kalman smoothing (vailá reference: interp_smooth_split.kalman_smooth).
// Constant-velocity 1D state [position, velocity], forward filter pass
// followed by an RTS backward smoother pass (equivalent in shape to
// pykalman's kf.em(...).smooth(...), minus the EM covariance re-estimation
// — fixed process/measurement noise keeps this dependency-free). The final
// alpha blend against the input mirrors vailá's own blending step, which
// tempers overshoot on sharp direction changes in marker trajectories.
function kalmanFilter1D(series, processNoise = 0.1, measurementNoise = 0.1) {
  const n = series.length;
  if (n < 2) return series.slice();
  const filled = gapFill1D(series, "linear", 0);

  const F = [[1, 1], [0, 1]];
  const Ft = [[1, 0], [1, 1]];
  const Q = [[processNoise, 0], [0, processNoise]];
  const R = measurementNoise;

  const xPred = new Array(n), pPred = new Array(n);
  const xFilt = new Array(n), pFilt = new Array(n);

  let x = [filled[0], 0];
  let P = [[1, 0], [0, 1]];
  xFilt[0] = x; pFilt[0] = P; xPred[0] = x; pPred[0] = P;

  for (let k = 1; k < n; k++) {
    const xp = [F[0][0] * x[0] + F[0][1] * x[1], F[1][0] * x[0] + F[1][1] * x[1]];
    const Pp = mat2add(mat2mul(mat2mul(F, P), Ft), Q);

    const innov = filled[k] - xp[0]; // H = [1, 0]
    const S = Pp[0][0] + R;
    const K0 = Pp[0][0] / S;
    const K1 = Pp[1][0] / S;
    const xf = [xp[0] + K0 * innov, xp[1] + K1 * innov];
    const Pf = [
      [(1 - K0) * Pp[0][0], (1 - K0) * Pp[0][1]],
      [Pp[1][0] - K1 * Pp[0][0], Pp[1][1] - K1 * Pp[0][1]],
    ];

    xPred[k] = xp; pPred[k] = Pp;
    xFilt[k] = xf; pFilt[k] = Pf;
    x = xf; P = Pf;
  }

  const xSmooth = new Array(n);
  const pSmooth = new Array(n);
  xSmooth[n - 1] = xFilt[n - 1];
  pSmooth[n - 1] = pFilt[n - 1];

  for (let k = n - 2; k >= 0; k--) {
    const C = mat2mul(mat2mul(pFilt[k], Ft), mat2inv(pPred[k + 1]));
    const dx = [xSmooth[k + 1][0] - xPred[k + 1][0], xSmooth[k + 1][1] - xPred[k + 1][1]];
    xSmooth[k] = [
      xFilt[k][0] + C[0][0] * dx[0] + C[0][1] * dx[1],
      xFilt[k][1] + C[1][0] * dx[0] + C[1][1] * dx[1],
    ];
    const dP = mat2sub(pSmooth[k + 1], pPred[k + 1]);
    pSmooth[k] = mat2add(pFilt[k], mat2mul(mat2mul(C, dP), mat2transpose(C)));
  }

  const alpha = 0.7;
  const out = new Array(n);
  for (let k = 0; k < n; k++) {
    out[k] = alpha * xSmooth[k][0] + (1 - alpha) * filled[k];
  }
  return out;
}

// NOTE: GCV smoothing splines and ARIMA smoothing (also present in vailá's
// interp_smooth_split.py) are intentionally not offered here — they add
// significant implementation cost in dependency-free JS for little gain
// over Butterworth/Savitzky-Golay on marker trajectories. For spline-based
// analysis, see openbiomech/biomech_math/splines.py (GCV smoothing splines,
// server/Python side).
function processSeries1D(series, fs, options) {
  let cur = series.slice();
  if (options.hampel) {
    cur = hampelFilter1D(cur, options.hampelWindow || 7, options.hampelSigmas || 3.0);
  }
  if (options.interp && options.interp !== "none") {
    cur = gapFill1D(cur, options.interp, options.maxGap || 0);
  }
  if (options.smooth === "butterworth") {
    cur = butterworthLowpassZeroPhase(cur, fs, options.cutoff || 6.0);
  } else if (options.smooth === "moving_average") {
    cur = movingAverage1D(cur, options.windowSize || 5);
  } else if (options.smooth === "median") {
    cur = medianFilter1D(cur, options.windowSize || 5);
  } else if (options.smooth === "savgol") {
    cur = savgolFilter1D(cur, options.windowSize || 7, options.sgPolyorder || 3);
  } else if (options.smooth === "lowess") {
    cur = lowessFilter1D(cur, options.lowessFrac || 0.3, 3);
  } else if (options.smooth === "kalman") {
    cur = kalmanFilter1D(cur, 0.1, 0.1);
  }
  return cur;
}

function applyFilterToXYZ(xyz, fs, config) {
  const nFrames = xyz.length;
  if (nFrames === 0) return xyz;
  const nMarkers = xyz[0].length;
  const out = new Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    out[f] = new Array(nMarkers);
  }

  const markersToProcess = [];
  if (config.scope === "active" && activeMarkerIndex >= 0 && activeMarkerIndex < nMarkers) {
    markersToProcess.push(activeMarkerIndex);
  } else {
    for (let m = 0; m < nMarkers; m++) markersToProcess.push(m);
  }

  for (let m = 0; m < nMarkers; m++) {
    if (!markersToProcess.includes(m)) {
      for (let f = 0; f < nFrames; f++) {
        const p = xyz[f][m];
        out[f][m] = p ? [p[0], p[1], p[2]] : null;
      }
    }
  }

  for (const m of markersToProcess) {
    const xRaw = new Array(nFrames);
    const yRaw = new Array(nFrames);
    const zRaw = new Array(nFrames);
    for (let f = 0; f < nFrames; f++) {
      const p = xyz[f][m];
      if (p && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])) {
        xRaw[f] = p[0];
        yRaw[f] = p[1];
        zRaw[f] = p[2];
      } else {
        xRaw[f] = NaN;
        yRaw[f] = NaN;
        zRaw[f] = NaN;
      }
    }

    const xProc = processSeries1D(xRaw, fs, config);
    const yProc = processSeries1D(yRaw, fs, config);
    const zProc = processSeries1D(zRaw, fs, config);

    for (let f = 0; f < nFrames; f++) {
      const x = xProc[f], y = yProc[f], z = zProc[f];
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        out[f][m] = [x, y, z];
      } else {
        out[f][m] = null;
      }
    }
  }

  return out;
}

function recomputeTrialXYZ() {
  if (!trial || !rawLoadedXYZ) return;

  let workingXYZ = rawLoadedXYZ;

  // Determine if reference system transformation is active
  const xKey = currentLCS.x || "+X";
  const yKey = currentLCS.y || "+Y";
  const zKey = currentLCS.z || "+Z";
  const tx = currentLCS.tx || 0;
  const ty = currentLCS.ty || 0;
  const tz = currentLCS.tz || 0;

  const isTransformed = (
    xKey !== "+X" || yKey !== "+Y" || zKey !== "+Z" ||
    Math.abs(tx) > 1e-5 || Math.abs(ty) > 1e-5 || Math.abs(tz) > 1e-5
  );

  if (isTransformed) {
    const res = computeReferenceSystemMatrix(xKey, yKey, zKey);
    if (res.valid) {
      const R = res.R;
      workingXYZ = applyReferenceSystemToXYZ(rawLoadedXYZ, R, [tx, ty, tz]);
      if (rawForcePlates) {
        trial.force_plates = rawForcePlates.map(fp => ({
          ...fp,
          corners: fp.corners.map(c => [
            R[0][0] * c[0] + R[0][1] * c[1] + R[0][2] * c[2] + tx,
            R[1][0] * c[0] + R[1][1] * c[1] + R[1][2] * c[2] + ty,
            R[2][0] * c[0] + R[2][1] * c[1] + R[2][2] * c[2] + tz,
          ]),
          cop: fp.cop ? fp.cop.map(p => p ? [
            R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + tx,
            R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + ty,
            R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + tz,
          ] : null) : null,
          force: fp.force ? fp.force.map(f => f ? [
            R[0][0] * f[0] + R[0][1] * f[1] + R[0][2] * f[2],
            R[1][0] * f[0] + R[1][1] * f[1] + R[1][2] * f[2],
            R[2][0] * f[0] + R[2][1] * f[1] + R[2][2] * f[2],
          ] : [0, 0, 0]) : null,
        }));
      }
    }
  } else if (rawForcePlates) {
    trial.force_plates = JSON.parse(JSON.stringify(rawForcePlates));
  }

  // Apply Filter
  if (activeFilterConfig) {
    workingXYZ = applyFilterToXYZ(workingXYZ, trial.rate_hz, activeFilterConfig);
  }

  trial.xyz = workingXYZ;
  fit();
  measure();
  updateTable();
  draw();
  saveSessionState();
}

function updateLCSUI() {
  const badge = $("lcs-active-badge");
  const xKey = currentLCS.x || "+X";
  const yKey = currentLCS.y || "+Y";
  const zKey = currentLCS.z || "+Z";
  const tx = currentLCS.tx || 0;
  const ty = currentLCS.ty || 0;
  const tz = currentLCS.tz || 0;
  const hasTrans = Math.abs(tx) > 1e-4 || Math.abs(ty) > 1e-4 || Math.abs(tz) > 1e-4;

  if (xKey === "+X" && yKey === "+Y" && zKey === "+Z" && !hasTrans) {
    if (badge) {
      badge.textContent = "Ref System: Default (Z-Up)";
      badge.style.color = "var(--text-muted)";
    }
    if ($("up")) $("up").value = "z";
  } else {
    let label = `Ref: X→${xKey}, Y→${yKey}, Z→${zKey}`;
    for (const key in REF_SYSTEM_PRESETS) {
      const p = REF_SYSTEM_PRESETS[key];
      if (p.x === xKey && p.y === yKey && p.z === zKey) {
        label = `Ref: ${p.label}`;
        break;
      }
    }
    if (hasTrans) {
      label += ` [Δ(${tx.toFixed(1)}, ${ty.toFixed(1)}, ${tz.toFixed(1)})]`;
    }
    if (badge) {
      badge.textContent = label;
      badge.style.color = "var(--accent)";
    }
    if ($("up")) {
      if (zKey === "+Y") $("up").value = "y";
      else if (zKey === "+X") $("up").value = "x";
      else if (zKey === "+Z") $("up").value = "z";
    }
  }
  syncSceneMenu();
}

function updateFilterUI() {
  const badge = $("filter-status-badge");
  const btnRevert = $("btn-revert-filter");
  const btnDialogRevert = $("btn-dialog-revert-filter");

  if (!badge) return;
  if (activeFilterConfig) {
    let desc = "";
    if (activeFilterConfig.smooth === "butterworth") {
      desc = `BW ${activeFilterConfig.cutoff}Hz`;
    } else if (activeFilterConfig.smooth === "moving_average") {
      desc = `MA (${activeFilterConfig.windowSize}f)`;
    } else if (activeFilterConfig.smooth === "median") {
      desc = `Median (${activeFilterConfig.windowSize}f)`;
    } else if (activeFilterConfig.smooth === "savgol") {
      desc = `SavGol (${activeFilterConfig.windowSize}f, p${activeFilterConfig.sgPolyorder})`;
    } else if (activeFilterConfig.smooth === "lowess") {
      desc = `LOWESS (${activeFilterConfig.lowessFrac.toFixed(2)})`;
    } else if (activeFilterConfig.smooth === "kalman") {
      desc = "Kalman";
    } else {
      desc = "Gap Fill";
    }
    if (activeFilterConfig.interp && activeFilterConfig.interp !== "none") {
      desc += ` + ${activeFilterConfig.interp}`;
    }
    if (activeFilterConfig.scope === "active") {
      desc += " [Active]";
    }
    badge.textContent = desc;
    badge.style.color = "var(--accent)";
    if (btnRevert) btnRevert.disabled = false;
    if (btnDialogRevert) btnDialogRevert.disabled = false;
  } else {
    badge.textContent = "Raw";
    badge.style.color = "var(--text-muted)";
    if (btnRevert) btnRevert.disabled = true;
    if (btnDialogRevert) btnDialogRevert.disabled = true;
  }
}

function updateLCSFloorModeUI() {
  const btnOrig = $("btn-lcs-floor-origin");
  const btnAuto = $("btn-lcs-floor-auto");
  const isOrigin = groundLevel === "origin";
  if (btnOrig) {
    btnOrig.style.background = isOrigin ? "var(--accent)" : "var(--btn-bg)";
    btnOrig.style.color = isOrigin ? "#0a0f16" : "var(--text)";
    btnOrig.style.fontWeight = isOrigin ? "700" : "500";
    btnOrig.style.border = isOrigin ? "1px solid var(--accent)" : "1px solid var(--border-color)";
  }
  if (btnAuto) {
    btnAuto.style.background = !isOrigin ? "var(--accent)" : "var(--btn-bg)";
    btnAuto.style.color = !isOrigin ? "#0a0f16" : "var(--text)";
    btnAuto.style.fontWeight = !isOrigin ? "700" : "500";
    btnAuto.style.border = !isOrigin ? "1px solid var(--accent)" : "1px solid var(--border-color)";
  }
}

function openLCSModal() {
  const modal = $("modal-lcs");
  if (!modal) return;
  if ($("lcs-axis-x")) $("lcs-axis-x").value = currentLCS.x || "+X";
  if ($("lcs-axis-y")) $("lcs-axis-y").value = currentLCS.y || "+Y";
  if ($("lcs-axis-z")) $("lcs-axis-z").value = currentLCS.z || "+Z";
  if ($("lcs-trans-x")) $("lcs-trans-x").value = (currentLCS.tx || 0).toFixed(2);
  if ($("lcs-trans-y")) $("lcs-trans-y").value = (currentLCS.ty || 0).toFixed(2);
  if ($("lcs-trans-z")) $("lcs-trans-z").value = (currentLCS.tz || 0).toFixed(2);
  if ($("btn-trans-zero-floor-frame")) {
    $("btn-trans-zero-floor-frame").textContent = `Floor Frame ${frame + 1} to Z = 0`;
  }
  if ($("btn-trans-center-xy-frame")) {
    $("btn-trans-center-xy-frame").textContent = `Center Frame ${frame + 1} (XY=0)`;
  }
  updateLCSFloorModeUI();
  updateReferenceSystemFeedback();
  modal.hidden = false;
  floatPane("modal-lcs");
}

function closeLCSModal() {
  const modal = $("modal-lcs");
  if (!modal) return;
  dockPane("modal-lcs");
  modal.hidden = true;
}

function updateReferenceSystemFeedback() {
  const xKey = $("lcs-axis-x") ? $("lcs-axis-x").value : "+X";
  const yKey = $("lcs-axis-y") ? $("lcs-axis-y").value : "+Y";
  const zKey = $("lcs-axis-z") ? $("lcs-axis-z").value : "+Z";
  const res = computeReferenceSystemMatrix(xKey, yKey, zKey);

  const sumEl = $("lcs-matrix-summary");
  const transEl = $("lcs-trans-summary");
  const detEl = $("lcs-det-result");
  const errEl = $("lcs-error-msg");
  const btnApply = $("btn-apply-lcs");

  const txVal = parseFloat($("lcs-trans-x")?.value) || 0;
  const tyVal = parseFloat($("lcs-trans-y")?.value) || 0;
  const tzVal = parseFloat($("lcs-trans-z")?.value) || 0;
  if (transEl) {
    const flMode = groundLevel === "origin" ? "Origin (Z=0)" : "Auto (Lowest Marker)";
    transEl.textContent = `ΔX: ${txVal.toFixed(2)} m, ΔY: ${tyVal.toFixed(2)} m, ΔZ: ${tzVal.toFixed(2)} m · Floor: ${flMode}`;
  }

  if (res.valid) {
    const vx = DIRECTION_VECTORS[xKey];
    const vy = DIRECTION_VECTORS[yKey];
    const expectedZ_RH = vectorToDirectionKey(cross3(vx, vy));
    const expectedZ_LH = vectorToDirectionKey(cross3(vy, vx));
    const isLeftHandRule = (res.det < -0.5 && zKey === expectedZ_LH);
    const isRightHandRule = (res.det > 0.5 && zKey === expectedZ_RH);

    if (sumEl) sumEl.textContent = `X→${xKey}, Y→${yKey}, Z→${zKey}`;
    if (detEl) {
      if (isLeftHandRule) {
        detEl.innerHTML = `<span style="color: #22c55e; font-weight: 700;">✓ Left-Hand Rule (Standard Vicon / Blender / Optitrack, det = -1.0)</span> <div style="color: var(--text-muted); font-size: 10px; margin-top: 2px;">Thumb: +Z (Vertical Up) · Index Finger: +Y (Forward/Walkway) · Middle Finger: +X (Right/Lateral) (Z = Y × X = ${expectedZ_LH})</div>`;
      } else if (isRightHandRule) {
        detEl.innerHTML = `<span style="color: #3b82f6; font-weight: 700;">✓ Right-Handed Basis (det = +1.0)</span> <div style="color: var(--text-muted); font-size: 10px; margin-top: 2px;">Cartesian standard: Z = X × Y = ${expectedZ_RH}</div>`;
      } else if (res.det < -0.5) {
        detEl.innerHTML = `<span style="color: #22c55e; font-weight: 700;">✓ Left-Handed Basis (det = -1.0)</span> <div style="color: var(--text-muted); font-size: 10px; margin-top: 2px;">Left-Hand expected Z: ${expectedZ_LH}</div>`;
      } else {
        detEl.innerHTML = `<span style="color: #f59e0b; font-weight: 700;">⚠️ Inverted Frame (det = ${res.det.toFixed(1)})</span>`;
      }
    }
    if (errEl) errEl.style.display = "none";
    if (btnApply) btnApply.disabled = false;
  } else {
    if (sumEl) sumEl.textContent = "Invalid Basis";
    if (detEl) {
      detEl.textContent = "Cannot construct 3D frame";
      detEl.style.color = "#ef4444";
    }
    if (errEl) {
      errEl.textContent = res.error;
      errEl.style.display = "block";
    }
    if (btnApply) btnApply.disabled = true;
  }

  document.querySelectorAll(".btn-lcs-preset").forEach(btn => {
    const p = REF_SYSTEM_PRESETS[btn.dataset.preset];
    btn.classList.toggle("active", p && p.x === xKey && p.y === yKey && p.z === zKey);
  });
}

function applyReferenceSystem(xKey, yKey, zKey, tx = 0, ty = 0, tz = 0) {
  const res = computeReferenceSystemMatrix(xKey, yKey, zKey);
  if (!res.valid) {
    status(`Reference System Error: ${res.error}`);
    return false;
  }
  currentLCS = {
    x: xKey,
    y: yKey,
    z: zKey,
    tx: parseFloat(tx) || 0,
    ty: parseFloat(ty) || 0,
    tz: parseFloat(tz) || 0,
    ap: yKey,
    axial: zKey
  };
  if (Math.abs(currentLCS.tz) > 1e-4) {
    groundLevel = "origin";
    syncSceneMenu();
    updateLCSFloorModeUI();
  }
  yaw = -0.15;
  pitch = 0.22;
  recomputeTrialXYZ();
  updateLCSUI();
  refresh3DViewport();
  status(`Reference System applied: X→${xKey}, Y→${yKey}, Z→${zKey}, Offset=[${(currentLCS.tx).toFixed(2)}, ${(currentLCS.ty).toFixed(2)}, ${(currentLCS.tz).toFixed(2)}] m. Floor: ${groundLevel === "origin" ? "Origin (Z=0)" : "Auto"}.`);
  return true;
}

function applyLCS(apKey, axialKey) {
  const res = computeLCSMatrix(apKey, axialKey);
  if (!res.valid) {
    status(`Reference System Error: ${res.error}`);
    return;
  }
  applyReferenceSystem(res.mlName, apKey, axialKey, 0, 0, 0);
}

function resetLCS() {
  currentLCS = { x: "+X", y: "+Y", z: "+Z", tx: 0, ty: 0, tz: 0, ap: "+Y", axial: "+Z" };
  if ($("lcs-axis-x")) $("lcs-axis-x").value = "+X";
  if ($("lcs-axis-y")) $("lcs-axis-y").value = "+Y";
  if ($("lcs-axis-z")) $("lcs-axis-z").value = "+Z";
  if ($("lcs-trans-x")) $("lcs-trans-x").value = "0.00";
  if ($("lcs-trans-y")) $("lcs-trans-y").value = "0.00";
  if ($("lcs-trans-z")) $("lcs-trans-z").value = "0.00";
  if ($("up")) $("up").value = "z";
  yaw = -0.15;
  pitch = 0.22;
  updateReferenceSystemFeedback();
  recomputeTrialXYZ();
  updateLCSUI();
  closeLCSModal();
  refresh3DViewport();
  status("Reference system reset to default (Z-Up, zero translation).");
}

function getModalFilterConfig() {
  const hampel = $("flt-hampel-enable") ? $("flt-hampel-enable").checked : false;
  const hampelWindow = parseInt($("flt-hampel-window")?.value || "7", 10);
  const hampelSigmas = parseFloat($("flt-hampel-sigmas")?.value || "3.0");
  const interp = $("flt-interp-method")?.value || "linear";
  const maxGap = parseInt($("flt-max-gap")?.value || "10", 10);
  const smooth = $("flt-smooth-method")?.value || "butterworth";
  const cutoff = parseFloat($("flt-cutoff-slider")?.value || "6.0");
  const windowSize = parseInt($("flt-window-size")?.value || "5", 10);
  const sgPolyorder = parseInt($("flt-savgol-polyorder")?.value || "3", 10);
  const lowessFrac = parseFloat($("flt-lowess-frac")?.value || "0.3");
  const scopeEl = document.querySelector('input[name="flt-scope"]:checked');
  const scope = scopeEl ? scopeEl.value : "all";

  return {
    hampel,
    hampelWindow,
    hampelSigmas,
    interp,
    maxGap,
    smooth,
    cutoff,
    windowSize,
    sgPolyorder,
    lowessFrac,
    scope
  };
}

function updateFilterPreview() {
  if (!trial) return;
  const previewCheck = $("flt-preview-check");
  if (!previewCheck || !previewCheck.checked) {
    filterPreviewActive = false;
    filterPreviewSeries = null;
    drawPlots();
    return;
  }

  const config = getModalFilterConfig();
  const mode = $("plot1-mode") ? $("plot1-mode").value : "active-xyz";

  let rawValues = null;
  if (mode === "active-z") {
    rawValues = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][2] : NaN);
  } else if (mode === "distance") {
    rawValues = distances.slice();
  } else if (mode === "active-xyz") {
    rawValues = trial.xyz.map(p => valid(p[activeMarkerIndex]) ? p[activeMarkerIndex][2] : NaN);
  } else if (parseDerivMode(mode) || mode === "active-speed") {
    rawValues = derivModeValues(mode === "active-speed" ? "active-vel-3d" : mode);
  }

  if (rawValues) {
    const processed = processSeries1D(rawValues, trial.rate_hz, config);
    filterPreviewSeries = {
      name: "Candidate Filter",
      color: currentTheme === "light" ? "#dc2626" : "#38bdf8",
      values: processed
    };
    filterPreviewActive = true;
  } else {
    filterPreviewActive = false;
    filterPreviewSeries = null;
  }
  drawPlots();
}

function openFilterModal() {
  const modal = $("modal-filter");
  if (!modal) return;
  if (trial && $("flt-fs-readout")) $("flt-fs-readout").textContent = trial.rate_hz.toFixed(1);
  if (trial && $("flt-nyq-readout")) $("flt-nyq-readout").textContent = (trial.rate_hz / 2).toFixed(1);
  if (trial && trial.labels && trial.labels[activeMarkerIndex] && $("flt-active-marker-name")) {
    $("flt-active-marker-name").textContent = trial.labels[activeMarkerIndex];
  }
  updateFilterPreview();
  modal.hidden = false;
  floatPane("modal-filter");
}

function closeFilterModal() {
  const modal = $("modal-filter");
  if (modal) {
    dockPane("modal-filter");
    modal.hidden = true;
  }
  filterPreviewActive = false;
  filterPreviewSeries = null;
  drawPlots();
}

function applyFilter() {
  const config = getModalFilterConfig();
  activeFilterConfig = config;
  closeFilterModal();
  recomputeTrialXYZ();
  updateFilterUI();
  refresh3DViewport();
  status(`Applied signal conditioning: ${activeFilterConfig.smooth} filter, gap-fill: ${activeFilterConfig.interp}.`);
}

function revertFilter() {
  activeFilterConfig = null;
  recomputeTrialXYZ();
  updateFilterUI();
  closeFilterModal();
  refresh3DViewport();
  status("Reverted trial trajectories to raw unfiltered data.");
}

function applyQuickSmoothFilter(cutoffVal) {
  if (typeof cutoffVal === "number" && cutoffVal > 0) {
    quickFilterCutoff = cutoffVal;
  } else if ($("quick-filter-cutoff")) {
    const parsed = parseFloat($("quick-filter-cutoff").value);
    if (Number.isFinite(parsed) && parsed > 0) {
      quickFilterCutoff = parsed;
    } else {
      quickFilterCutoff = 6.0;
    }
  }
  if ($("quick-filter-cutoff")) {
    $("quick-filter-cutoff").value = String(quickFilterCutoff);
  }
  activeFilterConfig = {
    hampel: false,
    interp: "linear",
    maxGap: 10,
    smooth: "butterworth",
    cutoff: quickFilterCutoff,
    windowSize: 5,
    scope: "all"
  };
  recomputeTrialXYZ();
  updateFilterUI();
  refresh3DViewport();
  status(`Applied Quick Smooth: Zero-phase ${quickFilterCutoff} Hz Butterworth filter & linear gap-fill.`);
}

function initLCSAndFilterControls() {
  // Sidebar buttons
  if ($("btn-open-filter")) $("btn-open-filter").onclick = openFilterModal;
  if ($("btn-quick-filter")) $("btn-quick-filter").onclick = () => applyQuickSmoothFilter();
  if ($("quick-filter-cutoff")) {
    const updateCutoff = (e) => {
      const val = parseFloat(e.target.value);
      if (Number.isFinite(val) && val > 0) {
        quickFilterCutoff = val;
        saveSessionState();
      }
    };
    $("quick-filter-cutoff").onchange = updateCutoff;
    $("quick-filter-cutoff").oninput = updateCutoff;
    $("quick-filter-cutoff").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyQuickSmoothFilter();
      }
    });
  }
  if ($("btn-revert-filter")) $("btn-revert-filter").onclick = revertFilter;

  // Analysis menu items
  if ($("action-view-lcs")) $("action-view-lcs").onclick = openLCSModal;
  if ($("action-view-filter")) $("action-view-filter").onclick = openFilterModal;

  // Reference System (LCS) Dialog
  if ($("btn-close-lcs")) $("btn-close-lcs").onclick = closeLCSModal;
  if ($("btn-cancel-lcs")) $("btn-cancel-lcs").onclick = closeLCSModal;
  if ($("btn-reset-lcs")) $("btn-reset-lcs").onclick = resetLCS;
  if ($("btn-apply-lcs")) $("btn-apply-lcs").onclick = () => {
    const x = $("lcs-axis-x") ? $("lcs-axis-x").value : "+X";
    const y = $("lcs-axis-y") ? $("lcs-axis-y").value : "+Y";
    const z = $("lcs-axis-z") ? $("lcs-axis-z").value : "+Z";
    const tx = parseFloat($("lcs-trans-x")?.value) || 0;
    const ty = parseFloat($("lcs-trans-y")?.value) || 0;
    const tz = parseFloat($("lcs-trans-z")?.value) || 0;
    if (applyReferenceSystem(x, y, z, tx, ty, tz)) closeLCSModal();
  };

  if ($("lcs-axis-x")) $("lcs-axis-x").onchange = updateReferenceSystemFeedback;
  if ($("lcs-axis-y")) $("lcs-axis-y").onchange = updateReferenceSystemFeedback;
  if ($("lcs-axis-z")) $("lcs-axis-z").onchange = updateReferenceSystemFeedback;

  if ($("btn-swap-xy")) $("btn-swap-xy").onclick = () => {
    const sx = $("lcs-axis-x"), sy = $("lcs-axis-y");
    if (sx && sy) { const t = sx.value; sx.value = sy.value; sy.value = t; updateReferenceSystemFeedback(); }
  };
  if ($("btn-swap-xz")) $("btn-swap-xz").onclick = () => {
    const sx = $("lcs-axis-x"), sz = $("lcs-axis-z");
    if (sx && sz) { const t = sx.value; sx.value = sz.value; sz.value = t; updateReferenceSystemFeedback(); }
  };
  if ($("btn-swap-yz")) $("btn-swap-yz").onclick = () => {
    const sy = $("lcs-axis-y"), sz = $("lcs-axis-z");
    if (sy && sz) { const t = sy.value; sy.value = sz.value; sz.value = t; updateReferenceSystemFeedback(); }
  };
  if ($("btn-invert-x")) $("btn-invert-x").onclick = () => {
    const s = $("lcs-axis-x");
    if (s) { s.value = s.value.startsWith("-") ? "+" + s.value.slice(1) : "-" + s.value.slice(1); updateReferenceSystemFeedback(); }
  };
  if ($("btn-invert-y")) $("btn-invert-y").onclick = () => {
    const s = $("lcs-axis-y");
    if (s) { s.value = s.value.startsWith("-") ? "+" + s.value.slice(1) : "-" + s.value.slice(1); updateReferenceSystemFeedback(); }
  };
  if ($("btn-invert-z")) $("btn-invert-z").onclick = () => {
    const s = $("lcs-axis-z");
    if (s) { s.value = s.value.startsWith("-") ? "+" + s.value.slice(1) : "-" + s.value.slice(1); updateReferenceSystemFeedback(); }
  };

  if ($("btn-calc-z-cross-lh")) $("btn-calc-z-cross-lh").onclick = () => {
    const sx = $("lcs-axis-x"), sy = $("lcs-axis-y"), sz = $("lcs-axis-z");
    if (sx && sy && sz) {
      const vx = DIRECTION_VECTORS[sx.value], vy = DIRECTION_VECTORS[sy.value];
      if (vx && vy) {
        const targetZ = vectorToDirectionKey(cross3(vy, vx));
        if (targetZ) { sz.value = targetZ; updateReferenceSystemFeedback(); }
      }
    }
  };
  if ($("btn-calc-x-cross-lh")) $("btn-calc-x-cross-lh").onclick = () => {
    const sx = $("lcs-axis-x"), sy = $("lcs-axis-y"), sz = $("lcs-axis-z");
    if (sx && sy && sz) {
      const vy = DIRECTION_VECTORS[sy.value], vz = DIRECTION_VECTORS[sz.value];
      if (vy && vz) {
        const targetX = vectorToDirectionKey(cross3(vz, vy));
        if (targetX) { sx.value = targetX; updateReferenceSystemFeedback(); }
      }
    }
  };
  if ($("btn-calc-z-cross")) $("btn-calc-z-cross").onclick = () => {
    const sx = $("lcs-axis-x"), sy = $("lcs-axis-y"), sz = $("lcs-axis-z");
    if (sx && sy && sz) {
      const vx = DIRECTION_VECTORS[sx.value], vy = DIRECTION_VECTORS[sy.value];
      if (vx && vy) {
        const targetZ = vectorToDirectionKey(cross3(vx, vy));
        if (targetZ) { sz.value = targetZ; updateReferenceSystemFeedback(); }
      }
    }
  };
  if ($("btn-calc-x-cross")) $("btn-calc-x-cross").onclick = () => {
    const sx = $("lcs-axis-x"), sy = $("lcs-axis-y"), sz = $("lcs-axis-z");
    if (sx && sy && sz) {
      const vy = DIRECTION_VECTORS[sy.value], vz = DIRECTION_VECTORS[sz.value];
      if (vy && vz) {
        const targetX = vectorToDirectionKey(cross3(vy, vz));
        if (targetX) { sx.value = targetX; updateReferenceSystemFeedback(); }
      }
    }
  };
  if ($("btn-calc-y-cross")) $("btn-calc-y-cross").onclick = () => {
    const sx = $("lcs-axis-x"), sy = $("lcs-axis-y"), sz = $("lcs-axis-z");
    if (sx && sy && sz) {
      const vz = DIRECTION_VECTORS[sz.value], vx = DIRECTION_VECTORS[sx.value];
      if (vz && vx) {
        const targetY = vectorToDirectionKey(cross3(vz, vx));
        if (targetY) { sy.value = targetY; updateReferenceSystemFeedback(); }
      }
    }
  };

  function toggleLeftHandRule() {
    const isCurrentlySwapped = (currentLCS.x === "+Y" && currentLCS.y === "+X");
    const newX = isCurrentlySwapped ? "+X" : "+Y";
    const newY = isCurrentlySwapped ? "+Y" : "+X";
    const newZ = currentLCS.z || "+Z";
    applyReferenceSystem(newX, newY, newZ, currentLCS.tx, currentLCS.ty, currentLCS.tz);
    if ($("lcs-axis-x")) $("lcs-axis-x").value = newX;
    if ($("lcs-axis-y")) $("lcs-axis-y").value = newY;
    if ($("lcs-axis-z")) $("lcs-axis-z").value = newZ;
    updateReferenceSystemFeedback();
    const modeLabel = isCurrentlySwapped ? "Standard Right-Hand (+X, +Y, +Z)" : "Left-Hand Rule (Swap X ↔ Y: Vicon/Blender, det = -1.0)";
    status(`Applied ${modeLabel}: X→${newX}, Y→${newY}, Z→${newZ}.`);
  }
  if ($("btn-win-header-lefthand")) $("btn-win-header-lefthand").onclick = toggleLeftHandRule;
  if ($("action-toggle-lefthand")) $("action-toggle-lefthand").onclick = toggleLeftHandRule;

  function applyMonocularToStandardShortcut(autoApply = false) {
    if ($("lcs-axis-x")) $("lcs-axis-x").value = "+X";
    if ($("lcs-axis-y")) $("lcs-axis-y").value = "+Z";
    if ($("lcs-axis-z")) $("lcs-axis-z").value = "-Y";
    updateReferenceSystemFeedback();
    if ($("btn-trans-center-xy")) $("btn-trans-center-xy").click();
    if ($("btn-trans-zero-floor")) $("btn-trans-zero-floor").click();
    updateReferenceSystemFeedback();
    if (autoApply) {
      if ($("btn-apply-lcs")) $("btn-apply-lcs").click();
      status("Applied Monocular 3D (vailá) Left-Hand Rule conversion: X→+X (Right), Y→+Z (Forward), Z→-Y (Up), Centered & Floored.");
    } else {
      status("Configured Monocular 3D (vailá) Left-Hand Rule preset: X→+X, Y→+Z, Z→-Y.");
    }
  }
  if ($("btn-lcs-monocular-vaila")) $("btn-lcs-monocular-vaila").onclick = () => {
    applyMonocularToStandardShortcut(false);
  };
  if ($("action-convert-monocular")) $("action-convert-monocular").onclick = () => {
    openLCSModal();
    applyMonocularToStandardShortcut(true);
  };

  function centerFrameXY() {
    if (!trial || !rawLoadedXYZ) return;
    const xKey = $("lcs-axis-x")?.value || "+X";
    const yKey = $("lcs-axis-y")?.value || "+Y";
    const zKey = $("lcs-axis-z")?.value || "+Z";
    const res = computeReferenceSystemMatrix(xKey, yKey, zKey);
    if (!res.valid) return;
    const R = res.R;
    const curFrame = Math.max(0, Math.min(rawLoadedXYZ.length - 1, frame));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of rawLoadedXYZ[curFrame]) {
      if (!valid(p)) continue;
      const rx = R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2];
      const ry = R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2];
      minX = Math.min(minX, rx); maxX = Math.max(maxX, rx);
      minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
    }
    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      const midX = (minX + maxX) / 2;
      const midY = (minY + maxY) / 2;
      const vX = Math.abs(midX) < 1e-4 ? "0.00" : (-midX).toFixed(2);
      const vY = Math.abs(midY) < 1e-4 ? "0.00" : (-midY).toFixed(2);
      if ($("lcs-trans-x")) $("lcs-trans-x").value = vX;
      if ($("lcs-trans-y")) $("lcs-trans-y").value = vY;
      updateReferenceSystemFeedback();
      status(`Calculated Frame ${curFrame + 1} centering: ΔX = ${vX} m, ΔY = ${vY} m.`);
    }
  }

  function centerTrialXY() {
    if (!trial || !rawLoadedXYZ) return;
    const xKey = $("lcs-axis-x")?.value || "+X";
    const yKey = $("lcs-axis-y")?.value || "+Y";
    const zKey = $("lcs-axis-z")?.value || "+Z";
    const res = computeReferenceSystemMatrix(xKey, yKey, zKey);
    if (!res.valid) return;
    const R = res.R;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let f = 0; f < rawLoadedXYZ.length; f++) {
      for (const p of rawLoadedXYZ[f]) {
        if (!valid(p)) continue;
        const rx = R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2];
        const ry = R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2];
        minX = Math.min(minX, rx); maxX = Math.max(maxX, rx);
        minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
      }
    }
    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      const midX = (minX + maxX) / 2;
      const midY = (minY + maxY) / 2;
      const vX = Math.abs(midX) < 1e-4 ? "0.00" : (-midX).toFixed(2);
      const vY = Math.abs(midY) < 1e-4 ? "0.00" : (-midY).toFixed(2);
      if ($("lcs-trans-x")) $("lcs-trans-x").value = vX;
      if ($("lcs-trans-y")) $("lcs-trans-y").value = vY;
      updateReferenceSystemFeedback();
      status(`Calculated whole trial centering: ΔX = ${vX} m, ΔY = ${vY} m.`);
    }
  }

  function floorFrameZ() {
    if (!trial || !rawLoadedXYZ) return;
    const xKey = $("lcs-axis-x")?.value || "+X";
    const yKey = $("lcs-axis-y")?.value || "+Y";
    const zKey = $("lcs-axis-z")?.value || "+Z";
    const res = computeReferenceSystemMatrix(xKey, yKey, zKey);
    if (!res.valid) return;
    const R = res.R;
    const curFrame = Math.max(0, Math.min(rawLoadedXYZ.length - 1, frame));
    let minZ = Infinity;
    for (const p of rawLoadedXYZ[curFrame]) {
      if (!valid(p)) continue;
      const rz = R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2];
      minZ = Math.min(minZ, rz);
    }
    if (Number.isFinite(minZ)) {
      const vZ = Math.abs(minZ) < 1e-4 ? "0.00" : (-minZ).toFixed(2);
      if ($("lcs-trans-z")) $("lcs-trans-z").value = vZ;
      groundLevel = "origin";
      syncSceneMenu();
      updateLCSFloorModeUI();
      updateReferenceSystemFeedback();
      status(`Floored Frame ${curFrame + 1} to Z = 0: ΔZ = ${vZ} m. Ground plane set to Origin (Z = 0). Click Apply to confirm.`);
    }
  }

  function floorTrialZ() {
    if (!trial || !rawLoadedXYZ) return;
    const xKey = $("lcs-axis-x")?.value || "+X";
    const yKey = $("lcs-axis-y")?.value || "+Y";
    const zKey = $("lcs-axis-z")?.value || "+Z";
    const res = computeReferenceSystemMatrix(xKey, yKey, zKey);
    if (!res.valid) return;
    const R = res.R;
    let minZ = Infinity;
    for (let f = 0; f < rawLoadedXYZ.length; f++) {
      for (const p of rawLoadedXYZ[f]) {
        if (!valid(p)) continue;
        const rz = R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2];
        minZ = Math.min(minZ, rz);
      }
    }
    if (Number.isFinite(minZ)) {
      const vZ = Math.abs(minZ) < 1e-4 ? "0.00" : (-minZ).toFixed(2);
      if ($("lcs-trans-z")) $("lcs-trans-z").value = vZ;
      groundLevel = "origin";
      syncSceneMenu();
      updateLCSFloorModeUI();
      updateReferenceSystemFeedback();
      status(`Floored whole trial minimum to Z = 0: ΔZ = ${vZ} m. Ground plane set to Origin (Z = 0). Click Apply to confirm.`);
    }
  }

  function resetTranslation() {
    if ($("lcs-trans-x")) $("lcs-trans-x").value = "0.00";
    if ($("lcs-trans-y")) $("lcs-trans-y").value = "0.00";
    if ($("lcs-trans-z")) $("lcs-trans-z").value = "0.00";
    updateReferenceSystemFeedback();
    status("Reset translation offsets to 0.00 m.");
  }

  if ($("btn-trans-center-xy-frame")) $("btn-trans-center-xy-frame").onclick = centerFrameXY;
  if ($("btn-trans-center-xy")) $("btn-trans-center-xy").onclick = centerTrialXY;
  if ($("btn-trans-zero-floor-frame")) $("btn-trans-zero-floor-frame").onclick = floorFrameZ;
  if ($("btn-trans-zero-floor")) $("btn-trans-zero-floor").onclick = floorTrialZ;
  if ($("btn-trans-reset")) $("btn-trans-reset").onclick = resetTranslation;

  if ($("btn-lcs-floor-origin")) $("btn-lcs-floor-origin").onclick = () => {
    groundLevel = "origin";
    updateLCSFloorModeUI();
    syncSceneMenu();
    updateReferenceSystemFeedback();
    draw();
  };
  if ($("btn-lcs-floor-auto")) $("btn-lcs-floor-auto").onclick = () => {
    groundLevel = "auto";
    updateLCSFloorModeUI();
    syncSceneMenu();
    updateReferenceSystemFeedback();
    draw();
  };

  if ($("lcs-trans-x")) $("lcs-trans-x").oninput = updateReferenceSystemFeedback;
  if ($("lcs-trans-y")) $("lcs-trans-y").oninput = updateReferenceSystemFeedback;
  if ($("lcs-trans-z")) $("lcs-trans-z").oninput = updateReferenceSystemFeedback;

  document.querySelectorAll(".btn-lcs-preset").forEach(btn => {
    btn.onclick = () => {
      if (btn.dataset.preset === "monocular_vaila") {
        applyMonocularToStandardShortcut(false);
        return;
      }
      const p = REF_SYSTEM_PRESETS[btn.dataset.preset] || LCS_PRESETS[btn.dataset.preset];
      if (p) {
        if (p.x && p.y && p.z) {
          if ($("lcs-axis-x")) $("lcs-axis-x").value = p.x;
          if ($("lcs-axis-y")) $("lcs-axis-y").value = p.y;
          if ($("lcs-axis-z")) $("lcs-axis-z").value = p.z;
        } else if (p.ap && p.axial) {
          const res = computeLCSMatrix(p.ap, p.axial);
          if (res.valid) {
            if ($("lcs-axis-x")) $("lcs-axis-x").value = res.mlName;
            if ($("lcs-axis-y")) $("lcs-axis-y").value = p.ap;
            if ($("lcs-axis-z")) $("lcs-axis-z").value = p.axial;
          }
        }
        updateReferenceSystemFeedback();
      }
    };
  });

  // Filter Dialog
  if ($("btn-close-filter")) $("btn-close-filter").onclick = closeFilterModal;
  if ($("btn-cancel-filter")) $("btn-cancel-filter").onclick = closeFilterModal;
  if ($("btn-apply-filter")) $("btn-apply-filter").onclick = applyFilter;
  if ($("btn-dialog-revert-filter")) $("btn-dialog-revert-filter").onclick = revertFilter;

  if ($("flt-cutoff-slider")) {
    $("flt-cutoff-slider").oninput = () => {
      const v = parseFloat($("flt-cutoff-slider").value);
      if ($("flt-cutoff-val")) $("flt-cutoff-val").textContent = `${v.toFixed(1)} Hz`;
      updateFilterPreview();
    };
  }

  if ($("flt-smooth-method")) {
    $("flt-smooth-method").onchange = () => {
      const val = $("flt-smooth-method").value;
      if ($("flt-cutoff-group")) $("flt-cutoff-group").style.display = val === "butterworth" ? "block" : "none";
      if ($("flt-window-group")) $("flt-window-group").style.display = (val === "moving_average" || val === "median" || val === "savgol") ? "block" : "none";
      if ($("flt-savgol-group")) $("flt-savgol-group").style.display = val === "savgol" ? "block" : "none";
      if ($("flt-lowess-group")) $("flt-lowess-group").style.display = val === "lowess" ? "block" : "none";
      if ($("flt-kalman-hint")) $("flt-kalman-hint").style.display = val === "kalman" ? "block" : "none";
      updateFilterPreview();
    };
  }

  if ($("flt-lowess-frac")) {
    $("flt-lowess-frac").oninput = () => {
      const v = parseFloat($("flt-lowess-frac").value);
      if ($("flt-lowess-frac-val")) $("flt-lowess-frac-val").textContent = v.toFixed(2);
      updateFilterPreview();
    };
  }

  for (const id of ["flt-hampel-enable", "flt-hampel-window", "flt-hampel-sigmas", "flt-interp-method", "flt-max-gap", "flt-window-size", "flt-savgol-polyorder", "flt-preview-check"]) {
    if ($(id)) $(id).onchange = updateFilterPreview;
  }
  document.querySelectorAll('input[name="flt-scope"]').forEach(r => {
    r.onchange = updateFilterPreview;
  });
}

function interpolateActiveMarker(method = "cubic") {
  if (!trial || !rawLoadedXYZ || activeMarkerIndex < 0 || activeMarkerIndex >= trial.labels.length) {
    status("No active marker selected for interpolation.", true);
    return;
  }

  const markerIdx = activeMarkerIndex;
  const markerName = trial.labels[markerIdx] || `Marker ${markerIdx + 1}`;

  // Check if marker has missing frames in rawLoadedXYZ
  const xSeries = rawLoadedXYZ.map(f => (valid(f[markerIdx]) ? f[markerIdx][0] : NaN));
  const gaps = findSeriesGaps(xSeries);
  if (gaps.length === 0) {
    status(`Marker "${markerName}" has no missing frames to interpolate.`);
    return;
  }

  // Backup original raw frames before first interpolation
  if (!interpolatedMarkers[markerIdx]) {
    interpolatedMarkers[markerIdx] = rawLoadedXYZ.map(f => (f[markerIdx] ? [...f[markerIdx]] : null));
  }

  const ySeries = rawLoadedXYZ.map(f => (valid(f[markerIdx]) ? f[markerIdx][1] : NaN));
  const zSeries = rawLoadedXYZ.map(f => (valid(f[markerIdx]) ? f[markerIdx][2] : NaN));

  const filledX = gapFill1D(xSeries, method, 0);
  const filledY = gapFill1D(ySeries, method, 0);
  const filledZ = gapFill1D(zSeries, method, 0);

  let filledFrames = 0;
  for (let f = 0; f < rawLoadedXYZ.length; f++) {
    const wasMissing = !valid(rawLoadedXYZ[f][markerIdx]);
    const nx = filledX[f], ny = filledY[f], nz = filledZ[f];
    if (Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)) {
      rawLoadedXYZ[f][markerIdx] = [nx, ny, nz];
      if (wasMissing) filledFrames++;
    }
  }

  recomputeTrialXYZ();
  refresh3DViewport();
  status(`Interpolated ${filledFrames} missing frames for "${markerName}" using ${method.toUpperCase()} spline.`);
}

function revertActiveMarker() {
  if (!trial || !rawLoadedXYZ || activeMarkerIndex < 0) return;
  const markerIdx = activeMarkerIndex;
  const markerName = trial.labels[markerIdx] || `Marker ${markerIdx + 1}`;

  if (!interpolatedMarkers[markerIdx]) {
    status(`Marker "${markerName}" has not been modified by interpolation.`);
    return;
  }

  const backup = interpolatedMarkers[markerIdx];
  for (let f = 0; f < rawLoadedXYZ.length; f++) {
    rawLoadedXYZ[f][markerIdx] = backup[f] ? [...backup[f]] : null;
  }
  delete interpolatedMarkers[markerIdx];

  recomputeTrialXYZ();
  refresh3DViewport();
  status(`Reverted marker "${markerName}" to original raw coordinates with missing frames restored.`);
}

function initInterpolationAndPlotControls() {
  if ($("btn-refresh-3d")) {
    $("btn-refresh-3d").onclick = refresh3DViewport;
  }

  const initChip = (btnId, plotNum, axis) => {
    const btn = $(btnId);
    if (!btn) return;
    btn.onclick = () => {
      const vis = plotNum === 1 ? plot1CurveVisibility : plot2CurveVisibility;
      const nextVal = !vis[axis];
      const otherActive = Object.keys(vis).some(k => k !== axis && vis[k]);
      if (!nextVal && !otherActive) return; // Keep at least one curve active
      vis[axis] = nextVal;
      drawPlots();
    };
  };

  initDerivativeControls();
  initChip("btn-plot1-chip-x", 1, "x");
  initChip("btn-plot1-chip-y", 1, "y");
  initChip("btn-plot1-chip-z", 1, "z");

  initChip("btn-plot2-chip-x", 2, "x");
  initChip("btn-plot2-chip-y", 2, "y");
  initChip("btn-plot2-chip-z", 2, "z");

  if ($("plot1-mode")) {
    $("plot1-mode").addEventListener("change", () => {
      drawPlot1();
      saveSessionState();
    });
  }
  if ($("plot2-mode")) {
    $("plot2-mode").addEventListener("change", () => {
      drawPlot2();
      saveSessionState();
    });
  }

  if ($("btn-interp-plot1")) {
    $("btn-interp-plot1").onclick = () => {
      const method = $("plot1-interp-method") ? $("plot1-interp-method").value : "cubic";
      interpolateActiveMarker(method);
    };
  }
  if ($("btn-revert-plot1")) {
    $("btn-revert-plot1").onclick = revertActiveMarker;
  }

  if ($("btn-interp-plot2")) {
    $("btn-interp-plot2").onclick = () => {
      const method = $("plot2-interp-method") ? $("plot2-interp-method").value : "cubic";
      interpolateActiveMarker(method);
    };
  }
  if ($("btn-revert-plot2")) {
    $("btn-revert-plot2").onclick = revertActiveMarker;
  }
}

// -------------------------------------------------------------
// Cartesian Bases (s1, s2, sg) & Relative Kinematics Subsystem
// -------------------------------------------------------------
const virtualPoints = [];

const kinematicsConfig = {
  computed: false,
  sgMode: "identity",
  s1: { name: "Segment 1", origin: "", primaryPt: "", planePt: "", primaryAxis: "+z", planeAxis: "+y" },
  s2: { name: "Segment 2", origin: "", primaryPt: "", planePt: "", primaryAxis: "+z", planeAxis: "+y" },
  sequence: "zxy",
  showTriads: true,
  triadScale: 0.12,
};

const kinematicsData = {
  s1Bases: null,
  s1Origin: null,
  s2Bases: null,
  s2Origin: null,
  sgBases: null,
  MR2: null,
  MR: null,
  euler: null,
  quaternions: null,
  valid: null,
};

function openKinematicsModal() {
  const modal = $("modal-kinematics");
  if (!modal) return;
  refreshMarkerSelectors();
  updateKinematicsBasisFeedback();
  updateKinematicsLiveUI();
  modal.hidden = false;
  floatPane("modal-kinematics");
}

function closeKinematicsModal() {
  const modal = $("modal-kinematics");
  if (!modal) return;
  dockPane("modal-kinematics");
  modal.hidden = true;
}

function vectorNorm(v) {
  return Math.hypot(v[0], v[1], v[2]);
}

function vectorNormalize(v) {
  const norm = Math.hypot(v[0], v[1], v[2]);
  return norm < 1e-12 ? [0, 0, 0] : [v[0] / norm, v[1] / norm, v[2] / norm];
}

function vectorDot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vectorCross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

function matrixMultiply3x3(A, B) {
  const C = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0]
  ];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      C[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
    }
  }
  return C;
}

function matrixTranspose3x3(A) {
  return [
    [A[0][0], A[1][0], A[2][0]],
    [A[0][1], A[1][1], A[2][1]],
    [A[0][2], A[1][2], A[2][2]]
  ];
}

function matrixDet3x3(m) {
  return (
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
  );
}

function buildOrthonormalBasisJS(originPts, primaryPts, planePts, primaryAxis = "+z", planeAxis = "+y") {
  const nFrames = originPts.length;
  const bases = [];
  const validMask = [];

  const pSign = primaryAxis.startsWith("-") ? -1 : 1;
  const pChar = primaryAxis.replace(/[+-]/g, "").toLowerCase();
  const plSign = planeAxis.startsWith("-") ? -1 : 1;
  const plChar = planeAxis.replace(/[+-]/g, "").toLowerCase();

  for (let f = 0; f < nFrames; f++) {
    const o = originPts[f], p1 = primaryPts[f], p2 = planePts[f];
    if (!valid(o) || !valid(p1) || !valid(p2)) {
      bases.push([[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]]);
      validMask.push(false);
      continue;
    }

    const vPrim = [p1[0] - o[0], p1[1] - o[1], p1[2] - o[2]];
    const vPlane = [p2[0] - o[0], p2[1] - o[1], p2[2] - o[2]];
    const normPrim = vectorNorm(vPrim);
    const normPlane = vectorNorm(vPlane);
    if (normPrim < 1e-9 || normPlane < 1e-9) {
      bases.push([[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]]);
      validMask.push(false);
      continue;
    }

    // 1. Primary unit versor
    let ePrim = vectorNormalize(vPrim);
    if (pSign < 0) ePrim = [-ePrim[0], -ePrim[1], -ePrim[2]];

    // 2. Gram-Schmidt orthogonalization for plane vector
    const dot = vectorDot(vPlane, ePrim);
    let vOrtho = [vPlane[0] - dot * ePrim[0], vPlane[1] - dot * ePrim[1], vPlane[2] - dot * ePrim[2]];
    let normOrtho = vectorNorm(vOrtho);
    if (normOrtho < 1e-9) {
      const cand = Math.abs(ePrim[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      vOrtho = vectorCross(ePrim, cand);
      normOrtho = vectorNorm(vOrtho);
    }
    let eSec = vectorNormalize(vOrtho);
    if (plSign < 0) eSec = [-eSec[0], -eSec[1], -eSec[2]];

    // 3. Construct ex, ey, ez
    let ex, ey, ez;
    if (pChar === "z") {
      ez = ePrim;
      if (plChar === "y") {
        ey = eSec;
        ex = vectorNormalize(vectorCross(ey, ez));
        ey = vectorCross(ez, ex);
      } else {
        ex = eSec;
        ey = vectorNormalize(vectorCross(ez, ex));
        ex = vectorCross(ey, ez);
      }
    } else if (pChar === "y") {
      ey = ePrim;
      if (plChar === "z") {
        ez = eSec;
        ex = vectorNormalize(vectorCross(ey, ez));
        ez = vectorCross(ex, ey);
      } else {
        ex = eSec;
        ez = vectorNormalize(vectorCross(ex, ey));
        ex = vectorCross(ey, ez);
      }
    } else {
      ex = ePrim;
      if (plChar === "y") {
        ey = eSec;
        ez = vectorNormalize(vectorCross(ex, ey));
        ey = vectorCross(ez, ex);
      } else {
        ez = eSec;
        ey = vectorNormalize(vectorCross(ez, ex));
        ez = vectorCross(ex, ey);
      }
    }

    ex = vectorNormalize(ex);
    ey = vectorNormalize(ey);
    ez = vectorNormalize(ez);

    const mat = [
      [ex[0], ey[0], ez[0]],
      [ex[1], ey[1], ez[1]],
      [ex[2], ey[2], ez[2]]
    ];
    bases.push(mat);
    validMask.push(true);
  }
  return { bases, valid: validMask };
}

function matrixToEulerJS(m, seq = "zxy") {
  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
  const rad2deg = 180 / Math.PI;
  if (seq === "zxy") {
    const sin_b = clamp(-m[1][2], -1, 1);
    const b = Math.asin(sin_b);
    const cos_b = Math.cos(b);
    let a, c;
    if (Math.abs(cos_b) > 1e-6) {
      a = Math.atan2(m[1][0], m[1][1]);
      c = Math.atan2(m[0][2], m[2][2]);
    } else {
      a = Math.atan2(-m[0][1], m[0][0]);
      c = 0.0;
    }
    return [a * rad2deg, b * rad2deg, c * rad2deg];
  } else if (seq === "xyz") {
    const sin_b = clamp(-m[2][0], -1, 1);
    const b = Math.asin(sin_b);
    const cos_b = Math.cos(b);
    let a, c;
    if (Math.abs(cos_b) > 1e-6) {
      a = Math.atan2(m[2][1], m[2][2]);
      c = Math.atan2(m[1][0], m[0][0]);
    } else {
      a = Math.atan2(-m[1][2], m[1][1]);
      c = 0.0;
    }
    return [a * rad2deg, b * rad2deg, c * rad2deg];
  } else if (seq === "zyx") {
    const sin_b = clamp(m[0][2], -1, 1);
    const b = Math.asin(sin_b);
    const cos_b = Math.cos(b);
    let a, c;
    if (Math.abs(cos_b) > 1e-6) {
      a = Math.atan2(-m[0][1], m[0][0]);
      c = Math.atan2(-m[1][2], m[2][2]);
    } else {
      a = Math.atan2(m[1][0], m[1][1]);
      c = 0.0;
    }
    return [a * rad2deg, b * rad2deg, c * rad2deg];
  } else if (seq === "yxz") {
    const sin_b = clamp(m[2][1], -1, 1);
    const b = Math.asin(sin_b);
    const cos_b = Math.cos(b);
    let a, c;
    if (Math.abs(cos_b) > 1e-6) {
      a = Math.atan2(-m[2][0], m[2][2]);
      c = Math.atan2(-m[0][1], m[1][1]);
    } else {
      a = Math.atan2(m[0][2], m[0][0]);
      c = 0.0;
    }
    return [a * rad2deg, b * rad2deg, c * rad2deg];
  } else if (seq === "xzy") {
    const sin_b = clamp(m[1][0], -1, 1);
    const b = Math.asin(sin_b);
    const cos_b = Math.cos(b);
    let a, c;
    if (Math.abs(cos_b) > 1e-6) {
      a = Math.atan2(-m[1][2], m[1][1]);
      c = Math.atan2(-m[2][0], m[0][0]);
    } else {
      a = Math.atan2(m[2][1], m[2][2]);
      c = 0.0;
    }
    return [a * rad2deg, b * rad2deg, c * rad2deg];
  } else if (seq === "yzx") {
    const sin_b = clamp(-m[0][1], -1, 1);
    const b = Math.asin(sin_b);
    const cos_b = Math.cos(b);
    let a, c;
    if (Math.abs(cos_b) > 1e-6) {
      a = Math.atan2(m[0][2], m[0][0]);
      c = Math.atan2(m[2][1], m[1][1]);
    } else {
      a = Math.atan2(-m[2][0], m[2][2]);
      c = 0.0;
    }
    return [a * rad2deg, b * rad2deg, c * rad2deg];
  }
  return [0, 0, 0];
}

function matrixToQuaternionJS(m) {
  const t = m[0][0] + m[1][1] + m[2][2];
  let w, x, y, z;
  if (t > 0) {
    const s = 0.5 / Math.sqrt(t + 1.0);
    w = 0.25 / s;
    x = (m[2][1] - m[1][2]) * s;
    y = (m[0][2] - m[2][0]) * s;
    z = (m[1][0] - m[0][1]) * s;
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = 2.0 * Math.sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]);
    w = (m[2][1] - m[1][2]) / s;
    x = 0.25 * s;
    y = (m[0][1] + m[1][0]) / s;
    z = (m[0][2] + m[2][0]) / s;
  } else if (m[1][1] > m[2][2]) {
    const s = 2.0 * Math.sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]);
    w = (m[0][2] - m[2][0]) / s;
    x = (m[0][1] + m[1][0]) / s;
    y = 0.25 * s;
    z = (m[1][2] + m[2][1]) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]);
    w = (m[1][0] - m[0][1]) / s;
    x = (m[0][2] + m[2][0]) / s;
    y = (m[1][2] + m[2][1]) / s;
    z = 0.25 * s;
  }
  let q = [w, x, y, z];
  if (q[0] < 0) q = [-q[0], -q[1], -q[2], -q[3]];
  const norm = Math.hypot(q[0], q[1], q[2], q[3]);
  if (norm > 1e-12) {
    q = [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
  }
  return q;
}

function evaluateExpressionJS(expr, trialData) {
  const nFrames = trialData.xyz.length;
  const trimmed = expr.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(v => Number.isFinite(Number(v)))) {
        const pNum = [Number(parsed[0]), Number(parsed[1]), Number(parsed[2])];
        return new Array(nFrames).fill(null).map(() => [...pNum]);
      }
    } catch (e) {
      // not simple JSON array, continue to normal parser
    }
  }

  const labels = trialData.labels;
  const coords = [];

  const regex = /(?:p|markers)\[['"]([^'"]+)['"]\]/g;
  let match;
  const usedMarkers = new Set();
  while ((match = regex.exec(expr)) !== null) {
    usedMarkers.add(match[1]);
  }
  for (const m of usedMarkers) {
    if (!labels.includes(m)) {
      throw new Error(`Marker "${m}" not found in trial labels.`);
    }
  }

  const markerIndices = {};
  for (const m of usedMarkers) {
    markerIndices[m] = labels.indexOf(m);
  }

  let cleanExpr = expr
    .replace(/np\.sin/g, "Math.sin")
    .replace(/np\.cos/g, "Math.cos")
    .replace(/np\.sqrt/g, "Math.sqrt")
    .replace(/np\.abs/g, "Math.abs");

  const fn = new Function("p", "Math", `return (${cleanExpr});`);

  for (let f = 0; f < nFrames; f++) {
    const pt = [NaN, NaN, NaN];
    for (let dim = 0; dim < 3; dim++) {
      const pDim = {};
      let dimValid = true;
      for (const m of usedMarkers) {
        const val = trialData.xyz[f][markerIndices[m]][dim];
        if (!Number.isFinite(val)) {
          dimValid = false;
          break;
        }
        pDim[m] = val;
      }
      if (dimValid) {
        try {
          pt[dim] = Number(fn(pDim, Math));
        } catch (e) {
          pt[dim] = NaN;
        }
      }
    }
    coords.push(pt);
  }
  return coords;
}

async function addVirtualPoint(name, expr, precomputedCoords = null) {
  if (!trial) return;
  const cleanName = name.trim();
  const cleanExpr = expr.trim();
  const errEl = $("vp-error");
  if (errEl) errEl.style.display = "none";

  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(cleanName)) {
    if (errEl) {
      errEl.textContent = "Point name must start with a letter and contain only letters, numbers, hyphens, and underscores.";
      errEl.style.display = "block";
    }
    return;
  }
  if (trial.labels.includes(cleanName)) {
    if (errEl) {
      errEl.textContent = `Point name "${cleanName}" already exists in trial labels.`;
      errEl.style.display = "block";
    }
    return;
  }

  let coords = precomputedCoords;
  if (!coords && boot.server) {
    try {
      const resp = await fetch("/api/analyze/evaluate_point", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ trial, name: cleanName, expression: cleanExpr })
      });
      if (resp.ok) {
        const res = await resp.json();
        coords = res.coords;
      }
    } catch (e) {
      console.warn("Server evaluation failed, falling back to client JS:", e);
    }
  }

  if (!coords) {
    try {
      coords = evaluateExpressionJS(cleanExpr, trial);
    } catch (err) {
      if (errEl) {
        errEl.textContent = "Evaluation error: " + err.message;
        errEl.style.display = "block";
      }
      return;
    }
  }

  trial.labels.push(cleanName);
  for (let f = 0; f < trial.xyz.length; f++) {
    trial.xyz[f].push(coords[f] || [NaN, NaN, NaN]);
  }
  if (rawLoadedXYZ) {
    for (let f = 0; f < rawLoadedXYZ.length; f++) {
      rawLoadedXYZ[f].push(coords[f] ? [...coords[f]] : null);
    }
  }

  virtualPoints.push({
    name: cleanName,
    expression: cleanExpr,
    coords
  });

  refreshMarkerSelectors();
  renderVirtualPointsTable();
  if ($("vp-name")) $("vp-name").value = "";
  if ($("vp-expr")) $("vp-expr").value = "";
  status(`Created virtual point "${cleanName}".`);
}

function renderVirtualPointsTable() {
  const table = $("vp-table");
  const tbody = $("vp-table-body");
  const empty = $("vp-empty-msg");
  const badge = $("vp-count-badge");
  if (!table || !tbody) return;

  if (badge) badge.textContent = `${virtualPoints.length} point${virtualPoints.length === 1 ? "" : "s"} defined`;

  if (!virtualPoints.length) {
    table.style.display = "none";
    if (empty) empty.style.display = "block";
    tbody.innerHTML = "";
    return;
  }

  table.style.display = "table";
  if (empty) empty.style.display = "none";
  tbody.innerHTML = "";

  virtualPoints.forEach((vp, idx) => {
    const tr = document.createElement("tr");
    tr.style.borderBottom = "1px solid var(--border-color)";

    const tdName = document.createElement("td");
    tdName.style.padding = "4px";
    tdName.style.fontWeight = "600";
    tdName.textContent = vp.name;

    const tdExpr = document.createElement("td");
    tdExpr.style.padding = "4px";
    tdExpr.style.fontFamily = "monospace";
    const isManual = vp.expression.trim().startsWith("[");
    const isCsv = vp.expression.startsWith("CSV [");
    tdExpr.textContent = isManual ? `📍 Manual ${vp.expression} m` : (isCsv ? `📊 ${vp.expression}` : vp.expression);

    const tdStatus = document.createElement("td");
    tdStatus.style.padding = "4px";
    tdStatus.style.textAlign = "center";
    tdStatus.style.color = "#22c55e";
    tdStatus.textContent = `✓ ${vp.coords.length}f`;

    const tdAct = document.createElement("td");
    tdAct.style.padding = "4px";
    tdAct.style.textAlign = "right";

    const btnExp = document.createElement("button");
    btnExp.type = "button";
    btnExp.textContent = "📥";
    btnExp.title = "Export trajectory to CSV";
    btnExp.style.padding = "2px 6px";
    btnExp.style.fontSize = "11px";
    btnExp.style.marginRight = "4px";
    btnExp.onclick = () => exportSingleMarkerCSV(vp.name);

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.textContent = "🗑";
    btnDel.style.padding = "2px 6px";
    btnDel.style.fontSize = "11px";
    btnDel.onclick = () => removeVirtualPoint(idx);

    tdAct.appendChild(btnExp);
    tdAct.appendChild(btnDel);

    tr.appendChild(tdName);
    tr.appendChild(tdExpr);
    tr.appendChild(tdStatus);
    tr.appendChild(tdAct);
    tbody.appendChild(tr);
  });
}

function removeVirtualPoint(index) {
  if (index < 0 || index >= virtualPoints.length) return;
  const removed = virtualPoints.splice(index, 1)[0];
  const lIdx = trial.labels.indexOf(removed.name);
  if (lIdx >= 0) {
    trial.labels.splice(lIdx, 1);
    for (let f = 0; f < trial.xyz.length; f++) {
      trial.xyz[f].splice(lIdx, 1);
    }
    if (rawLoadedXYZ) {
      for (let f = 0; f < rawLoadedXYZ.length; f++) {
        rawLoadedXYZ[f].splice(lIdx, 1);
      }
    }
  }
  refreshMarkerSelectors();
  renderVirtualPointsTable();
  status(`Removed virtual point "${removed.name}".`);
}

function exportVirtualPointsPipeline() {
  if (!virtualPoints.length) {
    status("No virtual points defined to export.", true);
    return;
  }
  const lines = [
    '"""Virtual Points Creation Pipeline (NumPy / OpenBiomech)"""',
    "import numpy as np",
    "",
    "def create_virtual_points(p):",
    "    # p is a dictionary of marker trajectories {label: (n_frames, 3) ndarray}",
  ];
  virtualPoints.forEach(vp => {
    const expr = vp.expression.trim();
    if (expr.startsWith("[")) {
      lines.push(`    # Static manual coordinates across frames [X, Y, Z]`);
      lines.push(`    p['${vp.name}'] = np.tile(np.array(${expr}), (len(next(iter(p.values()))), 1))`);
    } else {
      lines.push(`    p['${vp.name}'] = ${expr}`);
    }
  });
  lines.push("    return p");
  lines.push("");

  const script = lines.join("\n");
  const trialStem = (trial && trial.name ? trial.name : "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  download(script, `${trialStem}_virtual_points_pipeline.py`, "text/x-python");
  status("Exported virtual points pipeline script.");
}

async function loadVirtualPointsPipeline(file) {
  try {
    const text = await file.text();
    const regex = /p\[['"]([^'"]+)['"]\]\s*=\s*(.+)$/gm;
    let match;
    let count = 0;
    while ((match = regex.exec(text)) !== null) {
      const name = match[1];
      const expr = match[2].trim();
      await addVirtualPoint(name, expr);
      count++;
    }
    status(`Loaded ${count} virtual point(s) from pipeline.`);
  } catch (e) {
    status("Failed to load pipeline: " + e.message, true);
  }
}

function parseTrajectoryCSV(text, expectedFrames) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"));
  if (!lines.length) throw new Error("CSV file is empty.");

  const first = lines[0];
  let delim = ",";
  if (first.includes(";") && (first.match(/;/g) || []).length >= 2) delim = ";";
  else if (first.includes("\t")) delim = "\t";
  else if (!first.includes(",") && /\s{2,}/.test(first)) delim = /\s+/;

  const rawRows = lines.map(l => typeof delim === "string" ? l.split(delim).map(s => s.trim()) : l.split(delim).map(s => s.trim()));
  if (!rawRows.length) throw new Error("No data rows found in CSV.");

  const headerCandidate = rawRows[0];
  let hasHeader = false;
  for (const cell of headerCandidate) {
    if (isNaN(parseFloat(cell))) {
      hasHeader = true;
      break;
    }
  }

  let xIdx = 0, yIdx = 1, zIdx = 2;
  let dataRows = rawRows;
  if (hasHeader) {
    dataRows = rawRows.slice(1);
    const colNames = headerCandidate.map(c => c.toLowerCase());
    const mX = colNames.findIndex(c => /\b(x|pos_x|coord_x|x_m)\b/.test(c) || c === "x");
    const mY = colNames.findIndex(c => /\b(y|pos_y|coord_y|y_m)\b/.test(c) || c === "y");
    const mZ = colNames.findIndex(c => /\b(z|pos_z|coord_z|z_m)\b/.test(c) || c === "z");
    if (mX >= 0 && mY >= 0 && mZ >= 0) {
      xIdx = mX; yIdx = mY; zIdx = mZ;
    } else {
      const nCols = headerCandidate.length;
      if (nCols === 4) { xIdx = 1; yIdx = 2; zIdx = 3; }
      else if (nCols >= 5) { xIdx = 2; yIdx = 3; zIdx = 4; }
    }
  } else {
    const nCols = headerCandidate.length;
    if (nCols === 4) { xIdx = 1; yIdx = 2; zIdx = 3; }
    else if (nCols >= 5) { xIdx = 2; yIdx = 3; zIdx = 4; }
  }

  const nanStrings = new Set(["", "nan", "none", "null", "-", "na", "n/a"]);
  const coords = [];
  for (const row of dataRows) {
    const parseCol = idx => {
      if (idx >= row.length) return NaN;
      const s = row[idx].toLowerCase();
      if (nanStrings.has(s)) return NaN;
      const val = parseFloat(s);
      return Number.isFinite(val) ? val : NaN;
    };
    const x = parseCol(xIdx), y = parseCol(yIdx), z = parseCol(zIdx);
    coords.push([x, y, z]);
  }

  if (expectedFrames && expectedFrames > 0) {
    while (coords.length < expectedFrames) {
      coords.push([NaN, NaN, NaN]);
    }
    if (coords.length > expectedFrames) {
      coords.length = expectedFrames;
    }
  }

  return coords;
}

function parseFrameListText(text) {
  const frames = new Set();
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"));
  for (const line of lines) {
    const tokens = line.split(/[,;\s]+/);
    for (let token of tokens) {
      token = token.trim();
      if (!token || ["frame", "frames", "index", "f", "id"].includes(token.toLowerCase())) continue;
      const rangeMatch = token.match(/^(\d+)(?:-|\.\.)(\d+)$/);
      if (rangeMatch) {
        let s = parseInt(rangeMatch[1], 10);
        let e = parseInt(rangeMatch[2], 10);
        if (s > e) [s, e] = [e, s];
        for (let i = s; i <= e; i++) frames.add(i);
        continue;
      }
      const val = parseInt(token, 10);
      if (Number.isFinite(val) && val >= 0) frames.add(val);
    }
  }
  return Array.from(frames).sort((a, b) => a - b);
}

function exportSingleMarkerCSV(markerNameOrIdx) {
  if (!trial) {
    status("Load a trial before exporting marker CSV.", true);
    return;
  }
  let idx = -1;
  let name = "";
  if (typeof markerNameOrIdx === "number") {
    idx = markerNameOrIdx;
    name = trial.labels[idx] || `marker_${idx + 1}`;
  } else {
    name = String(markerNameOrIdx);
    idx = trial.labels.indexOf(name);
  }
  if (idx < 0 || idx >= trial.labels.length) {
    status(`Marker "${name}" not found in trial.`, true);
    return;
  }

  const rate = trial.rate_hz > 0 ? trial.rate_hz : 100.0;
  const lines = ["frame,time_s,x,y,z"];
  for (let f = 0; f < trial.xyz.length; f++) {
    const t = (f / rate).toFixed(5);
    const pt = trial.xyz[f][idx];
    if (valid(pt)) {
      lines.push(`${f},${t},${pt[0].toFixed(6)},${pt[1].toFixed(6)},${pt[2].toFixed(6)}`);
    } else {
      lines.push(`${f},${t},,,`);
    }
  }
  const trialStem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  download(lines.join("\n") + "\n", `${trialStem}_${name}_trajectory.csv`, "text/csv");
  status(`Exported CSV trajectory for "${name}" (${trial.xyz.length} frames).`);
}

function replaceMarkerTrajectory(targetMarkerIdx, coords, sourceDesc = "CSV") {
  if (!trial || targetMarkerIdx < 0 || targetMarkerIdx >= trial.labels.length) return;
  const markerName = trial.labels[targetMarkerIdx];

  // Backup original before first modification
  if (!interpolatedMarkers[targetMarkerIdx] && rawLoadedXYZ) {
    interpolatedMarkers[targetMarkerIdx] = rawLoadedXYZ.map(f => (f[targetMarkerIdx] ? [...f[targetMarkerIdx]] : null));
  }

  for (let f = 0; f < trial.xyz.length; f++) {
    const pt = coords[f];
    const isV = pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && Number.isFinite(pt[2]);
    const val = isV ? [pt[0], pt[1], pt[2]] : [NaN, NaN, NaN];
    trial.xyz[f][targetMarkerIdx] = val;
    if (rawLoadedXYZ && rawLoadedXYZ[f]) {
      rawLoadedXYZ[f][targetMarkerIdx] = isV ? [pt[0], pt[1], pt[2]] : null;
    }
  }

  recomputeTrialXYZ();
  refresh3DViewport();
  updateTable();
  status(`Replaced trajectory for marker "${markerName}" (${coords.length} frames from ${sourceDesc}).`);
}

function blankMarkerFrames(targetMarkerIdx, frameList) {
  if (!trial || targetMarkerIdx < 0 || targetMarkerIdx >= trial.labels.length) return;
  const markerName = trial.labels[targetMarkerIdx];

  if (!interpolatedMarkers[targetMarkerIdx] && rawLoadedXYZ) {
    interpolatedMarkers[targetMarkerIdx] = rawLoadedXYZ.map(f => (f[targetMarkerIdx] ? [...f[targetMarkerIdx]] : null));
  }

  let count = 0;
  frameList.forEach(f => {
    if (f >= 0 && f < trial.xyz.length) {
      trial.xyz[f][targetMarkerIdx] = [NaN, NaN, NaN];
      if (rawLoadedXYZ && rawLoadedXYZ[f]) {
        rawLoadedXYZ[f][targetMarkerIdx] = null;
      }
      count++;
    }
  });

  recomputeTrialXYZ();
  refresh3DViewport();
  updateTable();
  status(`Blanked ${count} frames for marker "${markerName}" (NaN gaps created).`);
}

function restoreMarkerTrajectory(targetMarkerIdx) {
  if (!trial || targetMarkerIdx < 0 || targetMarkerIdx >= trial.labels.length) return;
  const markerName = trial.labels[targetMarkerIdx];

  if (interpolatedMarkers[targetMarkerIdx]) {
    const backup = interpolatedMarkers[targetMarkerIdx];
    for (let f = 0; f < trial.xyz.length; f++) {
      const pt = backup[f];
      trial.xyz[f][targetMarkerIdx] = pt ? [...pt] : [NaN, NaN, NaN];
      if (rawLoadedXYZ && rawLoadedXYZ[f]) {
        rawLoadedXYZ[f][targetMarkerIdx] = pt ? [...pt] : null;
      }
    }
    delete interpolatedMarkers[targetMarkerIdx];
  } else {
    status(`No modifications found to restore for marker "${markerName}".`);
    return;
  }

  recomputeTrialXYZ();
  refresh3DViewport();
  updateTable();
  status(`Restored original trajectory for marker "${markerName}".`);
}

window.parseTrajectoryCSV = parseTrajectoryCSV;
window.parseFrameListText = parseFrameListText;
window.exportSingleMarkerCSV = exportSingleMarkerCSV;
window.replaceMarkerTrajectory = replaceMarkerTrajectory;
window.blankMarkerFrames = blankMarkerFrames;
window.restoreMarkerTrajectory = restoreMarkerTrajectory;
window.addVirtualPoint = addVirtualPoint;

function updateKinematicsBasisFeedback() {
  if (!trial || !trial.labels.length) return;

  const getPt = id => {
    const el = $(id);
    if (!el) return null;
    const idx = Number(el.value);
    if (idx >= 0 && idx < trial.labels.length && trial.xyz[0]) {
      return trial.xyz[0][idx];
    }
    return null;
  };

  const s1O = getPt("s1-origin");
  const s1P = getPt("s1-primary-pt");
  const s1Pl = getPt("s1-plane-pt");
  const bS1 = $("s1-ortho-badge");
  if (s1O && s1P && s1Pl && $("s1-origin")?.value !== $("s1-primary-pt")?.value) {
    const pAxis = $("s1-primary-axis") ? $("s1-primary-axis").value : "+z";
    const plAxis = $("s1-plane-axis") ? $("s1-plane-axis").value : "+y";
    const res = buildOrthonormalBasisJS([s1O], [s1P], [s1Pl], pAxis, plAxis);
    if (res.valid[0]) {
      const det = matrixDet3x3(res.bases[0]);
      if (bS1) {
        bS1.textContent = `✓ Orthonormal 90.0° (||ex||=1.000, ||ey||=1.000, ||ez||=1.000, det=+${det.toFixed(3)})`;
        bS1.style.color = "#22c55e";
      }
    } else if (bS1) {
      bS1.textContent = "⚠ Degenerate points (points collinear or identical)";
      bS1.style.color = "#ef4444";
    }
  } else if (bS1) {
    bS1.textContent = "Select 3 distinct points (Origin, Primary, Plane)";
    bS1.style.color = "var(--text-muted)";
  }

  const s2O = getPt("s2-origin");
  const s2P = getPt("s2-primary-pt");
  const s2Pl = getPt("s2-plane-pt");
  const bS2 = $("s2-ortho-badge");
  if (s2O && s2P && s2Pl && $("s2-origin")?.value !== $("s2-primary-pt")?.value) {
    const pAxis = $("s2-primary-axis") ? $("s2-primary-axis").value : "+z";
    const plAxis = $("s2-plane-axis") ? $("s2-plane-axis").value : "+y";
    const res = buildOrthonormalBasisJS([s2O], [s2P], [s2Pl], pAxis, plAxis);
    if (res.valid[0]) {
      const det = matrixDet3x3(res.bases[0]);
      if (bS2) {
        bS2.textContent = `✓ Orthonormal 90.0° (||ex||=1.000, ||ey||=1.000, ||ez||=1.000, det=+${det.toFixed(3)})`;
        bS2.style.color = "#22c55e";
      }
    } else if (bS2) {
      bS2.textContent = "⚠ Degenerate points (points collinear or identical)";
      bS2.style.color = "#ef4444";
    }
  } else if (bS2) {
    bS2.textContent = "Select 3 distinct points (Origin, Primary, Plane)";
    bS2.style.color = "var(--text-muted)";
  }
}

async function computeKinematics() {
  if (!trial) {
    status("No trial loaded.", true);
    return;
  }

  const markerAt = id => trial.labels[Number($(id)?.value || 0)];
  const s1Origin = markerAt("s1-origin");
  const s1PrimaryPt = markerAt("s1-primary-pt");
  const s1PlanePt = markerAt("s1-plane-pt");
  const s1PrimaryAxis = $("s1-primary-axis") ? $("s1-primary-axis").value : "+z";
  const s1PlaneAxis = $("s1-plane-axis") ? $("s1-plane-axis").value : "+y";

  const s2Origin = markerAt("s2-origin");
  const s2PrimaryPt = markerAt("s2-primary-pt");
  const s2PlanePt = markerAt("s2-plane-pt");
  const s2PrimaryAxis = $("s2-primary-axis") ? $("s2-primary-axis").value : "+z";
  const s2PlaneAxis = $("s2-plane-axis") ? $("s2-plane-axis").value : "+y";

  const sequence = $("kinematics-sequence-select") ? $("kinematics-sequence-select").value : "zxy";
  const sgMode = $("sg-mode") ? $("sg-mode").value : "identity";

  kinematicsConfig.s1 = {
    name: $("s1-name") ? $("s1-name").value : "Segment 1",
    origin: s1Origin,
    primaryPt: s1PrimaryPt,
    planePt: s1PlanePt,
    primaryAxis: s1PrimaryAxis,
    planeAxis: s1PlaneAxis
  };
  kinematicsConfig.s2 = {
    name: $("s2-name") ? $("s2-name").value : "Segment 2",
    origin: s2Origin,
    primaryPt: s2PrimaryPt,
    planePt: s2PlanePt,
    primaryAxis: s2PrimaryAxis,
    planeAxis: s2PlaneAxis
  };
  kinematicsConfig.sequence = sequence;
  kinematicsConfig.sgMode = sgMode;

  status("Computing orthonormal segment bases and relative kinematics MR = (MR2 · s2) · sg.T...");

  let computedOnServer = false;
  if (boot.server) {
    try {
      const payload = {
        trial,
        virtual_points: virtualPoints.map(vp => ({ name: vp.name, expression: vp.expression })),
        s1: {
          origin: s1Origin,
          primary_pt: s1PrimaryPt,
          plane_pt: s1PlanePt,
          primary_axis: s1PrimaryAxis,
          plane_axis: s1PlaneAxis
        },
        s2: {
          origin: s2Origin,
          primary_pt: s2PrimaryPt,
          plane_pt: s2PlanePt,
          primary_axis: s2PrimaryAxis,
          plane_axis: s2PlaneAxis
        },
        sequence
      };
      if (sgMode === "active_lcs" && currentLCS && currentLCS.rotMatrix) {
        payload.sg = currentLCS.rotMatrix;
      } else if (sgMode === "custom") {
        payload.sg = {
          origin: markerAt("sg-origin"),
          primary_pt: markerAt("sg-primary-pt"),
          plane_pt: markerAt("sg-plane-pt"),
          primary_axis: "+z",
          plane_axis: "+y"
        };
      }
      const resp = await fetch("/api/analyze/kinematics_bases", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });
      if (resp.ok) {
        const res = await resp.json();
        kinematicsData.s1Bases = res.s1_bases;
        kinematicsData.s1Origin = res.s1_origin;
        kinematicsData.s2Bases = res.s2_bases;
        kinematicsData.s2Origin = res.s2_origin;
        kinematicsData.sgBases = res.sg_bases;
        kinematicsData.MR2 = res.MR2;
        kinematicsData.MR = res.MR;
        kinematicsData.euler = res.euler;
        kinematicsData.quaternions = res.quaternions;
        kinematicsData.valid = res.valid;
        computedOnServer = true;
      }
    } catch (e) {
      console.warn("Server kinematics failed, computing client-side:", e);
    }
  }

  if (!computedOnServer) {
    const getTrajectory = mName => {
      const idx = trial.labels.indexOf(mName);
      return idx >= 0 ? trial.xyz.map(fr => fr[idx]) : [];
    };
    const s1OrigPts = getTrajectory(s1Origin);
    const s1PrimPts = getTrajectory(s1PrimaryPt);
    const s1PlanePts = getTrajectory(s1PlanePt);

    const s2OrigPts = getTrajectory(s2Origin);
    const s2PrimPts = getTrajectory(s2PrimaryPt);
    const s2PlanePts = getTrajectory(s2PlanePt);

    const s1Res = buildOrthonormalBasisJS(s1OrigPts, s1PrimPts, s1PlanePts, s1PrimaryAxis, s1PlaneAxis);
    const s2Res = buildOrthonormalBasisJS(s2OrigPts, s2PrimPts, s2PlanePts, s2PrimaryAxis, s2PlaneAxis);

    const nFrames = trial.xyz.length;
    let sgBases = [];
    if (sgMode === "active_lcs" && currentLCS && currentLCS.rotMatrix) {
      sgBases = new Array(nFrames).fill(currentLCS.rotMatrix);
    } else {
      const eye = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
      sgBases = new Array(nFrames).fill(eye);
    }

    const mr2List = [];
    const mrList = [];
    const eulerList = [];
    const quatList = [];
    const validList = [];

    for (let f = 0; f < nFrames; f++) {
      const b1 = s1Res.bases[f];
      const b2 = s2Res.bases[f];
      const bg = sgBases[f];
      const fValid = s1Res.valid[f] && s2Res.valid[f];
      validList.push(fValid);

      if (fValid) {
        const mr2 = matrixMultiply3x3(bg, matrixTranspose3x3(b1));
        const mr = matrixMultiply3x3(matrixMultiply3x3(mr2, b2), matrixTranspose3x3(bg));
        const eul = matrixToEulerJS(mr, sequence);
        const q = matrixToQuaternionJS(mr);
        mr2List.push(mr2);
        mrList.push(mr);
        eulerList.push(eul);
        quatList.push(q);
      } else {
        mr2List.push([[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]]);
        mrList.push([[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]]);
        eulerList.push([NaN, NaN, NaN]);
        quatList.push([NaN, NaN, NaN, NaN]);
      }
    }

    kinematicsData.s1Bases = s1Res.bases;
    kinematicsData.s1Origin = s1OrigPts;
    kinematicsData.s2Bases = s2Res.bases;
    kinematicsData.s2Origin = s2OrigPts;
    kinematicsData.sgBases = sgBases;
    kinematicsData.MR2 = mr2List;
    kinematicsData.MR = mrList;
    kinematicsData.euler = eulerList;
    kinematicsData.quaternions = quatList;
    kinematicsData.valid = validList;
  }

  kinematicsConfig.computed = true;

  if (!Array.isArray(analysisResults.orientations)) analysisResults.orientations = [];
  analysisResults.orientations.push({
    schema: "openbiomech-segment-kinematics",
    schema_version: 1,
    definition: {
      s1: kinematicsConfig.s1,
      s2: kinematicsConfig.s2,
      sequence: kinematicsConfig.sequence,
    },
    quaternion_convention: "scalar-first wxyz",
    euler: {
      xyz: kinematicsData.euler,
      xzy: kinematicsData.euler,
      yxz: kinematicsData.euler,
      yzx: kinematicsData.euler,
      zxy: kinematicsData.euler,
      zyx: kinematicsData.euler,
    },
    quaternions: kinematicsData.quaternions,
    MR: kinematicsData.MR,
    MR2: kinematicsData.MR2,
  });

  if ($("kinematics-status-badge")) {
    $("kinematics-status-badge").textContent = `MR (${sequence.toUpperCase()}) Live`;
    $("kinematics-status-badge").style.color = "var(--accent)";
  }

  const tabBtn = document.querySelector(".kinematics-tab-btn[data-tab='kinematics']");
  if (tabBtn) tabBtn.click();

  updateKinematicsLiveUI();
  draw();
  status(`Kinematics active: MR live in 3D viewport and telemetry window (${sequence.toUpperCase()}).`);
}

function updateKinematicsLiveUI() {
  if (!$("modal-kinematics") || $("modal-kinematics").hidden) return;
  if (!trial) return;

  if ($("kinematics-live-frame-info")) {
    const timeSec = trial.rate_hz > 0 ? (frame / trial.rate_hz).toFixed(3) : "0.000";
    $("kinematics-live-frame-info").textContent =
      `Frame: ${frame + 1} / ${trial.xyz.length} (${timeSec} s)`;
  }

  if (!kinematicsConfig.computed || !kinematicsData.MR) return;

  const curMR = kinematicsData.MR[frame];
  if (curMR && Number.isFinite(curMR[0][0])) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const cell = $(`mr-${r}${c}`);
        if (cell) cell.textContent = curMR[r][c].toFixed(4);
      }
    }
  }

  const curEuler = kinematicsData.euler ? kinematicsData.euler[frame] : null;
  if (curEuler && Number.isFinite(curEuler[0])) {
    if ($("euler-val-alpha")) $("euler-val-alpha").textContent = `${curEuler[0] >= 0 ? "+" : ""}${curEuler[0].toFixed(2)}°`;
    if ($("euler-val-beta")) $("euler-val-beta").textContent = `${curEuler[1] >= 0 ? "+" : ""}${curEuler[1].toFixed(2)}°`;
    if ($("euler-val-gamma")) $("euler-val-gamma").textContent = `${curEuler[2] >= 0 ? "+" : ""}${curEuler[2].toFixed(2)}°`;
  }

  const curQuat = kinematicsData.quaternions ? kinematicsData.quaternions[frame] : null;
  if (curQuat && Number.isFinite(curQuat[0])) {
    if ($("quat-display-val")) {
      $("quat-display-val").textContent =
        `q = (${curQuat[0].toFixed(4)}, ${curQuat[1].toFixed(4)}, ${curQuat[2].toFixed(4)}, ${curQuat[3].toFixed(4)})`;
    }
    const qNorm = Math.hypot(curQuat[0], curQuat[1], curQuat[2], curQuat[3]);
    if ($("quat-norm-badge")) $("quat-norm-badge").textContent = `||q|| = ${qNorm.toFixed(4)}`;
  }

  // Longitudinal Axes Included Angle (Dot Product between s1 and s2 Z-axes)
  if (kinematicsData.s1Bases && kinematicsData.s2Bases) {
    const b1 = kinematicsData.s1Bases[frame];
    const b2 = kinematicsData.s2Bases[frame];
    if (b1 && b2 && Number.isFinite(b1[0][2]) && Number.isFinite(b2[0][2])) {
      const ez1 = [b1[0][2], b1[1][2], b1[2][2]];
      const ez2 = [b2[0][2], b2[1][2], b2[2][2]];
      const dot = ez1[0] * ez2[0] + ez1[1] * ez2[1] + ez1[2] * ez2[2];
      const cosVal = Math.max(-1.0, Math.min(1.0, dot));
      const thetaDeg = Math.acos(cosVal) * (180.0 / Math.PI);
      if ($("kin-long-angle-val")) {
        $("kin-long-angle-val").textContent = `${thetaDeg.toFixed(2)}°`;
      }
    } else {
      if ($("kin-long-angle-val")) $("kin-long-angle-val").textContent = "— °";
    }
  }
}

function drawKinematicsTriads(targetCtx, w, h) {
  if (!kinematicsConfig.computed || !kinematicsConfig.showTriads || !kinematicsData.MR) return;
  const isLight = currentTheme === "light";
  const colors = isLight
    ? ["#dc2626", "#16a34a", "#2563eb"]
    : ["#ef4444", "#22c55e", "#3b82f6"];
  const scale = kinematicsConfig.triadScale || 0.12;

  // Draw s1 triad
  if (kinematicsData.s1Origin && kinematicsData.s1Bases) {
    const o1 = kinematicsData.s1Origin[frame];
    const b1 = kinematicsData.s1Bases[frame];
    if (valid(o1) && b1 && Number.isFinite(b1[0][0])) {
      const axisLabels = ["X_s1", "Y_s1", "Z_s1"];
      for (let col = 0; col < 3; col++) {
        const tip = [
          o1[0] + scale * b1[0][col],
          o1[1] + scale * b1[1][col],
          o1[2] + scale * b1[2][col]
        ];
        line(o1, tip, colors[col], 3, targetCtx, w, h);
        const pTip = project(tip, w, h);
        targetCtx.fillStyle = colors[col];
        targetCtx.font = "bold 11px system-ui, sans-serif";
        targetCtx.fillText(axisLabels[col], pTip[0] + 4, pTip[1]);
      }
      const pO1 = project(o1, w, h);
      targetCtx.beginPath();
      targetCtx.arc(pO1[0], pO1[1], 4, 0, Math.PI * 2);
      targetCtx.fillStyle = "#3b82f6";
      targetCtx.fill();
      targetCtx.fillStyle = isLight ? "#0f172a" : "#ffffff";
      targetCtx.font = "bold 11px system-ui, sans-serif";
      targetCtx.fillText("s1 (" + (kinematicsConfig.s1.name || "s1") + ")", pO1[0] + 6, pO1[1] - 4);
    }
  }

  // Draw s2 triad
  if (kinematicsData.s2Origin && kinematicsData.s2Bases) {
    const o2 = kinematicsData.s2Origin[frame];
    const b2 = kinematicsData.s2Bases[frame];
    if (valid(o2) && b2 && Number.isFinite(b2[0][0])) {
      const axisLabels = ["X_s2", "Y_s2", "Z_s2"];
      for (let col = 0; col < 3; col++) {
        const tip = [
          o2[0] + scale * b2[0][col],
          o2[1] + scale * b2[1][col],
          o2[2] + scale * b2[2][col]
        ];
        line(o2, tip, colors[col], 3, targetCtx, w, h);
        const pTip = project(tip, w, h);
        targetCtx.fillStyle = colors[col];
        targetCtx.font = "bold 11px system-ui, sans-serif";
        targetCtx.fillText(axisLabels[col], pTip[0] + 4, pTip[1]);
      }
      const pO2 = project(o2, w, h);
      targetCtx.beginPath();
      targetCtx.arc(pO2[0], pO2[1], 4, 0, Math.PI * 2);
      targetCtx.fillStyle = "#10b981";
      targetCtx.fill();
      targetCtx.fillStyle = isLight ? "#0f172a" : "#ffffff";
      targetCtx.font = "bold 11px system-ui, sans-serif";
      targetCtx.fillText("s2 (" + (kinematicsConfig.s2.name || "s2") + ")", pO2[0] + 6, pO2[1] - 4);
    }
  }
}

function drawVectorAngle3D(targetCtx, w, h) {
  if (!trial || !showAngle || !trial.xyz[frame]) return;
  const isLight = currentTheme === "light";
  const framePts = trial.xyz[frame];
  const is3pt = angleMode === "3pt";
  const isAbs = angleMode === "abs";

  const colorU = isLight ? "#0284c7" : "#38bdf8"; // Cyan
  const colorV = isLight ? "#d97706" : "#fbbf24"; // Amber/Gold
  const colorArc = isLight ? "#7c3aed" : "#c084fc"; // Purple
  const colorText = isLight ? "#0f172a" : "#ffffff";

  if (is3pt) {
    const a = Number($("angle-marker-a") ? $("angle-marker-a").value : 0);
    const b = Number($("angle-marker-b") ? $("angle-marker-b").value : 1);
    const c = Number($("angle-marker-c") ? $("angle-marker-c").value : 2);
    const pa = framePts[a], pb = framePts[b], pc = framePts[c];
    if (!valid(pa) || !valid(pb) || !valid(pc)) return;

    // u = pa - pb, v = pc - pb
    const u = [pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]];
    const v = [pc[0] - pb[0], pc[1] - pb[1], pc[2] - pb[2]];
    const normU = Math.hypot(u[0], u[1], u[2]);
    const normV = Math.hypot(v[0], v[1], v[2]);
    if (normU <= 1e-9 || normV <= 1e-9) return;

    // Draw Vector Lines: pb -> pa (u) and pb -> pc (v)
    line(pb, pa, colorU, 2.5, targetCtx, w, h);
    line(pb, pc, colorV, 2.5, targetCtx, w, h);

    // Highlight Vertex pb with a ring
    const pVertex = project(pb, w, h);
    targetCtx.beginPath();
    targetCtx.arc(pVertex[0], pVertex[1], markerSize * 1.8, 0, Math.PI * 2);
    targetCtx.strokeStyle = colorArc;
    targetCtx.lineWidth = 2;
    targetCtx.stroke();

    // Compute angle theta
    const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const cosVal = Math.max(-1.0, Math.min(1.0, dot / (normU * normV)));
    const thetaRad = Math.acos(cosVal);
    const thetaDeg = thetaRad * (180.0 / Math.PI);

    // Draw 3D Circular Arc around vertex pb in plane of (u, v)
    const e1 = [u[0] / normU, u[1] / normU, u[2] / normU];
    const vDotE1 = v[0] * e1[0] + v[1] * e1[1] + v[2] * e1[2];
    let e2 = [v[0] - vDotE1 * e1[0], v[1] - vDotE1 * e1[1], v[2] - vDotE1 * e1[2]];
    const normE2 = Math.hypot(e2[0], e2[1], e2[2]);
    if (normE2 > 1e-9) {
      e2 = [e2[0] / normE2, e2[1] / normE2, e2[2] / normE2];
      const arcRadius = Math.min(Math.max(0.04, Math.min(normU, normV) * 0.35), 0.25);
      const steps = 16;
      let midPt2D = null;

      targetCtx.beginPath();
      targetCtx.strokeStyle = colorArc;
      targetCtx.lineWidth = 2;

      for (let s = 0; s <= steps; s++) {
        const phi = (s / steps) * thetaRad;
        const pt3D = [
          pb[0] + arcRadius * (Math.cos(phi) * e1[0] + Math.sin(phi) * e2[0]),
          pb[1] + arcRadius * (Math.cos(phi) * e1[1] + Math.sin(phi) * e2[1]),
          pb[2] + arcRadius * (Math.cos(phi) * e1[2] + Math.sin(phi) * e2[2]),
        ];
        const pt2D = project(pt3D, w, h);
        if (s === 0) {
          targetCtx.moveTo(pt2D[0], pt2D[1]);
        } else {
          targetCtx.lineTo(pt2D[0], pt2D[1]);
        }
        if (s === Math.floor(steps / 2)) {
          midPt2D = pt2D;
        }
      }
      targetCtx.stroke();

      // Draw angle text billboard near midpoint of the arc
      if (midPt2D) {
        targetCtx.font = "bold 11px system-ui, sans-serif";
        const labelText = `θ = ${thetaDeg.toFixed(1)}°`;
        const textWidth = targetCtx.measureText(labelText).width;
        targetCtx.fillStyle = isLight ? "rgba(255, 255, 255, 0.88)" : "rgba(15, 23, 42, 0.88)";
        targetCtx.fillRect(midPt2D[0] + 6, midPt2D[1] - 12, textWidth + 8, 16);
        targetCtx.strokeStyle = colorArc;
        targetCtx.lineWidth = 1;
        targetCtx.strokeRect(midPt2D[0] + 6, midPt2D[1] - 12, textWidth + 8, 16);
        targetCtx.fillStyle = colorText;
        targetCtx.fillText(labelText, midPt2D[0] + 10, midPt2D[1]);
      }
    }
  } else if (isAbs) {
    const absA = Number($("angle-abs-a") ? $("angle-abs-a").value : 0);
    const absB = Number($("angle-abs-b") ? $("angle-abs-b").value : 1);
    const absAxis = $("angle-abs-axis") ? $("angle-abs-axis").value : "+Z";
    const pa = framePts[absA], pb = framePts[absB];
    if (!valid(pa) || !valid(pb)) return;

    // Segment vector u from pa to pb
    const rawU = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
    const axisData = getGlobalAxisVector(absAxis, rawU);
    const u = axisData.uVec;
    const v = axisData.refVec;
    const normU = Math.hypot(u[0], u[1], u[2]);
    const normV = Math.hypot(v[0], v[1], v[2]);
    if (normU <= 1e-9 || normV <= 1e-9) return;

    // Draw Segment Vector Line: pa -> pb
    line(pa, pb, colorU, 2.5, targetCtx, w, h);

    // Draw Reference Axis Ray starting at Origin pa
    const refLen = Math.max(0.12, normU * 0.75);
    const pRefEnd = [pa[0] + v[0] * refLen, pa[1] + v[1] * refLen, pa[2] + v[2] * refLen];
    const colorRef = "#10b981"; // Emerald Green for SG global reference axis
    line(pa, pRefEnd, colorRef, 2.5, targetCtx, w, h);

    // Highlight Origin pa with a ring
    const pOrigin = project(pa, w, h);
    targetCtx.beginPath();
    targetCtx.arc(pOrigin[0], pOrigin[1], markerSize * 1.8, 0, Math.PI * 2);
    targetCtx.strokeStyle = colorArc;
    targetCtx.lineWidth = 2;
    targetCtx.stroke();

    // Compute angle theta
    const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const cosVal = Math.max(-1.0, Math.min(1.0, dot / (normU * normV)));
    const thetaRad = Math.acos(cosVal);
    const thetaDeg = thetaRad * (180.0 / Math.PI);

    // Draw 3D Circular Arc around vertex pa in plane of (u, v)
    const e1 = [u[0] / normU, u[1] / normU, u[2] / normU];
    const vDotE1 = v[0] * e1[0] + v[1] * e1[1] + v[2] * e1[2];
    let e2 = [v[0] - vDotE1 * e1[0], v[1] - vDotE1 * e1[1], v[2] - vDotE1 * e1[2]];
    const normE2 = Math.hypot(e2[0], e2[1], e2[2]);
    if (normE2 > 1e-9) {
      e2 = [e2[0] / normE2, e2[1] / normE2, e2[2] / normE2];
      const arcRadius = Math.min(Math.max(0.04, normU * 0.35), 0.25);
      const steps = 16;
      let midPt2D = null;

      targetCtx.beginPath();
      targetCtx.strokeStyle = colorArc;
      targetCtx.lineWidth = 2;

      for (let s = 0; s <= steps; s++) {
        const phi = (s / steps) * thetaRad;
        const pt3D = [
          pa[0] + arcRadius * (Math.cos(phi) * e1[0] + Math.sin(phi) * e2[0]),
          pa[1] + arcRadius * (Math.cos(phi) * e1[1] + Math.sin(phi) * e2[1]),
          pa[2] + arcRadius * (Math.cos(phi) * e1[2] + Math.sin(phi) * e2[2]),
        ];
        const pt2D = project(pt3D, w, h);
        if (s === 0) {
          targetCtx.moveTo(pt2D[0], pt2D[1]);
        } else {
          targetCtx.lineTo(pt2D[0], pt2D[1]);
        }
        if (s === Math.floor(steps / 2)) {
          midPt2D = pt2D;
        }
      }
      targetCtx.stroke();

      // Draw angle text billboard near midpoint of the arc
      if (midPt2D) {
        targetCtx.font = "bold 11px system-ui, sans-serif";
        const labelText = `θ = ${thetaDeg.toFixed(1)}° (${absAxis})`;
        const textWidth = targetCtx.measureText(labelText).width;
        targetCtx.fillStyle = isLight ? "rgba(255, 255, 255, 0.88)" : "rgba(15, 23, 42, 0.88)";
        targetCtx.fillRect(midPt2D[0] + 6, midPt2D[1] - 12, textWidth + 8, 16);
        targetCtx.strokeStyle = colorArc;
        targetCtx.lineWidth = 1;
        targetCtx.strokeRect(midPt2D[0] + 6, midPt2D[1] - 12, textWidth + 8, 16);
        targetCtx.fillStyle = colorText;
        targetCtx.fillText(labelText, midPt2D[0] + 10, midPt2D[1]);
      }
    }
  } else {
    // 4pt mode: Vector 1 (p1 -> p2) and Vector 2 (p3 -> p4)
    const v1a = Number($("angle-v1-a") ? $("angle-v1-a").value : 0);
    const v1b = Number($("angle-v1-b") ? $("angle-v1-b").value : 1);
    const v2c = Number($("angle-v2-c") ? $("angle-v2-c").value : 2);
    const v2d = Number($("angle-v2-d") ? $("angle-v2-d").value : 3);
    const p1 = framePts[v1a], p2 = framePts[v1b], p3 = framePts[v2c], p4 = framePts[v2d];
    if (!valid(p1) || !valid(p2) || !valid(p3) || !valid(p4)) return;

    line(p1, p2, colorU, 2.5, targetCtx, w, h);
    line(p3, p4, colorV, 2.5, targetCtx, w, h);

    const u = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
    const v = [p4[0] - p3[0], p4[1] - p3[1], p4[2] - p3[2]];
    const normU = Math.hypot(u[0], u[1], u[2]);
    const normV = Math.hypot(v[0], v[1], v[2]);
    if (normU <= 1e-9 || normV <= 1e-9) return;

    const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const cosVal = Math.max(-1.0, Math.min(1.0, dot / (normU * normV)));
    const thetaDeg = Math.acos(cosVal) * (180.0 / Math.PI);

    const pMid1 = project([(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2, (p1[2] + p2[2]) / 2], w, h);
    const pMid2 = project([(p3[0] + p4[0]) / 2, (p3[1] + p4[1]) / 2, (p3[2] + p4[2]) / 2], w, h);

    // Label V1 and V2
    targetCtx.font = "bold 10px system-ui, sans-serif";
    targetCtx.fillStyle = colorU;
    targetCtx.fillText("V1", pMid1[0] + 4, pMid1[1] - 4);
    targetCtx.fillStyle = colorV;
    targetCtx.fillText("V2", pMid2[0] + 4, pMid2[1] - 4);

    // Draw billboard text between midpoints
    const labelX = (pMid1[0] + pMid2[0]) / 2;
    const labelY = (pMid1[1] + pMid2[1]) / 2;
    targetCtx.font = "bold 11px system-ui, sans-serif";
    const labelText = `θ = ${thetaDeg.toFixed(1)}°`;
    const textWidth = targetCtx.measureText(labelText).width;
    targetCtx.fillStyle = isLight ? "rgba(255, 255, 255, 0.88)" : "rgba(15, 23, 42, 0.88)";
    targetCtx.fillRect(labelX - textWidth / 2 - 4, labelY - 8, textWidth + 8, 16);
    targetCtx.strokeStyle = colorArc;
    targetCtx.lineWidth = 1;
    targetCtx.strokeRect(labelX - textWidth / 2 - 4, labelY - 8, textWidth + 8, 16);
    targetCtx.fillStyle = colorText;
    targetCtx.fillText(labelText, labelX - textWidth / 2, labelY + 4);
  }
}

function plotEulerCurves() {
  if (!kinematicsConfig.computed || !kinematicsData.euler) {
    status("Please compute kinematics first.", true);
    return;
  }
  for (const selId of ["plot1-mode", "plot2-mode"]) {
    const sel = $(selId);
    if (sel && !Array.from(sel.options).some(opt => opt.value === "kinematics-euler")) {
      const opt = document.createElement("option");
      opt.value = "kinematics-euler";
      opt.textContent = `Kinematics Euler Angles (${kinematicsConfig.sequence.toUpperCase()})`;
      sel.appendChild(opt);
    }
  }

  if ($("plot1-mode")) $("plot1-mode").value = "kinematics-euler";
  if ($("plot2-mode")) $("plot2-mode").value = "kinematics-euler";

  drawPlot1();
  drawPlot2();
  status(`Plotted Euler angles (${kinematicsConfig.sequence.toUpperCase()}) on Plot 1 & 2.`);
}

function exportKinematicsCSV() {
  if (!trial || !kinematicsConfig.computed || !kinematicsData.MR) {
    status("Compute kinematics first before exporting CSV.", true);
    return;
  }
  const nFrames = trial.xyz.length;
  const rate = trial.rate_hz || 100.0;
  const s1O = kinematicsData.s1Origin;
  const s1B = kinematicsData.s1Bases;
  const s2O = kinematicsData.s2Origin;
  const s2B = kinematicsData.s2Bases;
  const sgB = kinematicsData.sgBases;
  const MR2 = kinematicsData.MR2;
  const MR = kinematicsData.MR;
  const euler = kinematicsData.euler;
  const quat = kinematicsData.quaternions;

  const header = [
    "frame", "time_s",
    "s1_origin_x", "s1_origin_y", "s1_origin_z",
    "s1_R11", "s1_R12", "s1_R13", "s1_R21", "s1_R22", "s1_R23", "s1_R31", "s1_R32", "s1_R33",
    "s2_origin_x", "s2_origin_y", "s2_origin_z",
    "s2_R11", "s2_R12", "s2_R13", "s2_R21", "s2_R22", "s2_R23", "s2_R31", "s2_R32", "s2_R33",
    "sg_R11", "sg_R12", "sg_R13", "sg_R21", "sg_R22", "sg_R23", "sg_R31", "sg_R32", "sg_R33",
    "MR2_11", "MR2_12", "MR2_13", "MR2_21", "MR2_22", "MR2_23", "MR2_31", "MR2_32", "MR2_33",
    "MR_11", "MR_12", "MR_13", "MR_21", "MR_22", "MR_23", "MR_31", "MR_32", "MR_33",
    "euler_alpha_deg", "euler_beta_deg", "euler_gamma_deg",
    "quat_w", "quat_x", "quat_y", "quat_z"
  ].join(",");

  const rows = [header];
  for (let f = 0; f < nFrames; f++) {
    const t = (f / rate).toFixed(4);
    const o1 = s1O && s1O[f] ? s1O[f] : [NaN, NaN, NaN];
    const b1 = s1B && s1B[f] ? s1B[f] : [[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]];
    const o2 = s2O && s2O[f] ? s2O[f] : [NaN, NaN, NaN];
    const b2 = s2B && s2B[f] ? s2B[f] : [[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]];
    const bg = sgB && sgB[f] ? sgB[f] : (Array.isArray(sgB) && sgB.length === 3 ? sgB : [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    const m2 = MR2 && MR2[f] ? MR2[f] : [[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]];
    const m = MR && MR[f] ? MR[f] : [[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN]];
    const e = euler && euler[f] ? euler[f] : [NaN, NaN, NaN];
    const q = quat && quat[f] ? quat[f] : [NaN, NaN, NaN, NaN];

    const row = [
      f + 1, t,
      o1[0], o1[1], o1[2],
      b1[0][0], b1[0][1], b1[0][2], b1[1][0], b1[1][1], b1[1][2], b1[2][0], b1[2][1], b1[2][2],
      o2[0], o2[1], o2[2],
      b2[0][0], b2[0][1], b2[0][2], b2[1][0], b2[1][1], b2[1][2], b2[2][0], b2[2][1], b2[2][2],
      bg[0][0], bg[0][1], bg[0][2], bg[1][0], bg[1][1], bg[1][2], bg[2][0], bg[2][1], bg[2][2],
      m2[0][0], m2[0][1], m2[0][2], m2[1][0], m2[1][1], m2[1][2], m2[2][0], m2[2][1], m2[2][2],
      m[0][0], m[0][1], m[0][2], m[1][0], m[1][1], m[1][2], m[2][0], m[2][1], m[2][2],
      e[0], e[1], e[2],
      q[0], q[1], q[2], q[3]
    ].map(val => (typeof val === "number" ? (Number.isFinite(val) ? val.toFixed(6) : "") : val)).join(",");
    rows.push(row);
  }

  const csvContent = rows.join("\n") + "\n";
  const trialStem = (trial.name || "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  download(csvContent, `${trialStem}_kinematics.csv`, "text/csv");
  status(`Exported kinematics CSV (${nFrames} frames) for s1, s2, sg, MR, Euler and Quaternions.`);
}

function generateKinematicsPythonScript() {
  const trialName = (trial && trial.name ? trial.name : "trial").replace(/\.[^.]+$/, "");
  const s1Cfg = kinematicsConfig.s1;
  const s2Cfg = kinematicsConfig.s2;
  const seq = kinematicsConfig.sequence || "zxy";
  const vpLines = virtualPoints.map(vp => `    # Virtual Point: ${vp.name}\n    p['${vp.name}'] = ${vp.expression}`).join("\n");

  return `#!/usr/bin/env python3
"""OpenBiomech Kinematics Pipeline Script
Automatically generated by mkvis3d.

Calculates orthonormal Cartesian bases (s1, s2, sg), relative rotation
matrices MR = (MR2 @ s2) @ sg.T where MR2 = sg @ s1.T, Euler/Cardan angles,
and scalar-first unit quaternions.
"""

import sys
import numpy as np
from pathlib import Path
from scipy.spatial.transform import Rotation

def build_orthonormal_basis(origin_pts, primary_pts, plane_pts, primary_axis="${s1Cfg.primaryAxis}", plane_axis="${s1Cfg.planeAxis}"):
    """Build orthonormal 3x3 bases from 3 points across all frames."""
    n_frames = len(origin_pts)
    v_prim_raw = primary_pts - origin_pts
    v_plane_raw = plane_pts - origin_pts
    norm_prim = np.linalg.norm(v_prim_raw, axis=1)
    norm_plane = np.linalg.norm(v_plane_raw, axis=1)
    valid = (np.isfinite(origin_pts).all(axis=1) &
             np.isfinite(primary_pts).all(axis=1) &
             np.isfinite(plane_pts).all(axis=1) &
             (norm_prim > 1e-9) & (norm_plane > 1e-9))
    bases = np.full((n_frames, 3, 3), np.nan, dtype=np.float64)
    if not valid.any():
        return bases, valid

    p_sign = -1.0 if primary_axis.startswith("-") else 1.0
    p_char = primary_axis.lstrip("+-").lower()
    e_prim = p_sign * (v_prim_raw[valid] / norm_prim[valid, None])

    v_pl = v_plane_raw[valid]
    dot = np.sum(v_pl * e_prim, axis=1, keepdims=True)
    v_ortho = v_pl - dot * e_prim
    norm_ortho = np.linalg.norm(v_ortho, axis=1)
    e_sec = v_ortho / norm_ortho[:, None]
    if plane_axis.startswith("-"):
        e_sec = -e_sec

    if p_char == "z":
        ez = e_prim
        if "y" in plane_axis.lower():
            ey = e_sec
            ex = np.cross(ey, ez)
            ex /= np.linalg.norm(ex, axis=1, keepdims=True)
            ey = np.cross(ez, ex)
        else:
            ex = e_sec
            ey = np.cross(ez, ex)
            ey /= np.linalg.norm(ey, axis=1, keepdims=True)
            ex = np.cross(ey, ez)
    elif p_char == "y":
        ey = e_prim
        if "z" in plane_axis.lower():
            ez = e_sec
            ex = np.cross(ey, ez)
            ex /= np.linalg.norm(ex, axis=1, keepdims=True)
            ez = np.cross(ex, ey)
        else:
            ex = e_sec
            ez = np.cross(ex, ey)
            ez /= np.linalg.norm(ez, axis=1, keepdims=True)
            ex = np.cross(ey, ez)
    else:
        ex = e_prim
        if "y" in plane_axis.lower():
            ey = e_sec
            ez = np.cross(ex, ey)
            ez /= np.linalg.norm(ez, axis=1, keepdims=True)
            ey = np.cross(ez, ex)
        else:
            ez = e_sec
            ey = np.cross(ez, ex)
            ey /= np.linalg.norm(ey, axis=1, keepdims=True)
            ez = np.cross(ex, ey)

    ex /= np.linalg.norm(ex, axis=1, keepdims=True)
    ey /= np.linalg.norm(ey, axis=1, keepdims=True)
    ez /= np.linalg.norm(ez, axis=1, keepdims=True)
    bases[valid] = np.stack((ex, ey, ez), axis=2)
    return bases, valid

def compute_relative_kinematics(s1, s2, sg=None, sequence="${seq}"):
    """Compute relative rotation matrix MR and Cardan/Euler + Quaternions."""
    n_frames = len(s1)
    if sg is None:
        sg = np.tile(np.eye(3), (n_frames, 1, 1))
    valid = (np.isfinite(s1).all(axis=(1, 2)) &
             np.isfinite(s2).all(axis=(1, 2)) &
             np.isfinite(sg).all(axis=(1, 2)))
    mr2 = np.full((n_frames, 3, 3), np.nan)
    mr = np.full((n_frames, 3, 3), np.nan)
    euler = np.full((n_frames, 3), np.nan)
    quat = np.full((n_frames, 4), np.nan)

    if valid.any():
        sub_s1 = s1[valid]
        sub_s2 = s2[valid]
        sub_sg = sg[valid]
        # MR2 = sg @ s1.T
        sub_mr2 = sub_sg @ np.swapaxes(sub_s1, -1, -2)
        # MR = (MR2 @ s2) @ sg.T
        sub_mr = (sub_mr2 @ sub_s2) @ np.swapaxes(sub_sg, -1, -2)
        mr2[valid] = sub_mr2
        mr[valid] = sub_mr

        rot = Rotation.from_matrix(sub_mr)
        euler[valid] = rot.as_euler(sequence, degrees=True)
        # scalar-first (w, x, y, z)
        xyzw = rot.as_quat()
        wxyz = xyzw[:, [3, 0, 1, 2]]
        wxyz = np.where(wxyz[:, :1] < 0, -wxyz, wxyz)
        quat[valid] = wxyz

    return {"MR2": mr2, "MR": mr, "euler": euler, "quaternions": quat, "valid": valid}

def main():
    print("OpenBiomech Kinematics Pipeline")
    print("Trial: ${trialName}")
    print("Segment 1: ${s1Cfg.name} (Origin: ${s1Cfg.origin})")
    print("Segment 2: ${s2Cfg.name} (Origin: ${s2Cfg.origin})")
    print("Euler Sequence: ${seq}")
    print("\\nVirtual Points Pipeline:")
${vpLines ? vpLines : "    # (No virtual points defined)"}
    print("\\nTo run on your data, load your C3D/CSV trial with OpenBiomech:")
    print("from openbiomech import load_trial")
    print("trial = load_trial('your_trial.c3d')")

if __name__ == "__main__":
    main()
`;
}

function initKinematicsControls() {
  const openKinematicsTab = tabName => {
    openKinematicsModal();
    if (tabName) {
      document.querySelectorAll(".kinematics-tab-btn").forEach(b => b.classList.remove("active"));
      const tabBtn = document.querySelector(`.kinematics-tab-btn[data-tab="${tabName}"]`);
      if (tabBtn) tabBtn.classList.add("active");
      document.querySelectorAll(".kinematics-tab-panel").forEach(p => (p.hidden = true));
      const activePanel = $(`tab-content-${tabName}`);
      if (activePanel) activePanel.hidden = false;
    }
  };

  if ($("btn-win-header-kinematics")) $("btn-win-header-kinematics").onclick = () => openKinematicsTab("bases");
  if ($("btn-win-header-lcs")) $("btn-win-header-lcs").onclick = () => openLCSModal();
  if ($("btn-plot-kinematics")) $("btn-plot-kinematics").onclick = () => openKinematicsTab("kinematics");

  if ($("action-win-lcs")) $("action-win-lcs").onclick = () => openLCSModal();
  if ($("action-win-kinematics")) $("action-win-kinematics").onclick = () => openKinematicsTab("bases");
  if ($("action-kinematics-modal")) $("action-kinematics-modal").onclick = () => openKinematicsTab("bases");
  if ($("action-kinematics-virtual-pts")) $("action-kinematics-virtual-pts").onclick = () => openKinematicsTab("points");
  if ($("action-kinematics-live-tab")) $("action-kinematics-live-tab").onclick = () => openKinematicsTab("kinematics");

  const plotEulerOnTimeline = () => {
    if (!kinematicsConfig.computed) {
      status("Compute kinematics first or configure bases in the Kinematics window.", true);
      openKinematicsTab("bases");
      return;
    }
    if ($("plot1-mode")) {
      let opt = $("plot1-mode").querySelector('option[value="kinematics-euler"]');
      if (!opt) {
        opt = document.createElement("option");
        opt.value = "kinematics-euler";
        opt.textContent = "Relative Kinematics · Euler Angles (s1 -> s2)";
        $("plot1-mode").appendChild(opt);
      }
      $("plot1-mode").value = "kinematics-euler";
      draw();
      status("Plot 1 now displaying Relative Kinematics Euler angles.");
    }
  };

  if ($("action-kinematics-plot-euler")) $("action-kinematics-plot-euler").onclick = plotEulerOnTimeline;
  if ($("action-export-kinematics-csv")) $("action-export-kinematics-csv").onclick = exportKinematicsCSV;
  if ($("action-export-kinematics-py")) $("action-export-kinematics-py").onclick = () => openKinematicsTab("export");

  if ($("btn-close-kinematics")) $("btn-close-kinematics").onclick = closeKinematicsModal;

  document.querySelectorAll(".kinematics-tab-btn").forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll(".kinematics-tab-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      const targetTab = btn.getAttribute("data-tab");
      document.querySelectorAll(".kinematics-tab-panel").forEach(p => (p.hidden = true));
      const activePanel = $(`tab-content-${targetTab}`);
      if (activePanel) activePanel.hidden = false;
    };
  });

  document.querySelectorAll(".btn-vp-quick").forEach(btn => {
    btn.onclick = () => {
      const tmpl = btn.getAttribute("data-template");
      if (!trial || !trial.labels.length) return;
      const l = trial.labels;
      const a = l[0] || "A";
      const b = l[1] || l[0] || "B";
      const c = l[2] || l[1] || "C";
      const formula = tmpl.replace(/\{A\}/g, a).replace(/\{B\}/g, b).replace(/\{C\}/g, c);
      if ($("vp-expr")) $("vp-expr").value = formula;
      if ($("vp-name") && !$("vp-name").value) $("vp-name").value = "VIRT_" + a;
    };
  });

  let vpCreationMode = "formula";
  let parsedCsvTrajectory = null;
  let parsedCsvFilename = "";
  let parsedCleanCsvFrames = [];

  const updateVpModeUI = mode => {
    vpCreationMode = mode;
    for (const m of ["formula", "manual", "csv"]) {
      const btn = $(`btn-vp-mode-${m}`);
      const container = $(`vp-container-${m}`);
      if (btn) {
        if (m === mode) {
          btn.classList.add("active");
          btn.style.background = "var(--accent)";
          btn.style.color = "#fff";
        } else {
          btn.classList.remove("active");
          btn.style.background = "var(--bg-canvas)";
          btn.style.color = "var(--text-normal)";
        }
      }
      if (container) container.style.display = (m === mode) ? "block" : "none";
    }
    const isReplace = mode === "csv" && $("vp-csv-dest-replace") && $("vp-csv-dest-replace").checked;
    if ($("vp-name-row")) $("vp-name-row").style.display = isReplace ? "none" : "grid";
    if ($("btn-add-virtual-point")) {
      $("btn-add-virtual-point").textContent = isReplace ? "↻ Replace Marker Trajectory" : "+ Create Point";
    }
  };

  if ($("btn-vp-mode-formula")) $("btn-vp-mode-formula").onclick = () => updateVpModeUI("formula");
  if ($("btn-vp-mode-manual")) $("btn-vp-mode-manual").onclick = () => updateVpModeUI("manual");
  if ($("btn-vp-mode-csv")) $("btn-vp-mode-csv").onclick = () => updateVpModeUI("csv");

  if ($("vp-csv-dest-new")) {
    $("vp-csv-dest-new").onchange = () => {
      if ($("vp-csv-replace-row")) $("vp-csv-replace-row").style.display = "none";
      if ($("vp-name-row")) $("vp-name-row").style.display = "grid";
      if ($("btn-add-virtual-point")) $("btn-add-virtual-point").textContent = "+ Create Point";
    };
  }
  if ($("vp-csv-dest-replace")) {
    $("vp-csv-dest-replace").onchange = () => {
      if ($("vp-csv-replace-row")) $("vp-csv-replace-row").style.display = "grid";
      if ($("vp-name-row")) $("vp-name-row").style.display = "none";
      if ($("btn-add-virtual-point")) $("btn-add-virtual-point").textContent = "↻ Replace Marker Trajectory";
    };
  }

  if ($("vp-csv-file-input")) {
    $("vp-csv-file-input").onchange = async () => {
      const file = $("vp-csv-file-input").files[0];
      if (!file) return;
      parsedCsvFilename = file.name;
      const badge = $("vp-csv-status-badge");
      try {
        const text = await file.text();
        const expected = trial ? trial.xyz.length : 0;
        parsedCsvTrajectory = parseTrajectoryCSV(text, expected);
        if (badge) {
          badge.style.color = "#22c55e";
          badge.textContent = `✓ Loaded "${file.name}": ${parsedCsvTrajectory.length} frames (trial: ${expected} frames).`;
        }
        if ($("vp-name") && !$("vp-name").value) {
          $("vp-name").value = file.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_").toUpperCase();
        }
        status(`Parsed ${parsedCsvTrajectory.length} frames from CSV "${file.name}".`);
      } catch (err) {
        parsedCsvTrajectory = null;
        if (badge) {
          badge.style.color = "#ef4444";
          badge.textContent = `Error reading CSV: ${err.message}`;
        }
      }
    };
  }
  if ($("btn-vp-clear-csv")) {
    $("btn-vp-clear-csv").onclick = () => {
      if ($("vp-csv-file-input")) $("vp-csv-file-input").value = "";
      parsedCsvTrajectory = null;
      parsedCsvFilename = "";
      const badge = $("vp-csv-status-badge");
      if (badge) {
        badge.style.color = "var(--text-muted)";
        badge.textContent = "ℹ️ Select a CSV file with rows for frames and columns for (X, Y, Z) in meters.";
      }
    };
  }

  if ($("btn-vp-copy-marker")) {
    $("btn-vp-copy-marker").onclick = () => {
      if (!trial || !trial.xyz || !trial.xyz[frame]) return;
      const pt = trial.xyz[frame][activeMarkerIndex];
      if (valid(pt)) {
        if ($("vp-manual-x")) $("vp-manual-x").value = pt[0].toFixed(4);
        if ($("vp-manual-y")) $("vp-manual-y").value = pt[1].toFixed(4);
        if ($("vp-manual-z")) $("vp-manual-z").value = pt[2].toFixed(4);
        if ($("vp-name") && !$("vp-name").value) {
          $("vp-name").value = (trial.labels[activeMarkerIndex] || "PT") + "_MANUAL";
        }
        status(`Copied coordinates (${pt[0].toFixed(3)}, ${pt[1].toFixed(3)}, ${pt[2].toFixed(3)}) m from marker "${trial.labels[activeMarkerIndex]}".`);
      } else {
        status("Active marker is missing or NaN at current frame.", true);
      }
    };
  }

  if ($("btn-vp-zero-coords")) {
    $("btn-vp-zero-coords").onclick = () => {
      if ($("vp-manual-x")) $("vp-manual-x").value = "0.000";
      if ($("vp-manual-y")) $("vp-manual-y").value = "0.000";
      if ($("vp-manual-z")) $("vp-manual-z").value = "0.000";
    };
  }

  if ($("btn-add-virtual-point")) {
    $("btn-add-virtual-point").onclick = async () => {
      const errEl = $("vp-error");
      if (errEl) errEl.style.display = "none";

      if (vpCreationMode === "csv") {
        const activeTrajectory = window.parsedCsvTrajectory || parsedCsvTrajectory;
        const activeFilename = window.parsedCsvFilename || parsedCsvFilename;
        if (!activeTrajectory) {
          if (errEl) { errEl.textContent = "Please select a valid CSV trajectory file first."; errEl.style.display = "block"; }
          return;
        }
        const isReplace = $("vp-csv-dest-replace") && $("vp-csv-dest-replace").checked;
        if (isReplace) {
          const targetIdx = parseInt($("vp-csv-replace-marker") ? $("vp-csv-replace-marker").value : "0", 10);
          replaceMarkerTrajectory(targetIdx, activeTrajectory, activeFilename || "CSV");
        } else {
          const name = $("vp-name") ? $("vp-name").value.trim() : "";
          if (!name) {
            if (errEl) { errEl.textContent = "Please enter a point name."; errEl.style.display = "block"; }
            return;
          }
          await addVirtualPoint(name, `CSV [${activeFilename || "imported.csv"}]`, activeTrajectory);
        }
        return;
      }

      const name = $("vp-name") ? $("vp-name").value.trim() : "";
      let expr = "";
      if (vpCreationMode === "manual") {
        const x = parseFloat($("vp-manual-x") ? $("vp-manual-x").value : "0");
        const y = parseFloat($("vp-manual-y") ? $("vp-manual-y").value : "0");
        const z = parseFloat($("vp-manual-z") ? $("vp-manual-z").value : "0");
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          if (errEl) {
            errEl.textContent = "Please enter valid numerical coordinates for X, Y, and Z.";
            errEl.style.display = "block";
          }
          return;
        }
        expr = `[${x}, ${y}, ${z}]`;
      } else {
        expr = $("vp-expr") ? $("vp-expr").value.trim() : "";
      }
      if (!name) {
        if (errEl) { errEl.textContent = "Please enter a point name."; errEl.style.display = "block"; }
        return;
      }
      if (!expr) {
        if (errEl) { errEl.textContent = "Please enter a formula or coordinates."; errEl.style.display = "block"; }
        return;
      }
      await addVirtualPoint(name, expr);
    };
  }

  // Marker Cleaning & Frame Blanking controls
  const updateCleanScopeUI = () => {
    const scope = document.querySelector('input[name="clean-scope"]:checked')?.value || "current";
    if ($("clean-range-controls")) $("clean-range-controls").style.display = (scope === "range") ? "grid" : "none";
    if ($("clean-csv-controls")) $("clean-csv-controls").style.display = (scope === "csv") ? "block" : "none";
  };
  document.querySelectorAll('input[name="clean-scope"]').forEach(r => {
    r.onchange = updateCleanScopeUI;
  });

  if ($("btn-clean-set-start-curr")) {
    $("btn-clean-set-start-curr").onclick = () => {
      if ($("clean-range-start")) $("clean-range-start").value = String(frame);
    };
  }
  if ($("btn-clean-set-end-curr")) {
    $("btn-clean-set-end-curr").onclick = () => {
      if ($("clean-range-end")) $("clean-range-end").value = String(frame);
    };
  }

  if ($("clean-csv-file-input")) {
    $("clean-csv-file-input").onchange = async () => {
      const file = $("clean-csv-file-input").files[0];
      if (!file) return;
      const badge = $("clean-csv-badge");
      try {
        const text = await file.text();
        parsedCleanCsvFrames = parseFrameListText(text);
        if (badge) {
          badge.style.color = "#22c55e";
          badge.textContent = `✓ ${parsedCleanCsvFrames.length} frames loaded from "${file.name}".`;
        }
      } catch (err) {
        parsedCleanCsvFrames = [];
        if (badge) {
          badge.style.color = "#ef4444";
          badge.textContent = `Error: ${err.message}`;
        }
      }
    };
  }

  if ($("btn-clean-export-csv")) {
    $("btn-clean-export-csv").onclick = () => {
      const targetIdx = parseInt($("clean-marker-select") ? $("clean-marker-select").value : "0", 10);
      exportSingleMarkerCSV(targetIdx);
    };
  }

  if ($("btn-clean-blank-action")) {
    $("btn-clean-blank-action").onclick = () => {
      if (!trial) return;
      const targetIdx = parseInt($("clean-marker-select") ? $("clean-marker-select").value : "0", 10);
      const scope = document.querySelector('input[name="clean-scope"]:checked')?.value || "current";
      let framesToBlank = [];
      if (scope === "current") {
        framesToBlank = [frame];
      } else if (scope === "range") {
        let s = parseInt($("clean-range-start") ? $("clean-range-start").value : "0", 10);
        let e = parseInt($("clean-range-end") ? $("clean-range-end").value : "0", 10);
        if (s > e) [s, e] = [e, s];
        for (let i = s; i <= e; i++) framesToBlank.push(i);
      } else if (scope === "csv") {
        if (!parsedCleanCsvFrames.length) {
          status("Please choose a CSV file containing frame indices first.", true);
          return;
        }
        framesToBlank = parsedCleanCsvFrames;
      } else if (scope === "all") {
        for (let i = 0; i < trial.xyz.length; i++) framesToBlank.push(i);
      }

      blankMarkerFrames(targetIdx, framesToBlank);
      const fb = $("clean-feedback");
      if (fb) {
        fb.style.display = "block";
        fb.style.color = "#ef4444";
        fb.textContent = `✓ Blanked ${framesToBlank.length} frames for marker "${trial.labels[targetIdx]}".`;
        setTimeout(() => { if (fb) fb.style.display = "none"; }, 4000);
      }
    };
  }

  if ($("btn-clean-restore-marker")) {
    $("btn-clean-restore-marker").onclick = () => {
      const targetIdx = parseInt($("clean-marker-select") ? $("clean-marker-select").value : "0", 10);
      restoreMarkerTrajectory(targetIdx);
      const fb = $("clean-feedback");
      if (fb) {
        fb.style.display = "block";
        fb.style.color = "#22c55e";
        fb.textContent = `✓ Restored raw data for marker "${trial.labels[targetIdx]}".`;
        setTimeout(() => { if (fb) fb.style.display = "none"; }, 4000);
      }
    };
  }

  // Sidebar buttons
  if ($("btn-sidebar-export-csv")) {
    $("btn-sidebar-export-csv").onclick = () => exportSingleMarkerCSV(activeMarkerIndex);
  }
  if ($("btn-sidebar-blank-frame")) {
    $("btn-sidebar-blank-frame").onclick = () => blankMarkerFrames(activeMarkerIndex, [frame]);
  }
  if ($("btn-sidebar-open-trajectory")) {
    $("btn-sidebar-open-trajectory").onclick = () => openKinematicsTab("points");
  }

  // Menu items
  if ($("action-export-active-marker-csv")) {
    $("action-export-active-marker-csv").onclick = () => exportSingleMarkerCSV(activeMarkerIndex);
  }
  if ($("action-import-replace-marker-csv")) {
    $("action-import-replace-marker-csv").onclick = () => {
      openKinematicsTab("points");
      if ($("btn-vp-mode-csv")) $("btn-vp-mode-csv").click();
    };
  }
  if ($("action-clean-marker-frames")) {
    $("action-clean-marker-frames").onclick = () => {
      openKinematicsTab("points");
      const el = $("clean-marker-select");
      if (el) el.scrollIntoView({ behavior: "smooth" });
    };
  }
  if ($("btn-export-all-vp-csv")) {
    $("btn-export-all-vp-csv").onclick = () => {
      if ($("action-export-all-csv")) $("action-export-all-csv").click();
    };
  }

  if ($("btn-export-vp-pipeline")) {
    $("btn-export-vp-pipeline").onclick = exportVirtualPointsPipeline;
  }
  if ($("btn-load-vp-pipeline")) {
    $("btn-load-vp-pipeline").onclick = () => $("file-load-vp-pipeline")?.click();
  }
  if ($("file-load-vp-pipeline")) {
    $("file-load-vp-pipeline").onchange = async () => {
      const file = $("file-load-vp-pipeline").files[0];
      if (file) await loadVirtualPointsPipeline(file);
    };
  }

  for (const id of [
    "s1-origin", "s1-primary-pt", "s1-plane-pt", "s1-primary-axis", "s1-plane-axis",
    "s2-origin", "s2-primary-pt", "s2-plane-pt", "s2-primary-axis", "s2-plane-axis",
    "sg-mode", "sg-origin", "sg-primary-pt", "sg-plane-pt"
  ]) {
    if ($(id)) $(id).onchange = updateKinematicsBasisFeedback;
  }

  if ($("sg-mode")) {
    $("sg-mode").onchange = () => {
      const isCustom = $("sg-mode").value === "custom";
      if ($("sg-custom-fields")) $("sg-custom-fields").style.display = isCustom ? "grid" : "none";
      updateKinematicsBasisFeedback();
    };
  }

  if ($("chk-show-kinematics-triads")) {
    $("chk-show-kinematics-triads").onchange = () => {
      kinematicsConfig.showTriads = $("chk-show-kinematics-triads").checked;
      draw();
    };
  }
  if ($("triad-scale-slider")) {
    $("triad-scale-slider").oninput = () => {
      const val = parseFloat($("triad-scale-slider").value) || 0.12;
      kinematicsConfig.triadScale = val;
      if ($("triad-scale-val")) $("triad-scale-val").textContent = `${val.toFixed(2)} m`;
      draw();
    };
  }

  if ($("kinematics-sequence-select")) {
    $("kinematics-sequence-select").onchange = () => {
      kinematicsConfig.sequence = $("kinematics-sequence-select").value;
      if (kinematicsConfig.computed) {
        computeKinematics();
      }
    };
  }

  if ($("btn-compute-kinematics")) {
    $("btn-compute-kinematics").onclick = computeKinematics;
  }

  if ($("btn-plot-euler-curves")) {
    $("btn-plot-euler-curves").onclick = plotEulerCurves;
  }

  if ($("btn-export-kinematics-csv")) {
    $("btn-export-kinematics-csv").onclick = exportKinematicsCSV;
  }
  if ($("btn-export-kinematics-python")) {
    $("btn-export-kinematics-python").onclick = () => {
      const script = generateKinematicsPythonScript();
      const trialStem = (trial && trial.name ? trial.name : "trial").replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
      download(script, `${trialStem}_kinematics_pipeline.py`, "text/x-python");
      status("Downloaded standalone Python kinematics pipeline script.");
    };
  }
}

$("open-panel").hidden = !boot.server;

// Initial loading: restore complete project first, then a plain inlined trial.
if (boot.project) {
  loadVailaProject(boot.project);
} else if (boot.trial) {
  load(boot.trial);
} else if (boot.server) {
  fetch("/api/current_trial", { headers: sessionAuthHeaders() })
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      if (data) load(data);
    })
    .catch(() => {});
}

initMarkerControls();
initLCSAndFilterControls();
initInterpolationAndPlotControls();
initKinematicsControls();
initVerticalSplitter();
initHorizontalSplitter();
initSidebarSplitter();
initViewportModeControls();
initSkeletonStyleControls();
initPointsModal();
resize();
setTheme(currentTheme);
syncMarkerSizeUI();
setMarkerColor(markerColor);
setSkeletonColor(skeletonColor);
if (boot && boot.server) checkCompanionVideos();
