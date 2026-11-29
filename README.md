# Phone-Proctor

Phone-Proctor provides a staff console, an installed candidate exam app, and an Android companion. The candidate app loads the paper in its restricted exam window. An authorized invigilator can view consented display and camera feeds alongside local AI observations. A paired Android phone can submit verified camera snapshots while the session is active.

The public site is at [mpratyush54.github.io/Phone-Proctor](https://mpratyush54.github.io/Phone-Proctor/) (source in [site/](site/README.md)).

## Local preview

On Windows with Node.js 22 and PowerShell 7:

```powershell
npm run dev
```

Open the [product landing page](http://127.0.0.1:8080/) for the workflow and workspace links. Open the [observation demo](http://127.0.0.1:8080/demo/observation) to try the live desk with simulated sessions. For the [staff console](http://127.0.0.1:8080/exams), select **Open development workspace** on the sign-in page. The command starts a private PostgreSQL instance on loopback and applies migrations. Stop the preview with `npm run stop`. The database and evidence stay under `.local/`. Keep `server/.env` available to decrypt this workspace after a restart.

Staff configure the paper under **Exam setup → Assessment** and issue a laptop token and a separate candidate code. Students enter both in the installed app. Open the exam and select **Start live viewing** on the candidate wall. See [assessment operations](docs/assessment-operations.md) for the workflow and [desktop deployment](docs/managed-desktop.md) for installers and managed-device setup.

On Linux or macOS, start PostgreSQL with `docker compose -f infra/docker-compose.yml up -d postgres`, set `DATABASE_URL`, then run `npm --prefix server ci`, `npm --prefix admin ci`, `npm run build`, and `npm --prefix server start`.

The development account is for synthetic data. Real exam use requires institutional sign-in and the controls in [release readiness](docs/release-readiness.md). Exam owners should read [detection limits](docs/detection-limits.md): what client-side capture cannot prove, the thresholds in use and the recommended mitigations.

## Candidate laptop

Students use a Windows setup executable or a macOS disk image supplied by the institution. For a source preview on the development workstation, run the following after starting the control plane.

```powershell
python -m pip install -r requirements-desktop.txt
python -m agent.desktop_client --development
```

The desktop app opens the camera after an authorized start and releases it on pause, end, or disconnect. An invigilator starts or stops live viewing independently. The app offers **Reconnect to my exam**, and staff authorize recovery after an interrupted active session.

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
