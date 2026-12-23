# Public site

The marketing page for Invigil (the product built in this repository, formerly Phone-Proctor), served at https://invigil.tech from our k3s server (see **Hosting** below). Plain HTML and CSS, no build step. Tokens and type follow the staff console (`admin/DESIGN.md`); Inter is bundled under `static/fonts/` (SIL Open Font License, `LICENSE-Inter.txt`), so the site makes no third-party requests.

| File | What it is |
| --- | --- |
| `index.html` | Landing page |
| `ai-proctoring.html` | AI proctoring explainer: where the automatic checks run, the thresholds, what they can’t detect (copy kept in step with the homepage) |
| `privacy.html` | Privacy Policy (DPDP Act 2023): website and exam service |
| `terms.html` | Terms of Service |
| `404.html` | Not-found page (sets its own base path, so it works at any depth) |
| `static/site.css`, `static/site.js` | Styles (light only: white surfaces, hairline borders, one blue for actions) and the sticky-header shadow |
| `static/img/` | Console screenshots: `<name>-1x.webp`, `<name>-2x.webp` and a `<name>.png` fallback |
| `favicon.svg`, `favicon.png`, `static/apple-touch-icon.png`, `static/og-image.png` | Icons and the social preview image (rendered from the live desk screenshot) |

## Images

Every product image is a real screenshot of the staff console (`admin/`) running against a mocked API with synthetic data: a fictional institution (Lakeview Institute), exams and candidates. Camera tiles have no real feed when mocked, so they show drawn, neutral placeholders (an exam page, a head-and-shoulders silhouette, a laptop on a desk), never photos of people.

To retake them: start the console (`npm --prefix admin run dev -- --port 5199`), capture at 2x device pixel ratio with Playwright, serving the API from fixtures, then resize to WebP at 1x and 2x and a 256-colour PNG fallback. Keep the file names so the `srcset`s in `index.html` still match, and update each `<img>`'s `width` and `height` if the aspect ratio changes.

## Capacity

The page does not state a concurrent-candidate number. Two `CAPACITY` comments in `index.html` (the hosting section and the FAQ) mark where to add the measured figure once the current build's load test is published.

Preview locally with any static server from the repository root, for example `npx serve site`.

## Before launch

- **Contact address.** It appears in one place: the `CONTACT` comment in the contact section of `index.html` (`sales@invigil.tech`, used by the demo and pilot buttons and the plain address line). Every other "Request a demo" and "Request a pilot" link points to that section.
- **Site address.** The canonical, Open Graph, `robots.txt` and `sitemap.xml` URLs use `https://invigil.tech/`. Replace that string in `index.html`, `privacy.html`, `terms.html`, `robots.txt` and `sitemap.xml` if the address changes.
- **Product name and logo.** "Invigil" is used in page titles, the header and footer, and the copy. The logo is an "i" made of a camera lens (the dot) and a phone (the stem), white on the action blue `#2563eb`: inline in each page, `favicon.svg`, and `favicon.png` / `static/apple-touch-icon.png` / the mark on `static/og-image.png` drawn from the same shapes.
- **Legal pages.** Invigil is a product of Neural Nexus. Arbitration sits in the city of the registered office. Website logs are kept 180 days (CERT-In); see Hosting. Have counsel review both. Change the effective date when either changes.

## Hosting

The site runs as a container on our k3s server, not on GitHub Pages.

1. **Image.** `.github/workflows/site.yml` runs on pushes to `master` or `phase0/hardening` that touch `site/`. It checks that every local link resolves, builds `site/deploy/Dockerfile` (unprivileged nginx, `site/deploy/nginx.conf`), pushes `ghcr.io/mpratyush54/invigil-site:<sha>` and `:latest`, serves the image once to fetch the pages, then pins the sha in `site/k8s/kustomization.yaml`.
2. **Deploy.** The Argo CD Application `invigil-site` (namespace `argocd` on that server) syncs `site/k8s` from this repository's `phase0/hardening` branch into the namespace `invigil-site`, automatically and with self-heal. Two replicas, read-only root filesystem, a NodePort Service on 30480. When `phase0/hardening` is merged, point it at `master`: `kubectl -n argocd patch application invigil-site --type merge -p '{"spec":{"source":{"targetRevision":"master"}}}'`.
3. **TLS and domain.** Host nginx (`/etc/nginx/sites-enabled/invigil.tech.conf`) terminates HTTPS with a Let's Encrypt certificate from certbot (renewed by its timer) and proxies to `127.0.0.1:30480`. DNS (Cloudflare zone `invigil.tech`): `A` records for `invigil.tech` and `www.invigil.tech` to the server's public address; `www` redirects to the apex.
4. **Logs (180 days).** Host nginx writes the site's access and error logs to `/var/log/nginx-invigil/` in the `invigil_cert` format (ISO 8601 time, the visitor's address from `CF-Connecting-IP`, request, status, referrer, user agent, Cloudflare ray ID). `/etc/logrotate.d/invigil-site` rotates them daily and keeps 180 compressed days, as the CERT-In Directions of 28 April 2022 require and as the Privacy Policy states. The directory is outside `/var/log/nginx/`, so the server's other sites keep their own 14-day rotation. The server clock is NTP-synchronised, which the same Directions require.

Roll back by reverting the pin commit in `site/k8s/kustomization.yaml`, or with `argocd app rollback invigil-site`.

### Changing the domain

Add an `A` record for the new name to the server's public address, add it to `server_name` in the host nginx file, run `certbot --nginx -d <domain>`, and replace `https://invigil.tech/` in `index.html`, `privacy.html`, `robots.txt` and `sitemap.xml`.
