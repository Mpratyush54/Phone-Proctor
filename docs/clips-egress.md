# Evidence clips with LiveKit egress (#107)

Phone-Proctor keeps three kinds of recorded evidence (what candidates are told: `server/consent/notices.v2.json`):

| Evidence | Recorded by | Needs |
| --- | --- | --- |
| Flag still: the frame that raised a finding | AI worker (`ai_worker/stills.py`) → `POST /exams/:id/worker/stills` (`server/src/stills.ts`) | `EVIDENCE_DIR` |
| Flag clip: each live camera (and the laptop microphone for a speech flag) from the flag, usually 30 s, at most 2 min | Control plane (`server/src/clips.ts`) with LiveKit Track Egress | `CLIPS_ENABLED=true`, LiveKit egress, Redis, a shared volume |
| Check video: the room scan, desk check, ear check, phone placement and ID check | Same as flag clips | Same |

Stills work wherever the AI worker and `EVIDENCE_DIR` are configured. Clips and check videos need
the LiveKit egress service, which this document covers.

## Clips start at the flag

LiveKit egress records from the moment it starts; it cannot record the past. A pre-roll ("10 s
before the flag") would need a rolling egress per track for every candidate for the whole exam,
with old segments deleted continuously. We do not do that:

- **Privacy:** it records every candidate all the time, which the consent notices rule out ("live
  video is not recorded, except ...").
- **Cost:** one running egress per track. A 300-candidate exam with a webcam and two phone cameras
  each is about 900 concurrent track egresses, plus continuous segment writes and deletes. A Track
  Egress (no transcoding) is light, but at that count it still needs several egress instances and
  steady disk I/O, for evidence that is used for a few percent of candidates.

So a flag clip starts when the queue item opens (within about two seconds of the flag reaching the
control plane) and shows what follows. The console says so next to every flag clip: "Clips start
when the flag is raised. Nothing before the flag is recorded." The flag still is the "moment of"
evidence.

## How it works

1. The server tick (`planClips`, inside the durable checkpoint) sees a new open alert, or a recorded
   check in progress, and creates clip jobs: one per live track (track SIDs come from the signed
   LiveKit webhooks). Screen shares are never recorded.
2. Beside the tick (`processClips`, outside any transaction, like LiveKit evictions) the control
   plane calls `StartTrackEgress` (Twirp, `POST {LIVEKIT_API_URL}/twirp/livekit.Egress/StartTrackEgress`,
   token with `video.roomRecord`) with a file path on the shared volume named after the job, and
   `StopEgress` at the planned end. A later flag on a recording track moves the end (at most 2 min
   per clip); a check clip ends 2 s after the check window closes (at most 3 min).
3. The result comes from the signed LiveKit webhook (`egress_updated`, `egress_ended`, the same
   endpoint as the room webhooks) or, if no webhook arrives, from polling `ListEgress`.
4. The control plane reads the output file from `EGRESS_OUTPUT_DIR`: only a file named after the
   job, at most 64 MB, with an MP4, WebM or Ogg signature. It encrypts it into the evidence store
   (AES-256-GCM, evidence key), records it as evidence of the session (`purpose: clip`), links it to
   the queue items or the check, and deletes the plaintext file. A failed or cancelled egress has
   every file named after its job deleted.
5. Staff play clips at `GET /api/v1/media/:id/clip` (Range supported). While the exam is open, staff
   who may watch it live on that exam can play its clips; afterwards only `media.read` with a recent
   step-up (reviewers). Each play is one access-log entry (`evidence.clip_view`).

Retention, legal hold, erasure and export treat clips like any other evidence of the session
(`docs/privacy.md`). Erasure and the retention job stop recordings still running and discard their
output. Limits: at most `CLIPS_PER_SESSION_HOUR` (default 30) track clips per candidate per hour;
later flags keep their stills.

## Deployment

LiveKit egress is a separate service. It talks to the LiveKit server through Redis, so the LiveKit
server needs Redis too. Track Egress does not use Chrome; Room Composite (not used here) does.

`infra/egress/docker-compose.yml` runs Redis and egress next to an existing LiveKit server:

```sh
cd infra/egress
cp egress.example.yaml egress.yaml        # set api_key, api_secret and ws_url
docker compose up -d
```

1. **LiveKit server:** add Redis to its config and restart it (egress jobs are dispatched through Redis):

   ```yaml
   redis:
     address: redis:6379        # the Redis from infra/egress, or your managed Redis
   webhook:
     api_key: <LIVEKIT_API_KEY>
     urls: ["https://<control-plane>/api/v1/media/livekit-webhook"]   # already set for stream health
   ```

2. **Shared volume:** egress writes to `/out` in its container; the control plane must see the same
   directory (`EGRESS_OUTPUT_DIR`) and be able to read and delete files in it. In the compose file it
   is the `egress-out` volume; with a control plane outside Docker, bind-mount a host directory
   instead. Keep it on the same host or a private network share, readable only by the egress and
   control-plane users: files sit there unencrypted for the seconds between the end of a recording
   and their encryption. Do not use a world-readable or backed-up path.

3. **Control plane environment:**

   ```sh
   CLIPS_ENABLED=true
   EGRESS_OUTPUT_DIR=/srv/phone-proctor/egress-out   # the control plane's path to the shared volume
   EGRESS_FILE_PREFIX=/out                           # the same directory as egress sees it
   CLIP_SECONDS=30                                   # 5-120, flag clip length from the flag
   CHECK_CLIP_MAX_SECONDS=180                        # longest check video
   CLIPS_PER_SESSION_HOUR=30
   # also required: EVIDENCE_DIR, LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET (LIVEKIT_API_URL if the API is not at LIVEKIT_URL)
   ```

   The server refuses to start with `CLIPS_ENABLED=true` and no absolute `EGRESS_OUTPUT_DIR` or no
   LiveKit settings. With `EVIDENCE_DIR` unset, clips stay off.

4. **Sizing:** one Track Egress per recorded track, for 30 s to 2 min. A burst of flags in a large
   exam can start dozens at once; LiveKit's guidance for egress instances applies (CPU and memory
   per concurrent egress). Watch `clips.failed` audit entries with `not_started` (no egress
   capacity) and the evidence-store quota (`EVIDENCE_QUOTA_BYTES`, `EVIDENCE_QUOTA_BYTES_PER_ORG`):
   a 30 s 720p webcam clip is a few MB.

5. **Check:** open the queue after an alert: each flag clip shows "Starting the recording…",
   "Recording…", "Saving the recording…", then a player. "Could not be recorded (recording service
   unavailable)" means `StartTrackEgress` kept failing until the clip's time had passed (egress down,
   Redis not configured on the LiveKit server, or no capacity).

## Testing

- `server/tests/clips.test.ts` drives the whole flow against an egress test double that writes files
  into a temporary shared directory: planning, start/stop timing, retries, webhook and polling
  results, file checks, encryption, linking, playback authorization and Range, erasure, export and
  retention, and the server worker loop. The LiveKit Twirp client is tested against a fake `fetch`
  (request shape, token grant, both JSON spellings of the result).
- Not run here: a real egress. LiveKit egress is Linux-only (GStreamer, and Chrome for composite) and
  has no Windows build; the development machine this was built on has no Docker. To try it for real,
  run `infra/egress` on Linux with Docker against the LiveKit server, set the variables above and
  raise a flag (for example with the AI worker test scenario in `tests/test_ai_worker_livekit.py`).
- Stills are verified end to end against a real LiveKit server: `PROCTOR_TEST_LIVEKIT=1 pytest
  tests/test_ai_worker_livekit.py -k absent_face` checks that the queue item carries the stills of
  both flags and that the thumbnail route serves them.
