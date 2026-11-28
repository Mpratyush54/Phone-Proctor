/**
 * The page a browser gets at /candidate without the installed app's desktop proof (#120). The exam
 * page only opens inside the Phone-Proctor desktop app, so this explains where to go instead of
 * showing a bare 403. Self-contained (inline styles only; the CSP allows them) and free of scripts.
 */
export const CANDIDATE_APP_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Open the Phone-Proctor app</title>
<style>
  :root { --surface: #ffffff; --subtle: #f7f7f8; --border: #e6e6e9; --text: #18181b; --muted: #5f5f6b; --accent: #2563eb; --mark: #18181b; }
  @media (prefers-color-scheme: dark) {
    :root { --surface: #18181b; --subtle: #111113; --border: #2e2e33; --text: #f4f4f5; --muted: #a8a8b3; --accent: #7aa2ff; --mark: #f4f4f5; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: var(--subtle); color: var(--text);
    font: 16px/1.5 "Inter Variable", Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  header { display: flex; align-items: center; gap: 10px; padding: 16px 24px; border-bottom: 1px solid var(--border); background: var(--surface); font-weight: 600; }
  .mark { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: var(--mark); color: var(--surface); }
  main { flex: 1; display: grid; place-items: center; padding: 32px 16px; }
  .card { width: min(100%, 520px); padding: 32px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  h1 { margin: 0 0 8px; font-size: 24px; letter-spacing: -0.01em; }
  p { margin: 0 0 16px; color: var(--muted); }
  ol { margin: 0 0 16px; padding-left: 20px; }
  li + li { margin-top: 6px; }
  .note { margin: 0; padding-top: 16px; border-top: 1px solid var(--border); font-size: 14px; }
  a { color: var(--accent); font-weight: 500; }
</style>
</head>
<body>
<header><span class="mark" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 8 3v6c0 5-8 9-8 9S4 17 4 12V6Z"/><path d="m8 12 3 3 5-6"/></svg></span>Phone-Proctor</header>
<main>
  <section class="card" aria-labelledby="title">
    <h1 id="title">Open your exam in the Phone-Proctor app</h1>
    <p>For your exam's security, the exam page only opens inside the installed Phone-Proctor app on your laptop, not in a web browser.</p>
    <ol>
      <li>Open the Phone-Proctor app on your laptop.</li>
      <li>Enter the laptop token from your invigilator and select <strong>Connect to exam</strong>.</li>
      <li>When the exam page opens, enter your candidate code.</li>
    </ol>
    <p class="note">Don't have the app, or lost your laptop token? Ask your invigilator. Staff can <a href="/login">sign in to the console</a>.</p>
  </section>
</main>
</body>
</html>
`;
