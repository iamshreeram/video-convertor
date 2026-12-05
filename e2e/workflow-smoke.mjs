// Real-Chrome acceptance harness for the add -> choose where to save -> start workflow
// (DESIGN.md REVISION 4, Acceptance 4). Dev-only tool, not shipped.
//
// ffmpeg-free by design: the input is a tiny synthetic MKV written by this script into a temp
// directory (or WORKFLOW_FIXTURE=/path/file.mkv). Nothing here calls ffmpeg/ffprobe.
//
// Build first: bash scripts/build.sh      Run: cd e2e && node workflow-smoke.mjs
//
// Usage: node workflow-smoke.mjs [--list] [--only=W1,W3]
//        node workflow-smoke.mjs --write-fixture=/tmp/wf_fixture.mkv   (writes the fixture, exits 0)
//   --list  print the test ids and names, then exit 0 (no browser needed)
//   --only  run only the listed test ids
// Env overrides: CHROME_PATH, WORKFLOW_FIXTURE.
// Exit: 0 when every selected test passes, 1 on any FAIL, 2 on setup or argument error.
//
// Mocks: showDirectoryPicker / showSaveFilePicker resolve with REAL OPFS handles minted in a
// per-test OPFS folder. The page-side bookkeeping lives on window.__pickers, window.__removed,
// window.__workers and window.__held. The conversion start message ({type:"process"}) is held
// on window.__hold and flushed by window.__release().

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const CHROME =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CONVERT_TIMEOUT = 120000;
const POLL = { polling: 100 };
const JOB = '[data-testid="job"]';

const args = process.argv.slice(2);
const onlyArg = args.find((arg) => arg.startsWith("--only="));
const ONLY = onlyArg ? new Set(onlyArg.slice("--only=".length).split(",").filter(Boolean)) : null;
const writeArg = args.find((arg) => arg.startsWith("--write-fixture="));
const KNOWN_ARGS = new Set(["--list"]);
const unknownArgs = args.filter(
  (arg) => !KNOWN_ARGS.has(arg) && !arg.startsWith("--only=") && !arg.startsWith("--write-fixture="),
);
if (unknownArgs.length > 0) {
  console.error(`workflow-smoke: unknown argument(s): ${unknownArgs.join(" ")}`);
  process.exit(2);
}
const LIST = args.includes("--list");

// ---------- synthetic MKV fixture (no ffmpeg) ----------
// Element layout mirrors tests/common/mod.rs (build_mkv / track_entry), so the converter reads it
// the same way it reads the Rust-built fixtures. Validated against the Rust converter (see report).

const AVCC = [1, 66, 0, 30, 0xff, 0xe1, 0, 4, 0x67, 1, 2, 3, 1, 0, 0];
const ASC_LC_48K_STEREO = [0x11, 0x90];
const VIDEO_FRAMES = 24;
const VIDEO_STEP_MS = 41;
const AUDIO_FRAMES = 46;
const AUDIO_STEP_MS = 21;
const KEY_EVERY = 10;
const CLUSTER_SPLIT_MS = 500;

function idBytes(id) {
  const out = [];
  let n = id;
  do {
    out.unshift(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  return Buffer.from(out);
}

// EBML size vint, same length choice as size_vint() in tests/common/mod.rs.
function sizeVint(n) {
  for (let len = 1; len <= 8; len++) {
    if (n < 2 ** (7 * len) - 1) {
      const value = n + 2 ** (7 * len);
      const bytes = Buffer.alloc(len);
      let rest = value;
      for (let k = len - 1; k >= 0; k--) {
        bytes[k] = rest % 256;
        rest = Math.floor(rest / 256);
      }
      return bytes;
    }
  }
  throw new Error("fixture element too large");
}

const el = (id, payload) => Buffer.concat([idBytes(id), sizeVint(payload.length), payload]);

function uintBytes(v) {
  const out = [];
  let n = v;
  do {
    out.unshift(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  return Buffer.from(out);
}
const uintEl = (id, v) => el(id, uintBytes(v));
const floatEl = (id, v) => {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(v, 0);
  return el(id, b);
};
const strEl = (id, s) => el(id, Buffer.from(s, "ascii"));

function trackEntry({ number, type, codecId, priv, duration, width, height, rate, channels }) {
  const parts = [
    uintEl(0xd7, number),
    uintEl(0x73c5, number + 1000),
    uintEl(0x83, type),
    strEl(0x86, codecId),
  ];
  if (priv) parts.push(el(0x63a2, Buffer.from(priv)));
  if (duration) parts.push(uintEl(0x23e383, duration));
  if (type === 1) {
    parts.push(el(0xe0, Buffer.concat([uintEl(0xb0, width), uintEl(0xba, height)])));
  } else {
    parts.push(el(0xe1, Buffer.concat([floatEl(0xb5, rate), uintEl(0x9f, channels)])));
  }
  return el(0xae, Buffer.concat(parts));
}

// Length-prefixed NAL unit as stored in MP4/MKV: 4-byte length, NAL header, filler. 200 bytes total.
function videoPayload(index, key) {
  const total = 200;
  const header = key ? 0x65 : 0x41; // nal_ref_idc 3 / 2, nal_unit_type 5 (IDR) / 1 (non-IDR)
  const body = Buffer.alloc(total - 4);
  body[0] = header;
  for (let k = 1; k < body.length; k++) body[k] = (index * 7 + k) & 0xff;
  const lenPrefix = Buffer.alloc(4);
  lenPrefix.writeUInt32BE(body.length, 0);
  return Buffer.concat([lenPrefix, body]);
}

function audioPayload(index) {
  const out = Buffer.alloc(120);
  for (let k = 0; k < out.length; k++) out[k] = (index * 13 + k * 3) & 0xff;
  return out;
}

function simpleBlock(track, relMs, key, data) {
  const head = Buffer.alloc(4);
  head[0] = 0x80 | track;
  head.writeInt16BE(relMs, 1);
  head[3] = key ? 0x80 : 0;
  return el(0xa3, Buffer.concat([head, data]));
}

/** Builds the whole synthetic file: EBML header, Segment(Info, Tracks, 2 Clusters). */
function buildFixture() {
  const frames = [];
  for (let i = 0; i < VIDEO_FRAMES; i++) {
    const key = i % KEY_EVERY === 0;
    frames.push({ track: 1, ms: i * VIDEO_STEP_MS, key, data: videoPayload(i, key) });
  }
  for (let j = 0; j < AUDIO_FRAMES; j++) {
    frames.push({ track: 2, ms: j * AUDIO_STEP_MS, key: true, data: audioPayload(j) });
  }
  frames.sort((a, b) => a.ms - b.ms || a.track - b.track);
  const lastMs = Math.max(...frames.map((f) => f.ms));

  const tracks = el(
    0x1654ae6b,
    Buffer.concat([
      trackEntry({
        number: 1,
        type: 1,
        codecId: "V_MPEG4/ISO/AVC",
        priv: AVCC,
        duration: 41666667,
        width: 64,
        height: 64,
      }),
      trackEntry({
        number: 2,
        type: 2,
        codecId: "A_AAC",
        priv: ASC_LC_48K_STEREO,
        duration: 21333333,
        rate: 48000,
        channels: 2,
      }),
    ]),
  );
  const info = el(
    0x1549a966,
    Buffer.concat([uintEl(0x2ad7b1, 1000000), floatEl(0x4489, lastMs + AUDIO_STEP_MS)]),
  );

  const clusters = [
    frames.filter((f) => f.ms < CLUSTER_SPLIT_MS),
    frames.filter((f) => f.ms >= CLUSTER_SPLIT_MS),
  ].map((group) => {
    const start = group[0].ms;
    const blocks = group.map((f) => simpleBlock(f.track, f.ms - start, f.key, f.data));
    return el(0x1f43b675, Buffer.concat([uintEl(0xe7, start), ...blocks]));
  });

  const ebmlHeader = el(
    0x1a45dfa3,
    Buffer.concat([uintEl(0x4286, 1), strEl(0x4282, "matroska")]),
  );
  const segment = el(0x18538067, Buffer.concat([info, tracks, ...clusters]));
  return Buffer.concat([ebmlHeader, segment]);
}

// ---------- small helpers ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const testid = (id) => `[data-testid="${id}"]`;

class SkipError extends Error {}
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const firstLine = (text) => String(text).split("\n")[0];

async function waitUntil(check, timeoutMs, message, interval = 100) {
  const started = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - started >= timeoutMs) throw new Error(message);
    await sleep(interval);
  }
}

// ---------- static server: dist/ at "/" and under the GitHub Pages sub-path ----------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
};
const PREFIX = "/video-convertor";

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let raw;
    try {
      raw = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const respond = (status, body, type) => {
      const headers = { "cache-control": "no-store" };
      if (type) headers["content-type"] = type;
      res.writeHead(status, headers);
      res.end(body);
    };
    if (raw === "/favicon.ico" || raw === `${PREFIX}/favicon.ico`) {
      respond(204, undefined);
      return;
    }
    let rel = raw;
    if (rel === PREFIX || rel.startsWith(`${PREFIX}/`)) {
      rel = rel.slice(PREFIX.length) || "/";
    }
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.normalize(path.join(DIST, rel));
    if (!file.startsWith(DIST + path.sep)) {
      respond(404, "not found", "text/plain");
      return;
    }
    fs.readFile(file, (err, body) => {
      if (err) respond(404, "not found", "text/plain");
      else respond(200, body, MIME[path.extname(file)] || "application/octet-stream");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------- page-side mocks (init script; must be self-contained) ----------

/**
 * Runs before any page script. arg = { ns }: the per-test OPFS folder that holds every
 * file/folder the mocked pickers mint. Pickers return real FileSystemHandles.
 */
function workflowInit(arg) {
  const NS = arg.ns;
  window.__ns = NS;
  window.__pickerMode = { dir: "immediate", save: "immediate" }; // immediate | deferred | abort
  window.__pickers = { dir: [], save: [] }; // plain records: {index, state, name, options, active}
  const pending = { dir: [], save: [] }; // private resolve/reject per call
  window.__sameEntryMode = "real"; // real | reject
  window.__hold = false;
  window.__held = [];
  window.__workers = 0;
  window.__removed = []; // names passed to FileSystemFileHandle.remove()
  window.__unhandled = [];
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    window.__unhandled.push(String(reason && reason.message ? reason.message : reason));
  });

  async function nsDir() {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(NS, { create: true });
  }
  async function mint(kind, name) {
    const dir = await nsDir();
    if (kind === "dir") return dir.getDirectoryHandle(name, { create: true });
    return dir.getFileHandle(name, { create: true });
  }

  async function settle(kind, index, name) {
    const entry = window.__pickers[kind][index];
    const waiter = pending[kind][index];
    if (!entry || !waiter) throw new Error(`no ${kind} picker call #${index}`);
    if (name === null) {
      entry.state = "aborted";
      waiter.reject(new DOMException("The user aborted a request.", "AbortError"));
      return;
    }
    const handle = await mint(kind, name);
    entry.name = handle.name;
    entry.state = "resolved";
    waiter.resolve(handle);
  }

  function openPicker(kind, options) {
    const list = window.__pickers[kind];
    const index = list.length;
    const opts = options || {};
    const suggested = typeof opts.suggestedName === "string" ? opts.suggestedName : "file.mp4";
    const defaultName = kind === "dir" ? "folder" : `pick${index + 1}-${suggested}`;
    list.push({
      index,
      mode: window.__pickerMode[kind],
      state: "pending",
      name: null,
      options: {
        id: opts.id ?? null,
        mode: opts.mode ?? null,
        startIn: opts.startIn ?? null,
        suggestedName: opts.suggestedName ?? null,
      },
      active: navigator.userActivation ? navigator.userActivation.isActive : null,
    });
    return new Promise((resolve, reject) => {
      pending[kind][index] = { resolve, reject };
      const mode = window.__pickerMode[kind];
      if (mode === "immediate") {
        settle(kind, index, defaultName).catch((err) => reject(err));
      } else if (mode === "abort") {
        settle(kind, index, null).catch((err) => reject(err));
      }
    });
  }

  window.showDirectoryPicker = (options) => openPicker("dir", options);
  window.showSaveFilePicker = (options) => openPicker("save", options);
  window.__settle = (kind, index, name) => settle(kind, index, name);

  const realIsSame = FileSystemHandle.prototype.isSameEntry;
  FileSystemHandle.prototype.isSameEntry = function (other) {
    if (window.__sameEntryMode === "reject") {
      return Promise.reject(new Error("isSameEntry refused (harness)"));
    }
    return realIsSame.call(this, other);
  };

  // remove() lives on FileSystemHandle or FileSystemFileHandle depending on the Chrome version:
  // wrap whichever prototype owns it, so the tool's own removeIfEmpty() keeps working.
  const removeOwner = [FileSystemFileHandle.prototype, FileSystemHandle.prototype].find((proto) =>
    Object.prototype.hasOwnProperty.call(proto, "remove"),
  );
  const realRemove = removeOwner.remove;
  removeOwner.remove = function () {
    window.__removed.push(this.name);
    return realRemove.call(this);
  };

  const RealWorker = window.Worker;
  const realPost = RealWorker.prototype.postMessage;
  class CountingWorker extends RealWorker {
    constructor(...ctorArgs) {
      super(...ctorArgs);
      window.__workers += 1;
    }
    postMessage(message, ...rest) {
      if (window.__hold && message && message.type === "process") {
        window.__held.push({ worker: this, message, rest });
        return undefined;
      }
      return super.postMessage(message, ...rest);
    }
  }
  window.Worker = CountingWorker;
  window.__release = () => {
    window.__hold = false;
    for (const item of window.__held.splice(0)) {
      realPost.call(item.worker, item.message, ...item.rest);
    }
  };
}

// ---------- browser / page plumbing ----------

let browser = null;
let WORK = null;
let FIXTURE = null;
const shared = { origin: "", root: "" };

async function newContext(env, ns) {
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
  env.contexts.push(context);
  await context.addInitScript(workflowInit, { ns });
  return context;
}

function watchPage(page, env) {
  env.pages.push(page);
  page.on("pageerror", (err) => env.issues.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") env.issues.push(`console.error: ${msg.text()}`);
  });
  page.on("request", (req) => env.requests.push({ url: req.url(), method: req.method() }));
}

/** Opens the app in a fresh context (first visit: no stored preferences). */
async function openFresh(env, label) {
  const ns = `wf-${label}-${randomBytes(4).toString("hex")}`;
  const context = await newContext(env, ns);
  const page = await context.newPage();
  watchPage(page, env);
  await page.goto(shared.root, { waitUntil: "load" });
  await page.waitForFunction(
    () => ["ready", "unsupported", "error"].includes(document.documentElement.dataset.state),
    null,
    { timeout: 30000, ...POLL },
  );
  return { page, ns };
}

// ---------- DOM helpers ----------

async function expectTestId(page, id, timeout = 8000) {
  try {
    await page.locator(testid(id)).first().waitFor({ state: "attached", timeout });
  } catch {
    throw new Error(`testid "${id}" is not on the page (expected while the workflow UI is missing)`);
  }
}

async function textOf(locator) {
  return ((await locator.textContent({ timeout: 3000 }).catch(() => "")) || "").trim();
}

const cardAt = (page, index) => page.locator(JOB).nth(index);
const cardCount = (page) => page.evaluate((sel) => document.querySelectorAll(sel).length, JOB);

async function stateAt(page, index) {
  return page.evaluate((i) => {
    const card = document.querySelectorAll('[data-testid="job"]')[i];
    return card ? card.dataset.state || null : null;
  }, index);
}

async function waitStateAt(page, index, states, timeout = CONVERT_TIMEOUT) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    last = await stateAt(page, index);
    if (last && states.includes(last)) return last;
    await sleep(100);
  }
  throw new Error(`card ${index} did not reach ${states.join("|")} within ${timeout / 1000}s (last: ${last})`);
}

/** Adds one file through the real file input and waits for its card. Returns the card index. */
async function addFile(page, file = FIXTURE) {
  const index = await cardCount(page);
  await expectTestId(page, "file-input");
  await page.locator(testid("file-input")).setInputFiles(file);
  try {
    await cardAt(page, index).waitFor({ state: "attached", timeout: 15000 });
  } catch {
    throw new Error(`no job card appeared after adding ${path.basename(file)}`);
  }
  return index;
}

async function pressStart(page) {
  await expectTestId(page, "start-conversion");
  try {
    await page.locator(testid("start-conversion")).click({ timeout: 8000 });
  } catch (err) {
    throw new Error(`start-conversion could not be clicked (disabled or missing): ${firstLine(err.message)}`);
  }
}

async function startEnabled(page) {
  await expectTestId(page, "start-conversion");
  return page.locator(testid("start-conversion")).isEnabled();
}

async function activeTestId(page) {
  return page.evaluate(() => (document.activeElement && document.activeElement.dataset.testid) || null);
}

async function clickSaveAs(page, index) {
  await expectTestId(page, "job-save-as");
  await cardAt(page, index).locator(testid("job-save-as")).click({ timeout: 8000 });
}

async function waitOutputName(page, index, name) {
  await expectTestId(page, "job-output-name");
  const expected = `Will be saved as ${name}`;
  let actual = "";
  await waitUntil(
    async () => {
      actual = await textOf(cardAt(page, index).locator(testid("job-output-name")));
      return actual === expected;
    },
    6000,
    `card ${index} shows "${actual}", expected "${expected}"`,
  );
}

// ---------- picker / OPFS helpers ----------

const pickerEntries = (page, kind) =>
  page.evaluate((k) => window.__pickers[k].map((e) => ({ ...e })), kind);

// Waits until the picker was called `count` times AND every immediate/abort call has settled
// (the mock sets state/name only after its async OPFS mint). Deferred calls may stay pending.
async function waitPickerCount(page, kind, count) {
  await waitUntil(
    async () => {
      const entries = await pickerEntries(page, kind);
      return entries.length >= count && entries.every((e) => e.mode === "deferred" || e.state !== "pending");
    },
    8000,
    `the ${kind} picker was not opened ${count} time(s), or an immediate/abort call did not settle`,
  );
}

async function setPickerMode(page, kind, mode) {
  await page.evaluate(([k, m]) => {
    window.__pickerMode[k] = m;
  }, [kind, mode]);
}

async function settleAt(page, kind, index, name) {
  await page.evaluate(([k, i, n]) => window.__settle(k, i, n), [kind, index, name]);
}

async function opfsList(page, parts) {
  const names = await page.evaluate(async (segments) => {
    let dir = await navigator.storage.getDirectory();
    try {
      for (const segment of segments) dir = await dir.getDirectoryHandle(segment);
    } catch {
      return null;
    }
    const found = [];
    for await (const [name] of dir.entries()) found.push(name);
    return found;
  }, parts);
  return (names || []).slice().sort();
}

async function opfsBytes(page, parts) {
  const b64 = await page.evaluate(async (segments) => {
    let dir = await navigator.storage.getDirectory();
    for (const segment of segments.slice(0, -1)) dir = await dir.getDirectoryHandle(segment);
    const file = await (await dir.getFileHandle(segments[segments.length - 1])).getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  }, parts);
  return Buffer.from(b64, "base64");
}

const ftypOk = (bytes) => bytes.length > 8 && bytes.subarray(4, 8).toString("latin1") === "ftyp";

async function expectSavedMp4(page, parts, label) {
  const bytes = await opfsBytes(page, parts);
  assert(bytes.length > 0, `${label} is empty`);
  assert(ftypOk(bytes), `${label} does not start with an ftyp box (bytes 4..8 = "${bytes.subarray(4, 8).toString("latin1")}")`);
  return bytes.length;
}

async function chooseFolder(page) {
  await expectTestId(page, "destination-choose");
  await page.locator(testid("destination-choose")).click({ timeout: 8000 });
  await waitUntil(
    async () => (await page.locator(testid("destination")).getAttribute("data-mode")) === "folder",
    8000,
    "the destination bar did not switch to folder mode",
  );
}

async function dataMode(page) {
  await expectTestId(page, "destination");
  return page.locator(testid("destination")).getAttribute("data-mode");
}

/** Client-side navigation away from the converter: a second ready tool replaces it (unmount). */
async function navigateAway(page) {
  await page.evaluate(async () => {
    const registry = await import("/js/tools/registry.js");
    registry.tools.push({
      id: "wf-stub",
      group: "Test",
      title: "Stub",
      subtitle: "",
      status: "ready",
      load: async () => ({ mount: async () => ({ unmount() {} }) }),
    });
    window.location.hash = "#/wf-stub";
  });
}

// ---------- tests ----------

const FOLDER = "folder"; // OPFS name of the folder the directory mock returns

async function testW1(env) {
  const { page } = await openFresh(env, "w1");
  await expectTestId(page, "file-input");
  assert(!(await page.locator(testid("file-input")).isDisabled()), "the dropzone is disabled on a first visit");
  const mode = await dataMode(page);
  assert(mode === "browser", `destination data-mode is "${mode}", expected "browser"`);
  return "first visit: dropzone enabled, destination in browser mode";
}

async function testW2(env) {
  const { page } = await openFresh(env, "w2");
  await expectTestId(page, "empty-state");
  const empty = await textOf(page.locator(testid("empty-state")));
  assert(/Start/.test(empty), `empty-state text does not mention Start: "${empty}"`);
  assert(!/right away/.test(empty), `empty-state text still says the conversion starts right away: "${empty}"`);

  const workersBefore = await page.evaluate(() => window.__workers);
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  const chip = await textOf(cardAt(page, index).locator(testid("job-state")));
  assert(chip === "Ready", `card state chip reads "${chip}", expected "Ready"`);
  assert(await startEnabled(page), "Start conversion is disabled although a file is ready");
  const workersAfter = await page.evaluate(() => window.__workers);
  assert(workersAfter === workersBefore, `adding a file started ${workersAfter - workersBefore} worker(s)`);
  const progressVisible = await cardAt(page, index).locator(testid("job-progress")).isVisible();
  assert(!progressVisible, "a ready card shows a progress bar");
  await sleep(1500);
  const still = await stateAt(page, index);
  assert(still === "ready", `a ready card moved to "${still}" without Start`);
  return "card ready, Start enabled, no worker, nothing converts before Start, empty-state copy updated";
}

async function testW3(env) {
  const { page } = await openFresh(env, "w3");
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  await pressStart(page);
  const state = await waitStateAt(page, index, ["done", "error"]);
  if (state !== "done") {
    const error = await textOf(cardAt(page, index).locator(testid("job-error")));
    throw new Error(`expected done, got ${state}; job-error="${firstLine(error)}"`);
  }
  const link = cardAt(page, index).locator(testid("job-download"));
  assert((await link.count()) === 1, "a done card has no Download link");
  const href = await link.getAttribute("href");
  assert(typeof href === "string" && href.startsWith("blob:"), `Download href is "${href}", expected a blob: URL`);
  return "Start with the default location -> done with a Download link";
}

async function testW4(env) {
  const { page } = await openFresh(env, "w4");
  await page.evaluate(() => {
    window.__hold = true;
  });
  const first = await addFile(page);
  await waitStateAt(page, first, ["ready"], 10000);
  await pressStart(page);
  await waitStateAt(page, first, ["analyzing"], 15000);

  const second = await addFile(page);
  await waitStateAt(page, second, ["ready"], 10000);
  assert(await startEnabled(page), "Start conversion is disabled although a file was added after Start");
  await sleep(1500);
  const before = await stateAt(page, second);
  assert(before === "ready", `a file added after Start moved to "${before}" without another Start`);

  await pressStart(page);
  await waitUntil(
    async () => (await stateAt(page, second)) !== "ready",
    8000,
    "the second Start did not queue the file added after the first Start",
  );
  await page.evaluate(() => window.__release());
  await waitStateAt(page, first, ["done", "error"]);
  await waitStateAt(page, second, ["done", "error"]);
  for (const index of [first, second]) {
    const state = await stateAt(page, index);
    assert(state === "done", `card ${index} ended as ${state}`);
  }
  return "file added after Start stays ready until a second Start; both finish";
}

async function testW5(env) {
  const { page, ns } = await openFresh(env, "w5");
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  await chooseFolder(page);
  await expectTestId(page, "destination-browser");
  await page.locator(testid("destination-browser")).click({ timeout: 8000 });
  await waitUntil(
    async () => (await dataMode(page)) === "browser",
    8000,
    "'Use normal downloads instead' did not switch the bar back to browser mode",
  );
  await pressStart(page);
  const state = await waitStateAt(page, index, ["done", "error"]);
  assert(state === "done", `card ended as ${state}`);
  const folderFiles = await opfsList(page, [ns, FOLDER]);
  assert(folderFiles.length === 0, `the folder holds ${JSON.stringify(folderFiles)} although downloads were chosen before Start`);
  assert((await cardAt(page, index).locator(testid("job-download")).count()) === 1, "no Download link after the downloads snapshot");
  return "folder picked, then normal downloads before Start: snapshot wins, folder untouched";
}

async function testW6(env) {
  const { page, ns } = await openFresh(env, "w6");
  await chooseFolder(page);
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  await pressStart(page);
  const state = await waitStateAt(page, index, ["done", "error"]);
  assert(state === "done", `card ended as ${state}`);
  const picks = await pickerEntries(page, "dir");
  assert(picks.length === 1, `the folder picker was opened ${picks.length} time(s)`);
  const options = picks[0].options;
  assert(options.id === "mkv2mp4-output" && options.mode === "readwrite", `picker options ${JSON.stringify(options)}`);
  assert(options.startIn === null, `picker still passes startIn=${options.startIn}`);
  const names = await opfsList(page, [ns, FOLDER]);
  assert(names.length === 1, `the folder holds ${JSON.stringify(names)}, expected one saved file`);
  assert(/\.mp4$/.test(names[0]), `saved name "${names[0]}" is not an .mp4`);
  await expectSavedMp4(page, [ns, FOLDER, names[0]], `folder file ${names[0]}`);
  return `picked folder, Start -> ${names[0]} written under a free name with ftyp at 4..8`;
}

async function testW7(env) {
  const { page, ns } = await openFresh(env, "w7");
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 1);
  const [entry] = await pickerEntries(page, "save");
  assert(entry.state === "resolved" && entry.name, `save dialog ended as ${entry.state}`);
  assert(entry.options.suggestedName && /\.mp4$/.test(entry.options.suggestedName), `suggestedName ${JSON.stringify(entry.options.suggestedName)}`);
  await waitOutputName(page, index, entry.name);

  // A folder is chosen too: the per-file choice must win for this job.
  await chooseFolder(page);
  await pressStart(page);
  const state = await waitStateAt(page, index, ["done", "error"]);
  assert(state === "done", `card ended as ${state}`);
  const bytes = await expectSavedMp4(page, [ns, entry.name], `Save-as file ${entry.name}`);
  const folderFiles = await opfsList(page, [ns, FOLDER]);
  assert(folderFiles.length === 0, `the folder holds ${JSON.stringify(folderFiles)}; the Save-as job ignored its handle`);
  return `Will be saved as ${entry.name}; Start wrote ${bytes} bytes into that handle; folder ignored`;
}

async function testW8(env) {
  const { page, ns } = await openFresh(env, "w8");
  await setPickerMode(page, "save", "deferred");
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  const files = () => opfsList(page, [ns]);

  // (a) A then B: the replaced file A is removed, B is kept
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 1);
  await settleAt(page, "save", 0, "a.mp4");
  await waitOutputName(page, index, "a.mp4");
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 2);
  await settleAt(page, "save", 1, "b.mp4");
  await waitOutputName(page, index, "b.mp4");
  await waitUntil(async () => !(await files()).includes("a.mp4"), 6000, "the replaced file a.mp4 was not removed");
  assert((await files()).includes("b.mp4"), "the newly selected b.mp4 was removed");

  // (b) the same entry twice: kept (and the older b.mp4, now replaced by c.mp4, is removed)
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 3);
  await settleAt(page, "save", 2, "c.mp4");
  await waitOutputName(page, index, "c.mp4");
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 4);
  await settleAt(page, "save", 3, "c.mp4");
  await sleep(1500);
  await waitOutputName(page, index, "c.mp4");
  assert((await files()).includes("c.mp4"), "the same file picked twice was removed");
  await waitUntil(async () => !(await files()).includes("b.mp4"), 6000, "b.mp4 was replaced by c.mp4 but not removed");

  // (c) cancel keeps the previous selection
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 5);
  await settleAt(page, "save", 4, null);
  await sleep(1000);
  await waitOutputName(page, index, "c.mp4");
  assert((await files()).includes("c.mp4"), "a cancelled save dialog removed the selected file");

  // (d) isSameEntry rejects during a replacement: nothing is deleted, no unhandled rejection
  await page.evaluate(() => {
    window.__sameEntryMode = "reject";
  });
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 6);
  await settleAt(page, "save", 5, "d.mp4");
  await waitOutputName(page, index, "d.mp4");
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 7);
  await settleAt(page, "save", 6, "e.mp4");
  await waitOutputName(page, index, "e.mp4");
  await sleep(1000);
  await page.evaluate(() => {
    window.__sameEntryMode = "real";
  });
  const left = await files();
  for (const name of ["c.mp4", "d.mp4", "e.mp4"]) {
    assert(left.includes(name), `${name} was deleted when isSameEntry rejected (files: ${JSON.stringify(left)})`);
  }
  const unhandled = await page.evaluate(() => window.__unhandled.slice());
  assert(unhandled.length === 0, `unhandled rejection(s): ${unhandled.join("; ")}`);
  return "A->B removes A; same entry kept; cancel keeps prior; isSameEntry rejection keeps files, no unhandled rejection";
}

async function testW9(env) {
  // (a) the dialog resolves after the job started (the job had no handle yet)
  {
    const { page, ns } = await openFresh(env, "w9a");
    await setPickerMode(page, "save", "deferred");
    const index = await addFile(page);
    await waitStateAt(page, index, ["ready"], 10000);
    await clickSaveAs(page, index);
    await waitPickerCount(page, "save", 1);
    await pressStart(page);
    await waitUntil(async () => (await stateAt(page, index)) !== "ready", 8000, "the job did not start");
    await settleAt(page, "save", 0, "late.mp4");
    await waitUntil(
      async () => !(await opfsList(page, [ns])).includes("late.mp4"),
      8000,
      "the empty file from a dialog that resolved after Start was not removed",
    );
  }
  // (b) the dialog resolves after the job was removed
  {
    const { page, ns } = await openFresh(env, "w9b");
    await setPickerMode(page, "save", "deferred");
    const index = await addFile(page);
    await waitStateAt(page, index, ["ready"], 10000);
    await clickSaveAs(page, index);
    await waitPickerCount(page, "save", 1);
    await cardAt(page, index).locator(testid("job-remove")).click({ timeout: 8000 });
    await waitUntil(async () => (await cardCount(page)) === 0, 5000, "the ready card was not removed");
    await settleAt(page, "save", 0, "gone.mp4");
    await waitUntil(
      async () => !(await opfsList(page, [ns])).includes("gone.mp4"),
      8000,
      "the empty file from a dialog that resolved after removal was not removed",
    );
  }
  // (c) the dialog resolves after the tool was unmounted
  {
    const { page, ns } = await openFresh(env, "w9c");
    await setPickerMode(page, "save", "deferred");
    const index = await addFile(page);
    await waitStateAt(page, index, ["ready"], 10000);
    await clickSaveAs(page, index);
    await waitPickerCount(page, "save", 1);
    await navigateAway(page);
    await waitUntil(async () => (await cardCount(page)) === 0, 8000, "navigating away did not unmount the converter");
    await settleAt(page, "save", 0, "unmounted.mp4");
    await waitUntil(
      async () => !(await opfsList(page, [ns])).includes("unmounted.mp4"),
      8000,
      "the empty file from a dialog that resolved after unmount was not removed",
    );
  }
  return "late dialog after Start / after removal / after unmount: empty file removed each time";
}

async function testW10(env) {
  const { page, ns } = await openFresh(env, "w10");
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  await clickSaveAs(page, index);
  await waitPickerCount(page, "save", 1);
  const [entry] = await pickerEntries(page, "save");
  await waitOutputName(page, index, entry.name);
  await page.evaluate(() => {
    window.__removed = [];
  });
  await cardAt(page, index).locator(testid("job-remove")).click({ timeout: 8000 });
  await waitUntil(async () => (await cardCount(page)) === 0, 5000, "the ready card was not removed");
  await waitUntil(
    async () => !(await opfsList(page, [ns])).includes(entry.name),
    6000,
    `the empty save file ${entry.name} was not removed`,
  );
  await sleep(1000);
  const removals = await page.evaluate((name) => window.__removed.filter((n) => n === name).length, entry.name);
  assert(removals === 1, `the empty file was removed ${removals} time(s), expected exactly 1`);
  return `removing a ready job removed its empty ${entry.name} exactly once`;
}

async function testW11(env) {
  const { page, ns } = await openFresh(env, "w11");
  await page.evaluate(() => {
    window.__hold = true;
  });
  const first = await addFile(page);
  const second = await addFile(page);
  await waitStateAt(page, first, ["ready"], 10000);
  await waitStateAt(page, second, ["ready"], 10000);
  await clickSaveAs(page, first);
  await waitPickerCount(page, "save", 1);
  await clickSaveAs(page, second);
  await waitPickerCount(page, "save", 2);
  const [firstEntry, secondEntry] = await pickerEntries(page, "save");
  await waitOutputName(page, second, secondEntry.name);

  await page.evaluate(() => {
    window.__removed = [];
  });
  await pressStart(page);
  await waitStateAt(page, first, ["analyzing"], 15000);
  await waitStateAt(page, second, ["queued"], 5000);

  // The queued job is cancelled (its empty file goes), then the cancelled card is removed:
  // the file must be removed exactly once in total.
  await cardAt(page, second).locator(testid("job-cancel")).click({ timeout: 8000 });
  await waitStateAt(page, second, ["cancelled"], 5000);
  await waitUntil(
    async () => !(await opfsList(page, [ns])).includes(secondEntry.name),
    6000,
    `the empty file of the cancelled queued job (${secondEntry.name}) was not removed`,
  );
  await cardAt(page, second).locator(testid("job-remove")).click({ timeout: 8000 });
  await waitUntil(async () => (await cardCount(page)) === 1, 5000, "the cancelled card was not removed");
  await sleep(500);
  await page.evaluate(() => window.__release());
  await waitStateAt(page, first, ["done", "error"]);
  assert((await stateAt(page, first)) === "done", `the first job ended as ${await stateAt(page, first)}`);
  await sleep(500);
  const removals = await page.evaluate((name) => window.__removed.filter((n) => n === name).length, secondEntry.name);
  assert(removals === 1, `the queued job's empty file was removed ${removals} time(s), expected exactly 1`);
  const names = await opfsList(page, [ns]);
  assert(names.includes(firstEntry.name), `the first job's file ${firstEntry.name} is gone`);
  await expectSavedMp4(page, [ns, firstEntry.name], `first job file ${firstEntry.name}`);
  return `queued job cancelled + removed: ${secondEntry.name} removed once; first job finished`;
}

async function testW12(env) {
  // (a) keyboard: Tab to Start, Enter starts; focus stays on Start if still enabled, else the heading
  {
    const { page } = await openFresh(env, "w12a");
    const index = await addFile(page);
    await waitStateAt(page, index, ["ready"], 10000);
    await expectTestId(page, "browse");
    await page.locator(testid("browse")).focus();
    let reached = false;
    for (let step = 0; step < 60 && !reached; step++) {
      await page.keyboard.press("Tab");
      reached = (await activeTestId(page)) === "start-conversion";
    }
    assert(reached, "Tab never reached start-conversion");
    await page.keyboard.press("Enter");
    await waitUntil(async () => (await stateAt(page, index)) !== "ready", 8000, "Enter did not start the ready job");
    await waitStateAt(page, index, ["done", "error"]);
    const focus = await page.evaluate(() => {
      const active = document.activeElement;
      return {
        connected: Boolean(active && active.isConnected),
        notBody: Boolean(active && active !== document.body),
        isHeading: Boolean(active && active.classList.contains("job-list__title")),
        testid: active && active.dataset ? active.dataset.testid || null : null,
      };
    });
    assert(focus.connected && focus.notBody, "focus was lost (body or detached) after Enter");
    const enabled = await startEnabled(page);
    if (enabled) {
      assert(focus.testid === "start-conversion", `Start is still enabled but focus is on ${focus.testid}`);
    } else {
      assert(focus.isHeading, `Start became disabled but focus is on ${focus.testid}, not the list heading`);
    }
  }
  // (b) a queued job becomes analyzing: a focused card action stays focused (or same testid)
  {
    const { page } = await openFresh(env, "w12b");
    await page.evaluate(() => {
      window.__hold = true;
    });
    await addFile(page);
    await addFile(page);
    await waitStateAt(page, 0, ["ready"], 10000);
    await waitStateAt(page, 1, ["ready"], 10000);
    await pressStart(page);
    await waitStateAt(page, 0, ["analyzing"], 15000);
    await waitStateAt(page, 1, ["queued"], 5000);
    await cardAt(page, 1).locator(testid("job-cancel")).focus();
    assert((await activeTestId(page)) === "job-cancel", "could not focus the queued card's Cancel");
    await page.evaluate(() => window.__release());
    const bad = [];
    let sawTransition = false;
    const started = Date.now();
    while (Date.now() - started < CONVERT_TIMEOUT) {
      const state = await stateAt(page, 1);
      if (state && state !== "queued") sawTransition = true;
      const focus = await page.evaluate(() => {
        const active = document.activeElement;
        return { ok: Boolean(active && active !== document.body && active.isConnected), id: active && active.dataset ? active.dataset.testid || null : null };
      });
      if (!focus.ok) bad.push(`state ${state}: focus lost`);
      if (state && !["queued", "analyzing", "converting", "finalizing"].includes(state)) break;
      await sleep(30);
    }
    assert(sawTransition, "the queued card never left queued");
    assert(bad.length === 0, `focus was lost during the queued -> running change: ${bad.slice(0, 3).join("; ")}`);
  }
  return "Tab->Enter starts; focus on Start or list heading as designed; focus survives queued->analyzing";
}

async function testW13(env) {
  const { page } = await openFresh(env, "w13");
  const index = await addFile(page);
  await waitStateAt(page, index, ["ready"], 10000);
  await pressStart(page);
  const state = await waitStateAt(page, index, ["done", "error"]);
  assert(state === "done", `card ended as ${state}`);
  assert(env.requests.length > 0, "no requests were recorded at all");
  const bad = env.requests.filter(
    (req) =>
      req.method !== "GET" ||
      !(req.url.startsWith(`${shared.origin}/`) || req.url === shared.origin || req.url.startsWith("blob:") || req.url.startsWith("data:")),
  );
  assert(bad.length === 0, `non-local or non-GET request(s): ${bad.slice(0, 3).map((r) => `${r.method} ${r.url}`).join("; ")}`);
  return `${env.requests.length} request(s), all same-origin GET (add -> start -> done)`;
}

const TESTS = [
  { id: "W1", title: "first visit: dropzone enabled, destination in browser mode", run: testW1 },
  { id: "W2", title: "add file -> card ready, Start enabled, nothing converts, empty-state copy", run: testW2 },
  { id: "W3", title: "Start with the default location -> done with a Download link", run: testW3 },
  { id: "W4", title: "file added after Start stays ready until a second Start", run: testW4 },
  { id: "W5", title: "folder picked, then 'Use normal downloads' before Start -> snapshot wins", run: testW5 },
  { id: "W6", title: "folder picked, then Start -> file written into the folder (ftyp)", run: testW6 },
  { id: "W7", title: "Save as -> 'Will be saved as', Start writes that handle, folder ignored", run: testW7 },
  { id: "W8", title: "deferred Save-as pickers: replace, same entry, cancel, isSameEntry rejects", run: testW8 },
  { id: "W9", title: "late Save-as dialog (after Start / removal / unmount) -> empty file removed", run: testW9 },
  { id: "W10", title: "remove a ready job with a picked handle -> empty file removed exactly once", run: testW10 },
  { id: "W11", title: "queued job cancelled and removed with a picked handle -> file removed once", run: testW11 },
  { id: "W12", title: "keyboard: Tab to Start, Enter starts, focus handoff, card focus survives", run: testW12 },
  { id: "W13", title: "network isolation: only same-origin GETs (add -> start -> done)", run: testW13 },
];

// ---------- runner ----------

const results = [];

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function checkPages(env) {
  for (const page of env.pages) {
    if (page.isClosed()) continue;
    const unhandled = await page.evaluate(() => window.__unhandled.slice()).catch(() => []);
    if (unhandled.length > 0) env.issues.push(`unhandled rejection: ${unhandled.join("; ")}`);
  }
}

async function runTest(test) {
  const env = { issues: [], pages: [], contexts: [], requests: [] };
  const started = Date.now();
  let status;
  let detail;
  try {
    detail = (await withTimeout(test.run(env), 150000, test.id)) || "";
    await checkPages(env);
    if (env.issues.length > 0) {
      throw new Error(`page issues: ${env.issues.slice(0, 3).join(" | ")}`);
    }
    status = "PASS";
  } catch (err) {
    if (err instanceof SkipError) {
      status = "SKIP";
      detail = err.message;
    } else {
      status = "FAIL";
      detail = firstLine(err.message);
    }
  } finally {
    for (const context of env.contexts) {
      await context.close().catch(() => {});
    }
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`${status} ${test.id} (${secs}s) ${test.title}${detail ? ` -- ${detail}` : ""}`);
  results.push({ id: test.id, status });
}

function printList() {
  for (const test of TESTS) console.log(`${test.id.padEnd(4)} ${test.title}`);
}

async function main() {
  if (!fs.existsSync(path.join(DIST, "index.html"))) {
    console.error(`workflow-smoke: ${DIST} missing; run bash scripts/build.sh first`);
    process.exit(2);
  }
  WORK = fs.mkdtempSync(path.join(os.tmpdir(), "wf-smoke-"));
  const external = process.env.WORKFLOW_FIXTURE;
  if (external) {
    if (!fs.existsSync(external)) {
      console.error(`workflow-smoke: WORKFLOW_FIXTURE not found: ${external}`);
      process.exit(2);
    }
    FIXTURE = external;
  } else {
    FIXTURE = path.join(WORK, "workflow-fixture.mkv");
    fs.writeFileSync(FIXTURE, buildFixture());
  }

  const { chromium } = await import("playwright-core");
  const server = await startServer();
  shared.origin = `http://127.0.0.1:${server.address().port}`;
  shared.root = `${shared.origin}/`;
  let proc = null;
  try {
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    proc = browser.process ? browser.process() : null;
    console.log(`Chrome ${browser.version()} (${CHROME}); server ${shared.root}; fixture ${path.basename(FIXTURE)}`);
    for (const test of TESTS) {
      if (ONLY && !ONLY.has(test.id)) continue;
      await runTest(test);
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (proc && proc.exitCode === null && !proc.killed) {
      proc.kill("SIGKILL");
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(WORK, { recursive: true, force: true });
  }

  const count = (status) => results.filter((r) => r.status === status).length;
  console.log(`SUMMARY: ${count("PASS")} PASS, ${count("FAIL")} FAIL, ${count("SKIP")} SKIP`);
  process.exitCode = count("FAIL") > 0 ? 1 : 0;
}

if (writeArg) {
  const target = writeArg.slice("--write-fixture=".length);
  fs.writeFileSync(target, buildFixture());
  console.log(`wrote ${target} (${fs.statSync(target).size} bytes)`);
  process.exit(0);
}

if (LIST) {
  printList();
  process.exit(0);
}

main().catch((err) => {
  console.error(`workflow-smoke: setup error: ${err.stack || err.message}`);
  process.exitCode = 2;
});
