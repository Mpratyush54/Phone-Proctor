# What the automatic checks cannot prove

A plain-language note for exam owners. Phone-Proctor watches the exam through the candidate's own
devices: the laptop app, the exam page in its browser and the paired phone. Every signal from those
devices is a **review signal, not proof**. A determined candidate who controls the device can
weaken or fake some of them. This page lists what client-side capture cannot establish, the
thresholds the checks use today, and what to do about it.

Nothing on this page means a flag is wrong when it is raised. It means the absence of a flag is not
proof that nothing happened.

## Limits of client-side capture

### Virtual cameras that are renamed or installed per user

The laptop reports a virtual camera (OBS, ManyCam and similar) by matching the camera's device name
against a list of known products. A virtual camera that is renamed, built from scratch, or
registered only for the signed-in user (on Windows, under the user's own registry hive rather than
for the whole computer) may not appear in the list the laptop reads. The webcam picture can then
come from a video file or another computer without a virtual-camera flag.

What still helps: the identity check against the check-in photo, the frozen, looped and dark
picture checks, and a person watching the live webcam view.

### Modified clients

The laptop app, the exam page and the phone app run on the candidate's hardware. Someone able to
change them can:

- send made-up integrity hints (one display, no remote access, no virtual camera);
- stop sending exam-page signals (page hidden, full screen left, focus lost) or send only "back";
- feed the camera or screen stream with noise or recorded content that passes the automatic
  picture checks.

The server notices some of this: a laptop that stops reporting its checks, reports conflicting
values, or a stream that stops, stalls, repeats or goes dark is flagged. It cannot detect a
modified client that keeps sending plausible, consistent data.

### Windows that stay on top without taking the focus

The exam page reports when another window takes the keyboard focus, when the page is hidden and
when it leaves full screen. A window that floats on top of the exam without taking the focus (an
"always on top, no activate" overlay, some screen readers and assistive tools behave like this)
does none of these. The laptop reports windows hidden from screen capture, but an overlay that is
visible in the screen share is not singled out: **the screen share is shown to invigilators but is
not analysed by the automatic checks**.

### The Windows laptop lock

An exam policy can lock the candidate's Windows laptop to the exam window while the exam runs
(`lockdown`, on by default for new exams; console: **Lock the laptop during the exam (Windows)**).
The server side is in place: the policy reaches the laptop app when it connects, and the app's
reports become findings. The keyboard and window lock itself is being built into the new Rust +
Tauri candidate app; the current Python app does not lock yet and keeps its leave detection.
`agent/lockdown_windows.py` is the reference implementation of the rules below (not wired in).

What it stops, without administrator rights and without changing any system setting: the Windows
keys and every Win+ shortcut (Start, search, Task view, show desktop, virtual desktops), Alt+Tab,
Alt+Shift+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc (Task Manager), Alt+F4 and Alt+Space on the exam
window, PrintScreen and the keyboard's app-launch keys. The exam window stays on top and is
brought back within about 200 ms when another app takes the foreground. Each blocked shortcut,
each forced return and each switch to the secure desktop is reported (**Tried to leave the locked
exam window**, grouped per 2 minutes). If the lock cannot be turned on, staff see **Laptop lock
could not be turned on** and the laptop behaves as without it. A real leave is still reported by
the leave detection as before. Narrator (Win+Ctrl+Enter), Magnifier (Win+Plus, Win+Minus, Win+Esc)
and the On-Screen Keyboard (Win+Ctrl+O) stay available unless the policy's `lockdown_assistive`
list leaves them out.

What it cannot stop:

- **Ctrl+Alt+Del.** Windows never lets an app block it; from there the candidate can open Task
  Manager, sign out, switch user or lock the laptop. It is detected (the secure desktop takes the
  input) and reported, and leaving the exam window that way is a leave like any other. It is also
  the candidate's way out of a broken app, which is why it must stay.
- **Win+L, the lock screen, UAC prompts and other secure-desktop screens**: reported, not blocked.
- **Touch and pen gestures** (edge swipes on a touchscreen) and the mouse are not filtered; the
  window coming back to the front is what limits them, and each return is reported.
- **A second device**: a phone, tablet or second computer next to the laptop. The phone's desk
  view and the room scan are the checks for the desk and the room.
- **Virtual machines and remote access**: the lock runs inside whatever Windows it is given. A
  laptop app running in a virtual machine locks only the virtual machine; the integrity hints
  report a hypervisor and remote-access apps, with the limits described above.
- **Hardware**: a second keyboard or display through a KVM switch or a capture device, keyboard
  macros in hardware, or another monitor showing a different computer.
- **A modified or replaced laptop app**, an administrator on the laptop, or software with
  kernel-level access: the lock is client-side like every other laptop signal.
- **macOS**: not locked. The app keeps the leave detection and reports the lock as unavailable.

The lock is released at once on pause, end, removal from the exam, sign-out, the app closing or
crashing, a lost connection to the exam service for more than 30 s, or when the app stops
responding for 3 s, so a candidate is never trapped in a broken app.

### A second monitor

Whether a second display is connected comes from the laptop's own report (the integrity hint). A
modified laptop app, a display connected through hardware that hides itself from the operating
system (some capture devices and splitters) or a second computer next to the laptop is not seen
by it. The phone's desk view and the room scan are the independent checks for the desk and the
room.

### Leaving the phone app

The phone app notices when the candidate leaves it (another app, the home screen, the camera
covered by a call) and enforces its own limits on how long and how often. That enforcement happens
**on the phone**. The server sees the phone's streams and snapshots stop or stall, but whether the
candidate used another app on the phone in between is only as reliable as the phone app itself.

### Pictures that barely move, or repeat

The worker flags a webcam picture that does not change for 20 s ("frozen"), one that repeats in a
loop like a recording ("looped"), and one that stays dark for 10 s. Known misses:

- the central area, where the candidate sits, is judged on its own, so a still photo with a moving
  area at the edge or in a corner (a looping animation, a clock) is still flagged frozen ("frozen
  where the candidate sits"). A still photo with a moving area inside the central region can count
  as "changing" and avoid the frozen check;
- a recording with a long or uneven loop, or one that is edited to avoid exact repeats, can avoid
  the loop check;
- a person rocking steadily from side to side, or leaning forward and back, is one repeating
  movement, and their poses recur almost as closely as a recording's. When one movement carries the
  picture, the loop check asks for a near-exact repeat, or for one fixed delay at which the picture
  repeats clearly better than at the movement's own rhythm (a recording repeats the person's small
  sway, breathing and blinks too; a person does not). A recording of such a clip that is re-filmed
  (played on a tablet in front of the webcam, so every frame shifts by a pixel or so and is
  recompressed) usually avoids the loop check: with half a pixel of shift it is caught only for
  some clip lengths, and with three quarters of a pixel or more it is generally missed; face
  detection, the identity re-checks and the sampling-quality details remain;
- lights that flicker at mains frequency can roll dark and light bands across the picture, and the
  bands repeat every few seconds. The loop check ignores a change that only brightens or darkens
  whole rows, so these bands over a candidate sitting still are not a loop; a recording replayed
  under strong rolling bands can avoid the loop check;
- in a dark, noisy picture the frozen check does not judge at all, because an honest person sitting
  still and a still photo look the same there. This applies only to dark pictures (the room or the
  camera's exposure well below normal); a washed-out or low-contrast picture in normal light is
  judged. A dim, flat still photo (mean brightness well under normal but above the dark check's
  threshold, with little contrast) can therefore avoid the frozen check without any added noise,
  and the dark check does not catch it either; face detection, the identity re-checks and the
  sampling-quality details remain. In a dim but not dark room with a noisy webcam, the frozen
  check compares pictures averaged over neighbouring pixels, so an honest person's small movements
  stand out from the noise. A camera whose noise is smoothed or correlated across pixels gains less
  from this averaging;
- a camera that changes resolution mid-exam is judged on from the change; frozen, dark and loop
  times carry on across it. Each picture size is compared with its own earlier samples (the three
  most recent sizes are kept, however long ago they were seen), and a sample of a size with nothing
  to compare is compared with the sample before it after both are scaled to one small fixed size.
  A change of resolution never restarts the frozen time: only a change seen within one size does.
  So a still photo stretched or shrunk to any number of sizes, in any order and at any sampling
  gap, is flagged frozen. What remains: a still whose framing changes too (cropped, zoomed or
  shifted) together with its resolution on every single sample, through more than three sizes,
  is never compared and avoids the frozen check; face detection, the identity re-checks and the
  loop check remain. The other side of this: a camera that really changed resolution on every
  sample through more than three sizes, with the candidate sitting still, could be flagged
  frozen. No real webcam or simulcast layer switch does that (simulcast has three layers);
  reviewers should check the clip;
- the frozen check first matches each earlier picture to the newer one for tone and light: a tone
  curve (exposure, gain, gamma, contrast, the grey level of a white-balance change), a smooth
  illumination field (a gradient across the picture, a vignette, light patches) and the way a tone
  change alters edges that the picture's averaging blurred. A difference explained by these alone
  counts as no change, so a still photo whose brightness, gamma, white balance or light is changed
  on every sample (or every few seconds, or at random) is flagged frozen, also when it cycles
  through resolutions. A candidate's small movements mostly still count, but not all of them: in a
  plain, low-texture scene the tone curve and the light field can partly explain a head shift of
  about a pixel, so the smallest movement that counts there is about 1 to 1.5 pixels sideways and 1
  pixel up or down (0.5 to 1.5 pixels without this matching). So a candidate who sways by less than a pixel in
  front of a plain, low-texture wall, otherwise sitting completely still, can be flagged frozen: in
  our synthetic tests a person swaying by 0.3 pixels (drifting by up to 0.9) in front of such a wall
  was flagged in 1 of 16 runs (0 of 16 without the matching). The matching is not weakened for it,
  because it is what catches a still photo with its gamma or white balance changed on every sample,
  and the two look alike to it. Reviewers must check the clip of every "frozen" flag. A movement
  the picture's tiles show clearly (a pixel or two against the background) counts as change without
  any matching. A real lighting change while the candidate sits completely
  still also counts as no change: the candidate is still. Whatever the match cannot explain counts
  as change, never as noise, so light it misses (rolling bands from a flickering light, say) never
  hides a candidate's movements. What remains: a pattern of light patches redrawn on every sample,
  about an eighth of the frame wide or smaller and a few grey levels strong or more, or broader
  but much stronger, can still avoid the frozen check (gradients and moderate broad patches are
  caught), and so can a very strong tone change on every sample (gamma swinging by 0.4 each way,
  the white balance by 30 %), colours remapped differently in different parts of the picture, or a
  still under strong rolling light bands. Face detection, the identity re-checks
  and the loop check remain. A dim, grainy or finely patterned still that changes resolution on
  every sample is judged like any other: its grain is not mistaken for camera noise;
- before that, the frozen check registers each earlier picture to the newer one: it measures how
  far each part of the picture moved, and when one small shift and rotation (up to about 6 pixels
  and 1.5 degrees) explains every part, it lines the pictures up first. So a still photo shaken or
  rotated a little on every sample (a virtual camera's "shake" effect, a printed photo held up) is
  flagged frozen, also through JPEG and when it changes resolution. A candidate moves against a
  fixed background, so the parts of the picture do not agree and nothing is lined up. What
  remains: a shaken still with a strong colour or tone change on every sample on top (white
  balance or gamma swinging by about 20 %) can look like movement to this step, and so can a
  shaken still with a moving patch elsewhere. On a plain wall (no texture, or only camera noise and
  compression) the wall cannot say whether it moved, so the picture is lined up by its textured
  parts: a shaken photo of a face against a plain wall is flagged frozen as a whole picture, but
  its central area is lined up only when the wall agrees too. The other side of this: a candidate
  who moved exactly like a rigid photo in front of a completely plain wall would be lined up as
  well (real people breathe, blink and move their head and shoulders separately, which no single
  shift explains). Face detection, the identity re-checks and the loop check remain;
- a candidate who sits very still for a long time can be flagged frozen. Steady rocking or leaning
  is rarely flagged looped, but a movement as regular as a metronome can be; reviewers should check
  the clip. Neither is misconduct, and both must be reviewed by a person.

When the worker samples the camera sparsely (a slow connection or a busy worker), the flag says how
far apart the samples it judged were ("judged on samples 5 s apart"): wide gaps make both misses
and false flags more likely.

### The phone's desk view

The phone's desk view (its front camera, facing the candidate from beside them, since 2026-12-11)
should keep the view an invigilator accepted at setup. The worker flags a
changed view ("Phone camera view changed") once it has differed for 10 s of observed time, or
when it has differed for more than 30 % of the last 2 minutes over at least two stretches
("turned away from its accepted view again and again", with the share). The second rule catches a
phone turned away for a few seconds and back for a few seconds, over and over, which the 10 s rule
alone never saw because each return reset it. Time the camera is muted or sends no frames is not
counted as changed. Known misses:

- a phone turned away for less than 30 % of every 2 minutes (for example 5 s away in every 20 s) and
  never for 10 s at a time is not flagged;
- a change the comparison does not see is not counted: a phone that keeps the same framing but
  looks at a printed photo of the desk, or a view moved by less than about a tenth of the frame;
- a hand reaching past, a knock or a change of light that briefly changes the view is not
  misconduct; reviewers should check the clip of any flag.

Since the desk view moved to the phone's front camera (2026-12-11; the candidate can now see the
preview and aim the phone), it inherits the front camera's limits: on most phones a narrower field of
view and a weaker sensor than the main back camera, so the screen-code QR on a laptop screen seen at a
steep angle from the side, or in a dim room, is harder to read (more "cannot see the screen code"
flags with a badly placed phone). The placement check reads the QR from the same view before the exam,
so a placement that passes is one the worker can read. The candidate's own face is now expected in this
view; a face there is not a second person (people are counted on the room view, the back camera).

### The room scan

At the start the candidate turns in a full circle with the phone. The worker measures the turn
from the video alone: frame-to-frame horizontal movement converted to degrees, which must reach
300°. Movement alone cannot tell a turn from sliding the phone sideways along a shelf or a wall
(the picture moves the same way), so a pass also needs **loop closure**: after at least 270° of
measured turning, a frame must show the first view of the scan again, reached from it through
frames that each overlap the one before. A scan that claims enough degrees but never comes back to
its start goes to a person ("did not come back to where it started"), never to a pass. What the
room scan cannot prove:

- that the whole room was seen. It proves only that the camera came back to its first view after
  what looked like a turn: a candidate who turns the phone in front of a large photo or screen
  showing a room, or who slides along a repeating pattern (identical tiles or book spines) that
  happens to look like the start, can still pass;
- what is out of the camera's frame: under the desk, behind the phone, above or below the strip
  the camera saw, or anything moved into place after the scan;
- that the turn happened on the phone that is being proctored, or at the candidate's own desk: the
  phone's gyroscope is used only for the on-screen guidance ring and is not sent, so nothing
  cross-checks the video against the phone's own motion;
- an honest scan can be sent to a person: one that stops more than about 30° short of a full
  circle, one over long stretches of blank wall (featureless frames match nothing, so the chain from
  the start can break), or one with frames too sparse to measure ("too few frames"). These are
  "needs review", not failures; staff approve or ask for a redo;
- people: more than one face in at least two frames fails the scan, but a person who stays out of
  the camera's way, or whose face is not visible, is not seen.

### Internet access and the phone hotspot

Status (Nov 2026): the server side (exam settings, start checks, review items) is in place; the
Windows lock service and the laptop's network reports come with the new desktop app. Until then a
laptop does not report the lock: with the lock required, such a laptop may start and staff see
"Laptop's internet block is not on (the laptop app never reported it)".

**The network lock** ("Block other internet access on the laptop during the exam (Windows)", on by
default for new exams). On Windows laptops set up with the institution's installer, a small
system service blocks every connection of every other app while the exam runs: only the exam
server, the live-video server, the computer's own loopback and network set-up traffic (DHCP, and
DNS for those servers) get through. The block is lifted on pause, end, removal, when the app exits
or crashes, when it stops answering for 15 s, when the service stops, at shutdown and at the next
start of Windows. It cannot stop:

- **a second device**: a phone, tablet or second laptop on its own mobile data or another network.
  The lock covers this laptop only. The phone's desk and room views, the room scan and a person
  watching are what see a second device;
- **the phone's own data**: the candidate's phone can still browse. Its camera views are what show
  it in use;
- **an administrator on the laptop**: someone with administrator rights can stop the service or
  remove its filters. The exam app notices (the service stops answering, the filters are gone, or
  the service stops hearing from the app) and reports it; staff get a high-priority
  "Laptop's internet block was removed during the exam". A modified exam app could stop reporting
  altogether; then "Laptop's internet block is not on" (never reported) is raised instead. A
  non-administrator exam account on a managed laptop (see [managed desktop](managed-desktop.md))
  closes this gap;
- **content routed through the exam server itself**: nothing leaves through the allowed servers
  except the exam's own traffic, but the lock checks addresses, not contents;
- **a VPN or proxy configured below Windows** (on the router, or a hardware device): the laptop
  sees only the allowed servers either way.

When the lock is not required and a laptop cannot apply it (macOS, Windows without the installer,
a development build), the exam runs as before and staff see a low-priority note
"Laptop cannot block other internet access". When it is required, such a laptop cannot start.

**The hotspot rule** ("Require the laptop to use the phone's hotspot", off by default). The laptop
reports the Wi-Fi network it is on; the paired phone reports its own hotspot. The server compares
them: the access points' hardware addresses (BSSID) if both are known, else the network names
(SSID), else the phone's hotspot being on and the laptop's gateway in a default hotspot address
range (192.168.43.x for Android, 172.20.10.x for iPhone). It cannot verify:

- **a phone that does not report its hotspot name or address.** Android lets an ordinary app see
  whether its hotspot is on only in part, and the hotspot's name and hardware address mostly not at
  all (Android 8 and later hide them from apps without system permissions; Android 11 and later also
  pick a random address range). Then only the address-range guess remains, and a laptop on a phone
  hotspot outside the default range cannot be confirmed: the start is refused with "cannot
  confirm". Turn the rule off for such phones, or rely on the phone views;
- **another phone's hotspot with the same name**: matching names (without the hardware address) can
  be faked by naming another hotspot the same;
- **devices that never talk to the laptop**: the count of other devices comes from the laptop's own
  address table (no scanning, no traffic capture). A device on the hotspot that the laptop has not
  exchanged anything with recently may not appear, and one that left may linger for a minute;
- **what traffic is for**: data spikes are judged from the laptop's byte counters, not contents. The
  exam's own live video is about 4 Mbit/s, so only far more than that, for a minute, is flagged.
### The phone's sensors (phone lockdown mode)

While the exam runs, the paired phone sends a few numbers per second from its accelerometer,
gyroscope, proximity, light and magnetometer (see "Phone sensors" below for the thresholds). The
server alone decides what they mean, but the numbers themselves come from the candidate's phone:

- a modified or emulated app can send any numbers it likes. The server checks their shape and range,
  dates them on its own clock, and treats missing, stopped or sensorless telemetry as a signal, but it
  cannot prove that a phone lying still is the phone on the desk. The independent views are the
  phone's cameras: "covered" is raised only when the AI worker also sees the phone camera dark;
- "turned" is measured against where the phone lay in the first seconds after the exam started (the
  placement check had passed); a phone set up turned from the start is not flagged. The reference
  stays for the pairing, also across a pause, so a phone moved during a pause reads as moved;
- slow drifts under 20°, a phone lifted gently and put back within 3 s, or held to the ear for under
  2 s are not flagged; a knock on the desk is not "moved" unless the motion lasts 3 s;
- magnetic readings change near laptops, speakers, metal desks and chargers. The reference is taken
  with the phone in place, so only a change of 40 µT or more for 5 s counts; a candidate who keeps a
  second phone next to it from the start is not flagged by this;
- iOS has no public light sensor: an iOS phone is judged "covered" on its proximity sensor and the
  dark camera alone (there is no iOS build in this repository yet);
- proximity sensors on many phones only say near or far (about 5 cm); a hand hovering over the screen
  reads as near. "Held to the ear" also needs the phone raised at least 35° from where it lay.

### Lips, eyes and where the candidate looks (laptop camera)

The AI worker reads the face with a face-mesh model (468 points, `ai_worker/facemesh.py`) on top of
the face detector's five points. What it can and cannot tell:

- **Speech while the lips stay still** (`SPEECH_NOT_CANDIDATE`) compares the laptop microphone's
  speech detector with the mouth opening in camera samples taken during the speech (about 1 to 3 a
  second). A soft speaker who barely opens their mouth can look "still"; a moustache, a hand over the
  mouth, a face turned more than 35° or a low, blurry webcam picture weaken the reading. The rule needs
  3 s of speech in 10 s and 5 still samples, and a person reviews every flag. The thresholds (spread
  under 0.05 is still, 0.08 or more is moving) were set on drawn faces and published face images, **not
  yet on recordings of real candidates talking**: tune them on real sessions before relying on this flag.
  It says nothing about who is talking: a second person, a phone on speaker and a video playing all look
  the same. Whispering into a muted microphone, or mouthing words, is not flagged at all.
- **Eyes** are read without an iris model (the iris variant of the mesh needs operators OpenCV cannot
  load): the iris is the darkest part of each eye opening. Glasses with reflections, very dark or very
  light eyes against the eyelids, narrowed eyes and webcams under about 12 pixels per eye give no
  reading or a noisy one; then the head pose alone is judged. Eye angles are calibrated per candidate
  during the nine-dot calibration (or the first minutes in the exam); a session calibrated before this
  feature, or whose eyes could not be read then, is judged on the head alone.
- **Glances at one spot** (`GLANCE_TARGET_PATTERN`) tell that the candidate keeps looking at the same
  place off the screen, not what is there. Telling that the place is the phone (master's 3D
  triangulation between the webcam's head pose and the phone's side view) needs the phone's position
  relative to the laptop, which nothing measures yet: the placement still and screen code could anchor
  it; until then, staff compare the flag with the desk view.
- **Extra screens** (`EXTRA_SCREEN`) come from a general object detector: a picture frame or a dark
  window can be read as a monitor, and a tablet is found only when the detector calls it a laptop or a
  TV. The desk view's routine pass runs every 30 s, so a screen shown for a moment between passes can
  be missed.

## Thresholds in use

These are the defaults. A candidate who stays under every one of them is not flagged by that rule,
which is why short leaves also add up (see "Leaving the exam page").

### Leaving the exam page

| Rule | Threshold |
| --- | --- |
| Another window takes the focus | Reported by the page after 1.5 s; shorter switches are sent in batches and counted, also when the batch arrives after the page went away or the exam was paused (only a switch that runs into that time is dropped). A return is reported once focus has stayed back 1 s, so a flickering window is one leave |
| Unfocused-time budget on the page | More than 5 s unfocused within 60 s is reported at once, however short each switch |
| A leave becomes a flag | Page hidden, out of full screen or without focus for more than 5 s. Time the page is not active never counts: paused by staff, held by a phone or re-scan gate, waiting for live supervision, or the laptop not (yet) back in the exam. A leave that went on through a pause opens only once the page, active again, says it is still away, or 10 s after its 5 s grace without a report. Until then the time after the resume is not counted, nor toward the "leaving often" or whole-exam rules; once confirmed it counts from the resume. If the page's first report says it is back, a leave whose flag was already open before the pause ends at the pause, with no time added after the resume. A leave paused within its grace keeps its first start as a detail, so the console matches its whole-exam total to it |
| No report after a resume | A page that was not away when it stopped being active must say where it stands once it is active again (it was not listening meanwhile, so a leave may have begun). Without any report, a leave "did not report back after the exam resumed" opens 15 s after the resume (the 5 s grace plus 10 s), dated from the resume, and counts as a leave and as time away like any other. A leave that ended within 10 s before the pause keeps its own wording and end; the wait after the resume is a separate leave. A report that the page is back, made before then, ends the wait with no time away. A report that arrives after that time (the server's clock running late) gives the same result as one on time: the leave opens first and counts. If such a leave is still open at a later pause, the same rule as above applies after the next resume |
| Leaving often | 5 leaves within 5 minutes, or more than 30 s away over at least 3 leaves within 5 minutes |
| Whole exam | More than 10 leaves, or more than 60 s away in total, over the whole exam |
| Dating | A leave is dated from the moment the page lost the focus (the page's own clock, at most 30 s back; batched brief switches up to 2 minutes back, which can only add leaves, never shorten one). A "leaving often" or whole-exam flag is dated when its threshold was crossed, so its counts read "by then"; the first leave behind it is a detail ("the first at 10:42") |

### Laptop lock reports

| Rule | Threshold |
| --- | --- |
| Attempts grouped | Blocked shortcuts, forced returns and Ctrl+Alt+Del or lock-screen switches within 2 minutes of the previous one are one **Tried to leave the locked exam window** flag with running totals |
| Only while live | Lock reports count only while the exam is running for the candidate (not paused, not ended) |
| Released when offline | The laptop releases the lock after 30 s without the exam service (the same grace as a laptop disconnect) |
| Released when not responding | The laptop releases the lock when its window has not answered for 3 s |

### Streams and devices

| Rule | Threshold |
| --- | --- |
| A webcam, screen share or phone desk view stops | Flagged after 15 s (repeated short losses: 3 within 2 minutes, or more than 30 % of 5 minutes) |
| No frames | Webcam 3 s, microphone 2 s, phone desk view and screen share 15 s |
| Too few frames ("low rate") | Within about 10 s: fewer than 8 webcam frames, 5 desk-view frames, 3 screen-share frames, or 2.5 s of sound |
| Muted | Laptop camera, screen share or microphone muted for 2 s; phone desk camera for 12 s |
| Muted often | Muted for more than 30 % of the last 2 minutes, over at least 2 mutes, however short each mute was |
| Silent microphone | The laptop microphone sends only digital silence (a muted input or a hardware mute switch) for 60 s |
| Frozen, dark | Unchanged for 20 s; dark for 10 s |
| Face not visible | At least 5 of the last 8 webcam samples (about one a second) show no face. Only frames that were seen count (#154): a webcam that sends no frames, is muted, freezes for a media-server restart, or is still starting or already ending is a stream problem (the rules above, and the server's "stream stopped" and "Live video lost"), never "face not visible". Samples more than 8 s apart are not one run. A webcam that sends a frame only every few seconds is flagged as too few frames, not as an absent face. Black frames (a privacy shutter) are frames without a face and are flagged |
| Phone camera cannot see the screen code | 45 s of the phone desk view's sampled time without a valid code. A gap of more than 8 s with no frames pauses the count (#154): time nobody saw is the stream's problem, not a missing code. Front-camera glances (3-5 s) and a busy worker's sampling (up to 5 s apart) are shorter and still count |
| Phone desk view changed | Differs from the accepted view for 10 s of observed time, or for more than 30 % of the last 2 minutes over at least 2 stretches |
| Room scan | At least 300° of measured turning, and the first view seen again after at least 270° (loop closure). Enough degrees without loop closure: needs review |
| Laptop offline | Flagged after 30 s. Not flagged while the server confirms a wider outage (a gateway-wide drop or the server's own downtime, the same rule that adds the time back). A flag already open when the outage is confirmed is split where the outage starts: the candidate's own time before it keeps its risk, and the rest is recorded as part of the outage with no risk. A laptop still offline when the confirmation lapses (the 2-minute reconnect window after a server restart or stall ends, or a gateway drop is no longer confirmed) is flagged from then, after the usual 30 s. A staff pause during the confirmation does not lose this: a laptop still dark when the confirmation lapses is flagged once, as soon as the candidate is back in the exam (dated from the lapse), and never twice. Staff approving the offline time (**Add the time back**) only adds the time back: it is not a confirmation, so the flag keeps its risk and stays open while the laptop is dark |
| Live video lost for most candidates | At least 5 candidates, and half of those taking the exam, lose a required stream within a minute of each other, **and** the server has its own evidence of a media-server failure: a LiveKit room listing for the exam failed in the last 2 minutes, or at least 20 live-video candidates across the organisation or the whole server (and half of them) are down together. Then one exam-wide alarm, "Live video lost", replaces a flag per candidate. Candidates' own losses are never enough: a group in one exam who cut their streams together is flagged one by one, with risk. Each loss is held back for at most 3 minutes; after that a stream still missing is flagged on its own, and once every hold has run out the alarm ends. The 3 minutes are also each candidate's budget for the whole alarm (#150): a stream that comes back for a moment and drops again does not start a new hold, so candidates who keep cycling their phone view behind an alarm are flagged once their held time adds up to 3 minutes. The alarm itself lasts past 3 minutes only on fresh server evidence (another failed listing, or the organisation- or server-wide drop); without it, it ends and the streams still lost are flagged one by one. The queue item then says live video has not come back (`ended: capped`), not that it is back, and the live desk and Queue show a banner while the alarm is on. A flag that opened before the alarm keeps its risk (it ends when the alarm starts). When the alarm ends because the streams came back, a stream still missing is flagged on its own 45 s later (30 s for clients to publish again, plus the usual 15 s). A small deployment whose LiveKit restarts between two room listings, with no failed listing, gets per-candidate flags instead of the alarm |
| Automatic checks stopped | No worker contact for 30 s during a live exam: an exam-wide alarm. When the worker is resharded (a new shard count), the new shards have 30 s from the first poll of the new count to start; old shards still polling during the change neither raise the alarm nor hide a new shard that never starts |
| Automatic checks behind | A worker shard that cannot keep up says so with its state poll (#154): for 15 s its light checks (face count, frozen and dark pictures, screen code, placement) took fewer than 70 % of their samples, or it had to shed the heavier checks (objects, head pose, identity) to keep them, or its stall watchdog ran 2 s late. Then an exam-wide warning, "Automatic checks behind" (medium), until every shard has kept up for 30 s. The light checks keep their rate first: the heavier ones run less often, or not at all, while a shard is overloaded, so flags of that kind may come late or be missed. A silent shard is "stopped", not "behind" |
| Findings delivered late | A finding from the automatic checks counts if it was observed while the candidate was in the exam (by the server's record of when they entered, paused, resumed and ended), even when it arrives after a pause, after the end, or up to 15 minutes after the exam closed. One observed before the exam, in a pause or after the end is refused for good. A candidate already in the exam before this record was kept is judged by their state when the finding arrives |
| Same event from two worker shards | While the worker is resharded, an old and a new shard can watch the same candidate for a few seconds and each report what they see under their own finding and episode ids, so one event can appear twice. The ids are not derived from the event: two shards date the same event from their own frames, so derived ids would differ anyway, and one worker could merge two real episodes that start in the same second. Reshard between exams where possible |

### Network lock and hotspot

| Rule | Threshold |
| --- | --- |
| Internet block removed during the exam | At once (high priority): the laptop reports the service stopped, the filters removed or the heartbeat lost. Ends when the laptop reports the block back on |
| Internet block not on | 30 s after the laptop reports it failed, was lifted while the exam was still running, or (when required) is unavailable. A lift that a staff pause follows within 30 s is not flagged. Queued (medium) at once |
| Internet block never reported | When required: 2 minutes after the exam is running with no report from the laptop (an exam app older than the lock) |
| Start refused | When required and the laptop reported it cannot apply the block (`NETWORK_LOCK_UNAVAILABLE`); when the hotspot is required and the laptop is not confirmed on it (`NOT_ON_HOTSPOT`). Also on resume after a pause, not on recovering an interrupted session |
| Not on the phone's hotspot | Hotspot exams: 30 s on another network, off Wi-Fi, or on a network the server cannot confirm. Queued (medium) at once. A laptop report older than 3 minutes is not used |
| Other devices on the hotspot | Hotspot exams: any device other than the phone and the laptop for 60 s |
| Data spike | Sending more than 8 Mbit/s or receiving more than 20 Mbit/s for 60 s (laptop byte counters averaged over its report window) |
### Phone sensors

All are review signals from the candidate's own phone (confidence 0.8): none opens a queue item on
its own and none is ever a fail. A condition must hold on the samples' own time for its open time
before it opens, and stay clear for its clear time before it ends (a return within that time is the
same flag). Thresholds: `PHONE_SENSORS` in `server/src/signals.ts`; weights in `server/src/triage.ts`.

| Rule | Threshold |
| --- | --- |
| Phone moved | Turned more than 20° from its position in the first 3 s after the exam started, or moving (linear acceleration RMS above 1.5 m/s²), for 3 s. Ends after 30 s back in place and still |
| Phone held to the ear | Proximity near and the phone raised at least 35° from its position, for 2 s. Ends after 10 s |
| Phone covered or put away | Light under 5 lx and proximity near (each sensor the phone has must agree), **and** the AI worker sees the phone camera dark ("Frozen, dark" above), for 10 s. Ends after 15 s |
| Magnetic anomaly | The magnetic field's magnitude changed by more than 40 µT from its value at the start, for 5 s. Ends after 30 s |
| Phone sensors not reporting | The phone is paired and polling, the candidate is in a phone-evidence exam with the laptop online, and no telemetry arrived for 60 s after it should have started (exam start, resume, laptop back), or none for 30 s after the last batch, or the phone reports no sensor at all, or its app answered the current phone notices without the sensor notice. A lost or unpaired phone has its own flag instead |
| Dating | The phone sends a batch about every 5 s and queues up to 5 minutes while offline. Samples are dated on the server's clock (arrival less how long before sending the phone took them), never later than arrival, never before a sample already taken and never more than 10 minutes back. A pause ends any open sensor flag; samples during a pause raise nothing |
| Combinations | Phone moved + phone camera view changed (boost 2); held to the ear + speech (boost 3); covered + a stalled stream (boost 1) |

## Recommended mitigations

1. **Use managed laptops for high-stakes exams.** Institution-issued computers with the exam app
   installed by IT, a non-administrator exam account, application allowlisting and a device
   certificate (see [managed desktop](managed-desktop.md)) close most of the modified-client and
   virtual-camera gaps. Bring-your-own laptops cannot be made equally trustworthy.
2. **Keep a live proctor sampling candidates.** Random spot checks put each candidate in front of a
   person for a minute at random times. Staff should also open the live webcam, screen and phone
   views of candidates the queue points at, and of candidates with no flags at all. The automatic
   checks only point; an invigilator always decides.
3. **Sample the screen share.** The screen share is not analysed automatically. Have invigilators
   look at screen shares at random moments, especially for overlays that stay on top without taking
   the focus and for content on a second screen that the laptop did not report.
4. **Use the phone's desk and room views.** The phone is the independent view of the desk, the
   laptop screen and the room. Require it for exams where a second device or a second person is a
   concern, and do the room scan at the start.
5. **Review flags as signals.** Read the details on each flag (how the page was left, how many
   times, the sample gaps behind a picture check) before acting, and record what you observed, not
   intent.

See also [privacy, consent and retention](privacy.md) for what is collected and who sees it.
