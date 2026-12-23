import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ScreenCodeBadge } from "@admin/components/ScreenCode";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The rotating screen code (liveness beacon) as the exam window shows it. */
describe("screen-code beacon", () => {
  it("reserves its corner so it never covers Submit exam (Phase 1 screenshot bug at 1024 px)", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "CV8JUY", valid_until: Date.now() + 12_000, server_time: Date.now() }), { status: 200 })));
    render(<ScreenCodeBadge/>);
    await screen.findByRole("img", { name: /Screen code C V 8 J U Y/ });
    const root = document.documentElement.style;
    // The badge is 149 px wide at 12 px from the edge: the 760 px column must end 12 px left of it.
    await waitFor(() => expect(root.getPropertyValue("--screen-code-right")).toBe("82px"));
    expect(root.getPropertyValue("--screen-code-bottom")).toBe("0px");
  });

  it("stays fixed, on top and click-through so the phone camera always sees it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "AB12CD", valid_until: Date.now() + 12_000, server_time: Date.now() }), { status: 200 })));
    render(<ScreenCodeBadge/>);
    const badge = await screen.findByRole("img", { name: /Screen code/ });
    expect(badge.style.position).toBe("fixed");
    expect(badge.style.pointerEvents).toBe("none");
  });

  it("releases the space when the code is gone (exam over)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "AB12CD", valid_until: Date.now() + 12_000, server_time: Date.now() }), { status: 200 })));
    const view = render(<ScreenCodeBadge/>);
    await screen.findByRole("img", { name: /Screen code/ });
    view.unmount();
    expect(document.documentElement.style.getPropertyValue("--screen-code-right")).toBe("");
  });
});
