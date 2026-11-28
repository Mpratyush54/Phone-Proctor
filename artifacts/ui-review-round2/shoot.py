import json, sys, os, re
from playwright.sync_api import sync_playwright
D = os.path.dirname(os.path.abspath(__file__))
S = json.load(open(os.path.join(D, "state.json")))
B = S["base"]; A = S["examA"]; EB = S["examB"]
OUT = os.path.join(D, "shots"); os.makedirs(OUT, exist_ok=True)
pages = [("home", "/home"), ("exams", "/exams"), ("exam-a", f"/exams/{A}"), ("queue", f"/exams/{A}/queue"),
         ("live", f"/live?exam={A}"), ("session0", f"/sessions/{S['sessionsA'][0]}"), ("session6", f"/sessions/{S['sessionsA'][6]}"),
         ("review", "/review"), ("results-b", f"/exams/{EB}/results"), ("checks", f"/exams/{A}/checks"), ("platform", "/platform")]
only = sys.argv[1:]
with sync_playwright() as p:
    br = p.chromium.launch()
    for w in (1280, 1920):
        ctx = br.new_context(viewport={"width": w, "height": 900})
        pg = ctx.new_page()
        msgs = []
        pg.on("console", lambda m: msgs.append(f"{m.type}: {m.text}"))
        pg.goto(B + "/login"); pg.wait_for_timeout(800)
        pg.screenshot(path=f"{OUT}/{w}-login.png", full_page=True)
        pg.get_by_role("button", name="Continue with development account").click(); pg.wait_for_timeout(1500)
        for name, path in pages:
            if only and name not in only: continue
            pg.goto(B + path); pg.wait_for_timeout(2500)
            pg.screenshot(path=f"{OUT}/{w}-{name}.png", full_page=True)
        if not only:
            # #125: the past-cap clock item, claimed, shows Resume / End (no Dismiss or Warn).
            pg.goto(B + f"/exams/{A}/queue"); pg.wait_for_timeout(2000)
            row = pg.locator("ul.queue-list > li", has_text="time-back limit")
            if row.count():
                row.first.get_by_role("button", name=re.compile("^Claim")).click(); pg.wait_for_timeout(1500)
                pg.evaluate("document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0)"); pg.wait_for_timeout(300)
                pg.screenshot(path=f"{OUT}/{w}-queue-claimed.png", full_page=True)
                row.first.get_by_role("button", name="Release").click(); pg.wait_for_timeout(800)
            # Flag still opens in the console with a caption.
            pg.goto(B + f"/sessions/{S['sessionsA'][0]}"); pg.wait_for_timeout(2500)
            still = pg.locator(".evidence-still-open")
            if still.count():
                still.first.click(); pg.wait_for_timeout(800)
                pg.screenshot(path=f"{OUT}/{w}-still-viewer.png")
                pg.keyboard.press("Escape"); pg.wait_for_timeout(300)
            # The candidate's reference can be looked up from search.
            ref = S["sessionsA"][0].replace("-", "")[:8].upper()
            pg.keyboard.press("Control+k"); pg.wait_for_timeout(400)
            pg.keyboard.type(ref.lower()); pg.wait_for_timeout(400)
            pg.screenshot(path=f"{OUT}/{w}-reference-search.png")
            pg.keyboard.press("Enter"); pg.wait_for_timeout(2500)
            pg.screenshot(path=f"{OUT}/{w}-reference-found.png")
        ctx.close()
        # candidate pages
        for key in ("candA0", "candA3", "candA4"):
            c = S[key]
            cctx = br.new_context(viewport={"width": w, "height": 900}, extra_http_headers={"x-exam-desktop": c["proof"]})
            n, v = c["cookie"].split("=", 1)
            cctx.add_cookies([{"name": n, "value": v, "url": B}])
            cp = cctx.new_page()
            cp.goto(B + "/candidate"); cp.wait_for_timeout(2500)
            cp.screenshot(path=f"{OUT}/{w}-cand-{key}.png", full_page=True)
            if key == "candA0":
                # autosave failure: abort answer saves
                cp.route("**/api/v1/candidate/answer", lambda r: r.abort())
                ta = cp.locator("textarea").first
                if ta.count():
                    ta.fill("Force equals mass times acceleration"); cp.wait_for_timeout(500)
                    cp.screenshot(path=f"{OUT}/{w}-cand-saving.png", full_page=True)
                    cp.wait_for_timeout(4000)
                    cp.screenshot(path=f"{OUT}/{w}-cand-notsaved.png", full_page=True)
            cctx.close()
        open(f"{OUT}/{w}-console.txt", "w", encoding="utf8").write("\n".join(msgs))
    br.close()
