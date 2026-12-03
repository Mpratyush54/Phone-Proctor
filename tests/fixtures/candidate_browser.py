"""Optional browser verification against the disposable integration database."""
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


origin = os.environ["PROCTOR_PREVIEW_ORIGIN"]
cookie = os.environ["PROCTOR_PREVIEW_COOKIE"].split("=", 1)[1]
output = Path(os.environ["PROCTOR_TEST_CAPTURE"])
output.mkdir(parents=True, exist_ok=True)
with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    context = browser.new_context(viewport={"width": 1360, "height": 900},
                                  extra_http_headers={"X-Exam-Desktop": os.environ["PROCTOR_PREVIEW_DESKTOP"]})
    context.add_cookies([{"name": "pp_candidate", "value": cookie,
                          "url": origin + "/api/v1/candidate/", "httpOnly": True, "sameSite": "Strict"}])
    page = context.new_page()
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(origin + "/candidate")
    page.get_by_role("heading", name="What is 6 × 7?").wait_for()
    assert page.get_by_role("radio", name="42").is_checked()
    assert page.get_by_text("Answer saved", exact=True).is_visible()
    page.screenshot(path=output / "candidate-assessment.png", animations="disabled")

    with page.expect_response(lambda response: response.url.endswith("/candidate/signal") and
                              response.request.post_data_json == {"kind": "clipboard_blocked"}) as copied:
        assert page.get_by_role("heading", name="What is 6 × 7?").evaluate("""element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            const prevented = !document.body.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true }));
            selection.removeAllRanges();
            return prevented;
        }""")
    assert copied.value.ok

    def choose(value):
        try:
            with page.expect_response(lambda response: response.url.endswith("/candidate/answer") and response.request.method == "PATCH") as result:
                page.get_by_text(value, exact=True).click()
            assert result.value.ok, result.value.text()
            page.get_by_text("Answer saved", exact=True).wait_for()
        except Exception:
            print(page.locator("main").inner_text())
            print(errors)
            raise

    choose("36")
    page.reload()
    assert page.get_by_role("radio", name="36").is_checked()
    choose("42")
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "mobile candidate page overflows"
    assert not errors, errors

    staff = browser.new_context(viewport={"width": 1440, "height": 925})
    staff_cookie = os.environ["PROCTOR_PREVIEW_STAFF"].split("=", 1)[1]
    staff.add_cookies([{"name": "pp_session", "value": staff_cookie, "url": origin, "httpOnly": True}])
    live = staff.new_page()
    live.set_default_timeout(12_000)
    live_errors = []
    live.on("pageerror", lambda error: live_errors.append(str(error)))
    lease_requests = []
    live.on("request", lambda request: lease_requests.append(request.url)
            if request.method == "POST" and request.url.endswith("/live-desk") else None)
    live.goto(origin + "/exams/" + os.environ["PROCTOR_PREVIEW_EXAM"])
    wall = live.get_by_role("region", name="Candidate observation wall")
    seat = wall.get_by_role("article", name="Integration fixture")
    wall.get_by_role("heading", name="Candidate wall").wait_for()
    live.get_by_role("button", name="Start live viewing").click()
    for feed in ("Screen", "Webcam", "Phone"):
        seat.get_by_role("img", name=f"{feed} preview").wait_for()
    assert seat.locator("img").evaluate_all("images => Promise.all(images.map(image => image.decode())).then(() => true)")
    seat.get_by_role("button", name="Enlarge Integration fixture").click()
    seat.get_by_role("button", name="Collapse Integration fixture").wait_for()
    wall.screenshot(path=output / "live-proctor-desk.png", animations="disabled")
    seat.get_by_role("button", name="Collapse Integration fixture").click()
    assert seat.get_by_role("img", name="Webcam preview").is_visible()
    assert len(lease_requests) == 1, lease_requests
    live.get_by_role("button", name="Stop live viewing").click()
    assert seat.get_by_role("img").count() == 0
    assert seat.get_by_text("Viewing off").count() == 3

    live.goto(origin + "/exams/" + os.environ["PROCTOR_PREVIEW_COHORT"])
    roster = wall.get_by_role("article")
    expect(roster).to_have_count(100)
    assert [seat.get_attribute("aria-label") for seat in roster.all()] == [f"Cohort candidate {index}" for index in range(100)]
    last_seat = roster.last
    last_seat.get_by_role("button", name="Enlarge Cohort candidate 99").click()
    expect(last_seat.get_by_role("button", name="Collapse Cohort candidate 99")).to_be_visible()
    assert roster.count() == 100
    for feed in ("Screen", "Webcam", "Phone"):
        assert last_seat.get_by_text(feed, exact=True).is_visible()
    assert not live_errors, live_errors
    browser.close()
