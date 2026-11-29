/**
 * Policy for a new exam created in the console (#118), the same as the server's default for an exam
 * created without a policy (SECURE_DEFAULT_POLICY in server/src/validation.ts): camera and screen,
 * phone evidence, the audio beacon, the Windows laptop lock, the laptop network lock and the default checks before the exam. Staff can turn things
 * off in exam setup before opening enrollment.
 */
export const SECURE_DEFAULT_POLICY = Object.freeze({ camera: true, screen: true, phone_evidence: true, audio_beacon: true, lockdown: true, prechecks: true, network_lock_required: true });
