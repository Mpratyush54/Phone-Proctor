"""C1 supervisor: AI does not start before EXAM_START; persist/restore; duplicates."""

import pytest

from agent.consent import ConsentRecord
from agent.supervisor import AgentSupervisor, DuplicateCommand, LifecycleState
from agent.wal import EventWal


def _sup(tmp_path) -> AgentSupervisor:
    wal = EventWal(tmp_path / "wal.sqlite")
    supervisor = AgentSupervisor(wal=wal, consent=ConsentRecord(camera=True, microphone=True))
    supervisor.apply_consent()
    return supervisor


def test_ai_does_not_start_before_command(tmp_path):
    sup = _sup(tmp_path)
    started = []
    assert sup.may_start_ai() is False
    assert sup.start_ai_if_authorized(lambda: started.append(1)) is False
    assert started == []
    sup.handle_command({"type": "EXAM_START", "idempotency_key": "s1", "command_id": "c1"})
    assert sup.may_start_ai() is True
    assert sup.start_ai_if_authorized(lambda: started.append(1)) is True
    assert started == [1]


def test_duplicate_start_returns_prior(tmp_path):
    sup = _sup(tmp_path)
    first = sup.handle_command({"type": "START", "idempotency_key": "same", "command_id": "c1"})
    with pytest.raises(DuplicateCommand) as exc:
        sup.handle_command({"type": "START", "idempotency_key": "same", "command_id": "c1"})
    assert exc.value.prior == first


def test_pause_end_idempotent_and_timeout_unknown_denied(tmp_path):
    sup = _sup(tmp_path)
    sup.handle_command({"type": "EXAM_START", "idempotency_key": "a"})
    sup.handle_command({"type": "PAUSE", "idempotency_key": "b"})
    assert sup.observed_lifecycle_state is LifecycleState.PAUSED
    assert sup.scoring_enabled is False
    sup.handle_command({"type": "RESUME", "idempotency_key": "c"})
    assert sup.observed_lifecycle_state is LifecycleState.IN_EXAM
    sup.handle_command({"type": "END", "idempotency_key": "d"})
    assert sup.observed_lifecycle_state is LifecycleState.ENDED
    denied = sup.handle_command({"type": "NOT_A_COMMAND", "idempotency_key": "e"})
    assert denied["ok"] is False


def test_restore_snapshot(tmp_path):
    sup = _sup(tmp_path)
    sup.handle_command({"type": "EXAM_START", "idempotency_key": "a"})
    snap = sup.persist_snapshot()
    wal2 = EventWal(tmp_path / "wal2.sqlite")
    other = AgentSupervisor(wal=wal2)
    other.restore(snap)
    assert other.desired_lifecycle_state is LifecycleState.IN_EXAM
    assert other.control_generation == snap["control_generation"]


def test_metrics_pass_through_wal(tmp_path):
    sup = _sup(tmp_path)
    for i in range(10):
        sup.sink.emit("METRICS", {"i": i})
    pending = sup.wal.pending(limit=100)
    types = [r["event_type"] for r in pending]
    assert "METRICS" in types
    sup.wal.close()


def test_controller_start_cannot_bypass_consent_or_precheck(tmp_path):
    wal = EventWal(tmp_path / "unconsented.sqlite")
    sup = AgentSupervisor(wal)
    try:
        result = sup.handle_command({"type": "EXAM_START", "idempotency_key": "no-consent"})
        assert result["ok"] is False
        assert sup.may_start_ai() is False
        sup.apply_consent()
        assert sup.observed_lifecycle_state is LifecycleState.BLOCKED
        assert sup.handle_command({"type": "EXAM_START", "idempotency_key": "blocked"})["ok"] is False
    finally:
        sup.shutdown.shutdown()
        wal.close()


def test_restart_preserves_receipts_but_never_restores_scoring_authority(tmp_path):
    sup = _sup(tmp_path)
    first = sup.handle_command({"type": "EXAM_START", "idempotency_key": "durable-start", "control_generation": 10})
    assert first["ok"] is True
    assert sup.control_generation == 10
    sup.shutdown.shutdown()
    sup.wal.close()
    wal = EventWal(tmp_path / "wal.sqlite")
    recovered = AgentSupervisor(wal, consent=ConsentRecord(camera=True))
    try:
        assert recovered.desired_lifecycle_state is LifecycleState.IN_EXAM
        assert recovered.may_start_ai() is False
        with pytest.raises(DuplicateCommand) as replay:
            recovered.handle_command({"type": "EXAM_START", "idempotency_key": "durable-start", "control_generation": 10})
        assert replay.value.prior == first
        recovered.apply_consent()
        assert recovered.may_start_ai() is False
        denied = recovered.handle_command({"type": "RESUME", "idempotency_key": "stale-resume", "control_generation": 9})
        assert denied["ok"] is False
        result = recovered.handle_command({"type": "RESUME", "idempotency_key": "new-resume", "control_generation": 11})
        assert result["ok"] is True
        assert recovered.may_start_ai() is True
    finally:
        recovered.shutdown.shutdown()
        wal.close()


def test_restore_cannot_trust_scoring_flag_and_ended_is_terminal(tmp_path):
    sup = _sup(tmp_path)
    try:
        snap = {"desired_lifecycle_state": "READY", "observed_lifecycle_state": "ENDED", "control_generation": 4, "scoring_enabled": "true"}
        sup.restore(snap)
        assert sup.may_start_ai() is False
        assert sup.desired_lifecycle_state is LifecycleState.ENDED
        sup.apply_consent()
        assert sup.observed_lifecycle_state is LifecycleState.ENDED
        assert sup.handle_command({"type": "EXAM_START", "idempotency_key": "terminal-restart"})["ok"] is False
    finally:
        sup.shutdown.shutdown()
        sup.wal.close()


def test_interrupted_command_receipt_is_not_executed_after_restart(tmp_path):
    import json
    import sqlite3

    sup = _sup(tmp_path)
    sup.shutdown.shutdown()
    sup.wal.close()
    command = {"type": "EXAM_START", "idempotency_key": "interrupted"}
    with sqlite3.connect(tmp_path / "wal.sqlite") as connection:
        connection.execute("INSERT INTO supervisor_receipt(idempotency_key,command,result) VALUES(?,?,NULL)", ("interrupted", json.dumps(command)))
    wal = EventWal(tmp_path / "wal.sqlite")
    recovered = AgentSupervisor(wal, consent=ConsentRecord(camera=True))
    try:
        recovered.apply_consent()
        with pytest.raises(DuplicateCommand) as replay:
            recovered.handle_command(command)
        assert replay.value.prior["ok"] is False
        assert "outcome unknown" in replay.value.prior["error"]
        assert recovered.may_start_ai() is False
    finally:
        recovered.shutdown.shutdown()
        wal.close()
