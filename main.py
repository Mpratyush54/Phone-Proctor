"""Single application entry point. Capabilities require explicit local consent."""
from __future__ import annotations

import os
import sys

from agent.consent import ConsentGate, ConsentRecord, Readiness
from agent.product_mode import ProductMode, current_mode


def main() -> int:
    if current_mode() is ProductMode.PRODUCT:
        from agent.bootstrap import cli
        return cli()

    consent = ConsentRecord.from_dict({
        "camera": os.environ.get("PHONE_PROCTOR_CONSENT_CAMERA", "0") == "1",
        "microphone": os.environ.get("PHONE_PROCTOR_CONSENT_MIC", "0") == "1",
        "screen": os.environ.get("PHONE_PROCTOR_CONSENT_SCREEN", "0") == "1",
        "keystrokes": os.environ.get("PHONE_PROCTOR_CONSENT_KEYS", "0") == "1",
        "network_monitor": os.environ.get("PHONE_PROCTOR_CONSENT_NET", "0") == "1",
    })
    decision = ConsentGate().evaluate(consent)
    if decision.readiness is Readiness.BLOCKED:
        raise PermissionError("Camera consent is required. Set PHONE_PROCTOR_CONSENT_CAMERA=1 only after the candidate explicitly agrees. No monitoring was started.")
    if os.environ.get("PHONE_PROCTOR_WAIT_EXAM_START", "0") == "1":
        raise RuntimeError("Local UI has no authenticated controller transport. Use local mode without WAIT_EXAM_START for deliberate local testing.")

    # Heavy imports happen only after consent, and only in explicit local mode.
    from network.server import ProctorServer
    from utils.logger import EventLogger
    from screen.safe_browser import run_browser_app
    from screen.proctor_thread import ProctorThread
    from analysis.session_analyzer import SessionAnalyzer

    server = ProctorServer(port=5000)
    logger = EventLogger()
    proctor = ProctorThread(server=server, dev_mode=False, logger=logger)
    proctor.consent_decision = decision
    app, window = run_browser_app()
    proctor.image_update.connect(window.update_camera_feed)
    proctor.phone_update.connect(window.update_phone_feed)
    proctor.gaze_update.connect(window.update_gaze_viz)
    proctor.status_update.connect(window.update_status_signal)
    try:
        server.start()
        proctor.start()
        exit_code = app.exec_()
    except KeyboardInterrupt:
        exit_code = 0
    finally:
        proctor.stop()
        server.stop()
    SessionAnalyzer(logger.session_dir).analyze()
    return exit_code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (PermissionError, ValueError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
