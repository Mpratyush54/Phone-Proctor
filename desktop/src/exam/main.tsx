import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "@admin/styles.css";
import "../shared/app.css";
import { installGuard } from "../shared/guard";
import { invoke } from "../shared/ipc";
import { installShim } from "./fetch-shim";
import { Candidate } from "@admin/pages/Candidate";

installGuard();
installShim();

// The page joins with a one-time handoff from the address. The app redeems the real one in Rust;
// the page only gets a placeholder that tells it it was signed in by the app.
void invoke<{ signed_in: boolean }>("exam_context").catch(() => ({ signed_in: false })).then((context) => {
  if (context.signed_in) window.history.replaceState(null, "", "#handoff=" + "0".repeat(64));
  createRoot(document.getElementById("root")!).render(<React.StrictMode><Candidate/></React.StrictMode>);
});
