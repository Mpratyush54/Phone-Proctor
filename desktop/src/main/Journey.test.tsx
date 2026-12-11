/**
 * The first real exam run (Tauri app with live media, real Android phone): placement failed 3/3 with
 * `screen_code_not_seen` because the laptop showed no screen code before the exam window opened, the
 * voice sample heard no speech, and the candidate found the way to the exam unclear. These tests pin
 * the fixes on the main window: the placement code on the checks screen, one "what to do now" per
 * screen with a visible step list, no dead end after a check runs out of attempts, a plain waiting
 * screen, and the microphone meter on the voice sample.
 */
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setTransport } from "../shared/ipc";
import { App, Steps, stepIndex, type AppState } from "./App";
import { Checks, MicMeter, needsPlacementCode, nextAction, PLACEMENT_QR_PX, PlacementCode, type CheckStep, type ChecksView } from "./Checks";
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

const PHONE = ["pair_phone", "room_scan", "desk_sweep", "ear_check", "placement"];
const row = (step: string, state = "pending", extra: Partial<CheckStep> = {}): CheckStep => ({
  step, on_phone: PHONE.includes(step), state, attempt: 1, instructions: `do ${step}`, message: null,
  can_start: !PHONE.includes(step) && ["pending", "in_progress", "failed"].includes(state), ...extra,
});
const view = (laptop: CheckStep[], phone: CheckStep[] = [], ready = false): ChecksView => ({ laptop, phone, ready });
const flush = async (times = 30) => { for (let i = 0; i < times; i++) await act(async () => undefined); };
const never = () => new Promise(() => undefined);

describe("placement: the screen code is on the laptop during the checks", () => {
  it("is shown, large, while the phone's placement step has not passed, and not after", () => {
    expect(needsPlacementCode(view([], [row("placement")]))).toBe(true);
    expect(needsPlacementCode(view([], [row("placement", "failed", { attempt: 3 })]))).toBe(true);
    expect(needsPlacementCode(view([], [row("placement", "submitted")]))).toBe(true);
    expect(needsPlacementCode(view([], [row("placement", "passed")]))).toBe(false);
    expect(needsPlacementCode(view([], [row("room_scan")]))).toBe(false);
    expect(needsPlacementCode(view([], [row("placement")], true))).toBe(false);
  });

  it("draws the server's code as the PPSC1 QR and refreshes it when its window turns over", async () => {
    let n = 0;
    const calls = transport({ check_screen_code: () => ({ code: ["ABC234", "XYZ789"][Math.min(n++, 1)], valid_until: 12_000, server_time: 10_000, window_ms: 6_000 }) });
    const waits: number[] = [];
    let release: (() => void) | null = null;
    const sleep = (ms: number) => { waits.push(ms); return new Promise<void>((r) => { release = r; }); };
    render(<PlacementCode sleep={sleep}/>);
    await flush();
    const qr = screen.getByRole("img", { name: "Screen code A B C 2 3 4" });
    expect(qr.getAttribute("data-code")).toBe("ABC234");
    expect(screen.getByText("ABC234")).toBeTruthy();
    expect(screen.getByText(copy.PLACEMENT_HELP)).toBeTruthy();
    const svg = qr.querySelector("svg")!;
    expect(Number(svg.getAttribute("width"))).toBeGreaterThanOrEqual(PLACEMENT_QR_PX - 20);
    expect(waits).toEqual([2_250]);
    await act(async () => { (release as (() => void) | null)?.(); });
    await flush();
    expect(screen.getByText("XYZ789")).toBeTruthy();
    expect(calls.filter(([c]) => c === "check_screen_code").length).toBe(2);
  });

  it("says so (and keeps trying) when the code cannot load", async () => {
    transport({ check_screen_code: { status: 409, code: "CONFLICT", message: "no" } });
    render(<PlacementCode sleep={never}/>);
    await flush();
    expect(screen.getByText(copy.PLACEMENT_FAILED)).toBeTruthy();
  });

  it("is at the top of the checks screen when placing the phone is the next thing to do", async () => {
    transport({ check_screen_code: { code: "ABC234", valid_until: 12_000, server_time: 10_000 } });
    render(<Checks view={view([row("id_face", "passed")], [row("room_scan", "passed"), row("placement")])} microphoneAllowed/>);
    await flush();
    expect(screen.getByText(copy.NEXT_PLACEMENT)).toBeTruthy();
    expect(screen.getByRole("img", { name: /Screen code/ })).toBeTruthy();
  });
});

describe("the checks screen always says what to do now", () => {
  it("names the next laptop step, then the phone step, then waiting", () => {
    expect(nextAction(view([row("id_face", "passed"), row("gaze_calibration")], [row("placement")]), true).text).toBe(copy.NEXT_LAPTOP("Look at the dots"));
    expect(nextAction(view([row("voice_sample")]), false).text).toBe(copy.NEXT_MICROPHONE);
    expect(nextAction(view([row("id_face", "passed")], [row("room_scan")]), true).text).toBe(copy.NEXT_PHONE("Show your room"));
    expect(nextAction(view([row("id_face", "submitted")]), true).text).toBe(copy.NEXT_CHECKING);
    expect(nextAction(view([], [], true), true)).toEqual({ text: copy.CHECKS_READY, tone: "success" });
  });

  it("a check out of attempts is never a dead end: an invigilator helps, the app stays open", async () => {
    transport({ check_screen_code: { code: "ABC234", valid_until: 12_000, server_time: 10_000 } });
    const stuck = view([row("id_face", "passed"), row("voice_sample", "passed")], [row("room_scan", "passed"), row("placement", "failed", { attempt: 3 })]);
    expect(nextAction(stuck, true)).toEqual({ text: copy.NEXT_HELP("Place your phone"), tone: "warning" });
    render(<Checks view={stuck} microphoneAllowed/>);
    await flush();
    expect(screen.getByText(copy.NEXT_HELP("Place your phone"))).toBeTruthy();
    expect(copy.NEXT_HELP("x")).toMatch(/don't need to exit/);
    expect(screen.getByText(copy.CHECK_NO_ATTEMPTS)).toBeTruthy();
    // The code stays up: staff may ask for the placement again.
    expect(screen.getByRole("img", { name: /Screen code/ })).toBeTruthy();
  });
});

describe("the journey: a visible step list and one 'what to do now' per screen", () => {
  const base: AppState = { screen: "sign_in", busy: false, can_reconnect: false };
  it("marks the current step and the ones done", () => {
    render(<Steps state={{ ...base, screen: "checks" }}/>);
    const items = screen.getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-status"))).toEqual(["done", "done", "done", "done", "current", "todo"]);
    expect(items[4].getAttribute("aria-current")).toBe("step");
    expect(stepIndex({ ...base, screen: "waiting", exam_open: true })).toBe(copy.STEPS.length - 1);
    expect(stepIndex({ ...base, screen: "waiting" })).toBe(2);
    expect(stepIndex({ ...base, screen: "error" })).toBe(-1);
  });

  it.each([
    [{ screen: "sign_in" }, copy.NOW_SIGN_IN],
    [{ screen: "consent", notices: [] }, copy.NOW_CONSENT],
    [{ screen: "pairing", pairing: { mode: "pair_step", phone_state: "not_paired", exam_paused_for_phone: false } }, copy.NOW_PAIRING],
    [{ screen: "close_apps", other_apps: [] }, copy.NOW_CLOSE_APPS],
    [{ screen: "waiting", waiting: { title: "Connecting to your institution…", detail: "" } }, copy.NOW_CONNECTING],
    [{ screen: "error", error: { title: "x", detail: "y", retry: true } }, copy.NOW_ERROR],
  ] as [Partial<AppState>, string][])("%o says what to do now", async (state, now) => {
    transport({ get_state: { ...base, ...state } });
    render(<App/>);
    await flush(5);
    expect(screen.getByRole("region", { name: copy.NOW_LABEL }).textContent).toContain(now);
  });

  it("the waiting screen says plainly that the invigilator starts the exam", async () => {
    transport({ get_state: { ...base, screen: "waiting", exam_open: true,
      waiting: { title: "You're ready. Waiting for your invigilator to start the exam", detail: "Every check is done.", tone: "info" } } });
    render(<App/>);
    await flush(5);
    expect(screen.getByRole("heading", { name: /Waiting for your invigilator to start the exam/ })).toBeTruthy();
    expect(screen.getByRole("region", { name: copy.NOW_LABEL }).textContent).toContain(copy.NOW_WAITING);
    expect(document.querySelector('[aria-current="step"]')!.textContent).toContain("Wait for the start");
  });
});

describe("voice sample: the candidate sees whether the microphone hears them", () => {
  it("warns when the microphone sends no sound at all (a published track then carries only silence)", async () => {
    transport({ check_microphone_level: { published: true, frames: 0, peak: 0, error: null } });
    let release: (() => void) | null = null;
    const sleep = () => new Promise<void>((r) => { release = r; });
    render(<MicMeter sleep={sleep}/>);
    for (let i = 0; i < 14; i++) { await flush(3); await act(async () => { (release as (() => void) | null)?.(); }); }
    expect(screen.getByText(copy.MIC_NO_SOUND)).toBeTruthy();
  });

  it("says it hears the candidate when the level is up, and reports a device that could not open", async () => {
    transport({ check_microphone_level: { published: true, frames: 40, peak: 4_000, error: null } });
    render(<MicMeter sleep={never}/>);
    await flush();
    expect(screen.getByText(copy.MIC_HEARD)).toBeTruthy();
    expect(Number(screen.getByRole("meter").getAttribute("aria-valuenow"))).toBeGreaterThan(50);
    cleanup();
    transport({ check_microphone_level: { published: false, frames: 0, peak: 0, error: "access denied" } });
    render(<MicMeter sleep={never}/>);
    await flush();
    expect(screen.getByText(copy.MIC_FAILED)).toBeTruthy();
  });

  it("is on the voice step when live media is in use", async () => {
    transport({ check_begin: { media_live: true, livekit: true }, check_preview: null, check_microphone_level: { published: true, frames: 10, peak: 2_000 } });
    render(<Checks view={view([row("voice_sample")])} microphoneAllowed sleep={never}/>);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Start: Read a sentence aloud/ })); });
    await flush();
    expect(screen.getByRole("meter", { name: copy.MIC_LABEL })).toBeTruthy();
  });
});
