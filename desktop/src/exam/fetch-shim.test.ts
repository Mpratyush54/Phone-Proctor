import { describe, expect, it } from "vitest";
import { setTransport } from "../shared/ipc";
import { shimFetch, toCall } from "./fetch-shim";

describe("exam page transport", () => {
  it("maps every candidate route to one validated call", () => {
    expect(toCall("GET", "/api/v1/candidate/assessment?number=3", undefined)).toEqual({ op: "assessment", number: 3 });
    expect(toCall("PATCH", "/api/v1/candidate/answer", { number: 1, value: { choices: ["o2"] }, version: 4 })).toEqual({ op: "answer", number: 1, value: { choices: ["o2"] }, version: 4 });
    expect(toCall("POST", "/api/v1/candidate/section", { index: 2, version: 7 })).toEqual({ op: "section", index: 2, version: 7 });
    expect(toCall("POST", "/api/v1/candidate/run", { number: 5, answer: { language: "python", code: "print(1)" }, stdin: "3" }))
      .toEqual({ op: "run", number: 5, answer: { language: "python", code: "print(1)" }, stdin: "3" });
    expect(toCall("POST", "/api/v1/candidate/signal", { kind: "focus_lost", occurred_at: 9 })).toEqual({ op: "signal", kind: "focus_lost", extra: { occurred_at: 9 } });
    expect(toCall("POST", "/api/v1/candidate/join", { handoff: "0".repeat(64) })).toBe("join");
    expect(toCall("POST", "/api/v1/candidate/join", { code: "abc" })).toEqual({ op: "join_code", code: "abc" });
    expect(toCall("POST", "/api/v1/candidate/terminal", { number: 1 })).toBe("terminal");
  });

  it("refuses anything that is not a candidate route", () => {
    expect(toCall("GET", "https://evil.example/api/v1/candidate/assessment", undefined)).toBeUndefined();
    expect(toCall("POST", "/api/v1/exams/1/close", {})).toBeUndefined();
    expect(toCall("DELETE", "/api/v1/candidate/answer", {})).toBeUndefined();
  });

  it("returns the server's status, code and retry-after as an HTTP response", async () => {
    setTransport({
      invoke: async (command: string) => {
        if (command === "candidate_call") throw { status: 503, code: "OVERLOADED", message: "busy", retry_after_s: 4 };
        return undefined as never;
      },
      listen: async () => () => undefined,
    });
    const res = await shimFetch("/api/v1/candidate/submit", { method: "POST", body: JSON.stringify({ version: 2 }) });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("4");
    expect(await res.json()).toEqual({ code: "OVERLOADED", error: "busy" });
    await expect(shimFetch("https://evil.example/x")).rejects.toThrow(TypeError);
    setTransport({ invoke: async () => { throw { status: 0, message: "" }; }, listen: async () => () => undefined });
    await expect(shimFetch("/api/v1/candidate/assessment?number=0")).rejects.toThrow(TypeError);
  });
});
