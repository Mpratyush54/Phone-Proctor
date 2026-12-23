# Managed candidate desktop

Students install one app and use it for enrollment, consent, the exam, and submission. The app restricts its embedded browser to the institution’s candidate page, candidate API and application assets. It rejects browser permissions, other origins, downloads, pop-ups, selected files and invalid TLS certificates. The paper and every candidate API request require a server-issued proof bound to that candidate’s laptop credential. The development installer connects only to the loopback preview.

The exam window must be full-screen and in the foreground. Switching away hides the paper and suspends an active session. Returning reloads the workspace after the gateway acknowledges the interruption. An invigilator must authorize resuming an active exam once the laptop is ready again. Saved answers stay with the attempt. A draft that the server has yet to acknowledge may need to be reentered. Issuing a replacement candidate code signs out the previous browser session without deleting saved answers. Candidates who sign in with User ID and password need no candidate code: the app hands its exam page a one-time sign-in bound to the enrolled laptop (see [candidate sign-in](assessment-operations.md#candidate-sign-in)). On a managed computer the sign-in also records the institution certificate fingerprint, as a laptop token does.

## Windows exam lockdown

With the exam policy's `lockdown` on (the default for new exams; **Lock the laptop during the exam (Windows)** in exam setup) the Windows app locks the laptop to the exam window while the exam runs: it blocks the shortcuts that leave the window, keeps it on top and brings it back, and reports attempts to staff. It needs no administrator rights and changes no system setting, so it also works on a candidate's own laptop. It is released on pause, end, removal from the exam, closing the app, a lost connection beyond 30 s and an app that stops responding. Ctrl+Alt+Del cannot be blocked by any app and is reported instead; see [the Windows laptop lock](detection-limits.md#the-windows-laptop-lock) for what it can and cannot stop. Narrator, Magnifier and the On-Screen Keyboard stay available; an exam policy can narrow that with `lockdown_assistive` (`["narrator", "magnifier", "on_screen_keyboard"]`, all three when absent). Other assistive technology that relies on a Win+ shortcut or on its own window taking the focus needs a managed computer with the Assigned Access setup below and the tool on its allow list. macOS is not locked: the app keeps its leave detection. The lock is being built into the Rust + Tauri candidate app; the current Python app does not lock yet.

## Institution deployment

1. Put the public HTTPS origin and its `/agent` WSS path behind a TLS ingress. Use the institution’s device CA and verify the certificate on the enrollment, desktop, candidate and agent routes. Keep the API and gateway listeners private. Configure revocation checks for the issued certificates.
2. Provision a distinct certificate and private key per managed computer named `device.crt` and `device.key` at the build’s configured device certificate directory. Protect the certificate and key files with the institution’s endpoint policies. The ingress writes `X-Desktop-Client-Fingerprint` and `X-Desktop-Gateway-Key` itself. Use a random `DESKTOP_GATEWAY_KEY` of at least 32 characters and inject it into both the private ingress configuration and the control plane. Strip both headers on public routes. The API rejects reusing a laptop enrollment with a different device certificate. [Ingress example](../infra/managed-desktop.nginx.conf.example)
3. Build the candidate package on Windows or macOS with Python 3.12, `requirements-desktop.txt`, and `tools/build-desktop.py`. Use an absolute managed certificate path. Windows also needs Inno Setup. Run `python tools/build-desktop.py --help` for the arguments. The package includes its Python runtime. Use the desktop package workflow for target-OS builds. Keep signing credentials in the institution’s build environment and outside the repository.
4. Authenticode-sign the Windows app and installer. Distribute under Program Files with write access restricted to administrators. Qualify an Assigned Access restricted experience or Shell Launcher and application allowlisting for the approved executable and its Qt helper processes. Test the managed sign-in, allowed accessibility tools, device recovery, and permitted exit path. [Microsoft kiosk configuration](https://learn.microsoft.com/windows/configuration/kiosk)
5. On macOS sign the bundle with Developer ID and an approved `--osx-entitlements` file. Verify the signed WebEngine helper and camera access before notarizing, stapling and deploying the disk image through device management. Apple Automatic Assessment Configuration requires a native assessment integration and an Apple-approved entitlement. Use the institution’s managed device restriction policy until that integration and its effect on display sharing are qualified. [Qt WebEngine deployment](https://doc.qt.io/qt-6/qtwebengine-deploying.html) · [Apple assessment mode](https://support.apple.com/en-us/101976)

Certificate possession authenticates a managed computer. Enforcing which software can run on that computer requires endpoint controls and a non-administrator exam account. The Windows preview is unsigned and intended for local testing. macOS package generation requires a macOS host. Test each signed installer and its camera, display, input, accessibility, reconnect, and permission paths on the managed fleet before distribution.

## Network lock (Windows)

The exam setting **Block other internet access on the laptop during the exam (Windows)** (policy
`network_lock_required`, on by default for new exams) blocks every other app's internet traffic on
the laptop while the exam runs. The Windows installer, which runs as administrator once, registers a
system service, **Phone-Proctor Network Lock** (LocalSystem, automatic start). The exam app runs
without administrator rights and asks the service over a local named pipe, open only to the
signed-in user, to apply or lift the block. Status (Nov 2026): the service ships with the new
desktop app; the server side is in place.

- **What is allowed while the exam runs:** the exam server (API origin and the `/agent` gateway),
  the live-video (LiveKit) server named in the media token, DNS lookups for those names, the
  computer's own loopback, and DHCP. Everything else, in and out, for every app, is blocked. The
  filters live in a dynamic Windows Filtering Platform session owned by the service, so Windows
  removes them if the service stops or crashes.
- **When it is lifted:** pause, end, removal of the candidate, the app closing or crashing, no
  heartbeat from the app for 15 s, the service stopping, shutdown, and at every Windows start.
- **Recovery:** if a laptop ever has no internet after an exam, restart it, or run as administrator
  `sc stop "PhoneProctorNetLock"` (removing the service's filters), or
  `"C:\Program Files\Phone-Proctor Exam\netlock-service.exe" --release` which deletes any filter in the
  Phone-Proctor sublayer even when the service is not running. Uninstalling the app does the same.
- **What staff see:** the lock engaged, lifted, failed, unavailable or removed during the exam is in
  the candidate's timeline; removal is a high-priority alert ("Laptop's internet block was removed
  during the exam"), a lock that should be on and is not a medium one.
- **Linux and macOS:** the same service (`netlock-service`) uses an nftables table on Linux
  (installed by the `.deb` as the systemd unit `phone-proctor-netlock`; recovery
  `sudo systemctl stop phone-proctor-netlock` or `sudo netlock-service --release`) and a pf anchor
  on macOS (registered with `sudo ".../Contents/MacOS/netlock-service" --install` from device
  management; recovery `sudo pfctl -a com.apple/250.PhoneProctorNetLock -F all`). macOS is not yet
  tested on a real Mac.
- **Without the installer** (a source run, a laptop without the service): the exam app
  reports that the lock is unavailable. With the setting on, that laptop cannot start; turn the
  setting off for exams on macOS or bring-your-own laptops without the installer. A development
  build talking to a development server is exempt.

Keep the exam account a standard (non-administrator) account: an administrator can stop the service.
It is reported, but not prevented. See [detection limits](detection-limits.md#internet-access-and-the-phone-hotspot).

**Phone hotspot (optional):** **Require the laptop to use the phone's hotspot** (policy
`hotspot_required`, off by default) refuses the start until the laptop is confirmed on the paired
phone's Wi-Fi hotspot and raises review items for leaving it, other devices joining it and sustained
data spikes. Read the limits before turning it on: many Android phones cannot tell the app their
hotspot's name.

## Live viewing and capacity

The candidate wall displays screen and webcam frames and the latest consented phone snapshot together for up to 100 candidates. Laptop previews target roughly one refresh every six seconds. Enlarging a seat keeps the rest of the wall active. Phone tiles show how old the snapshot is and flag stale images. The previews are refreshed images without audio. Laptop preview capture requires consent, an active exam, and an authorized invigilator viewing the wall. Switching away, disconnecting, pausing, and ending remove live preview access. Laptop preview frames expire in memory, while phone snapshots use the evidence store. The audit records who opened live viewing.

For production assessments, start live viewing over every candidate being started or resumed. The wall covers up to 100 sessions. When there is no authorized live desk covering a candidate, the server withholds questions and rejects answer edits. Saved work stays available and the server timer continues. For screen-enabled exams, connecting a second display suspends observation even when no one is viewing the screen. After restoring one display, staff must authorize recovery.

Capacity depends on exam concurrency, connection quality, and the number of simultaneous proctors. Validate 50- and 100-seat exams with realistic uploads and reconnects before a real cohort. Keep active student load inside the measured capacity and allocate enough human invigilators to respond to exceptions.
