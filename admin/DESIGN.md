# Phone-Proctor console design language

This file is the source of truth for the console's look. Tokens live in `src/styles.css` (`:root`, plus a dark theme under `prefers-color-scheme: dark` and `[data-theme="dark"]`). Component and page CSS must use tokens, never hex literals.

## Direction

Calm, quiet, and dense where it matters. The visual references are modern CRM workspaces (Attio screens captured from Mobbin): white surfaces, a pale grey sidebar, hairline borders instead of shadows, an Inter-like sans, one restrained blue for primary actions, quiet greys and generous whitespace. Phone-Proctor keeps its own name, mark, wording and icons; nothing is copied from the reference product.

- **Hairlines, not shadows.** Panels, tables and cards use `--border`. Shadows (`--shadow-popover`, `--shadow-dialog`) are only for menus, the command palette and dialogs.
- **One accent.** `--accent` marks the single primary action in a view, links (`--accent-text`) and focus (`--focus-ring`). Everything else is grey.
- **Colour means attention.** Status colours (success/warning/danger/info) appear only in status pills, notices and candidate tiles that need attention. The live desk wall is neutral until a candidate has an alert.
- **Small, medium-weight section headings** (`--text-md`, 500, muted) with the count as a plain muted number (`--text-subtle`, no pill) and a "View all" link on the right, like the Home sections.
- **Empty states** are centred: one short title, one line of help, and at most one outlined button.

## Tokens

| Group | Tokens |
| --- | --- |
| Surfaces | `--surface`, `--surface-subtle`, `--surface-hover`, `--surface-active`, `--sidebar`, `--overlay` |
| Lines | `--border`, `--border-strong` |
| Text | `--text`, `--text-muted`, `--text-subtle`, `--text-on-accent` |
| Accent | `--accent`, `--accent-hover`, `--accent-soft`, `--accent-text`, `--focus-ring`, `--focus-halo` |
| Status | `--success`, `--warning`, `--danger`, `--info`, each with `-soft` and `-border` |
| Record icons | `--tag-blue/green/orange/purple/teal/pink` (white initial on a coloured square) |
| Live tiles | `--feed-bg`, `--feed-divider`, `--feed-text`, `--feed-muted`, `--feed-good`, `--feed-attention` (dark in both themes so camera frames read clearly) |
| QR | `--qr-light`, `--qr-dark`, `--qr-caption` (always dark-on-light so codes scan) |
| Radius | `--radius-sm` 6, `--radius-md` 8, `--radius-lg` 12, `--radius-xl` 16, `--radius-full` |
| Spacing | `--space-1..7` = 4, 8, 12, 16, 24, 32, 48 px |
| Type | `--font-sans` (Inter, then system UI), `--font-mono`; sizes `--text-xs` 12, `--text-sm` 13, `--text-base` 14, `--text-md` 15, `--text-lg` 18, `--text-xl` 22, `--text-2xl` 26, `--text-greeting` 20 (the Home greeting); weights 400/500/600 |
| Elevation | `--shadow-popover`, `--shadow-dialog` |

No interface text is smaller than 12px (`--text-xs`), record-icon initials and avatars included. The candidate exam page uses a 16px base. The decorative sample rooms (the product page and the sample exam screens on the observation demo) may go to 10px and drop detail on small screens.

**Contrast.** `node scripts/contrast.mjs` checks every text/background token pair in both themes against WCAG AA (4.5:1). All pairs pass; `--text-muted` is 5.3–6.2:1 in light and 5.8–7.8:1 in dark.

**Font loading.** Inter Variable is bundled with the console (`@fontsource-variable/inter`, imported in `src/main.tsx`) and served from the same origin, so it works under the server's `'self'`-only Content-Security-Policy and needs no third-party request during an exam.

## Shell

- **Sidebar** (`--sidebar`, 248px): workspace switcher (name + menu with sign out), a search button with the ⌘K / Ctrl+K hint that opens the command palette, plain nav rows 28px high (Exams; Review with Appeals as a tab; Settings with Privacy, Staff and Platform health), each shown only to roles that can use it, and Help plus the signed-in person (initials avatar from name, else email) at the bottom. No list of exams in the sidebar: the Exams list is the one place exams are listed.
- **Top bar** (`--topbar-height`, 48px): breadcrumb on the left that starts with the section's icon and name ("Exams"), then the page. Inside an exam the crumb is the exam itself: name, code and status chip (and any exam-wide alarm), with the exam's one primary action on the right (Open enrollment, Start N ready candidates, End exam or Open results, by state). No workspace crumb, the sidebar names the workspace.
- **Exam workspace** (`/exams/:id`): tabs that are routes, 40px high under the top bar: Setup · Candidates · Live · Flags (count) · Results, each shown to the roles that can use it on that exam (the server's `my_permissions`). `/exams/:id` opens the tab that matters for the exam's state. Every earlier address redirects (`legacyRedirect()` in `src/navigation.ts`; `/sessions/:id` to the candidate's record in their exam).
- **Width**: pages use the full width; tables and the live wall are never squeezed into a column. Headers are one line. The sign-in landing page is the Exams list.
- **Live tab**: one slim status bar (joined, in exam, ready, needs attention, live viewing, tile size S/M/L, "Needs attention only", Alerts), the wall filling the rest, alerts in a collapsible right rail (never over the wall), and the candidate panel on the right (`?candidate=<session id>`, Esc closes) with large feeds, state, actions (unavailable ones are hidden or explained, never shown disabled) and recent events.
- **Mobile (< 650px)**: the sidebar becomes a modal drawer with a focus trap, Esc to close and focus returned to the menu button. Page actions render under the heading.
- **Command palette**: dialog with a combobox and listbox; arrows move, Enter opens, Esc closes.

## Wording

One term per concept in UI text:

| Concept | Term |
| --- | --- |
| Staff who supervise | invigilator |
| What students take | exam ("Question paper" for the paper editor) |
| Candidate sign-in (desktop app) | User ID and password ("sign-in details", "Generate sign-in details", "Reset password") |
| Browser join code (Other ways to connect) | candidate code |
| Desktop enrollment token (Other ways to connect) | laptop token ("Issue laptop token") |
| Result of an automatic check (AI worker, laptop, exam page) | flag ("Automatic flag" in the timeline, "Flag stills") |
| What staff record about a candidate, reviewed by two reviewers | finding ("Record a finding") |

**Durations** are formatted on the client with `formatDuration()` in `src/labels.ts` ("45 s", "12 min", "1 h 42 min"), never as raw seconds. The server sends numbers and timestamps; text the server stores (queue reasons) carries no durations, and the console words them from data at view time (`itemSummary()` in `src/queue.ts`).

**Needs attention** has one definition (`src/attention.ts`): an exam's open queue items, exam-wide (system) items included. the Exams list's "Flags waiting" (counted by the server from the same open items), the Live tab's "needs attention" chip, the Flags tab count and the wall's Alerts count all use it (recent live signals are listed under Alerts but not counted). Every list of open items uses `queueOrder()`: exam-wide alarms first, then escalated, then severity (a spot check is low), oldest first: the same order as the server's queue. A candidate with an open item gets a severity badge on their wall tile, and the tile footer names the open problems (`tileProblems()`); a later "restored" event never reads as all clear. Repeated flags of one cause (same type and stream) collapse into one queue line with a count (`collapseFindings()`). A flag is worded from its details (`findingLabel()`), its stills too. Exam-page leaves keep one count per line: short leaves add up into "N short leaves", frequent leaving repeats as bursts, the whole-exam total has its own line, except when a single ongoing leave reached it alone (its `first_at` is that leave's start, or its `left_at` when the leave was paused within its grace and its flag began at the resume): then the leave's line says "over the exam's limit for time away" instead, and the headline on tiles and in Alerts comes from these merged lines; growing counts read "so far" in the queue and "by then" in the timeline.

**Timelines** list server and laptop events together, newest first, each as a plain sentence (`src/timeline.ts`); raw key/value pairs and JSON never reach the screen.

Raw server statuses never reach the screen: `statusLabel()` in `src/labels.ts` maps them (IN_EXAM → In progress, DEGRADED → Interrupted, acked → Confirmed by device, provisional → Awaiting review, …). Counts use `plural(n, one, many)`, never "(s)". Busy labels name the action ("Starting…", "Saving…"). Server error codes are mapped to friendly sentences in `api/client.ts`, falling back to the server's own text; candidate-facing errors are mapped in `candidate-errors.ts`.

## State contract

| Surface | Explicit states and behavior |
| --- | --- |
| Authentication | Checking access, signed in, signed out, expired, service error, restricted role. Institution sign-in appears only when OIDC is enabled; development sign-in only when the server offers it. |
| Lists | Loading, empty, no search results, loaded, failed with retry — via `Loading`, `EmptyState`, `ErrorNotice` in `components/ui.tsx`. |
| Background refresh | `useResource().refresh()` is coalesced while a request is outstanding; the current request always clears loading. |
| Connectivity | Offline is shown in the top bar and as a notice. The live desk shows Live / Reconnecting. |
| Phone cameras | Two slots, on the wall tile and the candidate page: "Phone – desk view" (the front camera, facing the candidate: candidate, desk and laptop screen with the screen code) and "Phone – room view" (the back camera, only when the phone publishes one). The desk-view label is the same with or without live video: without it the tile shows the latest phone snapshot, aged with `formatDuration()` ("45 s ago", "Stale · 3 min ago"). A muted room view reads "Room view: glances only", a neutral state, not an alert: most phones show it in short glances. Of the phone's two slots only the desk view is ever "Stream lost" (`slotHealth()`); a room view that goes away reads "Waiting for stream". Screen and webcam tiles read "Stream lost" too. A flag from the room view names it: "More than one face visible (Phone – room view)" (`findingLabel()`), in the queue, on tiles and in the timeline. |
| Live tab Alerts | The Alerts rail's "Recent live signals" (`wallSignals()`) lists: problems from the last two minutes that the invigilator has not dismissed. Recoveries ("restored", "reconnected", "responding again") are never alerts; the tile footer shows them as recovered. |
| Long lists | The Review pager shows whenever there is a previous or next page, and an emptied later page steps back. The Queue lists 500 items a page; a longer queue says "Showing 1–500 of N items" and offers the next and previous pages. The Exams list reads every exam's flags waiting in one call per 50 exams and refreshes every 15 s. |
| Draft forms | Unsaved, saving, saved, conflict, validation failure. Leaving requires an explicit discard (`ConfirmDialog`, never `window.confirm`). |
| Commands | Confirmation precedes session changes. Request status (Sent, Delivered to device, Confirmed by device, Rejected, Expired) is separate from what the laptop reports. |
| Phone pairing | Single-use code with a five-minute countdown, a locally rendered QR code and copyable fallback fields. QR contract: `phoneproctor://pair?v=1&o=<urlencoded https origin>&s=<session uuid lowercase>&c=<pairing code>`. The origin is `VITE_PUBLIC_API_ORIGIN` or the page origin. |
| Candidate page | Join, waiting, paused, reconnecting, active question, closing, submitted. Network loss shows "Connection lost — your answers are saved; reconnecting…" ("Connection lost — reconnecting…" before any answer is saved) and recovers on its own; the reference shown to the candidate can be looked up by staff from the search (⌘K / Ctrl+K); a pending draft is flushed during the closing grace window even when the response omits the question. |

## Accessibility

Visible focus rings from `--focus-ring`; inputs add a `--focus-halo`. Session detail tabs are a proper tablist (role, aria-selected, arrow/Home/End keys). Long finding labels used as link text are truncated with the full text in `title`. Alarms that refresh (the automatic-checks alarm, and the media-outage alarm) announce a fixed sentence once through a hidden `role="alert"`; the visible text with its live duration is not a live region. The media-outage alarm (`MediaOutageAlarm`, #152) shows on the live desk and the Queue's Waiting view while a `media_outage` item is open and not over (`recovered_at` null): live video stopped for most candidates at once and their lost streams are not flagged one by one, so it asks staff to watch candidates directly ("Live video stopped for most candidates. Watch candidates directly." is announced). When it ends, the queue item says "Live video is back" only when it recovered (`alarm.ended: recovered`); when the holds ran out with streams still lost (`ended: capped`) it says live video has not come back, that those streams are now flagged one by one and that the media server may still be down. `prefers-reduced-motion` disables transitions and animation.
