from agent.remote import WorkspacePresence


def test_returning_after_brief_focus_loss_requires_the_current_acknowledgment():
    workspace = WorkspacePresence()
    assert not workspace.ready()
    workspace.update(True)
    assert workspace.ready()

    workspace.update(False)
    first_loss = workspace.snapshot()[1]
    workspace.update(True)
    workspace.update(False)
    workspace.update(True)
    second_loss = workspace.snapshot()[1]
    assert second_loss > first_loss

    workspace.confirm(first_loss)
    assert not workspace.ready()
    workspace.confirm(second_loss)
    assert workspace.ready()


def test_lost_transport_invalidates_foreground_until_acknowledged():
    workspace = WorkspacePresence()
    workspace.update(True)
    workspace.interrupt()
    present, revision = workspace.snapshot()
    assert present
    assert not workspace.ready()
    workspace.confirm(revision)
    assert workspace.ready()
