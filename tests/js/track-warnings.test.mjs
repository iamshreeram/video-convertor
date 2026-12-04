import test from "node:test";
import assert from "node:assert/strict";
import { droppedTracks, summarizeDropped } from "../../web/js/core/track-warnings.js";

const PREFIX = "Not included in the MP4: ";

test("droppedTracks returns [] for undefined, null, non-arrays and empty arrays", () => {
  assert.deepEqual(droppedTracks(undefined), []);
  assert.deepEqual(droppedTracks(null), []);
  assert.deepEqual(droppedTracks("track 2 (A_DTS) skipped: unsupported codec"), []);
  assert.deepEqual(droppedTracks({ 0: "track 2 (A_DTS) skipped: unsupported codec" }), []);
  assert.deepEqual(droppedTracks(42), []);
  assert.deepEqual(droppedTracks([]), []);
});

test("droppedTracks ignores non-string items", () => {
  const warnings = [
    null,
    undefined,
    42,
    {},
    ["track 2 (A_DTS) skipped: unsupported codec"],
    "track 3 (A_DTS) skipped: unsupported codec",
  ];
  assert.deepEqual(droppedTracks(warnings), [
    { trackNumber: 3, codecId: "A_DTS", reason: "unsupported codec", kind: "audio" },
  ]);
});

test("droppedTracks ignores text that does not match the warning format", () => {
  const warnings = [
    "",
    "track 2 (A_DTS) skipped",
    "track 2 (A_DTS) skipped:",
    "track 2 A_DTS skipped: unsupported codec",
    "Track 2 (A_DTS) skipped: unsupported codec",
    "track 2 (A_DTS) was skipped: unsupported codec",
    "something nobody anticipated",
    "output error: disk write failed",
    " track 2 (A_DTS) skipped: unsupported codec",
    "track 2 (A_DTS) skipped: unsupported codec\nextra line",
  ];
  assert.deepEqual(droppedTracks(warnings), []);
});

test("droppedTracks ignores subtitle tracks (S_TEXT/UTF8) and other non-A_/V_ codecs", () => {
  const warnings = [
    "track 5 (S_TEXT/UTF8) skipped: unsupported track type",
    "track 6 (B_VOBBTN) skipped: unsupported track type",
  ];
  assert.deepEqual(droppedTracks(warnings), []);
});

test("droppedTracks includes A_ tracks as audio and V_ tracks as video", () => {
  const warnings = [
    "track 2 (A_EAC3) skipped: unsupported codec",
    "track 3 (V_VP9) skipped: unsupported codec",
    "track 4 (A_DTS) skipped: unsupported codec",
    "track 5 (V_VP8) skipped: unsupported codec",
    "track 6 (S_TEXT/UTF8) skipped: unsupported track type",
  ];
  assert.deepEqual(droppedTracks(warnings), [
    { trackNumber: 2, codecId: "A_EAC3", reason: "unsupported codec", kind: "audio" },
    { trackNumber: 3, codecId: "V_VP9", reason: "unsupported codec", kind: "video" },
    { trackNumber: 4, codecId: "A_DTS", reason: "unsupported codec", kind: "audio" },
    { trackNumber: 5, codecId: "V_VP8", reason: "unsupported codec", kind: "video" },
  ]);
});

test("droppedTracks keeps the reason text verbatim", () => {
  const reason = "E-AC-3 frame sync lost";
  assert.deepEqual(droppedTracks([`track 9 (A_EAC3) skipped: ${reason}`]), [
    { trackNumber: 9, codecId: "A_EAC3", reason, kind: "audio" },
  ]);
});

test("droppedTracks parses track numbers: leading zeros, huge numbers and non-numbers", () => {
  assert.deepEqual(droppedTracks(["track 007 (A_DTS) skipped: unsupported codec"]), [
    { trackNumber: 7, codecId: "A_DTS", reason: "unsupported codec", kind: "audio" },
  ]);
  // Largest safe integer is still accepted.
  assert.deepEqual(droppedTracks(["track 9007199254740991 (A_DTS) skipped: x"]), [
    { trackNumber: 9007199254740991, codecId: "A_DTS", reason: "x", kind: "audio" },
  ]);
  // 25 digits is not a safe integer: the entry is ignored.
  const huge = "9".repeat(25);
  assert.deepEqual(droppedTracks([`track ${huge} (A_DTS) skipped: x`]), []);
  assert.deepEqual(droppedTracks(["track x (A_DTS) skipped: unsupported codec"]), []);
  assert.deepEqual(droppedTracks(["track  (A_DTS) skipped: unsupported codec"]), []);
});

test("droppedTracks ignores codec ids longer than 64 characters", () => {
  const exact64 = "A_" + "X".repeat(62);
  const over64 = "A_" + "X".repeat(63);
  assert.equal(exact64.length, 64);
  assert.equal(over64.length, 65);
  assert.deepEqual(droppedTracks([`track 2 (${exact64}) skipped: x`]), [
    { trackNumber: 2, codecId: exact64, reason: "x", kind: "audio" },
  ]);
  assert.deepEqual(droppedTracks([`track 2 (${over64}) skipped: x`]), []);
});

test("droppedTracks ignores reasons longer than 200 characters", () => {
  const exact200 = "r".repeat(200);
  const over200 = "r".repeat(201);
  assert.deepEqual(droppedTracks([`track 2 (A_DTS) skipped: ${exact200}`]), [
    { trackNumber: 2, codecId: "A_DTS", reason: exact200, kind: "audio" },
  ]);
  assert.deepEqual(droppedTracks([`track 2 (A_DTS) skipped: ${over200}`]), []);
});

test("droppedTracks treats hostile codec ids as plain data (no throw, text kept unchanged)", () => {
  const hostile = "A_<b>x</b>";
  let result;
  assert.doesNotThrow(() => {
    result = droppedTracks([`track 2 (${hostile}) skipped: unsupported codec`]);
  });
  assert.deepEqual(result, [
    { trackNumber: 2, codecId: hostile, reason: "unsupported codec", kind: "audio" },
  ]);
  const summary = summarizeDropped(result);
  assert.equal(typeof summary, "string");
  assert.ok(summary.includes(hostile), "raw codec id must appear unchanged in the plain-text summary");
});

test("summarizeDropped returns an empty string for an empty list", () => {
  assert.equal(summarizeDropped([]), "");
});

test("summarizeDropped uses singular for one audio track", () => {
  const list = [{ trackNumber: 2, codecId: "A_EAC3", reason: "unsupported codec", kind: "audio" }];
  assert.equal(summarizeDropped(list), `${PREFIX}1 audio track (E-AC-3).`);
});

test("summarizeDropped uses plural for several audio tracks", () => {
  const list = [
    { trackNumber: 2, codecId: "A_EAC3", reason: "unsupported codec", kind: "audio" },
    { trackNumber: 3, codecId: "A_EAC3", reason: "unsupported codec", kind: "audio" },
    { trackNumber: 4, codecId: "A_EAC3", reason: "unsupported codec", kind: "audio" },
  ];
  assert.equal(summarizeDropped(list), `${PREFIX}3 audio tracks (E-AC-3).`);
});

test("summarizeDropped uses singular for one video track", () => {
  const list = [{ trackNumber: 1, codecId: "V_VP9", reason: "unsupported codec", kind: "video" }];
  assert.equal(summarizeDropped(list), `${PREFIX}1 video track (VP9).`);
});

test("summarizeDropped maps known codec ids to labels", () => {
  const list = [
    { trackNumber: 2, codecId: "A_DTS", reason: "r", kind: "audio" },
    { trackNumber: 3, codecId: "A_TRUEHD", reason: "r", kind: "audio" },
    { trackNumber: 4, codecId: "A_PCM/INT/LIT", reason: "r", kind: "audio" },
    { trackNumber: 5, codecId: "A_PCM/FLOAT/IEEE", reason: "r", kind: "audio" },
  ];
  assert.equal(summarizeDropped(list), `${PREFIX}4 audio tracks (DTS, TrueHD, PCM).`);
  const video = [
    { trackNumber: 1, codecId: "V_VP8", reason: "r", kind: "video" },
    { trackNumber: 2, codecId: "V_VP9", reason: "r", kind: "video" },
  ];
  assert.equal(summarizeDropped(video), `${PREFIX}2 video tracks (VP8, VP9).`);
});

test("summarizeDropped shows the raw codec id for unknown codecs", () => {
  const list = [{ trackNumber: 2, codecId: "A_FOO/BAR", reason: "r", kind: "audio" }];
  assert.equal(summarizeDropped(list), `${PREFIX}1 audio track (A_FOO/BAR).`);
});

test("summarizeDropped dedupes labels but still counts every track", () => {
  const list = [
    { trackNumber: 2, codecId: "A_DTS", reason: "r", kind: "audio" },
    { trackNumber: 3, codecId: "A_DTS", reason: "r", kind: "audio" },
    { trackNumber: 4, codecId: "A_PCM/INT/LIT", reason: "r", kind: "audio" },
    { trackNumber: 5, codecId: "A_PCM/FLOAT/IEEE", reason: "r", kind: "audio" },
  ];
  assert.equal(summarizeDropped(list), `${PREFIX}4 audio tracks (DTS, PCM).`);
});

test("summarizeDropped joins audio and video parts with '; ', audio first", () => {
  const list = [
    { trackNumber: 1, codecId: "V_VP9", reason: "r", kind: "video" },
    { trackNumber: 2, codecId: "A_DTS", reason: "r", kind: "audio" },
    { trackNumber: 3, codecId: "A_PCM/INT/LIT", reason: "r", kind: "audio" },
  ];
  assert.equal(summarizeDropped(list), `${PREFIX}2 audio tracks (DTS, PCM); 1 video track (VP9).`);
});

test("summarizeDropped output is a plain string beginning with the prefix", () => {
  const list = [{ trackNumber: 2, codecId: "A_EAC3", reason: "r", kind: "audio" }];
  const summary = summarizeDropped(list);
  assert.equal(typeof summary, "string");
  assert.ok(summary.startsWith(PREFIX));
});

test("droppedTracks output feeds summarizeDropped end to end", () => {
  const warnings = [
    "track 2 (A_EAC3) skipped: unsupported codec",
    "track 5 (S_TEXT/UTF8) skipped: unsupported track type",
  ];
  assert.equal(summarizeDropped(droppedTracks(warnings)), `${PREFIX}1 audio track (E-AC-3).`);
  assert.equal(summarizeDropped(droppedTracks([])), "");
});
