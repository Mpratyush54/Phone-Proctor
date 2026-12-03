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
  { id: "laptop.integrity.v1", text: "x", sha256: "b", agreement: "I agree to integrity checks on this laptop while the exam is running.", details: "What is checked: …" },
  { id: "laptop.screen.v1", text: "y", sha256: "c", agreement: "I agree to share the whole display with authorized invigilators while the exam is active.", details: "" },
];

describe("app screens", () => {
  it("sign-in sends the trimmed User ID and asks for missing fields first", async () => {
    const t = transport({ get_state: { screen: "sign_in", busy: false, can_reconnect: false }, sign_in: { screen: "consent", busy: false, can_reconnect: false, notices } });
    render(<App/>);
    await act(async () => { fireEvent.click(screen.getByText("Sign in")); });
    expect(screen.getByRole("alert").textContent).toContain("Enter your User ID and password");
    expect(t.calls.some(([c]) => c === "sign_in")).toBe(false);
    fireEvent.change(screen.getByLabelText("User ID"), { target: { value: "  roll-42 " } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "K7QM-3XHP" } });
    await act(async () => { fireEvent.click(screen.getByText("Sign in")); });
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
    expect(screen.getByText("Pair your phone")).toBeTruthy();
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

});
