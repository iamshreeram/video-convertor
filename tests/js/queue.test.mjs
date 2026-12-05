import test from "node:test";
import assert from "node:assert/strict";
import { createQueue } from "../../web/js/queue/queue.js";
import { createMemoryBudget } from "../../web/js/core/memory-budget.js";

const file = (name) => ({ name, size: 10 });
const tick = () => new Promise((r) => setTimeout(r, 0));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

test("jobs run sequentially in FIFO order and finish as done with their result", async () => {
  const order = [];
  let running = 0;
  let maxRunning = 0;
  const gates = {};
  const q = createQueue({
    run: async (job, ctx) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      order.push(`start:${job.file.name}`);
      ctx.setState("converting");
      gates[job.file.name] = deferred();
      const r = await gates[job.file.name].promise;
      order.push(`end:${job.file.name}`);
      running--;
      return r;
    },
  });
  const a = q.add(file("a")), b = q.add(file("b")), c = q.add(file("c"));
  assert.equal(a.state === "queued" || a.state === "analyzing", true);
  await tick();
  assert.deepEqual(order, ["start:a"]);
  assert.equal(q.jobs.find((j) => j.id === a.id).state, "converting");
  assert.equal(q.jobs.find((j) => j.id === b.id).state, "queued");
  gates.a.resolve({ url: "A" });
  await tick();
  assert.deepEqual(order, ["start:a", "end:a", "start:b"]);
  gates.b.resolve({ url: "B" });
  await tick();
  gates.c.resolve({ url: "C" });
  await tick();
  assert.equal(maxRunning, 1);
  assert.deepEqual(q.jobs.map((j) => [j.file.name, j.state, j.result?.url]), [["a", "done", "A"], ["b", "done", "B"], ["c", "done", "C"]]);
});

test("a started job is 'analyzing' until the runner says otherwise; ctx.update merges fields; subscribers see snapshots", async () => {
  const seen = [];
  const g = deferred();
  const q = createQueue({
    run: async (job, ctx) => {
      ctx.update({ progress: 0.5, speed: 10 });
      await g.promise;
      return "ok";
    },
  });
  q.subscribe((jobs) => seen.push(jobs.map((j) => `${j.state}:${j.progress ?? "-"}`).join(",")));
  q.add(file("a"));
  await tick();
  assert.ok(seen.some((s) => s === "analyzing:0.5"), JSON.stringify(seen));
  g.resolve();
  await tick();
  assert.equal(seen.at(-1), "done:0.5");
  const snap = q.jobs;
  snap.length = 0; // mutating a snapshot must not affect the queue
  assert.equal(q.jobs.length, 1);
});

test("a failing job becomes 'error' with its message and the queue continues", async () => {
  const q = createQueue({
    run: async (job) => {
      if (job.file.name === "bad") throw new Error("boom");
      return "fine";
    },
  });
  q.add(file("bad"));
  q.add(file("good"));
  await tick();
  await tick();
  assert.deepEqual(q.jobs.map((j) => [j.state, j.error ?? null]), [["error", "boom"], ["done", null]]);
});

test("cancel(queued) never runs the job", async () => {
  const started = [];
  const g = deferred();
  const q = createQueue({
    run: async (job) => {
      started.push(job.file.name);
      await g.promise;
    },
  });
  q.add(file("a"));
  const b = q.add(file("b"));
  q.add(file("c"));
  await tick();
  q.cancel(b.id);
  assert.equal(q.jobs.find((j) => j.id === b.id).state, "cancelled");
  g.resolve();
  await tick();
  await tick();
  assert.deepEqual(started, ["a", "c"]);
});

test("cancel(running): onCancel runs once, job is cancelled at once, queue advances WITHOUT the old run ever settling, late updates are ignored, late result goes to onDiscard once", async () => {
  const discards = [];
  const cancelCalls = [];
  const never = deferred();
  let oldCtx;
  const started = [];
  const q = createQueue({
    run: async (job, ctx) => {
      started.push(job.file.name);
      if (job.file.name === "a") {
        oldCtx = ctx;
        ctx.onCancel(() => cancelCalls.push("a"));
        ctx.setState("converting");
        return never.promise; // a terminated worker never settles
      }
      return `result-${job.file.name}`;
    },
    onDiscard: (job, result) => discards.push([job.file.name, result]),
  });
  const a = q.add(file("a"));
  q.add(file("b"));
  await tick();
  q.cancel(a.id);
  q.cancel(a.id); // idempotent
  assert.deepEqual(cancelCalls, ["a"]);
  assert.equal(q.jobs[0].state, "cancelled");
  await tick();
  await tick();
  assert.deepEqual(started, ["a", "b"], "next job started although the first run never settled");
  assert.equal(q.jobs[1].state, "done");
  oldCtx.update({ progress: 0.9 });
  oldCtx.setState("done");
  assert.equal(q.jobs[0].state, "cancelled");
  assert.equal(q.jobs[0].progress, undefined);
  never.resolve({ url: "late" });
  await tick();
  assert.deepEqual(discards, [["a", { url: "late" }]]);
  assert.equal(q.jobs[0].state, "cancelled");
});

test("late rejection after cancel is swallowed", async () => {
  const d = deferred();
  const q = createQueue({ run: (job, ctx) => d.promise });
  const a = q.add(file("a"));
  await tick();
  q.cancel(a.id);
  d.reject(new Error("late failure"));
  await tick();
  assert.equal(q.jobs[0].state, "cancelled");
  assert.equal(q.jobs[0].error ?? null, null);
});

test("remove(): done job -> onRemove once; running job -> cancel then onRemove once, never resurrected; queued job -> just dropped", async () => {
  const removed = [];
  const discarded = [];
  const cancels = [];
  const d = deferred();
  const q = createQueue({
    run: async (job, ctx) => {
      if (job.file.name === "slow") {
        ctx.onCancel(() => cancels.push("slow"));
        return d.promise;
      }
      return "x";
    },
    onRemove: (job) => removed.push(job.file.name),
    onDiscard: (job) => discarded.push(job.file.name),
  });
  const done = q.add(file("quick"));
  const slow = q.add(file("slow"));
  const queued = q.add(file("later"));
  await tick();
  await tick();
  q.remove(done.id);
  assert.deepEqual(removed, ["quick"]);
  q.remove(slow.id);
  assert.deepEqual(cancels, ["slow"]);
  assert.deepEqual(removed, ["quick", "slow"]);
  q.remove(slow.id); // already gone: no second onRemove
  assert.deepEqual(removed, ["quick", "slow"]);
  d.resolve("late");
  await tick();
  assert.deepEqual(discarded, ["slow"]);
  assert.ok(!q.jobs.some((j) => j.file.name === "slow"), "removed job must not reappear");
  await tick();
  // 'later' started after the running job was removed
  assert.equal(q.jobs.find((j) => j.id === queued.id).state, "done");
  const q2 = createQueue({ run: () => new Promise(() => {}), onRemove: (j) => removed.push("q2:" + j.file.name) });
  q2.add(file("blocker"));
  const waiting = q2.add(file("waiting"));
  await tick();
  q2.remove(waiting.id);
  assert.ok(!removed.includes("q2:waiting"));
  assert.equal(q2.jobs.length, 1);
});

test("clearFinished removes done/error/cancelled jobs (onRemove each once) and keeps active ones", async () => {
  const removed = [];
  const g = deferred();
  const q = createQueue({
    run: async (job) => {
      if (job.file.name === "bad") throw new Error("x");
      if (job.file.name === "active") return g.promise;
      return "ok";
    },
    onRemove: (j) => removed.push(j.file.name),
  });
  q.add(file("ok1"));
  q.add(file("bad"));
  const c = q.add(file("c"));
  q.add(file("active"));
  q.add(file("waiting"));
  q.cancel(c.id);
  await tick();
  await tick();
  await tick();
  q.clearFinished();
  assert.deepEqual(removed.sort(), ["bad", "c", "ok1"]);
  assert.deepEqual(q.jobs.map((j) => j.file.name), ["active", "waiting"]);
});

test("memory budget: reserve/release/can-fit, never negative, idempotent release", () => {
  const b = createMemoryBudget(1000);
  assert.equal(b.remaining(), 1000);
  assert.equal(b.canFit(1000), true);
  assert.equal(b.canFit(1001), false);
  assert.equal(b.reserve("a", 600), true);
  assert.equal(b.remaining(), 400);
  assert.equal(b.reserve("b", 500), false);
  assert.equal(b.remaining(), 400, "failed reserve changes nothing");
  assert.equal(b.reserve("b", 400), true);
  assert.equal(b.remaining(), 0);
  assert.equal(b.reserve("a", 1), false, "key already reserved");
  b.release("a");
  b.release("a");
  assert.equal(b.remaining(), 600);
  b.release("unknown");
  assert.equal(b.remaining(), 600);
  assert.equal(b.used(), 400);
  assert.equal(b.reserve("c", -5), false);
  assert.equal(b.reserve("d", NaN), false);
  b.release("b");
  assert.equal(b.remaining(), 1000);
  assert.equal(createMemoryBudget(0).canFit(1), false);
  assert.equal(createMemoryBudget(0).canFit(0), true);
});

test("retry puts a failed job back in the queue with extra fields and runs it again", async () => {
  const runs = [];
  const q = createQueue({
    run: async (job, ctx) => {
      runs.push({ handle: job.outputHandle ?? null, stale: job.analysis ?? null, progress: job.progress ?? null });
      ctx.update({ analysis: { n: runs.length }, progress: 0.4, diagnostics: { d: runs.length } });
      if (!job.outputHandle) throw new Error("storage full: needs more");
      return { saved: true, name: "x.mp4" };
    },
  });
  const a = q.add(file("a"));
  await tick();
  let job = q.jobs.find((j) => j.id === a.id);
  assert.equal(job.state, "error");
  assert.equal(job.diagnostics.d, 1);

  assert.equal(q.retry(a.id, { outputHandle: { name: "x.mp4" } }), true);
  job = q.jobs.find((j) => j.id === a.id);
  assert.equal(job.state === "queued" || job.state === "analyzing", true);
  assert.equal(job.error, null);
  assert.equal(job.result, null);
  assert.equal(job.diagnostics, undefined, "old diagnostics are cleared");
  await tick();
  job = q.jobs.find((j) => j.id === a.id);
  assert.equal(job.state, "done");
  assert.deepEqual(job.result, { saved: true, name: "x.mp4" });
  assert.deepEqual(runs[1], { handle: { name: "x.mp4" }, stale: null, progress: null }, "the retry starts clean");
  assert.equal(q.jobs.length, 1, "same card, no duplicate job");
});

test("retry keeps the job's place in the queue and only starts when it is its turn", async () => {
  const order = [];
  const gates = {};
  const q = createQueue({
    run: async (job) => {
      order.push(`${job.file.name}${job.outputHandle ? "+h" : ""}`);
      if (job.file.name === "a" && !job.outputHandle) throw new Error("memory budget exceeded");
      gates[job.file.name] = deferred();
      return gates[job.file.name].promise;
    },
  });
  const a = q.add(file("a")), b = q.add(file("b")), c = q.add(file("c"));
  await tick();
  assert.deepEqual(order, ["a", "b"]);
  q.retry(a.id, { outputHandle: {} }); // b is running: a waits, ahead of c
  await tick();
  assert.deepEqual(order, ["a", "b"]);
  gates.b.resolve("B");
  await tick();
  assert.deepEqual(order, ["a", "b", "a+h"]);
  gates["a"].resolve("A");
  await tick();
  assert.deepEqual(order, ["a", "b", "a+h", "c"]);
  assert.deepEqual(q.jobs.map((j) => j.id), [a.id, b.id, c.id]);
});

test("retry is a no-op unless the job failed", async () => {
  const g = deferred();
  const q = createQueue({ run: async () => g.promise });
  const a = q.add(file("a"));
  const b = q.add(file("b"));
  const c = q.add(file("c"));
  q.cancel(c.id); // a queued job that is cancelled before it runs
  await tick();
  assert.equal(q.retry(a.id, { x: 1 }), false, "running");
  assert.equal(q.retry(b.id, { x: 1 }), false, "queued");
  assert.equal(q.retry(999, {}), false, "unknown id");
  g.resolve("ok");
  await tick();
  assert.equal(q.retry(a.id, { x: 1 }), false, "done");
  assert.equal(q.retry(c.id, {}), false, "cancelled");
  assert.equal(q.jobs.find((j) => j.id === a.id).x, undefined, "nothing was changed");
});

test("a retried job can be cancelled and settles only once", async () => {
  const cancels = [];
  const gates = [];
  const q = createQueue({
    run: async (job, ctx) => {
      ctx.onCancel(() => cancels.push(job.outputHandle ? "retry" : "first"));
      if (!job.outputHandle) throw new Error("output error: x");
      const g = deferred();
      gates.push(g);
      return g.promise;
    },
  });
  const a = q.add(file("a"));
  await tick();
  q.retry(a.id, { outputHandle: {} });
  await tick();
  assert.equal(q.jobs[0].state, "analyzing");
  q.cancel(a.id);
  assert.equal(q.jobs[0].state, "cancelled");
  assert.deepEqual(cancels, ["retry"], "only the live run is cancelled");
  gates[0].resolve({ late: true }); // a result after cancel must not revive the job
  await tick();
  assert.equal(q.jobs[0].state, "cancelled");
  assert.equal(q.jobs[0].result, null);
});

test("retry cannot overwrite the reserved job fields", async () => {
  const q = createQueue({ run: async (job) => { if (!job.ok) throw new Error("boom"); return "r"; } });
  const a = q.add(file("a"));
  await tick();
  q.retry(a.id, { ok: true, id: 777, state: "done", result: "forged", error: "forged", file: null });
  await tick();
  const job = q.jobs[0];
  assert.equal(job.id, a.id);
  assert.equal(job.file.name, "a");
  assert.equal(job.state, "done");
  assert.equal(job.result, "r");
  assert.equal(job.error, null);
});

test("onRemove is still called once for a retried job that is removed", async () => {
  const removed = [];
  const q = createQueue({
    run: async (job) => { if (!job.outputHandle) throw new Error("boom"); return "r"; },
    onRemove: (job) => removed.push(job.id),
  });
  const a = q.add(file("a"));
  await tick();
  q.retry(a.id, { outputHandle: {} });
  await tick();
  q.remove(a.id);
  assert.deepEqual(removed, [a.id]);
});

// ---- autoStart:false (ready state), start(), configure(), onAbandon (design A/F) ----

function readyQueue(extra = {}) {
  return createQueue({ autoStart: false, run: async () => "ok", ...extra });
}

async function settle() {
  for (let i = 0; i < 10; i++) await tick();
}

test("autoStart:false: added jobs are 'ready' and run is never called before start()", async () => {
  const runs = [];
  const q = readyQueue({
    run: async (job) => {
      runs.push(job.file.name);
      return "ok";
    },
  });
  const a = q.add(file("a"));
  q.add(file("b"));
  assert.equal(a.state, "ready");
  assert.deepEqual(q.jobs.map((j) => j.state), ["ready", "ready"]);
  await settle();
  assert.deepEqual(runs, []);
  assert.deepEqual(q.jobs.map((j) => j.state), ["ready", "ready"]);
});

test("start() moves all ready jobs to queued in queue order, returns the count; no-op and second start() return 0", async () => {
  const runs = [];
  const q = readyQueue({
    run: async (job) => {
      runs.push(job.file.name);
      return "ok";
    },
  });
  assert.equal(q.start(), 0, "nothing ready yet");
  q.add(file("a"));
  q.add(file("b"));
  q.add(file("c"));
  assert.equal(q.start(), 3);
  assert.deepEqual(q.jobs.map((j) => j.state), ["queued", "queued", "queued"]);
  await settle();
  assert.deepEqual(runs, ["a", "b", "c"]);
  assert.deepEqual(q.jobs.map((j) => j.state), ["done", "done", "done"]);
  assert.equal(q.start(), 0, "second start() has nothing to move");
  assert.deepEqual(runs, ["a", "b", "c"]);
});

test("after start() all moved jobs wait, but only one runs at a time", async () => {
  const gates = {};
  const started = [];
  const q = readyQueue({
    run: (job) => {
      started.push(job.file.name);
      gates[job.file.name] = deferred();
      return gates[job.file.name].promise;
    },
  });
  const a = q.add(file("a"));
  const b = q.add(file("b"));
  q.start();
  await settle();
  assert.deepEqual(started, ["a"]);
  assert.equal(q.jobs.find((j) => j.id === a.id).state, "analyzing");
  assert.equal(q.jobs.find((j) => j.id === b.id).state, "queued");
  gates.a.resolve("A");
  await settle();
  assert.deepEqual(started, ["a", "b"]);
  gates.b.resolve("B");
  await settle();
  assert.deepEqual(q.jobs.map((j) => j.state), ["done", "done"]);
});

test("files added after start() while one runs stay 'ready' until the next start()", async () => {
  const gates = {};
  const started = [];
  const q = readyQueue({
    run: (job) => {
      started.push(job.file.name);
      gates[job.file.name] = deferred();
      return gates[job.file.name].promise;
    },
  });
  q.add(file("a"));
  q.add(file("b"));
  q.start();
  await settle();
  const c = q.add(file("c"));
  assert.equal(c.state, "ready");
  gates.a.resolve("A");
  await settle();
  gates.b.resolve("B");
  await settle();
  assert.deepEqual(started, ["a", "b"], "c must not start by itself");
  assert.equal(q.jobs.find((j) => j.id === c.id).state, "ready");
  assert.equal(q.start(), 1);
  await settle();
  assert.deepEqual(started, ["a", "b", "c"]);
});

test("configure() sets outputHandle and destination on a ready job and returns true", () => {
  const q = readyQueue();
  const a = q.add(file("a"));
  const handle = { name: "out.mp4" };
  assert.equal(q.configure(a.id, { outputHandle: handle, destination: "folder" }), true);
  const job = q.jobs[0];
  assert.equal(job.state, "ready");
  assert.equal(job.outputHandle, handle);
  assert.equal(job.destination, "folder");
});

test("configure() ignores RESERVED keys (id, file, state, error, result) and keeps the other keys", () => {
  const q = readyQueue();
  const a = q.add(file("a"));
  const handle = {};
  assert.equal(
    q.configure(a.id, { id: 777, file: null, state: "done", error: "forged", result: "forged", outputHandle: handle }),
    true,
  );
  const job = q.jobs[0];
  assert.equal(job.id, a.id);
  assert.equal(job.file.name, "a");
  assert.equal(job.state, "ready");
  assert.equal(job.error, null);
  assert.equal(job.result, null);
  assert.equal(job.outputHandle, handle);
});

test("configure() returns false for an unknown id or a non-object patch, and changes nothing", () => {
  const q = readyQueue();
  const a = q.add(file("a"));
  assert.equal(q.configure(999, { outputHandle: {} }), false, "unknown id");
  assert.equal(q.configure(a.id, null), false, "null patch");
  assert.equal(q.configure(a.id, "text"), false, "string patch");
  assert.equal(q.configure(a.id, 5), false, "number patch");
  assert.equal(q.configure(a.id, undefined), false, "undefined patch");
  assert.equal(q.jobs[0].state, "ready");
  assert.equal(q.jobs[0].outputHandle, undefined);
});

test("configure() returns false for queued, running, done and cancelled jobs and changes nothing", async () => {
  const gate = deferred();
  const q = readyQueue({
    run: async (job) => (job.file.name === "b" ? gate.promise : "ok"),
  });
  const a = q.add(file("a"));
  const b = q.add(file("b"));
  const c = q.add(file("c"));
  const d = q.add(file("d"));
  q.cancel(d.id);
  assert.equal(q.start(), 3);
  await settle();
  const byName = (name) => q.jobs.find((j) => j.file.name === name);
  assert.equal(byName("a").state, "done");
  assert.equal(byName("b").state, "analyzing");
  assert.equal(byName("c").state, "queued");
  assert.equal(byName("d").state, "cancelled");
  for (const job of [a, b, c, d]) {
    assert.equal(q.configure(job.id, { outputHandle: {} }), false, `state ${byName(job.file.name).state}`);
    assert.equal(byName(job.file.name).outputHandle, undefined);
  }
  gate.resolve("B");
  await settle();
});

test("configured fields are visible in the job passed to run()", async () => {
  const seen = [];
  const q = readyQueue({
    run: async (job) => {
      seen.push({ handle: job.outputHandle, destination: job.destination });
      return "ok";
    },
  });
  const handle = { name: "x.mp4" };
  const a = q.add(file("a"));
  q.configure(a.id, { outputHandle: handle, destination: "folder" });
  q.start();
  await settle();
  assert.deepEqual(seen, [{ handle, destination: "folder" }]);
});

test("cancel(ready) marks the job cancelled, never runs it, and calls onAbandon exactly once", async () => {
  const abandoned = [];
  const runs = [];
  const q = readyQueue({
    run: async (job) => {
      runs.push(job.file.name);
      return "ok";
    },
    onAbandon: (job) => abandoned.push(job.id),
  });
  const a = q.add(file("a"));
  q.cancel(a.id);
  q.cancel(a.id); // idempotent
  assert.equal(q.jobs[0].state, "cancelled");
  assert.equal(q.start(), 0, "a cancelled job is not moved");
  await settle();
  assert.deepEqual(runs, []);
  assert.deepEqual(abandoned, [a.id]);
});

test("cancel(ready) then remove(same id) calls onAbandon once in total", () => {
  const abandoned = [];
  const q = readyQueue({ onAbandon: (job) => abandoned.push(job.id) });
  const a = q.add(file("a"));
  q.cancel(a.id);
  q.remove(a.id);
  assert.deepEqual(abandoned, [a.id]);
});

test("cancel(ready) then clearFinished() still calls onAbandon once in total", () => {
  const abandoned = [];
  const q = readyQueue({ onAbandon: (job) => abandoned.push(job.id) });
  const a = q.add(file("a"));
  q.cancel(a.id);
  q.clearFinished();
  assert.deepEqual(abandoned, [a.id]);
  assert.equal(q.jobs.length, 0);
});

test("remove(ready) drops the job silently: no onRemove, onAbandon once, run never called", async () => {
  const removed = [];
  const abandoned = [];
  const runs = [];
  const q = readyQueue({
    run: async (job) => {
      runs.push(job.file.name);
      return "ok";
    },
    onRemove: (job) => removed.push(job.id),
    onAbandon: (job) => abandoned.push(job.id),
  });
  const a = q.add(file("a"));
  q.add(file("b"));
  q.remove(a.id);
  assert.deepEqual(removed, []);
  assert.deepEqual(abandoned, [a.id]);
  assert.deepEqual(q.jobs.map((j) => j.file.name), ["b"]);
  q.start();
  await settle();
  assert.deepEqual(runs, ["b"]);
});

test("remove(queued) of a configured, never-started job calls onAbandon once; later cancel/remove are no-ops", async () => {
  const gate = deferred();
  const abandoned = [];
  const removed = [];
  const started = [];
  const q = readyQueue({
    run: (job) => {
      started.push(job.file.name);
      return gate.promise;
    },
    onRemove: (job) => removed.push(job.id),
    onAbandon: (job) => abandoned.push(job.id),
  });
  const a = q.add(file("a"));
  const b = q.add(file("b"));
  q.configure(a.id, { outputHandle: {} });
  q.configure(b.id, { outputHandle: {} });
  q.start();
  await settle();
  assert.deepEqual(started, ["a"]);
  q.remove(b.id);
  assert.deepEqual(abandoned, [b.id]);
  q.cancel(b.id);
  q.remove(b.id);
  assert.deepEqual(abandoned, [b.id], "no second onAbandon");
  assert.deepEqual(removed, [], "queued removal stays silent");
  gate.resolve("A");
  await settle();
  assert.deepEqual(started, ["a"]);
  assert.deepEqual(abandoned, [b.id]);
});

test("onAbandon is NOT called when a running job is cancelled or removed", async () => {
  const abandoned = [];
  const makeQueue = () =>
    readyQueue({
      run: () => new Promise(() => {}), // never settles
      onAbandon: (job) => abandoned.push(job.id),
    });
  const q1 = makeQueue();
  const r1 = q1.add(file("a"));
  q1.start();
  await settle();
  assert.equal(q1.jobs[0].state, "analyzing");
  q1.cancel(r1.id);
  assert.equal(q1.jobs[0].state, "cancelled");

  const q2 = makeQueue();
  const r2 = q2.add(file("a"));
  q2.start();
  await settle();
  assert.equal(q2.jobs[0].state, "analyzing");
  q2.remove(r2.id);
  assert.equal(q2.jobs.length, 0);
  assert.deepEqual(abandoned, []);
});

test("onAbandon is NOT called when a finished (done) job is removed", async () => {
  const abandoned = [];
  const removed = [];
  const q = readyQueue({
    onRemove: (job) => removed.push(job.id),
    onAbandon: (job) => abandoned.push(job.id),
  });
  const a = q.add(file("a"));
  q.start();
  await settle();
  assert.equal(q.jobs[0].state, "done");
  q.remove(a.id);
  assert.deepEqual(abandoned, []);
  assert.deepEqual(removed, [a.id], "finished removal keeps its onRemove");
});

test("onAbandon is NOT called for an errored job that was retried and then removed", async () => {
  const abandoned = [];
  const q = createQueue({
    run: async (job) => {
      if (!job.outputHandle) throw new Error("boom");
      return "r";
    },
    onAbandon: (job) => abandoned.push(job.id),
  });
  const a = q.add(file("a"));
  await settle();
  assert.equal(q.jobs[0].state, "error");
  assert.equal(q.retry(a.id, { outputHandle: {} }), true);
  await settle();
  assert.equal(q.jobs[0].state, "done");
  q.remove(a.id);
  assert.deepEqual(abandoned, []);
});

test("an onAbandon that throws does not break the queue: the next ready jobs still run", async () => {
  const started = [];
  const q = readyQueue({
    run: async (job) => {
      started.push(job.file.name);
      return "ok";
    },
    onAbandon: () => {
      throw new Error("boom");
    },
  });
  const a = q.add(file("a"));
  q.add(file("b"));
  q.add(file("c"));
  assert.doesNotThrow(() => q.cancel(a.id));
  assert.equal(q.jobs[0].state, "cancelled");
  assert.equal(q.start(), 2);
  await settle();
  assert.deepEqual(started, ["b", "c"]);
  assert.deepEqual(q.jobs.map((j) => j.state), ["cancelled", "done", "done"]);
});

test("clearFinished() leaves ready jobs alone and does not call onAbandon for them", () => {
  const abandoned = [];
  const q = readyQueue({ onAbandon: (job) => abandoned.push(job.id) });
  const a = q.add(file("a"));
  const b = q.add(file("b"));
  q.cancel(b.id);
  q.clearFinished();
  assert.deepEqual(abandoned, [b.id], "only the cancelled job, once");
  assert.deepEqual(q.jobs.map((j) => j.id), [a.id]);
  assert.equal(q.jobs[0].state, "ready");
});

test("start() notifies subscribers exactly once for N moved jobs", () => {
  const q = readyQueue();
  q.add(file("a"));
  q.add(file("b"));
  q.add(file("c"));
  let calls = 0;
  let lastStates = null;
  q.subscribe((jobs) => {
    calls++;
    lastStates = jobs.map((j) => j.state);
  });
  assert.equal(q.start(), 3);
  assert.equal(calls, 1);
  assert.deepEqual(lastStates, ["queued", "queued", "queued"]);
});

test("configure() notifies subscribers exactly once", () => {
  const q = readyQueue();
  const a = q.add(file("a"));
  let calls = 0;
  q.subscribe(() => calls++);
  assert.equal(q.configure(a.id, { outputHandle: {}, destination: "folder" }), true);
  assert.equal(calls, 1);
});

test("default (autoStart omitted) still starts added jobs immediately; they are never 'ready'", async () => {
  const runs = [];
  const q = createQueue({
    run: async (job) => {
      runs.push(job.file.name);
      return "ok";
    },
  });
  const a = q.add(file("a"));
  assert.notEqual(a.state, "ready");
  await settle();
  assert.deepEqual(runs, ["a"]);
  assert.equal(q.jobs[0].state, "done");
});
