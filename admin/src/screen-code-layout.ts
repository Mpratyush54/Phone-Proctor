/**
 * Layout space for the rotating screen code (#96). The badge is fixed to the bottom-right corner so
 * the phone camera and the screen stream always see it; it must never sit on top of the exam's
 * controls (the Phase 1 desktop run showed it covering "Submit exam" at 1024 px). The page reserves
 * a strip for it instead: on the right when the centred exam column would reach under the badge,
 * or, on screens too narrow for a strip, below the content so the last controls scroll above it.
 */
export const CANDIDATE_COLUMN = 760;
export const BADGE_MARGIN = 12;
/** Clear space between the column and the badge. */
export const BADGE_GAP = 12;
/** Narrowest column worth keeping beside the badge; below it the space is reserved underneath. */
export const MIN_COLUMN = 360;

export type Reserve = { right: number; bottom: number };

export function screenCodeReserve(viewport: number, badgeWidth: number, badgeHeight = badgeWidth + 36): Reserve {
  if (badgeWidth <= 0) return { right: 0, bottom: 0 };
  const strip = badgeWidth + BADGE_MARGIN + BADGE_GAP;
  // Centred column of width min(CANDIDATE_COLUMN, viewport - right) ends at viewport - strip exactly when right = 760 + 2·strip - viewport.
  const right = Math.min(strip, Math.max(0, CANDIDATE_COLUMN + 2 * strip - viewport));
  if (right > 0 && viewport - right < MIN_COLUMN) return { right: 0, bottom: badgeHeight + BADGE_MARGIN + BADGE_GAP };
  return { right: Math.ceil(right), bottom: 0 };
}
