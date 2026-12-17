// Firefox superposition smoke over native WebDriver BiDi (no geckodriver).
// Usage: node tests/superpose_firefox_bidi.mjs <bidi-port> <viewer-url>
import assert from "node:assert/strict";

const [port, targetUrl] = process.argv.slice(2);
const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", reject, { once: true });
});
let nextId = 0;
const pending = new Map();
ws.addEventListener("message", e => {
  const r = JSON.parse(e.data);
  if (r.id && pending.has(r.id)) {
    const p = pending.get(r.id);
    pending.delete(r.id);
    if (r.type === "error") p.reject(new Error(`${r.error}: ${r.message}`));
    else p.resolve(r.result);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});

await send("session.new", { capabilities: {} });
const tree = await send("browsingContext.getTree", {});
const context = tree.contexts[0].context;
await send("browsingContext.setViewport", { context, viewport: { width: 1440, height: 1050 } });
await send("browsingContext.navigate", { context, url: targetUrl, wait: "complete" });

function unwrap(v) {
  if (!v) return undefined;
  switch (v.type) {
    case "undefined": case "null": return null;
    case "string": case "boolean": return v.value;
    case "number": return typeof v.value === "number" ? v.value : Number(v.value);
    case "array": return v.value.map(unwrap);
    case "object": return Object.fromEntries(v.value.map(([k, val]) => [k, unwrap(val)]));
    default: return v.value;
  }
}
async function evaluate(expression) {
  const r = await send("script.evaluate", { expression, target: { context }, awaitPromise: true });
  if (r.type === "exception") throw new Error(`${expression}\n${JSON.stringify(r.exceptionDetails)}`);
  return unwrap(r.result);
}
async function until(expression, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(expression)) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("Timeout waiting for: " + expression);
}
const settle = () => evaluate(`new Promise(r => {
  const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b");
  const t0 = performance.now();
  (function poll() {
    if ((!A.seeking && !B.seeking && A.readyState >= 2 && B.readyState >= 2) || performance.now() - t0 > 5000) {
      markVideoOverlayDirty();
      // Let the app's own render loop draw the presented frames (rVFC / hot window).
      setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => r(true))), 350);
    } else setTimeout(poll, 30);
  })();
})`);
const compositeMean = () => evaluate(`(() => {
  const cv = document.getElementById("video-overlay-canvas"), A = document.getElementById("ref-video");
  const v = overlayView(cv, A.videoWidth, A.videoHeight);
  const x = Math.round(v[4] + v[0] * A.videoWidth * 0.1), y = Math.round(v[5] + v[0] * A.videoHeight * 0.1);
  const d = cv.getContext("2d").getImageData(x, y, Math.round(v[0] * A.videoWidth * 0.8), Math.round(v[0] * A.videoHeight * 0.8)).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
  return s / (d.length / 4) / 3;
})()`);

try {
  await until('typeof trial !== "undefined" && trial && trial.xyz.length > 0');
  await until("refVideosList.length >= 1 && document.getElementById('ref-video').duration > 0");
  console.log(`✓ Firefox: video A loaded (${await evaluate("refVideoFile.name")}, ${await evaluate("refVideoFile.fps")} fps)`);
  await evaluate('document.getElementById("timeline").value = "60"; document.getElementById("timeline").dispatchEvent(new Event("input"))');
  await evaluate('document.getElementById("btn-video-super").click()');
  await until("videoSuper.enabled && document.getElementById('ref-video-b').readyState >= 2");
  await evaluate(`(() => {
    const op = document.getElementById("super-opacity"); op.value = "100"; op.dispatchEvent(new Event("input"));
    const bl = document.getElementById("super-blend"); bl.value = "difference"; bl.dispatchEvent(new Event("change"));
  })()`);
  await settle();
  const same = await compositeMean();
  const diag = () => evaluate(`(() => {
    const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b");
    return { a: A.currentTime, b: B.currentTime, aRS: A.readyState, bRS: B.readyState, aSeek: A.seeking, bSeek: B.seeking,
      aPaused: A.paused, bPaused: B.paused, frame, playing, fpsA: refVideoFile.fps, fpsB: videoItemFps(superBItem()) };
  })()`);
  assert.ok(same < 4, `Firefox: same video difference should be ~black, got ${same} ${JSON.stringify(await diag())}`);
  console.log(`✓ Firefox: A = B difference mean ${same.toFixed(2)}`);
  await evaluate("setSuperOffset(3)");
  await settle();
  await settle();
  const shifted = await compositeMean();
  assert.ok(shifted > same + 3, `Firefox: shifted B should differ (${shifted} vs ${same})`);
  const frames = await evaluate(`(() => {
    const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b"), f = videoItemFps(superBItem());
    return [Math.floor(A.currentTime * f + 1e-3), Math.floor(B.currentTime * f + 1e-3)];
  })()`);
  assert.equal(frames[1] - frames[0], 3, `Firefox: frames ${frames}`);
  console.log(`✓ Firefox: B +3 frames (A ${frames[0]}, B ${frames[1]}), mean ${shifted.toFixed(2)}`);
  await evaluate('document.getElementById("play").click()');
  await new Promise(r => setTimeout(r, 800));
  const play = await evaluate(`(() => {
    const A = document.getElementById("ref-video"), B = document.getElementById("ref-video-b"), f = videoItemFps(superBItem());
    return { aPaused: A.paused, bPaused: B.paused, drift: (B.currentTime - A.currentTime) * f - videoSuper.bOffsetFrames };
  })()`);
  await evaluate('document.getElementById("play").click()');
  assert.ok(!play.aPaused && !play.bPaused, `Firefox: both play ${JSON.stringify(play)}`);
  assert.ok(Math.abs(play.drift) < 2.5, `Firefox: B drift ${play.drift} frames while playing`);
  console.log(`✓ Firefox: playing together, B drift ${play.drift.toFixed(2)} frames`);
  console.log("FIREFOX SUPERPOSITION SMOKE PASSED");
} finally {
  await send("session.end", {}).catch(() => {});
  ws.close();
}
process.exit(0);
