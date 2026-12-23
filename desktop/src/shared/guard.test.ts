import { describe, expect, it, vi } from "vitest";
import { blockedKey, BLOCKED_EVENT, installGuard } from "./guard";

const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) =>
  ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

describe("page guard", () => {
  it("classifies paste and browser shortcuts", () => {
    expect(blockedKey(key("v", { ctrlKey: true }))).toBe("paste");
    expect(blockedKey(key("V", { metaKey: true }))).toBe("paste");
    expect(blockedKey(key("Insert", { shiftKey: true }))).toBe("paste");
    for (const k of ["F12", "F5"]) expect(blockedKey(key(k))).toBe("shortcut");
    expect(blockedKey(key("i", { ctrlKey: true, shiftKey: true }))).toBe("shortcut");
    for (const k of ["p", "+", "-", "0", "r", "f", "u", "s"]) expect(blockedKey(key(k, { ctrlKey: true }))).toBe("shortcut");
    expect(blockedKey(key("ArrowLeft", { altKey: true }))).toBe("shortcut");
    expect(blockedKey(key("a"))).toBeUndefined();
    expect(blockedKey(key("c", { ctrlKey: true }))).toBeUndefined();
  });

  it("blocks paste and drops in the exam page and tells the page", () => {
    const fakeWindow = { location: { origin: "http://tauri.localhost" } } as unknown as Window & { open: Window["open"] };
    installGuard({}, document, fakeWindow);
    const told = vi.fn();
    document.addEventListener(BLOCKED_EVENT, told);
    const paste = new Event("paste", { cancelable: true, bubbles: true });
    document.body.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(told).toHaveBeenCalledTimes(1);
    const keydown = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, cancelable: true, bubbles: true });
    document.body.dispatchEvent(keydown);
    expect(keydown.defaultPrevented).toBe(true);
    expect(told).toHaveBeenCalledTimes(2);
    const drop = new Event("drop", { cancelable: true, bubbles: true });
    document.body.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    const menu = new Event("contextmenu", { cancelable: true, bubbles: true });
    document.body.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(fakeWindow.open("https://evil.example")).toBeNull();
    expect(() => { (fakeWindow as { open: unknown }).open = () => window; }).toThrow();
  });
});
