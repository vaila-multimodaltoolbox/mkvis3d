// CDP smoke test of layer time sync: offset, In/Out window, align starts,
// active-layer switch, resampling to the active rate, playback window, .vaila round trip.
// Usage: CDP_PORT=... node tests/layers_sync_smoke.mjs <viewer-url> <layer-payload.json>
// The layer payload is the active trial decimated to half its rate (every other frame).
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const targetUrl = process.argv[2];
const layerJson = await readFile(process.argv[3], "utf-8");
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

// Layer L = active trial at half rate. Same instant => same coordinates.
await evaluate(`(() => { window.__L = addLayer(${layerJson}); return true; })()`);
const info = await evaluate(`({ n: trial.xyz.length, rate: trial.rate_hz, ln: __L.data.xyz.length, lrate: __L.data.rate_hz,
  rows: document.querySelectorAll(".layer-sync-row").length })`);
assert.equal(info.lrate * 2, info.rate);
assert.equal(info.rows, 2, "both layers get a sync row");
console.log(`✓ layers: active ${info.n} f @ ${info.rate} Hz, overlay ${info.ln} f @ ${info.lrate} Hz`);

const same = (a, b) => `(() => { const p = ${a}, q = ${b};
  return p.every((v, i) => (v[0] === null && q[i][0] === null) || Math.abs(v[0] - q[i][0]) < 1e-9); })()`;
await evaluate("frame = 100; draw(); true");
assert.equal(await evaluate("layerFrame(__L)"), 50);
assert.ok(await evaluate(same("trial.xyz[100]", "__L.data.xyz[layerFrame(__L)]")), "same instant, same pose");
console.log("✓ different rates map by time: active f100 = overlay f50");

await evaluate("setLayerOffset(__L, 5); true");
assert.equal(await evaluate("layerFrame(__L)"), 55);
await evaluate("setLayerOffset(activeLayerObj(), 10); true"); // move the reference: T = (100-10)/100
assert.equal(await evaluate("layerFrame(__L)"), 50);
await evaluate("setLayerOffset(activeLayerObj(), 0); true");
assert.equal(await evaluate("document.querySelector('.layer-frame-readout[data-layer-id=\"' + __L.id + '\"]').textContent"), "f 56");
console.log("✓ offset in layer frames, reference offset, live readout");

// Real button click on +10 of the overlay row.
await evaluate(`(() => { const rows = document.querySelectorAll(".layer-sync-row");
  const btn = Array.from(rows[1].querySelectorAll("button")).find(b => b.textContent === "+10"); btn.click(); return true; })()`);
assert.equal(await evaluate("__L.offsetFrames"), 15);
await evaluate("setLayerOffset(__L, 0); true");

await evaluate("setLayerTrim(__L, 'out', 40); true");
assert.equal(await evaluate("layerFrame(__L)"), -1, "outside Out = hidden");
assert.equal(await evaluate("document.querySelector('.layer-frame-readout[data-layer-id=\"' + __L.id + '\"]').textContent"), "hidden");
await evaluate("setLayerTrim(__L, 'out', null); setLayerTrim(__L, 'in', 60); true");
assert.equal(await evaluate("layerFrame(__L)"), -1, "before In = hidden");
console.log("✓ In/Out window hides the overlay outside it");

await evaluate("alignLayerStarts(); frame = 0; draw(); true");
assert.equal(await evaluate("__L.offsetFrames"), 60);
assert.equal(await evaluate("layerFrame(__L)"), 60);
await evaluate("setLayerTrim(activeLayerObj(), 'in', 20); alignLayerStarts(); frame = 20; draw(); true");
assert.equal(await evaluate("__L.offsetFrames"), 50);
assert.equal(await evaluate("layerFrame(__L)"), 60);
console.log("✓ align starts puts each In frame on the active In frame");

// Switch the active layer: the shared instant must not jump.
await evaluate("setLayerTrim(activeLayerObj(), 'in', null); setLayerTrim(__L, 'in', null); setLayerOffset(__L, 7); frame = 200; draw(); true");
const before = await evaluate("({ t: sharedTime(), lf: layerFrame(__L), base: activeLayerId })");
await evaluate("activateLayer(__L.id)");
const after = await evaluate(`(() => { const old = layers.find(l => l.id === ${before.base});
  return { t: sharedTime(), frame, oldF: layerFrame(old), rate: trial.rate_hz }; })()`);
assert.equal(after.frame, before.lf, "new active frame = overlay frame before the switch");
assert.equal(after.oldF, 200, "old active now overlays its same frame");
assert.ok(Math.abs(after.t - before.t) < 0.5 / after.rate);
await evaluate(`activateLayer(${before.base})`);
assert.equal(await evaluate("frame"), 200);
console.log("✓ switching the active layer keeps the shared instant");

// Resample the half-rate overlay to the active 100 Hz (server, linear).
await evaluate("setLayerOffset(__L, 3); setLayerTrim(__L, 'in', 10); setLayerTrim(__L, 'out', 300); true");
await evaluate(`(() => { const rows = document.querySelectorAll(".layer-sync-row");
  Array.from(rows[1].querySelectorAll("button")).find(b => b.textContent === "⇄ fps").click(); return true; })()`);
await until("__L.data.rate_hz === trial.rate_hz");
const rs = await evaluate("({ n: __L.data.xyz.length, name: __L.name, off: __L.offsetFrames, tin: __L.trimIn, tout: __L.trimOut })");
assert.equal(rs.n, info.n);
assert.match(rs.name, /_100hz\.c3d$/);
assert.deepEqual([rs.off, rs.tin, rs.tout], [6, 20, 600]);
await evaluate("setLayerOffset(__L, 0); setLayerTrim(__L, 'in', null); setLayerTrim(__L, 'out', null); frame = 100; draw(); true");
assert.equal(await evaluate("layerFrame(__L)"), 100);
assert.ok(await evaluate(same("trial.xyz[100]", "__L.data.xyz[100]")), "resampled even frames equal the source");
console.log(`✓ resampled overlay: ${rs.n} frames, ${rs.name}, offset and window scaled`);

// Playback stays inside the active In/Out window (loop on).
await evaluate("setLayerTrim(activeLayerObj(), 'in', 300); setLayerTrim(activeLayerObj(), 'out', 330); document.getElementById('loop').checked = true; frame = 0; draw(); true");
// Click and read in one evaluate: the render loop may advance a frame between two calls.
assert.equal(await evaluate("document.getElementById('play').click(), frame"), 300, "play starts at In");
let seen = new Set();
for (let i = 0; i < 25; i++) {
  seen.add(await evaluate("frame"));
  await new Promise(r => setTimeout(r, 40));
}
await evaluate("pause(); true");
const frames = [...seen];
assert.ok(frames.every(f => f >= 300 && f <= 330), `frames stay in window: ${frames}`);
assert.ok(frames.length > 3, "playback advanced");
console.log(`✓ playback limited to the active In/Out (${Math.min(...frames)}..${Math.max(...frames)})`);

// .vaila round trip through the real save and open paths.
await evaluate("setLayerOffset(__L, 4.5); setLayerTrim(__L, 'out', 500); setLayerOffset(activeLayerObj(), -2); true");
await evaluate(`(() => { window.__saved = null; downloadBlob = (blob, name) => { window.__saved = { blob, name }; }; return true; })()`);
await evaluate("saveVailaProject()");
await until("window.__saved !== null", 30000);
await evaluate(`(async () => { const f = new File([__saved.blob], __saved.name); await uploadFile(f); return true; })()`);
await until("layers.length === 2");
const restored = await evaluate(`(() => { const o = layers.find(l => l.id !== activeLayerId), a = activeLayerObj();
  return { off: o.offsetFrames, tin: o.trimIn, tout: o.trimOut, aOff: a.offsetFrames, aIn: a.trimIn, aOut: a.trimOut, rate: o.data.rate_hz }; })()`);
assert.deepEqual(restored, { off: 4.5, tin: null, tout: 500, aOff: -2, aIn: 300, aOut: 330, rate: info.rate });
console.log("✓ .vaila keeps layer offsets and In/Out");

assert.equal(errors.length, 0, `page exceptions: ${JSON.stringify(errors)}`);
console.log("LAYERS SYNC SMOKE PASSED");
ws.close();
process.exit(0);
