/**
 * Page-level guard for every app window (defence in depth: Rust also strips clipboard/paste,
 * disables browser accelerators, devtools, downloads, new windows and file pickers natively).
 * The page cannot paste, drop files, open the context menu, print, zoom, open a file picker or a
 * new window. A blocked paste tells the exam page (`phone-proctor-clipboard-blocked`).
 */
export const BLOCKED_EVENT = "phone-proctor-clipboard-blocked";

const BLOCKED_KEYS = new Set(["p", "s", "o", "f", "g", "j", "u", "+", "-", "=", "0", "r", "n", "t", "w"]);

/** Keys the guard swallows: browser shortcuts, devtools, reload, zoom, print, find, paste. */
export function blockedKey(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">): "paste" | "shortcut" | undefined {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if ((mod && key === "v") || (event.shiftKey && key === "insert")) return "paste";
  if (key === "f12" || key === "f5" || key === "f7" || key === "f11" || (key === "f3")) return "shortcut";
  if (mod && event.shiftKey && (key === "i" || key === "j" || key === "c" || key === "k" || key === "delete")) return "shortcut";
  if (mod && BLOCKED_KEYS.has(key)) return "shortcut";
  if (event.altKey && (key === "arrowleft" || key === "arrowright" || key === "home")) return "shortcut";
  return undefined;
}

export function installGuard({ allowPaste = false }: { allowPaste?: boolean } = {}, doc: Document = document, win: Window = window) {
  const notifyPaste = () => doc.dispatchEvent(new Event(BLOCKED_EVENT));
  const stop = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
  if (!allowPaste) doc.addEventListener("paste", (event) => { stop(event); notifyPaste(); }, true);
  doc.addEventListener("beforeinput", (event) => {
    const type = (event as InputEvent).inputType || "";
    if (type === "insertFromDrop" || (!allowPaste && (type === "insertFromPaste" || type === "insertFromPasteAsQuotation"))) { stop(event); notifyPaste(); }
  }, true);
  for (const type of ["drop", "dragover", "dragenter"]) doc.addEventListener(type, stop, true);
  doc.addEventListener("contextmenu", stop, true);
  doc.addEventListener("keydown", (event) => {
    const blocked = blockedKey(event);
    if (!blocked || (blocked === "paste" && allowPaste)) return;
    stop(event);
    if (blocked === "paste") notifyPaste();
  }, true);
  doc.addEventListener("wheel", (event) => { if (event.ctrlKey) event.preventDefault(); }, { capture: true, passive: false });
  doc.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    const input = target?.closest?.("input[type=file]");
    const link = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (input || (link && (link.target === "_blank" || link.hasAttribute("download") || !link.href.startsWith(win.location.origin)))) stop(event);
  }, true);
  try {
    Object.defineProperty(win, "open", { value: () => null, writable: false, configurable: false });
    Object.defineProperty(win, "print", { value: () => undefined, writable: false, configurable: false });
  } catch { /* already locked */ }
}
