"""Integration fixture. Uses the real agent transport and never opens a camera."""
import asyncio
import base64
import os
from pathlib import Path

import requests

from agent.bootstrap import build_runtime, parse_args
from agent.credential_store import CredentialStore
from agent.remote import RemoteAgent, WorkspacePresence, fetch_candidate_handoff, load_credentials, signed_in_enrollment


class FixtureCamera:
    running = False

    def start(self):
        self.running = True

    def sample(self):
        assert self.running, "the stopped camera was sampled"
        return {"event_type": "CAMERA_OBSERVATION", "face_count": 1, "method": "integration-fixture"}

    def stop(self):
        self.running = False

    def preview(self):
        return camera_preview if self.running else None


args = parse_args()
runtime = build_runtime(args)
try:
    store = CredentialStore(runtime.wal.path.parent.parent / "credentials.json")
    user_id = os.environ.get("PROCTOR_FIXTURE_USER_ID")
    if user_id and store.load() is None:
        # Sign in with User ID and password as the desktop app does (the laptop token path is the other branch).
        signed = signed_in_enrollment(args.api, user_id, os.environ["PROCTOR_FIXTURE_PASSWORD"], None, known_exams=[], saved=lambda _: None)
        store.save({**signed["record"], "api_origin": args.api.rstrip("/"), "gateway_url": runtime.gateway})
    credentials = load_credentials(runtime, args.api, store)
    if os.environ.get("PROCTOR_FIXTURE_HANDOFF"):
        # The app hands its exam page a one-time sign-in; the test redeems it as the page would.
        Path(os.environ["PROCTOR_FIXTURE_HANDOFF"]).write_text(fetch_candidate_handoff(args.api, credentials) or "", encoding="utf-8")
    camera_preview = base64.b64decode(os.environ["PROCTOR_FIXTURE_CAMERA"])
    screen_preview = base64.b64decode(os.environ["PROCTOR_FIXTURE_SCREEN"])
    response = requests.post(args.api + f"/api/v1/desktop/{credentials['session_id']}/open", headers={
        "Authorization": "Bearer " + credentials["refresh_token"],
        "X-Device-Credential-Id": credentials["device_credential_id"],
    }, timeout=5)
    response.raise_for_status()
    Path(os.environ["PROCTOR_FIXTURE_PROOF"]).write_text(response.json()["desktop_proof"], encoding="utf-8")
    extra_display = Path(os.environ["PROCTOR_FIXTURE_EXTRA_DISPLAY"])
    background = Path(os.environ["PROCTOR_FIXTURE_BACKGROUND"])
    workspace = WorkspacePresence()

    async def track_window():
        while True:
            workspace.update(not background.exists())
            await asyncio.sleep(0.025)

    async def run():
        workspace.update(not background.exists())
        window = asyncio.create_task(track_window())
        try:
            await RemoteAgent(runtime, credentials, sensor_factory=FixtureCamera, sample_interval=0.2,
                              desktop=True, screen_capture=lambda _detail: screen_preview,
                              single_display=lambda: not extra_display.exists(), workspace=workspace).run()
        finally:
            window.cancel()

    asyncio.run(run())
finally:
    runtime.close()
