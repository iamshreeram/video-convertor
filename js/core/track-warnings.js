/**
 * Turns the engine's "track N (CODEC) skipped: reason" warnings into a short,
 * plain-text notice about audio and video that were left out of the MP4.
 * Pure functions: no DOM, no I/O. Callers insert the text as a text node only.
 */

/**
 * @typedef {object} DroppedTrack
 * @property {number} trackNumber  Matroska track number (safe integer).
 * @property {string} codecId      Matroska codec id, e.g. "A_EAC3".
 * @property {string} reason       Engine reason text, kept verbatim.
 * @property {"audio"|"video"} kind
 */

/** Matches one engine warning. Anything else is ignored (subtitles, notices, errors). */
const WARNING_PATTERN = /^track (\d+) \(([^)]{0,64})\) skipped: (.{0,200})$/;

/** Human labels for known codec ids; anything else is shown as the raw id. */
const CODEC_LABELS = new Map([
  ["A_EAC3", "E-AC-3"],
  ["A_DTS", "DTS"],
  ["A_TRUEHD", "TrueHD"],
  ["V_VP9", "VP9"],
  ["V_VP8", "VP8"],
]);

/** @param {string} codecId @returns {string} */
function labelFor(codecId) {
  if (CODEC_LABELS.has(codecId)) return CODEC_LABELS.get(codecId);
  if (codecId.startsWith("A_PCM/")) return "PCM";
  return codecId;
}

/**
 * Extracts the audio and video tracks the engine skipped.
 * Subtitle and other non-A_/V_ tracks are not returned.
 * @param {unknown} warnings the analysis warnings array (anything else gives [])
 * @returns {DroppedTrack[]}
 */
export function droppedTracks(warnings) {
  if (!Array.isArray(warnings)) return [];
  /** @type {DroppedTrack[]} */
  const out = [];
  for (const item of warnings) {
    if (typeof item !== "string") continue;
    const match = WARNING_PATTERN.exec(item);
    if (!match) continue;
    const trackNumber = Number(match[1]);
    if (!Number.isSafeInteger(trackNumber)) continue;
    const codecId = match[2];
    let kind;
    if (codecId.startsWith("A_")) kind = "audio";
    else if (codecId.startsWith("V_")) kind = "video";
    else continue;
    out.push({ trackNumber, codecId, reason: match[3], kind });
  }
  return out;
}

/**
 * Builds the one-line notice, e.g.
 * "Not included in the MP4: 2 audio tracks (DTS, PCM); 1 video track (VP9)."
 * @param {DroppedTrack[]} list output of droppedTracks()
 * @returns {string} "" when nothing was dropped
 */
export function summarizeDropped(list) {
  if (!Array.isArray(list) || list.length === 0) return "";
  /** @param {"audio"|"video"} kind */
  const part = (kind) => {
    const tracks = list.filter((t) => t && t.kind === kind);
    if (tracks.length === 0) return "";
    const labels = [];
    for (const t of tracks) {
      const label = labelFor(String(t.codecId));
      if (!labels.includes(label)) labels.push(label);
    }
    const count = tracks.length;
    const noun = kind === "audio" ? "audio" : "video";
    const plural = count === 1 ? `1 ${noun} track` : `${count} ${noun} tracks`;
    return `${plural} (${labels.join(", ")})`;
  };
  const parts = [part("audio"), part("video")].filter(Boolean);
  if (parts.length === 0) return "";
  return `Not included in the MP4: ${parts.join("; ")}.`;
}
