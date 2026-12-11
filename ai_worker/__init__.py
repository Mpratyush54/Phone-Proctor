"""Server-side AI worker (zero-trust plan, #99).

Joins an exam's LiveKit room as a hidden, subscribe-only participant, samples every
candidate's tracks and runs cheap Tier 0 checks: face count on the laptop camera, the
rotating screen code seen by the phone's main view (its front camera), phone placement changes and voice
activity. It only reports findings with evidence pointers to the control plane; it never
decides an outcome. A person always decides.

    python -m ai_worker --exam <exam id>
"""

DETECTOR_VERSION = "0.1.0"
