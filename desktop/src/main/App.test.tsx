import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setTransport } from "../shared/ipc";
import { App, type AppState } from "./App";

afterEach(cleanup);

function transport(replies: Record<string, unknown>) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const handlers: ((s: AppState) => void)[] = [];
  setTransport({
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      const reply = replies[command];
      if (reply instanceof Error || (reply && typeof reply === "object" && "status" in (reply as object) && !("screen" in (reply as object)))) throw reply;
      return reply as T;
    },
    listen: async <T,>(_event: string, handler: (p: T) => void) => { handlers.push(handler as never); return () => undefined; },
  });
  return { calls, push: (s: AppState) => handlers.forEach((h) => h(s)) };
}

const notices = [
  { id: "laptop.camera.v3", text: "I agree to camera… Details.", sha256: "a", agreement: "I agree to camera analysis and live camera viewing while the exam is active.", details: "What is recorded: …" },
  { id: "laptop.integrity.v2", text: "x", sha256: "b", agreement: "I agree to integrity checks on this laptop while the exam is running.", details: "What is checked: …" },
  { id: "laptop.screen.v1", text: "y", sha256: "c", agreement: "I agree to share the whole display with authorized invigilators while the exam is active.", details: "" },
];

describe("app screens", () => {
  it("sign-in sends the trimmed User ID and asks for missing fields first", async () => {
    const t = transport({ get_state: { screen: "sign_in", busy: false, can_reconnect: false }, sign_in: { screen: "consent", busy: false, can_reconnect: false, notices } });
    render(<App/>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sign in" })); });
    expect(screen.getByRole("alert").textContent).toContain("Enter your User ID and password");
    expect(t.calls.some(([c]) => c === "sign_in")).toBe(false);
    fireEvent.change(screen.getByLabelText("User ID"), { target: { value: "  roll-42 " } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "K7QM-3XHP" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sign in" })); });
    expect(t.calls.find(([c]) => c === "sign_in")![1]).toEqual({ userId: "roll-42", password: "K7QM-3XHP" });
    expect(screen.getByText("Before you start")).toBeTruthy();
  });

  it("consent requires camera and integrity and shows the exact notice sentences", async () => {
    const t = transport({ get_state: { screen: "consent", busy: false, can_reconnect: false, notices, screen_policy: true }, submit_consent: { screen: "pairing", busy: false, can_reconnect: false } });
    render(<App/>);
    await act(async () => undefined);
    expect(screen.getByText(notices[0].agreement)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText("Continue")); });
    expect(t.calls.some(([c]) => c === "submit_consent")).toBe(false);
    fireEvent.click(screen.getByLabelText(notices[0].agreement));
    fireEvent.click(screen.getByLabelText(notices[1].agreement));
    await act(async () => { fireEvent.click(screen.getByText("Continue")); });
    expect(t.calls.find(([c]) => c === "submit_consent")![1]).toEqual({ camera: true, integrity: true, screen: false });
  });

  it("pairing shows the QR, the manual fallback and moves on with pushed state", async () => {
    const t = transport({ get_state: { screen: "pairing", busy: false, can_reconnect: false, pairing: { mode: "pair_step", phone_state: "not_paired", qr_svg: "<svg data-testid='qr'></svg>", session_id: "s-1", code: "c-9", expires_in_s: 290, message: null, exam_paused_for_phone: false } } });
    render(<App/>);
    await act(async () => undefined);
    expect(screen.getByRole("heading", { name: "Pair your phone" })).toBeTruthy();
    expect(screen.getByText("c-9")).toBeTruthy();
    expect(screen.getByTestId("qr")).toBeTruthy();
    await act(async () => t.push({ screen: "waiting", busy: false, can_reconnect: false, waiting: { title: "Waiting for your invigilator", detail: "Keep this app open." } }));
    expect(screen.getByText("Waiting for your invigilator")).toBeTruthy();
  });

  it("the waiting screen says what is shared live, and says so when sharing has trouble", async () => {
    const waiting = { screen: "waiting" as const, busy: false, can_reconnect: false, waiting: { title: "Your exam is running", detail: "Your exam is in its own full-screen window." } };
    const t = transport({ get_state: { ...waiting, media: { state: "publishing", published: ["camera", "screen"], frames: {}, failures: 0 } } });
    render(<App/>);
    await act(async () => undefined);
    expect(screen.getByText("Shared live with your invigilator: camera, screen")).toBeTruthy();
    await act(async () => t.push({ ...waiting, media: { state: "retrying", published: [], frames: {}, failures: 2 } }));
    expect(screen.getByText(/Live sharing is reconnecting/)).toBeTruthy();
    await act(async () => t.push({ ...waiting, media: { state: "idle", published: [], frames: {}, failures: 0 } }));
    expect(screen.queryByText(/Shared live|Live sharing/)).toBeNull();
  });

  describe("close other apps (locked exam)", () => {
    const apps = [{ id: 101, title: "Untitled - Notepad", app: "notepad" }, { id: 202, title: "Downloads", app: "File Explorer" }, { id: 303, title: "Settings", app: "" }];
    const closing = { screen: "close_apps" as const, busy: false, can_reconnect: false, other_apps: apps };

    it("lists every other app and offers no way on while any is open", async () => {
      transport({ get_state: closing });
      render(<App/>);
      await act(async () => undefined);
      expect(screen.getByText("Close your other apps")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toBe("3 apps are still open");
      const list = screen.getByRole("list", { name: "Apps to close" });
      expect([...list.querySelectorAll("li b")].map((b) => b.textContent)).toEqual(["Untitled - Notepad", "Downloads", "Settings"]);
      expect(list.textContent).toContain("File Explorer");
      expect(screen.queryByText(/^Continue$/)).toBeNull();
      expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Close them for me", "I can't close them"]);
    });

    it("Close them for me asks Rust to close them and shows what happened", async () => {
      const notice = "Your other apps were asked to close. If one asks whether to save your work, answer it. This list updates by itself.";
      const t = transport({ get_state: closing, close_other_apps: { ...closing, notice } });
      render(<App/>);
      await act(async () => undefined);
      await act(async () => { fireEvent.click(screen.getByText("Close them for me")); });
      expect(t.calls.filter(([c]) => c === "close_other_apps")).toEqual([["close_other_apps", undefined]]);
      expect(screen.getByText(notice)).toBeTruthy();
    });

    it("the list updates live, and the screen moves on only when Rust says so", async () => {
      const t = transport({ get_state: closing });
      render(<App/>);
      await act(async () => undefined);
      await act(async () => t.push({ ...closing, other_apps: [apps[0]] }));
      expect(screen.getByRole("status").textContent).toBe("1 app is still open");
      expect(screen.queryByText("Downloads")).toBeNull();
      await act(async () => t.push({ screen: "waiting", busy: false, can_reconnect: false, waiting: { title: "Waiting for your invigilator", detail: "Keep this app open." } }));
      expect(screen.getByText("Waiting for your invigilator")).toBeTruthy();
      expect(screen.queryByText("Close your other apps")).toBeNull();
    });

    it("an empty list (before Rust moves on) cannot be closed again", async () => {
      transport({ get_state: { ...closing, other_apps: [] } });
      render(<App/>);
      await act(async () => undefined);
      expect((screen.getByText("Close them for me") as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByText("I can't close them") as HTMLButtonElement).disabled).toBe(true);
    });

    it("a background tool says how to quit it", async () => {
      transport({ get_state: { ...closing, other_apps: [{ id: 4242, title: "Discord", app: "Discord", background: true }] } });
      render(<App/>);
      await act(async () => undefined);
      expect(screen.getByRole("list", { name: "Apps to close" }).textContent).toContain("icon near the clock");
    });

    it("I can't close them asks first, then lets the exam go on and never traps the candidate", async () => {
      const t = transport({ get_state: closing, cannot_close_apps: { screen: "waiting", busy: false, can_reconnect: false, waiting: { title: "Waiting for your invigilator", detail: "" } } });
      render(<App/>);
      await act(async () => undefined);
      await act(async () => { fireEvent.click(screen.getByText("I can't close them")); });
      expect(t.calls.filter(([c]) => c === "cannot_close_apps")).toEqual([]);
      expect(screen.getByRole("alertdialog").textContent).toContain("Your invigilator will see which apps you left open");
      await act(async () => { fireEvent.click(screen.getByText("Back")); });
      expect(screen.queryByRole("alertdialog")).toBeNull();
      await act(async () => { fireEvent.click(screen.getByText("I can't close them")); });
      await act(async () => { fireEvent.click(screen.getByText("Continue with them open")); });
      expect(t.calls.filter(([c]) => c === "cannot_close_apps")).toEqual([["cannot_close_apps", undefined]]);
      expect(screen.getByText("Waiting for your invigilator")).toBeTruthy();
    });
  });

});
