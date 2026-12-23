# The public site as a small, unprivileged nginx image (runs as uid 101, listens on 8080).
# Built by .github/workflows/site.yml from the repository root: docker build -f site/deploy/Dockerfile site
FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html ai-proctoring.html privacy.html terms.html 404.html favicon.svg favicon.png robots.txt sitemap.xml /usr/share/nginx/html/
COPY static /usr/share/nginx/html/static
