import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setTransport } from "../shared/ipc";
import { App } from "./App";
import { Checks, FACE_SECONDS, GAZE_DOT_MS, GAZE_POINTS, overallStatus, stateLabel, VOICE_SECONDS, type CheckStep, type ChecksView } from "./Checks";
import * as copy from "./copy";

afterEach(cleanup);

type Reply = unknown | ((args?: Record<string, unknown>) => unknown);
function transport(replies: Record<string, Reply>) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  setTransport({
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      const reply = replies[command];
      const value = typeof reply === "function" ? (reply as (a?: Record<string, unknown>) => unknown)(args) : reply;
      if (value && typeof value === "object" && "status" in (value as object) && "message" in (value as object)) throw value;
      return value as T;
    },
    listen: async () => () => undefined,
  });
  return calls;
}

const row = (step: string, state = "pending", extra: Partial<CheckStep> = {}): CheckStep => ({
  step, on_phone: ["pair_phone", "room_scan", "desk_sweep", "ear_check", "placement"].includes(step), state, attempt: 1,
  instructions: `do ${step}`, message: null, can_start: !["pair_phone", "room_scan", "desk_sweep", "ear_check", "placement"].includes(step) && ["pending", "in_progress", "failed"].includes(state), ...extra,
});
const view = (laptop: CheckStep[], phone: CheckStep[] = [], ready = false): ChecksView => ({ laptop, phone, ready });
const instant = () => Promise.resolve();
const flush = async (times = 40) => { for (let i = 0; i < times; i++) await act(async () => undefined); };

describe("pre-exam checks screen", () => {
  it("lists the laptop steps with Start and the phone steps read-only", async () => {
    transport({});
    render(<Checks view={view([row("id_face"), row("gaze_calibration", "passed"), row("voice_sample", "failed")], [row("room_scan"), row("placement", "needs_review", { message: "An invigilator will look at this." })])} microphoneAllowed/>);
    expect(screen.getByText("Before your exam")).toBeTruthy();
    expect(screen.getByText("Show your ID card and face")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Start: Show your ID card and face/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Look at the dots/ })).toBeNull();
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Try again \(attempt 2 of 3\): Read a sentence aloud/ })).toBeTruthy();
    expect(screen.getByText("Show your room")).toBeTruthy();
    expect(screen.getByText("Do this on your phone")).toBeTruthy();
    expect(screen.getByText("An invigilator will look at this.")).toBeTruthy();
    expect(screen.getAllByRole("button").length).toBe(2);
  });

  it("labels states plainly and respects the attempt limit", () => {
    expect(stateLabel(row("id_face", "failed", { attempt: 3 })).text).toBe(copy.CHECK_NO_ATTEMPTS);
    expect(stateLabel(row("id_face", "needs_review")).text).toBe(copy.CHECK_STATE.needs_review);
    expect(stateLabel(row("room_scan", "in_progress")).text).toBe(copy.CHECK_IN_PROGRESS_PHONE);
    expect(overallStatus(view([row("id_face", "needs_review")]))).toBe(copy.CHECKS_REVIEW);
    expect(overallStatus(view([row("id_face", "submitted")]))).toBe(copy.CHECKS_CHECKING);
    expect(overallStatus(view([], [], true))).toBe(copy.CHECKS_READY);
  });

  it("ID check: start, live preview, photo, look at the camera, then save", async () => {
    const calls = transport({ check_begin: { media_live: true, livekit: true }, check_preview: "data:image/jpeg;base64,AA==", check_photo: "data:image/jpeg;base64,BB==", check_finish: { state: "submitted" } });
    render(<Checks view={view([row("id_face")])} microphoneAllowed sleep={instant}/>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Start: Show your ID card and face/ })); });
    await flush();
    expect(calls.find(([c]) => c === "check_begin")![1]).toEqual({ step: "id_face" });
    expect(screen.getByText(copy.ID_STEPS[0])).toBeTruthy();
    expect((screen.getByAltText(copy.CHECK_PREVIEW_ALT) as HTMLImageElement).src).toContain("data:image/jpeg");
    await act(async () => { fireEvent.click(screen.getByText(copy.ID_TAKE_PHOTO)); });
    await flush();
    expect(calls.some(([c]) => c === "check_photo")).toBe(true);
    expect(calls.find(([c]) => c === "check_finish")![1]).toEqual({ step: "id_face" });
    expect(screen.getByText(copy.CHECK_SAVED)).toBeTruthy();
    expect(FACE_SECONDS).toBeGreaterThanOrEqual(3);
  });

  it("gaze calibration shows 9 dots, then saves; voice sample reads for long enough", async () => {
    const shown: string[] = [];
    const calls = transport({ check_begin: { media_live: true, livekit: true }, check_preview: null, check_finish: { state: "submitted" } });
    // Each wait is released by the test, so every dot is seen exactly once.
    let release: (() => void) | null = null;
    const sleep = () => new Promise<void>((resolve) => { release = resolve; });
    const step = async () => { await flush(5); const r = release; release = null; await act(async () => { r?.(); }); };
    render(<Checks view={view([row("gaze_calibration"), row("voice_sample")])} microphoneAllowed sleep={sleep}/>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Start: Look at the dots/ })); });
    await flush();
    await act(async () => { fireEvent.click(screen.getByText(copy.GAZE_BEGIN)); });
    for (let i = 0; i < GAZE_POINTS.length; i++) {
      await flush(5);
      const dot = document.querySelector(".gaze-dot") as HTMLElement;
      shown.push(`${dot.style.left},${dot.style.top}`);
      await step();
    }
    await flush();
    expect(new Set(shown).size).toBe(GAZE_POINTS.length);
    expect(calls.find(([c]) => c === "check_finish")![1]).toEqual({ step: "gaze_calibration" });
    // 9 dots x 1.5 s: longer than the server's 8 s minimum window.
    expect(GAZE_POINTS.length * GAZE_DOT_MS / 1000).toBeGreaterThan(8);
    expect(VOICE_SECONDS).toBeGreaterThan(3);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Start: Read a sentence aloud/ })); });
    await flush();
    expect(screen.getByText(copy.VOICE_SENTENCE)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText(copy.VOICE_BEGIN)); });
    for (let i = 0; i < VOICE_SECONDS; i++) await step();
    await flush();
    expect(calls.filter(([c]) => c === "check_finish").map(([, a]) => a)).toEqual([{ step: "gaze_calibration" }, { step: "voice_sample" }]);
  });

  it("leaving a step tells the server; a refused start shows the reason with Try again", async () => {
    const calls = transport({ check_begin: { status: 409, code: "MICROPHONE_NOT_ALLOWED", message: "Allow the microphone first, then read the sentence aloud." }, check_cancel: { state: "pending" }, check_preview: null });
    render(<Checks view={view([row("voice_sample")])} microphoneAllowed sleep={instant}/>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Start: Read a sentence aloud/ })); });
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Allow the microphone first");
    expect(screen.getByText(copy.CHECK_TRY_AGAIN)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText(copy.CHECK_LEAVE)); });
    await flush();
    expect(calls.find(([c]) => c === "check_cancel")![1]).toEqual({ step: "voice_sample" });
    expect(screen.getByText(copy.CHECK_LEFT)).toBeTruthy();
  });

  it("asks for the microphone before the voice sample when it is not allowed", async () => {
    const calls = transport({ check_microphone: null });
    render(<Checks view={view([row("voice_sample")])} microphoneAllowed={false}/>);
    expect(screen.getByText(copy.CHECK_MICROPHONE_FIRST)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText(copy.CHECK_ALLOW_MICROPHONE)); });
    expect(calls.some(([c]) => c === "check_microphone")).toBe(true);
  });

  it("the app shows the checks screen from pushed state", async () => {
    transport({ get_state: { screen: "checks", busy: false, can_reconnect: false, microphone_allowed: true, checks: view([row("id_face")], [row("room_scan")]) } });
    render(<App/>);
    await flush(5);
    expect(screen.getByText("On this laptop")).toBeTruthy();
    expect(screen.getByText("On your phone")).toBeTruthy();
  });
});
