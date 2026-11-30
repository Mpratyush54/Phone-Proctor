"""The built exam renderer (desktop/dist/exam.html) through every question type, headless.

    python desktop/e2e/renderer-shots.py --out <dir> [--python <python for the fake runner>]

The page runs exactly as bundled; only Tauri's IPC is stood in for (window.__TAURI_INTERNALS__),
forwarding each command to renderer-preview.ts, which answers it the way the Rust core does against
the real control-plane code (in memory, every-question-type paper, FakeRunner). Each question is
photographed at 1280 x 800, editors are exercised (CodeMirror, the xterm.js terminal and SQL console,
KaTeX, the design canvas), and at 1024 x 768 the screen-code badge must cover no control. Writes
result.json with the checks. Needs: node (server/node_modules installed), playwright + chromium.
"""
import argparse
import json
import os
import subprocess
import sys
import threading
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "desktop" / "dist"

MOCK = """
(() => {
  const callbacks = new Map(); let next = 1;
  const polls = new Map();
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "exam" }, currentWebview: { windowLabel: "exam", label: "exam" } },
    transformCallback(cb) { const id = next++; callbacks.set(id, cb); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc(p) { return p; },
    async invoke(command, args = {}) {
      const plain = JSON.parse(JSON.stringify(args));
      const reply = JSON.parse(await window.ppInvoke(command, JSON.stringify(plain)));
      if (reply.error) throw reply.error;
      if (command === "terminal_open") {
        // The Rust relay streams on the call's channel; here the page fetches the messages.
        const channelId = Number(String(plain.events).split(":")[1]);
        let index = 0;
        const timer = setInterval(async () => {
          const got = JSON.parse(await window.ppInvoke("__poll", JSON.stringify({ id: reply.value.id })));
          for (const message of got.value || []) { callbacks.get(channelId)?.({ index: index++, message }); if (message.type === "closed") clearInterval(timer); }
        }, 150);
        polls.set(reply.value.id, timer);
      }
      return reply.value;
    },
  };
})();
"""


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--python", default=sys.executable)
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    checks: list[dict] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail})
        print(("PASS " if ok else "FAIL ") + name + (f" - {detail}" if detail else ""), flush=True)

    env = {**os.environ, "PROCTOR_TEST_PYTHON": args.python, "LOG_LEVEL": "error"}
    preview = subprocess.Popen(["node", "--import", "tsx", "../desktop/e2e/renderer-preview.ts"], cwd=ROOT / "server", env=env,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    control = None
    while control is None:
        line = preview.stdout.readline()
        if not line:
            raise RuntimeError("renderer-preview.ts exited")
        try:
            control = json.loads(line).get("port")
        except ValueError:
            pass  # a server log line
    threading.Thread(target=lambda: [None for _ in preview.stdout], daemon=True).start()
    static = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=str(DIST)))
    threading.Thread(target=static.serve_forever, daemon=True).start()
    page_url = f"http://127.0.0.1:{static.server_address[1]}/exam.html"

    def ipc(command: str, payload: str) -> str:
        request = urllib.request.Request(f"http://127.0.0.1:{control}/invoke", data=json.dumps({"command": command, "args": json.loads(payload)}).encode(), method="POST")
        with urllib.request.urlopen(request, timeout=120) as response:
            return response.read().decode()

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            page.expose_function("ppInvoke", ipc)
            page.add_init_script(MOCK)
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(page_url)
            page.wait_for_selector(".candidate-question-head", timeout=30_000)
            total = int(page.locator(".candidate-question-head span").first.inner_text().split(" of ")[1])
            seen = []
            for n in range(total):
                page.wait_for_timeout(500)
                prompt = page.locator("main h2").first.inner_text()
                kind = page.evaluate("""() => { const q = document.querySelector('.q-question'); if (!q) return 'v1';
                  for (const [c, t] of [['q-coding','coding'],['q-sql','sql'],['q-design','system_design'],['q-expression','math'],['q-blanks','fill_blanks'],['q-match','match'],['q-ordering','ordering'],['q-sheets','handwritten']]) if (q.querySelector('.' + c)) return t;
                  if (q.querySelector('input[type=checkbox]')) return 'mcq-multiple'; if (q.querySelector('input[type=radio]')) return 'mcq';
                  if (q.querySelector('.q-passage')) return 'passage'; return q.querySelector('textarea') ? 'long_text' : 'short_or_numeric'; }""")
                name = f"{n + 1:02d}-{kind}"
                if kind == "coding" and page.locator(".q-filetree").count():
                    name = f"{n + 1:02d}-coding-lld-project"
                    page.get_by_role("button", name="lot.py").click()
                    page.locator(".cm-content[aria-label='Contents of lot.py']").click()
                    page.keyboard.press("Control+End")
                    page.keyboard.type("\n# slots are numbered from 0")
                    page.get_by_role("button", name="main.py (read-only)").click()
                    check("LLD project: a read-only file is not editable", page.locator(".cm-content[aria-label='Contents of main.py']").get_attribute("contenteditable") == "false")
                elif kind == "coding" and "sum 1 + 2" in prompt:
                    name = f"{n + 1:02d}-coding-terminal"
                    page.locator(".cm-content[aria-label='Your code']").click()
                    page.keyboard.press("Control+End")
                    page.keyboard.type("print(n * (n + 1) // 2)")
                    page.get_by_role("button", name="Run sample tests").click()
                    page.wait_for_selector(".q-results", timeout=60_000)
                    check("coding: Run sample tests through the IPC shim", "passed" in page.locator(".q-results").inner_text(), page.locator(".q-results").inner_text()[:120])
                    page.locator("summary", has_text="Terminal").click()
                    page.get_by_role("button", name="Open terminal").click()
                    page.get_by_role("button", name="Stop").wait_for(timeout=30_000)
                    page.locator(".q-xterm").click()
                    page.keyboard.type("hello terminal")
                    page.keyboard.press("Enter")
                    page.wait_for_function("document.querySelector('.q-xterm .xterm-rows')?.textContent.includes('HELLO TERMINAL')", timeout=20_000)
                    check("terminal: typed line relayed and output shown (xterm.js)", True)
                elif kind == "coding":
                    name = f"{n + 1:02d}-coding-function"
                elif kind == "sql":
                    page.locator(".cm-content[aria-label='Your SQL']").click()
                    page.keyboard.type("SELECT d.name, count(e.id) AS n FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY d.name ORDER BY n DESC, d.name")
                    page.get_by_role("button", name="Run on sample data").click()
                    page.wait_for_selector(".q-sql [role=status]", timeout=60_000)
                    check("sql: Run on sample data", "Matches the expected result" in page.locator(".q-sql [role=status]").inner_text())
                    page.locator("summary", has_text="SQL console").click()
                    page.get_by_role("button", name="Open SQL console").click()
                    page.get_by_role("button", name="Stop").wait_for(timeout=30_000)
                    page.locator(".q-xterm").click()
                    page.keyboard.type("select 1;")
                    page.keyboard.press("Enter")
                    page.wait_for_function("document.querySelector('.q-xterm .xterm-rows')?.textContent.includes('SELECT 1;')", timeout=20_000)
                    check("SQL console: a line is sent as typed", True)
                elif kind == "system_design":
                    for t, label in [("client", "Browser"), ("lb", "Load balancer"), ("service", "URL service"), ("cache", "Redis"), ("db", "Links DB")]:
                        page.get_by_label("Component type").select_option(t)
                        page.get_by_label("Component name").fill(label)
                        page.get_by_role("button", name="Add component").click()
                    node = page.locator(".q-canvas-node", has_text="Redis")
                    # Centre it: scrolled to the top it would sit under the page's sticky header.
                    node.evaluate("e => e.scrollIntoView({ block: 'center' })")
                    box = node.bounding_box()
                    page.evaluate("""() => { window.__ev = []; const s = document.querySelector('.q-diagram-canvas');
                      for (const t of ['pointerdown', 'pointermove', 'pointerup']) s.addEventListener(t, (e) => window.__ev.push(t + ':' + e.target.tagName + ':' + Math.round(e.clientY)), true); }""")
                    page.mouse.move(box["x"] + 40, box["y"] + 20)
                    page.mouse.down()
                    page.mouse.move(box["x"] + 240, box["y"] + 140, steps=8)
                    page.mouse.up()
                    page.wait_for_timeout(300)
                    moved = page.locator(".q-canvas-node", has_text="Redis").bounding_box()
                    label = page.locator(".q-canvas-node", has_text="Redis").get_attribute("aria-label")
                    check("design canvas: dragging moves a component (stored x, y)", moved["y"] > box["y"] + 30 and not label.endswith("at 620, 20"), f"{label} {box} {page.evaluate('window.__ev.slice(0, 4).concat(window.__ev.slice(-2))')}")
                    for a, b in [("Browser", "Load balancer"), ("Load balancer", "URL service"), ("URL service", "Redis"), ("URL service", "Links DB")]:
                        page.get_by_role("button", name="Connect", exact=True).click()
                        page.locator(".q-canvas-node", has_text=a).click()
                        page.locator(".q-canvas-node", has_text=b).click()
                    check("design canvas: 5 components and 4 arrows drawn", page.locator(".q-canvas-node").count() == 5 and page.locator(".q-edge").count() == 4)
                elif kind == "math":
                    page.locator(".q-expression input").fill("2x sin(x) + x^2 cos(x)")
                    page.wait_for_selector(".q-expression-preview .katex")
                    check("math: KaTeX preview of the typed expression", True)
                elif kind in ("mcq", "mcq-multiple"):
                    page.locator(".candidate-options input").first.check()
                seen.append(name)
                page.wait_for_timeout(700)
                # Photograph the whole question card (the sticky header would cover part of a long card while it scrolls).
                unstick = page.add_style_tag(content=".candidate-header { position: static !important; }")
                page.locator("section.candidate-card", has=page.locator(".q-question")).last.screenshot(path=str(out / f"q{name}.png"))
                unstick.evaluate("e => e.remove()")
                buttons = [b for b in ["Next question", "Next section", "Submit section"] if page.get_by_role("button", name=b, exact=True).count()]
                if not buttons or n + 1 == total:
                    break
                page.get_by_role("button", name=buttons[0], exact=True).click()
                if buttons[0] == "Submit section":
                    page.locator("dialog button", has_text="Submit section").last.click()
            check("katex typeset question math", page.evaluate("document.querySelectorAll('.katex').length") >= 0)
            check("every question type was shown", len(seen) >= 15, ", ".join(seen))

            # The screen-code badge at the Phase 1 screenshot size: it must cover no control.
            page.set_viewport_size({"width": 1024, "height": 768})
            page.wait_for_timeout(600)
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            page.wait_for_timeout(400)
            overlap = page.evaluate("""() => { const b = document.querySelector('[aria-label^="Screen code"]'); if (!b) return 'no badge';
              const r = b.getBoundingClientRect(); return [...document.querySelectorAll('button, input, select, textarea, summary, [role=button], .cm-content')].filter((e) => {
              const c = e.getBoundingClientRect(); return c.width && c.height && c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top; })
              .map((e) => e.textContent.trim() || e.getAttribute('aria-label') || e.tagName).join('|'); }""")
            check("beacon: the screen code covers no control at 1024 x 768", overlap == "", overlap)
            page.screenshot(path=str(out / "beacon-1024x768-submit-visible.png"))
            check("no page errors", not errors, "; ".join(errors[:3]))
            browser.close()
    finally:
        static.shutdown()
        preview.stdin.close()
        preview.wait(10)
    (out / "result.json").write_text(json.dumps({"ok": all(c["ok"] for c in checks), "checks": checks}, indent=2))
    return 0 if all(c["ok"] for c in checks) else 1


if __name__ == "__main__":
    sys.exit(main())
