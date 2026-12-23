# Running-app and device audit (desktop)

Parity with the original Python app on `master` (network/advanced_monitor.py, screen/proctor_thread.py,
screen/hardware_monitor.py, screen/monitor_check.py, network/integrity_monitor.py). The audit
collects facts on the candidate's laptop and reports them as `INTEGRITY_HINT` fields; the server
turns them into review findings. Nothing on the laptop blocks, kills or decides anything.

## Where it lives

| Part | Code |
| --- | --- |
| Collection (processes, signatures, block list, connections, devices, displays) | `desktop/crates/pp-sysaudit` |
| Hint fields built from the facts | `desktop/crates/pp-core/src/audit.rs` (`hint_fields`), called by `integrity::snapshot` |
| Sampling: every 15 s while the exam runs and the candidate agreed, sent on change and at least once a minute | `desktop/crates/pp-core/src/gateway.rs` (`poll_integrity`) |
| What the server keeps, findings, queue | `server/src/signals.ts` (`prepareIntegrityHint`, `noteIntegrityHint`), `server/src/triage.ts` |
| Consent | `laptop.integrity.v2` in `server/consent/notices.v5.json` |

`pp_sysaudit::processes(verify)`, `blocked_apps()`, `lineage()` and `classify()` are the shared API
for other parts of the app (for example the lockdown's "close other apps" screen).

## Hint fields

| Field | Value | Finding |
| --- | --- | --- |
| `display_targets` | active display outputs (a mirrored display counts) | `MULTI_MONITOR` (with `monitor_count`) |
| `untrusted_processes` | up to 20 rows `{name, status: unsigned \| invalid \| untrusted_signer, signer?, location}` | `UNSIGNED_APP` for `unsigned` or `invalid` (queues a medium item at once) |
| `blocked_apps` | up to 20 rows `{name, category: browser \| chat \| ai \| remote \| recorder \| vm, has_window, connections?}` | `BLOCKED_APP` (chat, ai, recorder; a browser with a window; queues at once), `REMOTE_CONTROL` (remote), `VM` (vm) |
| `script_engines` | names (cmd, PowerShell, script hosts, AutoHotkey…) other than a shell that started the app | `SCRIPT_ENGINE` (queues at once) |
| `remote_connections` | `{process, port, protocol, direction}` on 3389, 5900/5901, 5938, 6568/7070; no addresses | `REMOTE_CONTROL` |
| `audio_devices` | `{name, kind: bluetooth \| virtual \| loopback}`, active endpoints only | `AUDIO_DEVICE` |
| `capture_devices` | capture card names | `CAPTURE_DEVICE` |
| `usb_storage` | USB and removable drive names | `USB_STORAGE` |
| `process_summary` | counts by signature state (not compared for changes) | none |

A probe that fails reports `"unknown"` and an entry in `errors`, never a clean value.

## Signatures

Windows: `WinVerifyTrust` on the file (no UI, no revocation fetch, cached URLs only), then the
Windows catalogs (inbox binaries); MSIX packages installed under WindowsApps/SystemApps count as
signed by the package publisher. Processes the app may not open (services, elevated apps) get their
image path from `SystemProcessIdInformation`. Results are cached per (path, size, modified time).
macOS: `codesign -dvv` / `--verify --strict`; ad-hoc signatures count as unsigned. Linux: `unknown`.

A signer is trusted when its name starts with one of `TRUSTED_SIGNERS` (master's list plus chip
makers and Apple).

## Privacy

Reported: the app name, its publisher, its signature state and the **kind** of folder it runs from
(`system`, `program_files`, `packaged`, `temp`, `user_profile`, `removable`, `network`, `other`).
Never reported: paths, window titles, window or file contents, addresses. The audit fields are kept
by the server only after a yes to `laptop.integrity.v2`; an older client that shows
`laptop.integrity.v1` (still accepted) keeps only the original hints, and the audit fields are dropped
on arrival.

## Not ported from master, on purpose

- Packet sniffing (scapy), DNS query logging and "top talkers": replaced by the network lock's
  allow-list and the OS byte counters (`NETWORK_DATA_SPIKE`); reading traffic is not proportionate.
- Window-title focus checks: replaced by `EXAM_WINDOW_LEFT` and the lockdown; titles are never read.
- A generic USB HID (keyboard) check: master only listed USB storage, which is ported.
