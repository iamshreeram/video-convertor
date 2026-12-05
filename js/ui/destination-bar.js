/**
 * The "where should converted files be saved?" panel shown above the dropzone.
 *
 * Browsers that can pick a folder (Chrome and Edge on desktop) can write every conversion
 * straight into that folder: no browser storage, no memory, no extra click per file. Anywhere
 * else, or by default, files are kept in browser storage and offered as downloads. The panel is
 * hidden when the folder choice does not exist.
 */

import { h } from "../core/dom.js";
import { icon } from "../core/icons.js";
import { canPickFolder, writeSavePreference } from "../core/destination.js";

/**
 * @typedef {{mode: "folder"|"browser", dir: any, folderName: string}} DestinationState
 */

/**
 * @param {{
 *   win?: any, storage?: any,
 *   pickFolder?: () => Promise<any>,
 *   onChange?: (state: DestinationState) => void,
 *   notify?: (message: string) => void,
 *   canSaveAs?: boolean,
 * }} [options] canSaveAs: true when each file also has a "Save as…" action, which the hint mentions
 * @returns {{el: HTMLElement, state: () => DestinationState}}
 */
export function createDestinationBar({ win = window, storage, pickFolder, onChange, notify, canSaveAs = false } = {}) {
  const supported = canPickFolder(win);
  const picker =
    pickFolder ??
    (() => win.showDirectoryPicker({ id: "mkv2mp4-output", mode: "readwrite" }));

  /** @type {DestinationState} */
  let current = { mode: "browser", dir: null, folderName: "" };

  const hintText =
    "Chrome and Edge don\u2019t allow some folders (for example Downloads, Desktop, a drive such as D:\\ or system folders). If a folder is refused, pick a sub-folder" +
    (canSaveAs ? ", or use Save as\u2026 on a file to save it anywhere." : ".");

  const el = h("section", {
    class: "destination",
    dataset: { testid: "destination" },
    attrs: { "aria-label": "Save location" },
  });
  el.hidden = !supported;

  /** @param {DestinationState} next */
  function setState(next) {
    current = next;
    render(true);
    if (typeof onChange === "function") onChange({ ...current });
  }

  async function choose() {
    let dir;
    try {
      dir = await picker();
    } catch (err) {
      // Closing the dialog is not an error.
      if (err && err.name === "AbortError") return;
      if (typeof notify === "function") notify("Couldn\u2019t open the folder dialog. Try again.");
      return;
    }
    if (!dir || dir.kind !== "directory") return;
    writeSavePreference(storage, null);
    setState({ mode: "folder", dir, folderName: typeof dir.name === "string" ? dir.name : "folder" });
  }

  function useBrowser() {
    writeSavePreference(storage, "browser");
    setState({ mode: "browser", dir: null, folderName: "" });
  }

  /** @param {string} testid @param {string} label @param {() => void} onClick @param {boolean} primary */
  function button(testid, label, onClick, primary) {
    return h(
      "button",
      {
        class: primary ? "btn btn--primary btn--sm" : "btn btn--secondary btn--sm",
        dataset: { testid },
        attrs: { type: "button" },
        on: { click: onClick },
      },
      label,
    );
  }

  /** @param {boolean} keepFocus move focus into the new content when it was inside the panel */
  function render(keepFocus) {
    const hadFocus = keepFocus && el.contains(document.activeElement);
    el.dataset.mode = current.mode;
    let summary;
    let actions;
    if (current.mode === "folder") {
      summary = h(
        "p",
        { class: "destination__text", dataset: { testid: "destination-summary" } },
        "Saving converted files to the folder ",
        h("strong", { dataset: { testid: "destination-name" } }, current.folderName),
        ".",
      );
      actions = [
        button("destination-choose", "Change folder\u2026", choose, false),
        button("destination-browser", "Use normal downloads instead", useBrowser, false),
      ];
    } else {
      summary = h(
        "p",
        { class: "destination__text", dataset: { testid: "destination-summary" } },
        "Converted files are kept in browser storage and offered as downloads. Very large files may not fit.",
      );
      actions = [button("destination-choose", "Choose a folder\u2026", choose, false)];
    }
    const text = h(
      "div",
      { class: "destination__text" },
      summary,
      h("p", { class: "destination__hint", dataset: { testid: "destination-hint" } }, hintText),
    );
    el.replaceChildren(
      h("span", { class: "destination__icon", attrs: { "aria-hidden": "true" } }, icon("folder", { size: 20 })),
      text,
      h("div", { class: "destination__actions" }, ...actions),
    );
    if (hadFocus) {
      const first = el.querySelector("button");
      if (first) first.focus();
    }
  }

  render(false);

  return { el, state: () => ({ ...current }) };
}
