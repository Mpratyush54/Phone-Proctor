"""Worker load: does Tier 0 keep its sampling rate, how much Tier 1 may run, and is this worker behind (#154 item 4).

AWS campaign 2 (docs/capacity-and-cost.md F10): above about 7 candidates per process Tier 1 kept its
rate while the light checks starved (13 % of Tier 0 samples taken in c250, flags 26-38 s late, 13 of
16 injected events never flagged in cf60), and nothing told staff. Now:

* **Ledger.** Every frame a camera loop reads while its session is watched is checked against the
  base sampling schedule (one Tier 0 sample per `1 / sample_fps`): a frame at or past the due time
  *owes* a sample, and the time the loop spent busy before reading it (a long Tier 1 call, a slow
  frame) owes one more per base interval it covered. A Tier 0 sample pays off an owed one (a
  backed-off pacer samples between due times: 1.5 s apart pays two of three). The Tier 0 ratio is
  paid over owed across the process's tracks. Time without frames owes
  nothing: that is the stream's problem (STREAM_STALLED), not the worker's.
* **Governor.** Every watchdog tick (1 s) the short-window ratio sets Tier 1's share: below
  KEEP_RATIO the scale is halved (under MIN_SCALE Tier 1 is off), at or above RAISE_RATIO it grows
  by STEP. The Tier 1 scheduler multiplies its budgets by the scale (an open pre-exam window is never
  shed), so the light checks (face count, frozen and dark frames, screen code, placement) keep their
  rate first and Tier 1 runs on what is left.
* **Behind.** The worker is behind when, for BEHIND_AFTER_S, the Tier 0 ratio stays under
  BEHIND_RATIO, or Tier 1 has to be shed (mean scale under SHED_SCALE: the triggered detectors run
  less often or not at all), or the event loop lags by LAG_BEHIND_S (the stall watchdog is late).
  It clears after CAUGHT_UP_AFTER_S without any of these. The worker reports it with each state poll
  (`/worker/state?...&behind=1&tier0=0.42&tier1=0.00`); the control plane shows an exam-wide
  "automatic checks are behind" warning (server signals.ts `worker_behind`).

Thread-safety: `frame` runs on the event loop (the camera loops), `tick` too (the watchdog); the
report is read from the state poll's thread as a plain dict.
"""

from __future__ import annotations

from collections import deque

#: The Tier 0 ratio for the behind signal is taken over this many seconds ...
WINDOW_S = 10.0
#: ... and for the governor over this many (it reacts faster than the warning).
GOVERN_WINDOW_S = 5.0
#: Fewer owed samples than this in a window: no ratio (an idle or nearly idle worker).
MIN_OWED = 5
#: A track's owed samples that a late sample can still pay off.
OUTSTANDING_MAX = 2
#: Governor: under this short-window ratio Tier 1's scale is cut by CUT ...
KEEP_RATIO = 0.9
CUT = 0.5
#: ... and at or above this it grows by STEP, up to 1. Under MIN_SCALE Tier 1 is off.
RAISE_RATIO = 0.97
STEP = 0.1
MIN_SCALE = 0.05
#: Behind: Tier 0 under this ratio, Tier 1's mean scale under SHED_SCALE, or the loop lagging LAG_BEHIND_S ...
BEHIND_RATIO = 0.7
SHED_SCALE = 0.75
LAG_BEHIND_S = 2.0
#: ... for this long raises it; this long without any of them clears it.
BEHIND_AFTER_S = 15
CAUGHT_UP_AFTER_S = 30


class LoadHealth:
    """The ledger, the Tier 1 governor and the behind signal for one worker process (one shard)."""

    def __init__(self) -> None:
        #: Per track: when its next sample is due on the base schedule.
        self._due: dict[str, float] = {}
        #: Per track: samples owed and not taken yet (capped at OUTSTANDING_MAX).
        self._outstanding: dict[str, int] = {}
        #: Per second: [second, owed, on time].
        self._buckets: deque[list] = deque()
        #: Per tick: (time, scale) for the mean scale over WINDOW_S.
        self._scales: deque[tuple[float, float]] = deque()
        #: Tier 1's share of its budgets (1: all of it, 0: off).
        self.scale = 1.0
        self.behind = False
        self.pressed_since: float | None = None
        self.relieved_since: float | None = None
        self.lag = 0.0
        self.last_ratio: float | None = None

    # ------------------------------------------------------------ ledger

    def frame(self, key: str, now: float, base: float, sampled: bool, busy: float) -> None:
        """A camera loop read a frame of a watched track at `now` (monotonic seconds). `base`: the Tier 0
        interval; `sampled`: Tier 0 took this frame; `busy`: seconds the loop was busy before reading it."""
        due = self._due.get(key)
        owed = 0
        if due is None:
            owed = 1
        elif now >= due:
            # Due: one sample owed, plus one per base interval the loop was busy past the due time
            # (frames waited meanwhile). A gap without frames (not busy) owes nothing more.
            owed = 1 + (int(min(now - due, max(busy, 0.0)) // base) if base > 0 else 0)
        if owed:
            self._due[key] = now + base
            # Capped: a sample owed long ago is not made up by a burst later.
            self._outstanding[key] = min(OUTSTANDING_MAX, self._outstanding.get(key, 0) + owed)
        # A sample pays off an owed one, also when it comes late (a backed-off pacer samples between
        # due times); samples beyond what is owed (a check window's faster sampling) earn nothing.
        on_time = 1 if sampled and self._outstanding.get(key, 0) > 0 else 0
        if on_time:
            self._outstanding[key] -= 1
        if owed or on_time:
            self._add(now, owed, on_time)

    def forget(self, key: str) -> None:
        self._due.pop(key, None)
        self._outstanding.pop(key, None)

    def _add(self, now: float, owed: int, on_time: int) -> None:
        second = int(now)
        if self._buckets and self._buckets[-1][0] == second:
            self._buckets[-1][1] += owed
            self._buckets[-1][2] += on_time
        else:
            self._buckets.append([second, owed, on_time])
        while self._buckets and self._buckets[0][0] < second - 2 * WINDOW_S:
            self._buckets.popleft()

    def ratio(self, now: float, window: float = WINDOW_S) -> float | None:
        """On-time Tier 0 samples over owed ones in the last `window` seconds (None: too few to tell)."""
        floor = now - window
        owed = on_time = 0
        for second, o, t in self._buckets:
            if second > floor:
                owed += o
                on_time += t
        return min(1.0, on_time / owed) if owed >= MIN_OWED else None

    # ------------------------------------------------------------ governor and signal

    def tick(self, now: float, lag: float = 0.0) -> float:
        """Once a second: adjust Tier 1's scale and the behind signal. Returns the scale."""
        short = self.ratio(now, GOVERN_WINDOW_S)
        if short is not None and short < KEEP_RATIO:
            self.scale = 0.0 if self.scale * CUT < MIN_SCALE else self.scale * CUT
        elif short is None or short >= RAISE_RATIO:
            self.scale = min(1.0, self.scale + STEP)
        self._scales.append((now, self.scale))
        while self._scales and self._scales[0][0] <= now - WINDOW_S:
            self._scales.popleft()
        mean_scale = sum(s for _, s in self._scales) / len(self._scales)
        self.lag = max(0.0, lag)
        self.last_ratio = self.ratio(now)
        pressed = ((self.last_ratio is not None and self.last_ratio < BEHIND_RATIO) or mean_scale < SHED_SCALE
                   or self.lag >= LAG_BEHIND_S)
        if pressed:
            self.relieved_since = None
            if self.pressed_since is None:
                self.pressed_since = now
            if now - self.pressed_since >= BEHIND_AFTER_S:
                self.behind = True
        else:
            self.pressed_since = None
            if self.relieved_since is None:
                self.relieved_since = now
            if now - self.relieved_since >= CAUGHT_UP_AFTER_S:
                self.behind = False
        return self.scale

    def report(self) -> dict:
        """The health signal sent with each state poll."""
        ratio = self.last_ratio
        return {"behind": self.behind, "tier0_ratio": None if ratio is None else round(ratio, 3),
                "loop_lag_ms": int(round(self.lag * 1000)), "tier1_scale": round(self.scale, 3)}
