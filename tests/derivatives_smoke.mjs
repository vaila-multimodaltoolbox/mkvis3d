// CDP smoke test of marker derivatives: plot modes, chips, spline via server, CSV exports,
// session state. Usage: CDP_PORT=... node tests/derivatives_smoke.mjs <viewer-url> <oracle.json>
// oracle.json: { marker, central: {col: [...|null]}, spline: {col: [...|null]} } from Python.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const targetUrl = process.argv[2];
const oracle = JSON.parse(await readFile(process.argv[3], "utf-8"));
const cdpPort = process.env.CDP_PORT || "9237";

const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
await new Promise(resolve => ws.addEventListener("open", resolve, { once: true }));

let nextId = 0;
const pending = new Map();
const errors = [];
ws.addEventListener("message", e => {
  const r = JSON.parse(e.data);
  if (r.id) {
    const p = pending.get(r.id);
    pending.delete(r.id);
    if (r.error) p.reject(new Error(JSON.stringify(r.error)));
    else p.resolve(r.result);
  } else if (r.method === "Runtime.exceptionThrown") {
    errors.push(r.params.exceptionDetails);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
}
async function until(expression, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(expression)) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("Timeout waiting for: " + expression);
}

await send("Runtime.enable");
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: targetUrl });
await until("typeof trial !== 'undefined' && trial && trial.xyz && trial.xyz.length > 0");

const M = oracle.marker;
await evaluate(`activeMarkerIndex = ${M}; draw(); true`);
const close = (got, want, tol) => got.length === want.length && got.every((g, i) => {
  const w = want[i];
  if (w === null) return g === null || Number.isNaN(g);
  return g !== null && Number.isFinite(g) && Math.abs(g - w) <= tol * Math.max(1, Math.abs(w));
});
const jsCols = await evaluate(`(() => { const c = markerDerivColumns(${M}, "central").columns; const o = {};
  for (const k of DERIV_KEYS) o[k] = c[k].map(v => (Number.isFinite(v) ? v : null)); return o; })()`);
for (const k of Object.keys(oracle.central)) {
  const bad = jsCols[k].findIndex((g, i) => {
    const w = oracle.central[k][i];
    return w === null ? g !== null : g === null || Math.abs(g - w) > 1e-9 * Math.max(1, Math.abs(w));
  });
  assert.equal(bad, -1, `central ${k} matches Python (first mismatch frame ${bad}: ${jsCols[k][bad]} vs ${oracle.central[k][bad]})`);
}
console.log(`✓ client central differences match Python for ${Object.keys(oracle.central).length} columns`);

// Spline through the real endpoint.
await evaluate(`derivMethod = "spline"; ensureDerivColumns(${M}, "spline").then(() => { window.__splineDone = true; })`);
await until("window.__splineDone === true", 30000);
const spCols = await evaluate(`(() => { const c = markerDerivColumns(${M}, "spline"); const o = {};
  for (const k of DERIV_KEYS) o[k] = c.columns[k].map(v => (Number.isFinite(v) ? v : null)); return { m: c.method, o }; })()`);
assert.equal(spCols.m, "spline");
for (const k of ["vx", "ay", "v3d", "axz"]) assert.ok(close(spCols.o[k], oracle.spline[k], 1e-6), `spline ${k} matches Python`);
console.log("✓ spline derivatives via /api/analyze/marker_derivatives match Python");

// Plot modes: series names, chips, units.
await evaluate(`derivMethod = "central"; true`);
const names = async mode => evaluate(`getSeriesForMode(${JSON.stringify(mode)}, 1).map(s => s.name)`);
assert.deepEqual(await names("active-vel-xyz"), ["Vx (m/s)", "Vy (m/s)", "Vz (m/s)"]);
assert.deepEqual(await names("active-acc-xyz"), ["Ax (m/s²)", "Ay (m/s²)", "Az (m/s²)"]);
assert.deepEqual(await names("active-vel-3d"), ["|V| 3D (m/s)"]);
assert.deepEqual(await names("active-acc-yz"), ["|A| YZ (m/s²)"]);
assert.deepEqual(await names("active-speed"), ["|V| 3D (m/s)"], "legacy mode name still plots");
await evaluate("plot1CurveVisibility.y = false; true");
assert.deepEqual(await names("active-vel-xyz"), ["Vx (m/s)", "Vz (m/s)"]);
await evaluate("plot1CurveVisibility.y = true; true");
for (const part of ["xy", "xz", "yz"]) {
  const v = await evaluate(`getSeriesForMode("active-vel-${part}", 1)[0].values`);
  assert.ok(close(v, oracle.central[`v${part}`], 1e-9), `plane ${part}`);
}
console.log("✓ plot modes: components, 3D, planes, chips, legacy active-speed");

// Real dropdown: choose a mode, header shows the method select and export button.
await evaluate(`(() => { const s = document.getElementById("plot1-mode"); s.value = "active-vel-xy"; s.dispatchEvent(new Event("change")); return true; })()`);
assert.equal(await evaluate(`document.getElementById("plot1-deriv-method").style.display`), "");
assert.equal(await evaluate(`document.getElementById("btn-export-plot1-derivs").style.display`), "");
assert.match(await evaluate(`document.getElementById("plot1-readout").textContent`), /\|V\| XY \(m\/s\)/);
await evaluate(`(() => { const s = document.getElementById("plot1-mode"); s.value = "active-z"; s.dispatchEvent(new Event("change")); return true; })()`);
assert.equal(await evaluate(`document.getElementById("plot1-deriv-method").style.display`), "none");
console.log("✓ header controls follow the mode");

// CSV exports (capture instead of downloading).
await evaluate(`(() => { window.__dl = []; download = (text, name) => { window.__dl.push({ text, name }); }; return true; })()`);
await evaluate(`(() => { const s = document.getElementById("plot1-mode"); s.value = "active-acc-xyz"; s.dispatchEvent(new Event("change")); return true; })()`);
await evaluate("exportPlotCsv('plot1')");
await until("window.__dl.length === 1");
let dl = await evaluate("window.__dl[0]");
let lines = dl.text.trim().split("\n");
assert.equal(lines[0], 'frame,time_s,"Ax (m/s²)","Ay (m/s²)","Az (m/s²)"');
assert.equal(lines.length - 1, await evaluate("trial.xyz.length"));
assert.match(dl.name, /_acc-xyz\.csv$/);
const row = lines[51].split(",");
const want = oracle.central.ay[50];
assert.ok(Math.abs(Number(row[3]) - want) < 1e-5, `exported ay ${row[3]} vs ${want}`);

await evaluate("derivMethod = 'central'; exportMarkerDerivativesCsv()");
await until("window.__dl.length === 2");
dl = await evaluate("window.__dl[1]");
lines = dl.text.trim().split("\n");
assert.equal(lines[0], "frame,time_s,x,y,z,vx,vy,vz,v3d,vxy,vxz,vyz,ax,ay,az,a3d,axy,axz,ayz");
assert.match(dl.name, /_derivatives_central\.csv$/);
assert.ok(Math.abs(Number(lines[51].split(",")[17]) - oracle.central.axz[50]) < 1e-5);
await evaluate("derivMethod = 'spline'; exportMarkerDerivativesCsv()");
await until("window.__dl.length === 3");
assert.match(await evaluate("window.__dl[2].name"), /_derivatives_spline\.csv$/);
console.log("✓ CSV exports: plotted series, full derivatives (central and spline)");

// Session state keeps the method and maps the legacy mode.
await evaluate("derivMethod = 'spline'; true");
const state = await evaluate("collectViewerState().derivativeMethod");
assert.equal(state, "spline");
await evaluate(`restoreSessionState(trial, { trialName: trial.name, derivativeMethod: "central", plot1Mode: "active-speed" }); true`);
assert.equal(await evaluate("derivMethod"), "central");
assert.equal(await evaluate('document.getElementById("plot1-mode").value'), "active-vel-3d");
console.log("✓ session state: method saved, legacy mode mapped");

assert.equal(errors.length, 0, `page exceptions: ${JSON.stringify(errors)}`);
console.log("DERIVATIVES SMOKE PASSED");
ws.close();
process.exit(0);
