# Phone-Proctor console design language

The supplied Attio references establish the visual direction: white workspace surfaces, a pale gray navigation rail, quiet dividers, restrained blue actions, generous whitespace, and a compact mobile navigation drawer. Phone-Proctor keeps its own identity and exam vocabulary.

## Foundations

| Role | Token | Use |
| --- | --- | --- |
| Workspace | #FFFFFF | Main surface and forms |
| Navigation | #FAFAFA | Fixed desktop sidebar and mobile drawer |
| Primary text | #25272B | Headings and actions |
| Secondary text | #727986 | Descriptions, labels, service metadata |
| Divider | #EBECED | Sections and table structure |
| Action | #2868E8 | One principal action per context |
| Success | #367453 on #F0F8F4 | Verified or acknowledged states |
| Attention | #896A30 on #FDF9F0 | Pending, degraded, unconfigured |
| Failure | #9D4D4D on #FCF2F2 | Expired, rejected, offline |

Typography uses native Segoe UI/system sans for interface text and Cascadia Code/Consolas for IDs and evidence metadata. Main headings use a restrained 27–29px scale; headings, primary actions, and record names carry the strongest contrast. Icons use one consistent 24-unit, 1.65-stroke SVG system.

Spacing follows 4/8/12/16/24/32px intervals. Panels use 7–9px corners and fine borders. The desktop rail is 238px; it becomes a modal navigation drawer below 650px. No remote font or asset dependency is required.

The signature is the session state rail: **requested state** and **device state** are separate, because an accepted command does not prove that a device applied it.

## State contract

| Surface | Explicit states and behavior |
| --- | --- |
| Authentication | Checking access, authenticated, signed out, expired, service error, retry, restricted role. Institutional sign-in and local development login are named separately. |
| Lists | Loading, empty, search has no results, loaded, failed/retry. Counts come from authorized server data. |
| Connectivity | Network unavailable is visible globally. The exam stream separately reports connecting, connected, and reconnecting; last received data is labeled during reconnect. |
| Draft forms | Unsaved, saving, saved, conflict, validation failure. Leaving or reloading requires an explicit discard. |
| Policy | Every known capability has enabled/disabled text. Saves carry the version in If-Match. Enrollment cannot open while policy edits are unsaved. An opened policy is locked. |
| Roster | Header/field/duplicate/import-size validation occurs before sending. Partial server rejections are reported. Enrollment tokens are single use and appear only in the current view. |
| Commands | Confirmation precedes session changes. Accepted/dispatched/acknowledged/failed/expired/superseded receipts are distinct from device lifecycle. Retry keeps the request key until the server responds. |
| Recovery | A restarted active device requires an explicit recovery authorization tied to the current control generation. |
| Claims | Active owner and expiration are visible. Renewal is explicit. |
| Findings | Observations are provisional, with a human-review explanation. Empty and failed finding lists are distinct. |
| Appeals | Reviewer independence is validated; preservation and appeal requests require confirmation. Recent verification is exposed for sensitive preservation actions. |
| Phone pairing | Issue, single-use code, five-minute expiration countdown, hidden code, revoke pending/success/failure, ended-session disabled. The server address is editable for a reachable HTTPS deployment. |
| Evidence | Checking media, no verified snapshot, verified snapshot with received time, request failure, image decode failure, manual refresh. No fabricated live thumbnails are displayed. |
| System health | Service-provided status is visible. Temporary memory, unconfigured, degraded, and unavailable statuses are never rendered as healthy. |
| Navigation | Unknown URL, forbidden workspace, mobile drawer open/closed. Closed mobile navigation is inert; focus is restored after close/Escape. |

Frontend permission checks guide the interface. The server remains authoritative for membership, CSRF, step-up, tenant boundaries, immutable policies, and lifecycle transitions.

## Validation

The console build includes TypeScript checking. Unit coverage exercises CSV parsing, malformed/duplicate/oversized imports, foreign-exam stream deltas, cursor gaps, new-session resnapshot, and immutable snapshot updates.

Browser validation against the real local API covered institutional/local login presentation, draft creation, unsaved navigation protection, policy save/lock, quoted CSV roster import, enrollment, authenticated session deep links, pairing issue/revoke, and mobile navigation/focus. Screenshots were inspected at 1440px and 390px. The QA exam is clearly labeled **UI QA — No real exam**; it contains no real candidate data.
