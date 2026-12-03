"""AgentSupervisor owns lifecycle. AI threads emit observations only.

No AI scoring until an authoritative EXAM_START command. Desired and observed
lifecycle plus control_generation are persisted so reconnect cannot skip gates.
"""

from __future__ import annotations

import logging
import json
import sqlite3
import threading
import time
from enum import Enum
from typing import Any, Callable

from agent.consent import Capability, ConsentDecision, ConsentGate, ConsentRecord, Readiness
from agent.observation_sink import ObservationSink
from agent.shutdown import ShutdownCoordinator
from agent.wal import EventWal

log = logging.getLogger("agent.supervisor")

ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "NEW": {"ENROLLING", "BLOCKED"},
    "ENROLLING": {"PRECHECK", "BLOCKED"},
    "PRECHECK": {"READY", "DEGRADED", "BLOCKED"},
    "READY": {"IN_EXAM", "BLOCKED", "ENDED"},
    "DEGRADED": {"IN_EXAM", "BLOCKED", "ENDED", "READY"},
    "IN_EXAM": {"PAUSED", "ENDED", "BLOCKED"},
    "PAUSED": {"IN_EXAM", "ENDED", "BLOCKED"},
    "BLOCKED": {"ENDED"},
    "ENDED": set(),
}


class LifecycleState(str, Enum):
    NEW = "NEW"
    ENROLLING = "ENROLLING"
    PRECHECK = "PRECHECK"
    READY = "READY"
    DEGRADED = "DEGRADED"
    IN_EXAM = "IN_EXAM"
    PAUSED = "PAUSED"
    BLOCKED = "BLOCKED"
    ENDED = "ENDED"


DEFAULT_WARNING = "Your invigilator has sent you a warning. Please follow the exam rules."


class CommandDenied(Exception):
    pass


class DuplicateCommand(Exception):
    def __init__(self, prior: dict[str, Any]) -> None:
        super().__init__("duplicate idempotency_key")
        self.prior = prior


class AgentSupervisor:
    def __init__(
        self,
        wal: EventWal,
        consent: ConsentRecord | None = None,
        consent_gate: ConsentGate | None = None,
        now: Callable[[], float] | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self.wal = wal
        self.sink = ObservationSink(wal)
        self.shutdown = ShutdownCoordinator()
        self.consent = consent or ConsentRecord()
        self.gate = consent_gate or ConsentGate()
        self.consent_decision: ConsentDecision | None = None
        self.desired_lifecycle_state = LifecycleState.NEW
        self.observed_lifecycle_state = LifecycleState.NEW
        self.control_generation = 0
        self.connection_generation = 0
        self.scoring_enabled = False
        self._command_results: dict[str, dict[str, Any]] = {}
        self._now = now or time.time
        self.ai_started = False
        # The camera failed to open at the last START/RESUME: the exam is IN_EXAM but DEGRADED and
        # a further START or RESUME retries it.
        self.camera_retry = False
        self.on_start: Callable[[], None] | None = None
        self.on_stop: Callable[[], None] | None = None
        self.display_ready: Callable[[], bool] | None = None
        self.workspace_ready: Callable[[], bool] | None = None
        # Shows a staff warning to the candidate and returns when it was displayed
        # (epoch seconds), or None if it could not be shown.
        self.warning_display: Callable[[str], float | None] | None = None
        self._receipt_db = sqlite3.connect(str(wal.path), timeout=10, check_same_thread=False)
        self._receipt_db.execute("PRAGMA journal_mode=WAL")
        self._receipt_db.execute("PRAGMA synchronous=FULL")
        self._receipt_db.executescript("""
            CREATE TABLE IF NOT EXISTS supervisor_snapshot (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS supervisor_receipt (idempotency_key TEXT PRIMARY KEY, command TEXT NOT NULL, result TEXT);
        """)
        saved = self._receipt_db.execute("SELECT body FROM supervisor_snapshot WHERE id=1").fetchone()
        if saved:
            self.restore(json.loads(saved[0]))
        for key, result in self._receipt_db.execute("SELECT idempotency_key,result FROM supervisor_receipt"):
            self._command_results[key] = json.loads(result) if result is not None else {"ok": False, "error": "command outcome unknown after interruption; operator review required", "observed": self.observed_lifecycle_state.value}
        self.shutdown.register("supervisor receipts", self._receipt_db.close)

    def persist_snapshot(self) -> dict[str, Any]:
        return {
            "desired_lifecycle_state": self.desired_lifecycle_state.value,
            "observed_lifecycle_state": self.observed_lifecycle_state.value,
            "control_generation": self.control_generation,
            "connection_generation": self.connection_generation,
            "scoring_enabled": self.scoring_enabled,
        }

    def restore(self, snap: dict[str, Any]) -> None:
        self.desired_lifecycle_state = LifecycleState(snap["desired_lifecycle_state"])
        self.observed_lifecycle_state = LifecycleState(snap["observed_lifecycle_state"])
        self.control_generation = int(snap["control_generation"])
        self.connection_generation = int(snap.get("connection_generation", 0))
        if type(snap["control_generation"]) is not int or self.control_generation < 0:
            raise ValueError("invalid control generation")
        # Recovery never grants permission to activate sensors. Consent and a new
        # authenticated controller command must be evaluated in this process.
        self.scoring_enabled = False
        self.ai_started = False
        self.consent_decision = None
        if self.observed_lifecycle_state is LifecycleState.ENDED:
            self.desired_lifecycle_state = LifecycleState.ENDED

    def adopt_server_exam(self, desired: Any, control_generation: Any) -> bool:
        """A fresh agent (a new install, a re-enrolled laptop, lost local state) joining an exam the
        server already started: take the server's state instead of claiming READY, which the
        gateway refuses mid-exam (the agent then reconnected forever and could never be resumed).
        A running exam comes back DEGRADED, awaiting an invigilator's EXAM_RESUME; a paused one
        PAUSED. Observation is not started here: that still needs a command. Returns whether adopted."""
        with self._lock:
            if self.desired_lifecycle_state not in {LifecycleState.NEW, LifecycleState.ENROLLING,
                                                    LifecycleState.PRECHECK, LifecycleState.READY,
                                                    LifecycleState.DEGRADED}:  # pre-exam states only
                return False
            if desired not in {"IN_EXAM", "PAUSED"} or type(control_generation) is not int or control_generation < self.control_generation:
                return False
            self.desired_lifecycle_state = LifecycleState(desired)
            self.control_generation = control_generation
            self.scoring_enabled = False
            self._set_observed(LifecycleState.DEGRADED if desired == "IN_EXAM" else LifecycleState.PAUSED)
            self._save_snapshot()
            return True

    def apply_consent(self, policy_enabled: list[Capability] | None = None) -> ConsentDecision:
        decision = self.gate.evaluate(self.consent, policy_enabled)
        self.consent_decision = decision
        if self.observed_lifecycle_state is LifecycleState.ENDED:
            self.scoring_enabled = False
            return decision
        if decision.readiness is Readiness.BLOCKED:
            self.scoring_enabled = False
            self.desired_lifecycle_state = LifecycleState.BLOCKED
            self._set_observed(LifecycleState.BLOCKED)
        elif self.observed_lifecycle_state in {LifecycleState.NEW, LifecycleState.ENROLLING, LifecycleState.PRECHECK}:
            if self.desired_lifecycle_state is LifecycleState.NEW:
                self._transition_desired(LifecycleState.ENROLLING)
            if self.desired_lifecycle_state is LifecycleState.ENROLLING:
                self._transition_desired(LifecycleState.PRECHECK)
            target = LifecycleState.DEGRADED if decision.readiness is Readiness.DEGRADED else LifecycleState.READY
            self._transition_desired(target)
            self._set_observed(target)
        self._save_snapshot()
        return decision

    def may_start_ai(self) -> bool:
        return (self.scoring_enabled and self.desired_lifecycle_state is LifecycleState.IN_EXAM
                and self.observed_lifecycle_state is LifecycleState.IN_EXAM
                and self.consent_decision is not None
                and self.consent_decision.readiness is not Readiness.BLOCKED
                and self.consent_decision.may_start(Capability.CAMERA)
                and self.consent.granted(Capability.CAMERA))

    def start_ai_if_authorized(self, starter: Callable[[], None]) -> bool:
        with self._lock:
            if not self.may_start_ai():
                log.info("AI start denied: waiting for EXAM_START")
                return False
            if self.ai_started:
                return True
            starter()
            self.ai_started = True
            return True

    def handle_command(self, command: dict[str, Any]) -> dict[str, Any]:
        """Persist-before-execute. Duplicate idempotency_key returns prior result."""
        key = command.get("idempotency_key")
        with self._lock:
            if not isinstance(key, str) or not key.strip() or len(key) > 200:
                return {"ok": False, "error": "idempotency_key is required", "observed": self.observed_lifecycle_state.value}
            if key and key in self._command_results:
                prior_command = self._receipt_db.execute("SELECT command FROM supervisor_receipt WHERE idempotency_key=?", (key,)).fetchone()
                if prior_command:
                    original = json.loads(prior_command[0])
                    if original.get("type") != command.get("type") or original.get("body", {}) != command.get("body", {}):
                        return {"ok": False, "error": "idempotency key reused for another command", "observed": self.observed_lifecycle_state.value}
                raise DuplicateCommand(self._command_results[key])
            self._receipt_db.execute("INSERT INTO supervisor_receipt (idempotency_key,command,result) VALUES (?,?,NULL)", (key, json.dumps(command, sort_keys=True)))
            self._receipt_db.commit()
            seq = self.wal.append(
                "COMMAND_RECEIPT",
                {"command_id": command.get("command_id"), "type": command.get("type")},
                priority="high",
            )
            try:
                result = self._execute_command(command)
            except CommandDenied as exc:
                result = {
                    "ok": False,
                    "error": str(exc),
                    "seq": seq,
                    "observed": self.observed_lifecycle_state.value,
                }
            except Exception as exc:  # noqa: BLE001
                self.scoring_enabled = False
                self.desired_lifecycle_state = LifecycleState.BLOCKED
                self.observed_lifecycle_state = LifecycleState.BLOCKED
                result = {"ok": False, "error": str(exc), "seq": seq, "observed": "BLOCKED"}
            if result.get("ok") is True and type(command.get("control_generation")) is int:
                self.control_generation = command["control_generation"]
                result["control_generation"] = self.control_generation
            if key:
                self._command_results[key] = result
                with self._receipt_db:
                    self._receipt_db.execute("UPDATE supervisor_receipt SET result=? WHERE idempotency_key=?", (json.dumps(result), key))
                    self._receipt_db.execute("INSERT INTO supervisor_snapshot(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", (json.dumps(self.persist_snapshot()),))
            return result

    def _execute_command(self, command: dict[str, Any]) -> dict[str, Any]:
        ctype = (command.get("type") or "").upper()
        if self.desired_lifecycle_state is LifecycleState.ENDED:
            raise CommandDenied("ended session is terminal")
        generation = command.get("control_generation")
        lifecycle_command = ctype in {"EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"}
        if generation is not None and (type(generation) is not int or generation < self.control_generation or (lifecycle_command and generation == self.control_generation)):
            raise CommandDenied("stale or invalid control generation")
        if ctype in {"EXAM_START", "START"}:
            self._require_consent()
            retry = self.camera_retry and self.desired_lifecycle_state is LifecycleState.IN_EXAM
            if self.desired_lifecycle_state not in {LifecycleState.READY, LifecycleState.DEGRADED} and not retry:
                raise CommandDenied("session has not passed precheck")
            self._transition_desired(LifecycleState.IN_EXAM)
            if (failed := self._open_camera()) is not None:
                return failed
            self.scoring_enabled = True
            self.control_generation += 1
            self._set_observed(LifecycleState.IN_EXAM)
            return {"ok": True, "state": "IN_EXAM", "control_generation": self.control_generation}
        if ctype in {"EXAM_PAUSE", "PAUSE"}:
            if self.desired_lifecycle_state is not LifecycleState.IN_EXAM:
                raise CommandDenied("only an active exam can pause")
            self._stop_observation()
            self._transition_desired(LifecycleState.PAUSED)
            self.scoring_enabled = False
            self.control_generation += 1
            self._set_observed(LifecycleState.PAUSED)
            return {"ok": True, "state": "PAUSED", "control_generation": self.control_generation}
        if ctype in {"EXAM_RESUME", "RESUME"}:
            self._require_consent()
            if self.desired_lifecycle_state not in {LifecycleState.PAUSED, LifecycleState.IN_EXAM}:
                raise CommandDenied("session is not paused or awaiting recovery")
            self._transition_desired(LifecycleState.IN_EXAM)
            if (failed := self._open_camera()) is not None:
                return failed
            self.scoring_enabled = True
            self.control_generation += 1
            self._set_observed(LifecycleState.IN_EXAM)
            return {"ok": True, "state": "IN_EXAM", "control_generation": self.control_generation}
        if ctype in {"EXAM_END", "END"}:
            self._stop_observation()
            self._transition_desired(LifecycleState.ENDED)
            self.scoring_enabled = False
            self.control_generation += 1
            self._set_observed(LifecycleState.ENDED)
            return {"ok": True, "state": "ENDED", "control_generation": self.control_generation}
        if ctype == "WARN":
            return self._show_warning(command)
        if ctype == "KICK":
            self._stop_observation()
            self._transition_desired(LifecycleState.BLOCKED)
            self.scoring_enabled = False
            self.control_generation += 1
            self._set_observed(LifecycleState.BLOCKED)
            return {"ok": True, "state": "BLOCKED", "control_generation": self.control_generation}
        if ctype in {"REQUEST_CLIP", "UPDATE_POLICY", "STOP_LIVE"}:
            raise CommandDenied(f"{ctype} integration is unavailable")
        raise CommandDenied(f"unknown command {ctype}")

    def _open_camera(self) -> dict[str, Any] | None:
        """Start observation for START/RESUME. A camera that fails to open (busy for a moment,
        unplugged) leaves the exam IN_EXAM but DEGRADED, journals OBSERVATION_UNAVAILABLE and
        answers a retryable failure: a further START or RESUME tries again. Never BLOCKED for good."""
        if self.on_start is None:
            self.camera_retry = False
            return None
        try:
            self.on_start()
        except Exception as exc:  # noqa: BLE001
            self.scoring_enabled = False
            self.ai_started = False
            self.camera_retry = True
            self._set_observed(LifecycleState.DEGRADED)
            try:
                self.wal.append("OBSERVATION_UNAVAILABLE", {"event_type": "OBSERVATION_UNAVAILABLE", "capability": "camera",
                                                           "reason": "camera_start_failed", "observed_at": self._now()}, priority="high")
            except Exception:
                log.warning("Could not journal the camera start failure")
            log.warning("Camera could not start (%s); exam degraded until a retry", type(exc).__name__)
            return {"ok": False, "error": f"camera unavailable: {str(exc)[:200]}", "state": "DEGRADED", "retryable": True,
                    "observed": "DEGRADED"}
        self.ai_started = True
        self.camera_retry = False
        return None

    def _show_warning(self, command: dict[str, Any]) -> dict[str, Any]:
        """Acknowledge a warning only after the candidate has been shown it."""
        body = command.get("body")
        message = body.get("message") if isinstance(body, dict) else None
        text = message.strip()[:500] if isinstance(message, str) and message.strip() else DEFAULT_WARNING
        if self.warning_display is None:
            raise CommandDenied("no candidate display is available to show the warning")
        displayed_at = self.warning_display(text)
        if displayed_at is None:
            raise CommandDenied("the warning could not be shown to the candidate")
        self.wal.append("WARNING_DISPLAYED", {"command_id": command.get("command_id"), "displayed_at": displayed_at}, priority="high")
        return {"ok": True, "type": "WARN", "displayed_at": displayed_at, "observed": self.observed_lifecycle_state.value}

    def _transition_desired(self, nxt: LifecycleState) -> None:
        cur = self.desired_lifecycle_state.value
        if nxt.value not in ALLOWED_TRANSITIONS.get(cur, set()) and nxt is not self.desired_lifecycle_state:
            raise CommandDenied(f"illegal transition {cur} -> {nxt.value}")
        self.desired_lifecycle_state = nxt

    def _require_consent(self) -> None:
        if self.workspace_ready is not None and not self.workspace_ready():
            raise CommandDenied("the secure exam window must be in the foreground and full screen")
        if (self.consent_decision is None or self.consent_decision.readiness is Readiness.BLOCKED
                or not self.consent_decision.may_start(Capability.CAMERA)
                or not self.consent.granted(Capability.CAMERA)):
            raise CommandDenied("explicit camera consent and successful precheck are required")
        if self.display_ready is not None and not self.display_ready():
            raise CommandDenied("the required single-display setup is unavailable")

    def _stop_observation(self) -> None:
        self.scoring_enabled = False
        if self.on_stop is not None:
            self.on_stop()
        self.ai_started = False

    def suspend_observation(self) -> None:
        """A lost authenticated connection requires a fresh controller resume."""
        with self._lock:
            self._stop_observation()
            if self.desired_lifecycle_state is LifecycleState.IN_EXAM:
                self.observed_lifecycle_state = LifecycleState.DEGRADED
            self._save_snapshot()

    def _save_snapshot(self) -> None:
        with self._receipt_db:
            self._receipt_db.execute("INSERT INTO supervisor_snapshot(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", (json.dumps(self.persist_snapshot()),))

    def _set_observed(self, state: LifecycleState) -> None:
        self.observed_lifecycle_state = state
        self.wal.append(
            "LIFECYCLE",
            self.persist_snapshot(),
            priority="high",
        )
