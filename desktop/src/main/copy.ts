/** Candidate-facing copy for the app screens (same wording as agent/desktop_client.py). */
export const SIGN_IN_TITLE = "Sign in to your exam";
export const SIGN_IN_EXPLANATION = "Sign in with the User ID and password from your institution. They're on your sign-in slip.";
export const USER_ID_LABEL = "User ID";
export const USER_ID_HELP = "Usually your roll number or candidate ID.";
export const PASSWORD_LABEL = "Password";
export const PASSWORD_HELP = "8 letters and numbers, like K7QM-3XHP. Capitals, spaces and dashes don't matter.";
export const SIGN_IN_LABEL = "Sign in";
export const OTHER_WAYS_LABEL = "Other ways to connect";
export const CHOOSE_EXAM_TITLE = "Choose your exam";
export const CHOOSE_EXAM_PROMPT = "More than one exam is open for you. Choose the one you are taking now.";
export const TOKEN_LABEL = "Laptop token";
export const CONNECT_EXPLANATION = "If your invigilator gave you a laptop token instead, enter it here. When the exam page opens, it asks for your separate candidate code.";
export const TOKEN_HELP = "It's on the slip or message from your invigilator. Letters and numbers only; spaces don't matter.";
export const MISSING_SIGN_IN_TEXT = "Enter your User ID and password to continue.";
export const MISSING_TOKEN_TEXT = "Enter your laptop token to continue.";
export const RECONNECT_LABEL = "Reconnect to my exam";
export const CONSENT_TITLE = "Before you start";
export const CONSENT_EXPLANATION = "Read what this exam uses on your laptop. Your answers are saved with the exam service.";
export const CONSENT_REQUIRED = "Agree to the camera and integrity notices to continue. Your invigilator can't start your exam without them.";
export const SCREEN_NOTICE_HELP = "Live sharing follows the exam policy. Use one display for a screen-sharing exam.";
export const LOCK_NOTICE = "Laptop lock: if your exam uses it, you can't switch to other apps while the exam is running. Shortcuts like Alt+Tab, Cmd+Tab and the Windows key don't work, and attempts are reported to your invigilator. It is released as soon as your exam is paused or ends.";
export const CLOSE_APPS_TITLE = "Close your other apps";
export const CLOSE_APPS_EXPLANATION = "This exam locks your laptop to the exam window. Close these apps before your exam opens. Save anything you need first.";
export const CLOSE_APPS_BUTTON = "Close them for me";
export const CLOSE_APPS_BACKGROUND = "Running in the background: quit it from its icon near the clock (right-click it, then Quit or Exit).";
export const CLOSE_APPS_CANT = "I can't close them";
export const CLOSE_APPS_CANT_TITLE = "Continue with these apps open?";
export const CLOSE_APPS_CANT_DETAIL = "Your exam will open with them still running. Your invigilator will see which apps you left open, and may ask you about them.";
export const CLOSE_APPS_CANT_CONFIRM = "Continue with them open";
export const CLOSE_APPS_CANT_BACK = "Back";
export const CLOSE_APPS_HELP = "Some apps ask whether to save your work before they close. Answer them, then come back here. This list updates by itself, and your exam opens as soon as it is empty.";
export const PAIR_TITLE = "Pair your phone";
export const PAIR_EXPLANATION = "Your exam uses your phone as a second camera. Open the Phone-Proctor app on your phone and scan this code.";
export const PAIR_STEPS = [
  "Open the Phone-Proctor app on your phone.",
  "Tap Scan code and point the camera at this code.",
  "Put your phone where your invigilator asked. This screen moves on by itself.",
];
export const PAIR_MANUAL = "Can't scan? Enter these in the phone app instead:";
export const REPAIR_BANNER = "Your phone lost its connection. Scan this code with the Phone-Proctor app on your phone to reconnect it.";
export const PAUSED_FOR_PHONE = "Your exam is paused until your invigilator accepts your phone's position again.";
export const EXIT_CONFIRM = "Exiting disconnects your exam and stops live sharing. You may need your invigilator to reconnect.";

// --- pre-exam checks (docs/prechecks-contract.md; wording from agent/prechecks.py) ---------------
export const CHECKS_TITLE = "Before your exam";
export const CHECKS_EXPLANATION = "Do these checks before your invigilator starts the exam. Your exam opens when every check has passed.";
export const CHECKS_LAPTOP = "On this laptop";
export const CHECKS_PHONE = "On your phone";
export const CHECKS_PHONE_HELP = "Do these in the Phone-Proctor app on your phone. This list updates by itself.";
export const CHECK_TITLES: Record<string, string> = {
  pair_phone: "Pair your phone", id_face: "Show your ID card and face", room_scan: "Show your room", desk_sweep: "Show your desk",
  ear_check: "Show your ears", placement: "Place your phone", gaze_calibration: "Look at the dots", voice_sample: "Read a sentence aloud",
};
export const CHECK_SUMMARIES: Record<string, string> = {
  id_face: "Hold your ID card next to your face for a photo, then look at the camera for a few seconds.",
  gaze_calibration: "Look at 9 dots on this screen, one after another. Takes about 15 seconds.",
  voice_sample: "Read one sentence aloud in your normal voice. Takes about 10 seconds.",
};
export const CHECK_INTROS: Record<string, string> = {
  id_face: "Your camera is shared live with the exam service while you do this check. An invigilator compares your ID with your face.",
  gaze_calibration: "Your camera is shared live with the exam service while you do this check. It learns how you normally sit and look at the screen.",
  voice_sample: "Your camera and microphone are shared live with the exam service while you do this check.",
};
export const CHECK_STATE = {
  pending: "Not started", in_progress: "Not finished", submitted: "Checking…", passed: "Done",
  needs_review: "An invigilator will check this", failed: "Didn't work",
};
export const CHECK_NO_ATTEMPTS = "Didn't work. An invigilator will help you: keep this app open";
export const CHECK_ON_PHONE = "Do this on your phone";
export const CHECK_IN_PROGRESS_PHONE = "In progress on your phone";
export const CHECK_START = "Start";
export const CHECK_START_AGAIN = "Start again";
export const CHECK_TRY_AGAIN = "Try again";
export const CHECK_LEAVE = "Leave this check";
export const CHECK_STARTING = "Starting your camera and live video. This takes a few seconds…";
export const CHECK_CAMERA_STARTING = "Starting the camera…";
export const CHECK_SAVING = "Saving…";
export const CHECK_SAVED = "Saved. The exam service is checking it now; this list shows the result in a few seconds.";
export const CHECK_LEFT = "You left the check. Start it again when you are ready.";
export const CHECK_NOT_STARTED = "The check could not start. Check your internet connection and try again.";
export const CHECK_NOT_SAVED = "The check could not be saved. Check your internet connection and try again.";
export const CHECK_PHOTO_FAILED = "The photo could not be taken. Try again.";
export const CHECK_SLOW_MEDIA = "Live video is slow to connect. Carry on: if the exam service can't check this step, your invigilator will.";
export const CHECK_SHARED_LIVE = "Shared live with the exam service";
export const CHECK_PREVIEW_ALT = "Your camera (only you see this preview)";
export const CHECK_MICROPHONE_FIRST = "Allow the microphone first, then read a sentence aloud.";
export const CHECK_ALLOW_MICROPHONE = "Allow the microphone";
export const CHECKS_READY = "All checks are done. Your exam opens in a moment.";
export const CHECKS_REVIEW = "An invigilator is looking at one of your checks. You can do the others meanwhile; your exam opens once they approve it. Keep this app open.";
export const CHECKS_CHECKING = "The exam service is checking your last step. You can start the next one.";
export const CHECKS_PENDING = "Your exam opens when every check has passed.";
export const ID_STEPS = [
  "Hold your ID card next to your face, with its photo facing the camera.",
  "Keep your face and the card inside the picture, and hold still.",
  "Select Take photo.",
];
export const ID_TAKE_PHOTO = "Take photo";
export const ID_LOOK = "Photo taken. Put the card down and look at the camera:";
export const ID_PHOTO_ALT = "The photo of your ID card and face";
export const ID_PHOTO_CAPTION = "This photo goes to your invigilator with this check.";
export const GAZE_STEPS = [
  "Sit as you will during the exam.",
  "A dot appears on this screen and moves 9 times.",
  "Look at each dot until it moves. Turning your head a little towards it is fine.",
];
export const GAZE_BEGIN = "Start the dots";
export const GAZE_RUNNING = "Look at the dot";
export const VOICE_INTRO = "Select Start reading, then read this sentence aloud in your normal voice:";
export const VOICE_SENTENCE = "I will do this exam on my own, without notes, other people or other devices.";
export const VOICE_BEGIN = "Start reading";
export const VOICE_READING = "Read it aloud now. Time left:";

// --- where the candidate is in the journey, and what to do now (App.tsx Steps, NowBox) ----------
export const STEPS = ["Sign in", "Agree to notices", "Pair your phone", "Close other apps", "Pre-exam checks", "Wait for the start"] as const;
export const STEPS_LABEL = "Your steps to the exam";
export const NOW_LABEL = "What to do now";
export const NOW_SIGN_IN = "Enter your User ID and password, then select Sign in.";
export const NOW_CHOOSE_EXAM = "Select the exam you are taking now.";
export const NOW_CONSENT = "Read the notices, tick the boxes, then select Continue.";
export const NOW_CONNECTING = "Nothing to do yet. The app is connecting; this takes a few seconds.";
export const NOW_PAIRING = "Open the Phone-Proctor app on your phone and scan the code on this screen.";
export const NOW_CLOSE_APPS = "Close the apps listed below, or select Close them for me. This screen moves on by itself.";
export const NOW_ERROR = "Select Try again. If it keeps happening, tell your invigilator.";
export const NOW_WAITING = "Nothing to do. Wait for your invigilator to start your exam. Keep this app open.";
export const NOW_RUNNING = "Your exam is running in its full-screen window.";
export const NOW_ENDED = "Get your receipt from the exam window, then you can close the app.";

// --- checks: the single next action (Checks.tsx nextAction) -----------------------------------
export const NEXT_LAPTOP = (title: string) => `${title}: select Start next to it below.`;
export const NEXT_MICROPHONE = "Select Allow the microphone, then read a sentence aloud.";
export const NEXT_PHONE = (title: string) => `${title}: do this in the Phone-Proctor app on your phone. This screen updates by itself.`;
export const NEXT_PLACEMENT = "Place your phone: put it where it can see this screen and your face. The phone app tells you when it's right.";
export const NEXT_CHECKING = "Wait a few seconds. Your last check is being checked; the result shows here by itself.";
export const NEXT_HELP = (title: string) => `Wait for your invigilator. They will check "${title}" and help you if needed. You don't need to exit or restart anything: keep this app open.`;

// --- the screen code for the phone's placement check (Checks.tsx PlacementCode) ----------------
export const PLACEMENT_TITLE = "Code for your phone";
export const PLACEMENT_HELP = "Place your phone so it can see this screen and your face. Keep this window open and in front until the phone check is done. The code changes every few seconds; that's normal.";
export const PLACEMENT_LOADING = "Loading the code…";
export const PLACEMENT_FAILED = "The code could not load. Trying again… If it doesn't appear, tell your invigilator.";

// --- the voice sample's microphone meter (Checks.tsx MicMeter) ---------------------------------
export const MIC_LABEL = "Your microphone";
export const MIC_HEARD = "We can hear you.";
export const MIC_QUIET = "Speak a little louder, or move closer to the laptop.";
export const MIC_NO_SOUND = "Your microphone isn't sending any sound. Check it isn't muted (some laptops have a microphone key), and that Windows lets apps use the microphone: Settings > Privacy & security > Microphone. Then select Leave this check and start it again.";
export const MIC_FAILED = "The microphone could not be opened. Close other apps that use it (video calls), check Settings > Privacy & security > Microphone, then start this check again.";
