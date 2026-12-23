import assert from "node:assert/strict";
import test from "node:test";
import { greeting, initials, plural, shortReference, statusLabel, statusTone } from "./labels.ts";
import { ApiError, errorMessage, friendlyMessage } from "./api/client.ts";
import { pairingUrl, publicApiOrigin } from "./pairing.ts";
import { candidateMessage, CONNECTION_LOST } from "./candidate-errors.ts";
import { RefreshGate } from "./refresh-gate.ts";

test("plural picks the right form and never prints (s)", () => {
  assert.equal(plural(0, "candidate"), "0 candidates");
  assert.equal(plural(1, "candidate"), "1 candidate");
  assert.equal(plural(2, "candidate"), "2 candidates");
  assert.equal(plural(1, "reply", "replies"), "1 reply");
  assert.equal(plural(3, "reply", "replies"), "3 replies");
  assert.equal(plural(1200, "exam"), "1,200 exams");
});

test("statusLabel maps raw server states to plain words", () => {
  assert.equal(statusLabel("IN_EXAM"), "In progress");
  assert.equal(statusLabel("PAUSED"), "Paused");
  assert.equal(statusLabel("DEGRADED"), "Interrupted");
  assert.equal(statusLabel("ENDED"), "Ended");
  assert.equal(statusLabel("acked"), "Confirmed by device");
  assert.equal(statusLabel("provisional"), "Awaiting review");
  assert.equal(statusLabel(undefined), "Unknown");
  assert.equal(statusLabel("SOME_NEW_STATE"), "Some new state");
});

test("statusTone groups states for colour", () => {
  assert.equal(statusTone("IN_EXAM"), "good");
  assert.equal(statusTone("DEGRADED"), "warning");
  assert.equal(statusTone("offline"), "bad");
  assert.equal(statusTone("whatever"), "neutral");
});

test("initials prefer the name and fall back to the email", () => {
  assert.equal(initials("Demo Staff", "staff@example.com"), "DS");
  assert.equal(initials("", "ada.lovelace@uni.edu"), "AL");
  assert.equal(initials(undefined, "staff@example.com"), "ST");
  assert.equal(initials(undefined, undefined), "?");
  assert.equal(shortReference("3f2a9c1e-0000-4000-8000-000000000000"), "3F2A9C1E");
  assert.equal(greeting(9), "Good morning");
  assert.equal(greeting(14), "Good afternoon");
  assert.equal(greeting(20), "Good evening");
});

test("errorMessage turns server codes into friendly sentences and keeps unknown server text", () => {
  assert.equal(errorMessage(new ApiError(409, "CONFLICT", "exam code exists")), "An exam with this code already exists. Choose a different code.");
  assert.equal(friendlyMessage("CONFLICT", "Something specific"), "Something specific");
  assert.equal(errorMessage(new ApiError(401, "AUTH_DENIED", "x")), "Your session has expired. Sign in again to continue.");
  assert.equal(errorMessage(new ApiError(403, "TENANT_DENIED", "Only an assigned reviewer can decide this finding.")), "Only an assigned reviewer can decide this finding.");
  assert.equal(errorMessage(new ApiError(403, "TENANT_DENIED", "staff not in org")), "You do not have permission for this action, or additional verification is required.");
});

test("pairing URL follows the phone contract exactly", () => {
  assert.equal(
    pairingUrl("https://exams.example.edu/some/path", "3F2A9C1E-0000-4000-8000-00000000ABCD", "K7Q-29X"),
    "phoneproctor://pair?v=1&o=https%3A%2F%2Fexams.example.edu&s=3f2a9c1e-0000-4000-8000-00000000abcd&c=K7Q-29X",
  );
  assert.equal(publicApiOrigin(undefined, "http://127.0.0.1:5173"), "http://127.0.0.1:5173");
  assert.equal(publicApiOrigin("https://api.example.edu/", "http://127.0.0.1:5173"), "https://api.example.edu");
  assert.equal(publicApiOrigin("not a url", "https://a.example"), "https://a.example");
});

test("candidate errors map to calm guidance", () => {
  assert.equal(candidateMessage({ status: 403, code: "DESKTOP_REQUIRED", message: "x" }), "Open the installed Phone-Proctor app to take this exam.");
  assert.equal(candidateMessage({ status: 0, network: true }), CONNECTION_LOST);
  assert.match(candidateMessage({ status: 403, code: "CSRF_DENIED" }), /Reload the page/);
  assert.match(candidateMessage({ status: 401, code: "AUTH_DENIED" }, "join"), /candidate code didn't work/);
  assert.match(candidateMessage({ status: 401, code: "AUTH_DENIED" }), /new candidate code/);
});

test("background refreshes coalesce while a slow load is outstanding", () => {
  const gate = new RefreshGate();
  assert.equal(gate.request(), true, "idle: refresh starts at once");
  gate.start();
  assert.equal(gate.request(), false, "slow load: the 5 s timer must not replace it");
  assert.equal(gate.request(), false, "repeated timers collapse into one");
  assert.equal(gate.finish(), true, "exactly one queued refresh runs after the load settles");
  gate.start();
  assert.equal(gate.finish(), false);
  gate.start(); gate.request(); gate.reset();
  assert.equal(gate.finish(), false, "a foreground retry supersedes queued refreshes");
  gate.start(); gate.abandon();
  assert.equal(gate.request(), true, "an abandoned load does not block later refreshes");
});
