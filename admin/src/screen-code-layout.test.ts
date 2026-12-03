import assert from "node:assert/strict";
import test from "node:test";
import { BADGE_MARGIN, CANDIDATE_COLUMN, screenCodeReserve } from "./screen-code-layout";

/** The exam column's right edge and the badge's left edge for a viewport, after the reserve. */
function edges(viewport: number, badge: number) {
  const reserve = screenCodeReserve(viewport, badge);
  const content = Math.min(CANDIDATE_COLUMN, viewport - reserve.right);
  const columnRight = (viewport - reserve.right - content) / 2 + content;
  return { reserve, columnRight, badgeLeft: viewport - BADGE_MARGIN - badge };
}

test("Phase 1 bug: at 1024 px the screen-code badge covered Submit exam; the column now ends left of the badge", () => {
  const { reserve, columnRight, badgeLeft } = edges(1024, 149);
  assert.ok(reserve.right > 0, "a reserve is needed at 1024 px");
  assert.ok(columnRight <= badgeLeft - 8, `column ends at ${columnRight}, badge starts at ${badgeLeft}`);
  assert.equal(reserve.bottom, 0);
});

test("no layout change where the centred column already clears the badge (wide screens look as before)", () => {
  for (const width of [1440, 1920, 2560]) assert.deepEqual(screenCodeReserve(width, 149), { right: 0, bottom: 0 }, String(width));
});

test("every laptop width keeps the column clear of the badge", () => {
  for (let width = 700; width <= 2000; width += 7) {
    const { columnRight, badgeLeft, reserve } = edges(width, 149);
    assert.ok(columnRight <= badgeLeft - 8, `${width}: column ${columnRight} badge ${badgeLeft}`);
    assert.ok(width - reserve.right >= 360, `${width}: the column keeps a usable width`);
  }
});

test("narrow screens keep a usable column and reserve space below the content instead", () => {
  const narrow = screenCodeReserve(480, 149);
  assert.equal(narrow.right, 0);
  assert.ok(narrow.bottom >= 149 + BADGE_MARGIN, "the last controls scroll above the badge");
});

test("no badge, no reserve", () => {
  assert.deepEqual(screenCodeReserve(1024, 0), { right: 0, bottom: 0 });
});
