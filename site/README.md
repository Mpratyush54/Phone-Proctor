# Public site

The marketing page for Invigil (the product built in this repository, formerly Phone-Proctor), published to GitHub Pages by `.github/workflows/pages.yml` on pushes to `master` or `phase0/hardening` that touch `site/`, or by running the **Pages** workflow by hand. Plain HTML and CSS, no build step. Tokens and type follow the staff console (`admin/DESIGN.md`); Inter is bundled under `static/fonts/` (SIL Open Font License, `LICENSE-Inter.txt`), so the site makes no third-party requests.

| File | What it is |
| --- | --- |
| `index.html` | Landing page |
| `privacy.html` | Summary of `docs/privacy.md` |
| `404.html` | Not-found page (sets its own base path, so it works at any depth) |
| `static/site.css`, `static/site.js` | Styles (light only: white surfaces, hairline borders, one blue for actions) and the sticky-header shadow |
| `static/img/` | Console screenshots: `<name>-1x.webp`, `<name>-2x.webp` and a `<name>.png` fallback |
| `favicon.svg`, `favicon.png`, `static/apple-touch-icon.png`, `static/og-image.png` | Icons and the social preview image (rendered from the live desk screenshot) |

## Images

Every product image is a real screenshot of the staff console (`admin/`) running against a mocked API with synthetic data: a fictional institution (Lakeview Institute), exams and candidates. Camera tiles have no real feed when mocked, so they show drawn, neutral placeholders (an exam page, a head-and-shoulders silhouette, a laptop on a desk), never photos of people. The page's footer credits say so.

To retake them: start the console (`npm --prefix admin run dev -- --port 5199`), capture at 2x device pixel ratio with Playwright, serving the API from fixtures, then resize to WebP at 1x and 2x and a 256-colour PNG fallback. Keep the file names so the `srcset`s in `index.html` still match, and update each `<img>`'s `width` and `height` if the aspect ratio changes.

## Capacity

The page does not state a concurrent-candidate number. Two `CAPACITY` comments in `index.html` (the hosting section and the FAQ) mark where to add the measured figure once the current build's load test is published.

Preview locally with any static server from the repository root, for example `npx serve site`.

## Before launch

- **Contact address.** It appears in one place: the `CONTACT` comment in the contact section of `index.html` (`demo@example.com`, a placeholder). Every other "Request a demo" link points to that section.
- **Site address.** The canonical, Open Graph, `robots.txt` and `sitemap.xml` URLs use `https://invigil.tech/`. Replace that string in `index.html`, `privacy.html`, `robots.txt` and `sitemap.xml` if the address changes.
- **Product name and logo.** "Invigil" is used in page titles, the header and footer, and the copy. The logo is an "i" made of a camera lens (the dot) and a phone (the stem), white on the action blue `#2563eb`: inline in each page, `favicon.svg`, and `favicon.png` / `static/apple-touch-icon.png` / the mark on `static/og-image.png` drawn from the same shapes.
- **Privacy document link.** `privacy.html` links to `docs/privacy.md` on `phase0/hardening`; point it at `master` once that branch is merged.

## Custom domain: invigil.tech

The pages already use `https://invigil.tech/` as their address. Until the domain is set, the site is still served at https://mpratyush54.github.io/Phone-Proctor/.

1. At the DNS provider for `invigil.tech`, add four `A` records for the apex (`@`): 185.199.108.153, 185.199.109.153, 185.199.110.153, 185.199.111.153. Optionally the IPv6 `AAAA` records 2606:50c0:8000::153, 2606:50c0:8001::153, 2606:50c0:8002::153, 2606:50c0:8003::153. Add a `CNAME` record from `www` to `mpratyush54.github.io`. If the DNS is on Cloudflare, set these to DNS only (grey cloud) so GitHub can issue the certificate.
2. Set the domain (a workflow-deployed site ignores a `CNAME` file): **Settings → Pages → Custom domain** = `invigil.tech`, or `gh api -X PUT repos/Mpratyush54/Phone-Proctor/pages -f cname=invigil.tech`. Then turn on **Enforce HTTPS** once the certificate is issued (usually within an hour).
3. `404.html` detects whether it is served under `/Phone-Proctor/` or at `/`, so it works at both addresses.
