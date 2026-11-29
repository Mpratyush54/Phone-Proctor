# Public site

The marketing page for Phone-Proctor, published to GitHub Pages by `.github/workflows/pages.yml` on pushes to `master` or `phase0/hardening` that touch `site/`, or by running the **Pages** workflow by hand. Plain HTML and CSS, no build step. Tokens and type follow the staff console (`admin/DESIGN.md`); Inter is bundled under `static/fonts/` (SIL Open Font License, `LICENSE-Inter.txt`), so the site makes no third-party requests.

| File | What it is |
| --- | --- |
| `index.html` | Landing page |
| `privacy.html` | Summary of `docs/privacy.md` |
| `404.html` | Not-found page (sets its own base path, so it works at any depth) |
| `static/site.css`, `static/site.js` | Styles (light and dark) and the theme toggle |
| `favicon.svg`, `favicon.png`, `static/apple-touch-icon.png`, `static/og-image.png` | Icons and the social preview image |

Preview locally with any static server from the repository root, for example `npx serve site`.

## Before launch

- **Contact address.** It appears in one place: the `CONTACT` comment in the contact section of `index.html` (`demo@example.com`, a placeholder). Every other "Request a demo" link points to that section.
- **Site address.** The canonical, Open Graph, `robots.txt` and `sitemap.xml` URLs use `https://mpratyush54.github.io/Phone-Proctor/`. Replace that string in `index.html`, `privacy.html`, `robots.txt` and `sitemap.xml` if the address changes.
- **Product name.** "Phone-Proctor" is used in page titles, the header and footer, and the copy.
- **Privacy document link.** `privacy.html` links to `docs/privacy.md` on `phase0/hardening`; point it at `master` once that branch is merged.

## Custom domain (not set)

With a workflow-deployed site, GitHub ignores a `CNAME` file; the domain is a repository setting.

1. At the DNS provider, add a `CNAME` record from the subdomain (for example `www.example.in`) to `mpratyush54.github.io`. For an apex domain, add `A` records to 185.199.108.153, 185.199.109.153, 185.199.110.153 and 185.199.111.153.
2. Set the domain: **Settings → Pages → Custom domain**, or `gh api -X PUT repos/Mpratyush54/Phone-Proctor/pages -f cname=www.example.in`. Turn on **Enforce HTTPS** once the certificate is issued.
3. Replace the site address above with the new domain. Relative links already work at the domain root, and `404.html` detects whether it is served under `/Phone-Proctor/` or at `/`.
