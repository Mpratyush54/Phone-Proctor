"""A fresh desktop agent joining an exam the server already started (a reinstall, a re-enrolled
laptop, lost local state) takes the server's state instead of claiming READY. Found on a real
laptop: the gateway refused READY mid-exam ("invalid precheck transition"), the agent treated the
refusal as a dropped connection and reconnected forever, and the invigilator could never resume."""

from agent.consent import ConsentRecord
from agent.supervisor import AgentSupervisor, LifecycleState
from agent.wal import EventWal


def _sup(tmp_path, name="wal.sqlite") -> AgentSupervisor:
    supervisor = AgentSupervisor(wal=EventWal(tmp_path / name), consent=ConsentRecord(camera=True, microphone=True))
    supervisor.apply_consent()
    return supervisor


def test_fresh_agent_adopts_running_exam_as_degraded_and_can_be_resumed(tmp_path):
    sup = _sup(tmp_path)
    sup.on_start = lambda: None
    assert sup.adopt_server_exam("IN_EXAM", 1) is True
    assert sup.desired_lifecycle_state is LifecycleState.IN_EXAM
    assert sup.observed_lifecycle_state is LifecycleState.DEGRADED
    assert sup.control_generation == 1 and sup.scoring_enabled is False
    result = sup.handle_command({"type": "EXAM_RESUME", "idempotency_key": "r1", "command_id": "c1", "control_generation": 2})
    assert result["ok"] is True and sup.observed_lifecycle_state is LifecycleState.IN_EXAM


def test_fresh_agent_adopts_paused_exam(tmp_path):
    sup = _sup(tmp_path)
    assert sup.adopt_server_exam("PAUSED", 3) is True
    assert sup.observed_lifecycle_state is LifecycleState.PAUSED and sup.control_generation == 3


def test_adoption_survives_a_restart(tmp_path):
    _sup(tmp_path).adopt_server_exam("IN_EXAM", 2)
    again = _sup(tmp_path)
    assert again.desired_lifecycle_state is LifecycleState.IN_EXAM and again.control_generation == 2


def test_no_adoption_before_start_or_for_an_agent_already_in_the_exam(tmp_path):
    sup = _sup(tmp_path)
    assert sup.adopt_server_exam("READY", 0) is False
    assert sup.adopt_server_exam("ENDED", 5) is False
    assert sup.adopt_server_exam("IN_EXAM", "1") is False
    assert sup.desired_lifecycle_state is not LifecycleState.IN_EXAM
    sup.on_start = lambda: None
    sup.handle_command({"type": "EXAM_START", "idempotency_key": "s1", "command_id": "c1"})
    generation = sup.control_generation
    assert sup.adopt_server_exam("PAUSED", generation + 5) is False
    assert sup.observed_lifecycle_state is LifecycleState.IN_EXAM and sup.control_generation == generation


def test_no_adoption_of_an_older_generation(tmp_path):
    sup = _sup(tmp_path)
    sup.control_generation = 4
    assert sup.adopt_server_exam("IN_EXAM", 3) is False
    assert sup.desired_lifecycle_state is not LifecycleState.IN_EXAM
