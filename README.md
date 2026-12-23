# Phone-Proctor

Phone-Proctor provides a staff console, an installed candidate exam app, and an Android companion. The candidate app loads the paper in its restricted exam window. An authorized invigilator can view consented display and camera feeds alongside local AI observations. A paired Android phone can submit verified camera snapshots while the session is active.

The public site is at [mpratyush54.github.io/Phone-Proctor](https://mpratyush54.github.io/Phone-Proctor/) (source in [site/](site/README.md)).

## Local preview

On Windows with Node.js 22 and PowerShell 7:

```powershell
npm run dev
```

Open the [product landing page](http://127.0.0.1:8080/) for the workflow and workspace links. Open the [observation demo](http://127.0.0.1:8080/demo/observation) to try the live desk with simulated sessions. For the [staff console](http://127.0.0.1:8080/exams), select **Open development workspace** on the sign-in page. The command starts a private PostgreSQL instance on loopback and applies migrations. Stop the preview with `npm run stop`. The database and evidence stay under `.local/`. Keep `server/.env` available to decrypt this workspace after a restart.

Staff configure the paper under **Exam setup → Assessment**, then select **Generate sign-in details** on the candidate roster and hand each student their slip. Students sign in to the installed app with that User ID and password; the exam page opens already signed in. Open the exam and select **Start live viewing** on the candidate wall. See [assessment operations](docs/assessment-operations.md) for the workflow and [desktop deployment](docs/managed-desktop.md) for installers and managed-device setup.

On Linux or macOS, start PostgreSQL with `docker compose -f infra/docker-compose.yml up -d postgres`, set `DATABASE_URL`, then run `npm --prefix server ci`, `npm --prefix admin ci`, `npm run build`, and `npm --prefix server start`.

The development account is for synthetic data. Real exam use requires institutional sign-in and the controls in [release readiness](docs/release-readiness.md). Exam owners should read [detection limits](docs/detection-limits.md): what client-side capture cannot prove, the thresholds in use and the recommended mitigations.

## Candidate laptop

Students use a Windows setup executable or a macOS disk image supplied by the institution. For a source preview on the development workstation, run the following after starting the control plane.

```powershell
python -m pip install -r requirements-desktop.txt
python -m agent.desktop_client --development
```

The candidate signs in with the **User ID** (their roster ID, such as a roll number) and the **password** on the sign-in slip from their institution (8 letters and numbers like `K7QM-3XHP`; capitals, spaces and dashes don't matter). The first sign-in connects that laptop to the exam, and the exam page inside the app opens already signed in: there is no code to type on it. If more than one exam is open for the candidate, the app asks which one. Staff generate, reset and print sign-in details on **Exam setup → Candidate roster**; laptop tokens and candidate codes remain under **Other ways to connect** for managed deployments. See [candidate sign-in](docs/assessment-operations.md#candidate-sign-in).

**Phone.** When the exam policy uses the phone camera (`phone_evidence`), the exam cannot start until the candidate's phone is paired and talking to the server: the console does not offer the candidate for **Start** and a start is refused with **Phone not paired**. The laptop gets its own pairing code and QR code for the Phone Proctor app (`POST /api/v1/desktop/{id}/phone-pairing`) and follows the phone's state (`GET /api/v1/desktop/{id}/phone`); the pairing step in the desktop app arrives with the new desktop app. Until then staff show the pairing QR code from the session page in the console. Set `PUBLIC_API_ORIGIN` on the server (the same address as the console's `VITE_PUBLIC_API_ORIGIN`) so the code points phones at an address they can reach. See [pairing the phone from the laptop](docs/assessment-operations.md#pairing-the-phone-from-the-laptop).

When the exam policy's laptop lock is on (the default), the Windows app keeps the candidate in the exam window while the exam runs and reports attempts to leave; pausing or ending the exam releases it (being built into the Rust + Tauri app; see [the Windows laptop lock](docs/detection-limits.md#the-windows-laptop-lock)).

The desktop app opens the camera after an authorized start and releases it on pause, end, or disconnect. An invigilator starts or stops live viewing independently. The app offers **Reconnect to my exam**, and staff authorize recovery after an interrupted active session.

New exams block every other app's internet access on Windows laptops while the exam runs (the lock service comes with the new desktop app; the server side is in place) (**Block other internet access on the laptop during the exam (Windows)**); a laptop that cannot apply the block cannot start, and staff are alerted if the block is removed. Exams can also require the laptop to use the phone's hotspot. See [managed desktop](docs/managed-desktop.md#network-lock-windows) and [detection limits](docs/detection-limits.md#internet-access-and-the-phone-hotspot).

Production mode requires HTTPS, WSS, and an institution-issued device certificate. The [Android companion repository](https://github.com/Mpratyush54/exam-protector-mobile) contains its native build and setup instructions.

## Releases and deployment

Versions, container images, desktop installers and GitHub Releases are produced by the Release workflow; staging and production are deployed (and rolled back) by the Deploy workflow. See [releasing and deploying](docs/releasing.md) for how to cut a release, the secrets to configure and what is still manual.

## Verification

```powershell
npm test
npm run build
$env:PROCTOR_TEST_PYTHON = (Get-Command python).Source
npm run test:integration
python -m pytest
```

The integration command uses a disposable PostgreSQL database. With `PROCTOR_TEST_PYTHON`, it runs the real laptop transport with injected camera and display frames and checks live viewing, phone snapshots, pause, restart, recovery, and end. See the [console design language](admin/DESIGN.md) and [release readiness](docs/release-readiness.md).
