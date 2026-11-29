import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "@admin/styles.css";
import "@admin/pages/candidate.css";
import "../shared/app.css";
import { installGuard } from "../shared/guard";
import { App } from "./App";

installGuard({ allowPaste: true });
createRoot(document.getElementById("root")!).render(<React.StrictMode><App/></React.StrictMode>);
