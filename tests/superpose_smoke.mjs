// CDP smoke test of video superposition (A + B) and DLT3D projection.
// Usage: CDP_PORT=... node tests/superpose_smoke.mjs <viewer-url> <expect.json>
// expect.json: { "frame": int, "dlt": [11 numbers], "uv": [[u, v] | null, ...] }
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const targetUrl = process.argv[2];
const expect = JSON.parse(await readFile(process.argv[3], "utf-8"));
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
const settle = () => evaluate(`new Promise(r => {
  const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b");
  const ready = () => !A.seeking && !B.seeking && A.readyState >= 2 && B.readyState >= 2;
  const t0 = performance.now();
  (function poll() {
    if (ready() || performance.now() - t0 > 5000) {
      markVideoOverlayDirty();
      // Let the app's own render loop draw the presented frames (rVFC / hot window).
      setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => r(true))), 350);
    } else setTimeout(poll, 30);
  })();
})`);
// Mean RGB of the central region of the composite (A's picture area).
const compositeMean = () => evaluate(`(() => {
  const cv = document.getElementById("video-overlay-canvas");
  const A = document.getElementById("ref-video");
  const v = overlayView(cv, A.videoWidth, A.videoHeight);
  const x = Math.round(v[4] + v[0] * A.videoWidth * 0.1), y = Math.round(v[5] + v[0] * A.videoHeight * 0.1);
  const w = Math.round(v[0] * A.videoWidth * 0.8), h = Math.round(v[0] * A.videoHeight * 0.8);
  const d = cv.getContext("2d").getImageData(x, y, w, h).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
  return s / (d.length / 4) / 3;
})()`);

await send("Runtime.enable");
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1050, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: targetUrl });
await until('typeof trial !== "undefined" && trial && trial.xyz.length > 0');
await until("refVideosList.length >= 1 && document.getElementById('ref-video').duration > 0");
await until("refVideoFile && refVideoFile.fps > 0");
console.log(`✓ video A loaded: ${await evaluate("refVideoFile.name")} @ ${await evaluate("refVideoFile.fps")} fps`);

// --- pure geometry ---------------------------------------------------------
const geo = await evaluate(`(() => {
  const dims = [640, 480, 320, 240];
  const st = { scale: 0.8, rotDeg: 27, tx: 13, ty: -9, flip: true };
  const back = superStateFromMatrix(superMatrix(st, ...dims), true, ...dims);
  const M = superMatrix(st, ...dims);
  const p1 = [10, 20], p2 = [250, 180];
  const fit = similarityFromPairs(p1, p2, affineApply(M, ...p1), affineApply(M, ...p2), true);
  const inv = affineMul(affineInvert(M), M);
  return { back, fitErr: Math.max(...fit.map((v, i) => Math.abs(v - M[i]))), inv };
})()`);
assert.ok(Math.abs(geo.back.scale - 0.8) < 1e-9 && Math.abs(geo.back.rotDeg - 27) < 1e-9, JSON.stringify(geo.back));
assert.ok(Math.abs(geo.back.tx - 13) < 1e-9 && Math.abs(geo.back.ty + 9) < 1e-9, JSON.stringify(geo.back));
assert.ok(geo.fitErr < 1e-9, `two-point fit error ${geo.fitErr}`);
[1, 0, 0, 1, 0, 0].forEach((v, i) => assert.ok(Math.abs(geo.inv[i] - v) < 1e-9, "affine inverse"));
console.log("✓ superposition geometry: matrix <-> state, 2-point similarity, inverse");

// --- same video twice, difference blend --------------------------------------
await evaluate('document.getElementById("timeline").value = "60"; document.getElementById("timeline").dispatchEvent(new Event("input"))');
await evaluate('document.getElementById("btn-video-super").click()');
await until("videoSuper.enabled && videoSuper.bIndex === 0 && document.getElementById('ref-video-b').readyState >= 2");
assert.equal(await evaluate('document.getElementById("video-super-bar").hidden'), false);
assert.equal(await evaluate('document.getElementById("video-overlay-canvas").hidden'), false);
await evaluate(`(() => {
  const op = document.getElementById("super-opacity"); op.value = "100"; op.dispatchEvent(new Event("input"));
  const bl = document.getElementById("super-blend"); bl.value = "difference"; bl.dispatchEvent(new Event("change"));
})()`);
await settle();
const same = await compositeMean();
assert.ok(same < 4, `same video, difference blend should be ~black, got ${same}`);
console.log(`✓ A = B, difference: mean ${same.toFixed(2)} (black)`);

await evaluate('document.getElementById("super-off-p1").click(); document.getElementById("super-off-p1").click(); document.getElementById("super-off-p1").click()');
assert.equal(await evaluate("videoSuper.bOffsetFrames"), 3);
await settle();
const shifted = await compositeMean();
assert.ok(shifted > same + 3, `B shifted 3 frames should differ: ${shifted} vs ${same}`);
console.log(`✓ B +3 frames: mean ${shifted.toFixed(2)} (motion visible)`);

// B time follows A time + offset / fps(B) when paused.
const sync = await evaluate(`(() => {
  const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b");
  return { a: A.currentTime, b: B.currentTime, fps: videoItemFps(superBItem()) };
})()`);
const frameA = Math.floor(sync.a * sync.fps + 1e-3), frameB = Math.floor(sync.b * sync.fps + 1e-3);
assert.equal(frameB - frameA, 3, `B frame ${frameB} should be A frame ${frameA} + 3`);
console.log(`✓ per-video sync: A frame ${frameA}, B frame ${frameB}`);

// Playing: B follows A's clock (rate nudges / hard seeks) within ~2 frames.
await evaluate('document.getElementById("play").click()');
await new Promise(r => setTimeout(r, 800));
const play = await evaluate(`(() => {
  const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b"), f = videoItemFps(superBItem());
  return { aPaused: A.paused, bPaused: B.paused, drift: (B.currentTime - A.currentTime) * f - videoSuper.bOffsetFrames };
})()`);
await evaluate('document.getElementById("play").click()');
assert.ok(!play.aPaused && !play.bPaused, `both should play: ${JSON.stringify(play)}`);
assert.ok(Math.abs(play.drift) < 2.5, `B drift ${play.drift} frames while playing`);
console.log(`✓ playing together, B drift ${play.drift.toFixed(2)} frames`);
await settle();

// Swap with the same file: offset inverts, mocap offset absorbs B's shift.
await evaluate('document.getElementById("super-swap").click()');
await until("videoSuper.bOffsetFrames === -3 && videoFrameOffset !== 0");
const offA = await evaluate("videoFrameOffset");
assert.equal(offA, Math.round(3 / sync.fps * (await evaluate("trial.rate_hz"))));
console.log(`✓ swap A/B: B offset -3 f, A sync offset ${offA} mocap frames`);
await evaluate("setVideoOffset(0); setSuperOffset(0)");

// Wipe: left half is A (black after difference is gone), right half B.
await evaluate(`(() => { const bl = document.getElementById("super-blend"); bl.value = "wipe"; bl.dispatchEvent(new Event("change")); })()`);
assert.equal(await evaluate('document.getElementById("super-wipe").hidden'), false);
console.log("✓ wipe mode shows its slider");

// --- 2-point alignment through the overlay canvas ----------------------------
await evaluate("Object.assign(videoSuper, { scale: 0.6, rotDeg: 15, tx: 20, ty: -10 }); markVideoOverlayDirty()");
await evaluate('document.getElementById("super-align").click()');
const clickAt = async (ax, ay) => {
  const pt = await evaluate(`(() => {
    const cv = document.getElementById("video-overlay-canvas"), A = document.getElementById("ref-video");
    const r = cv.getBoundingClientRect(), v = overlayView(cv, A.videoWidth, A.videoHeight), k = r.width / cv.width;
    return [r.left + (v[4] + v[0] * ${ax}) * k, r.top + (v[5] + v[0] * ${ay}) * k];
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, x: pt[0], y: pt[1], button: "left", clickCount: 1 });
  }
};
// Landmarks: two A pixels, then the B pixels that currently sit at the
// identity-aligned positions (B == A content) -> alignment must restore identity.
const aPts = [[60, 50], [250, 190]];
for (const p of aPts) await clickAt(...p);
const bScreen = await evaluate(`(() => {
  const d = superDims(); const M = superMatrix(videoSuper, ...d);
  return ${JSON.stringify(aPts)}.map(p => affineApply(M, p[0] * d[2] / d[0], p[1] * d[3] / d[1]));
})()`);
for (const p of bScreen) await clickAt(...p);
await until("superMode === null");
const aligned = await evaluate("({ s: videoSuper.scale, r: videoSuper.rotDeg, tx: videoSuper.tx, ty: videoSuper.ty })");
assert.ok(Math.abs(aligned.s - 1) < 0.02 && Math.abs(aligned.r) < 0.5, `2-pt align: ${JSON.stringify(aligned)}`);
assert.ok(Math.abs(aligned.tx) < 2 && Math.abs(aligned.ty) < 2, `2-pt align shift: ${JSON.stringify(aligned)}`);
console.log(`✓ 2-point alignment restored identity: ${JSON.stringify(aligned)}`);

// --- DLT3D projection of the file-frame coordinates ---------------------------
await evaluate(`setDltProjection("synthetic.dlt3d", { frames: [0], params: [${JSON.stringify(expect.dlt)}], kind: 3 })`);
await evaluate(`frame = ${expect.frame}; draw();`);
const uv = await evaluate(`dltProjectFrame(dltProj, frame, 0)`);
let compared = 0;
expect.uv.forEach((want, i) => {
  if (!want) return;
  assert.ok(uv[i], `marker ${i} should project`);
  assert.ok(Math.abs(uv[i][0] - want[0]) < 1e-6 && Math.abs(uv[i][1] - want[1]) < 1e-6, `marker ${i}: ${uv[i]} vs ${want}`);
  compared++;
});
assert.ok(compared > 10);
assert.equal(await evaluate('document.getElementById("video-dlt-bar").hidden'), false);
console.log(`✓ DLT3D projection matches Python oracle for ${compared} markers`);
const parsed = await evaluate(`parseDltText("frame,${Array.from({ length: 11 }, (_, i) => `dlt_param_${i + 1}`).join(",")}\\n0,${expect.dlt.join(",")}\\n")`);
assert.equal(parsed.kind, 3);
assert.ok(Math.abs(parsed.params[0][10] - expect.dlt[10]) < 1e-15);
console.log("✓ .dlt3d text parsed");

// --- .vaila state and MP4 export ---------------------------------------------
const saved = await evaluate("collectReferenceVideoState()");
assert.ok(saved.sources[0].path && saved.superposition.enabled && saved.dlt.params.length === 1);
console.log("✓ reference-video state collected for .vaila");

// Reopen path: close everything, then restore from the saved block (as loadVailaProject does).
await evaluate(`Object.assign(videoSuper, { bOffsetFrames: 4, scale: 0.7, rotDeg: 12, blend: "screen" }); window.__saved = collectReferenceVideoState()`);
await evaluate('document.getElementById("btn-close-video").click()');
assert.equal(await evaluate("refVideosList.length === 0 && !videoSuper.enabled && dltProj === null"), true);
await evaluate("restoreReferenceVideoState(window.__saved)");
const restored = await evaluate(`({ en: videoSuper.enabled, b: videoSuper.bIndex, off: videoSuper.bOffsetFrames, s: videoSuper.scale,
  r: videoSuper.rotDeg, blend: videoSuper.blend, dlt: !!dltProj, n: refVideosList.length,
  bReady: document.getElementById("ref-video-b").readyState })`);
assert.ok(restored.en && restored.b === 0 && restored.off === 4 && restored.blend === "screen" && restored.dlt, JSON.stringify(restored));
assert.ok(Math.abs(restored.s - 0.7) < 1e-9 && Math.abs(restored.r - 12) < 1e-9, JSON.stringify(restored));
await until("document.getElementById('ref-video-b').readyState >= 2");
console.log(`✓ .vaila reopen restored superposition + DLT: ${JSON.stringify(restored)}`);
await evaluate("Object.assign(videoSuper, { bOffsetFrames: 0, scale: 1, rotDeg: 0, tx: 0, ty: 0 }); markVideoOverlayDirty()");

await evaluate(`(() => { const bl = document.getElementById("super-blend"); bl.value = "difference"; bl.dispatchEvent(new Event("change")); })()`);
await evaluate("exportSuperVideo()");
const exportStatus = await evaluate('document.getElementById("status") ? document.getElementById("status").textContent : ""');
assert.ok(await evaluate("refVideosList.some(v => /_superposed\\.mp4$/.test(v.name))"), `export failed: ${exportStatus}`);
console.log(`✓ MP4 exported: ${await evaluate("refVideosList.find(v => /_superposed/.test(v.name)).name")}`);

assert.equal(errors.length, 0, `Unexpected page errors: ${JSON.stringify(errors)}`);
console.log("SUPERPOSITION SMOKE PASSED");
process.exit(0);
