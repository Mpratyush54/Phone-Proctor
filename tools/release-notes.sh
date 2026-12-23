#!/usr/bin/env bash
# Print Markdown release notes for <tag> (or HEAD) since the previous release tag.
#
#   tools/release-notes.sh v0.2.0 > notes.md
#   tools/release-notes.sh HEAD 0.2.0      # preview before tagging: <ref> <version>
#
# Sections: the curated CHANGELOG.md entry for the version (if any), the commits on the first-parent
# history since the previous tag, and the issues / pull requests those commits reference (#123),
# with titles looked up through `gh` when it is available and authenticated (GH_TOKEN in CI).
# Previous tag: the newest final vX.Y.Z tag before <ref>; for a pre-release, the newest v* tag.
set -Eeuo pipefail

REF="${1:-HEAD}"
VERSION="${2:-${REF#v}}"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

if [[ "$VERSION" == *-* ]]; then pattern='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; else pattern='^v[0-9]+\.[0-9]+\.[0-9]+$'; fi
PREVIOUS="$(git tag --merged "$REF^" --sort=-v:refname 2>/dev/null | grep -E "$pattern" | grep -vE -- '-(test|dryrun)' | head -n1 || true)"
if [[ -n "$PREVIOUS" ]]; then RANGE="$PREVIOUS..$REF"; SINCE="since $PREVIOUS"; else RANGE="$REF"; SINCE="(first release)"; fi
LIMIT=300

# 1. Curated changelog entry: the "## [X.Y.Z]" section (pre-release suffix ignored).
BASE="${VERSION%%-*}"
if [[ -f CHANGELOG.md ]]; then
  entry="$(awk -v v="$BASE" '
    /^## \[/ { if (found) exit; if (index($0, "## [" v "]") == 1) { found = 1; next } }
    found { print }' CHANGELOG.md | sed -e '/./,$!d')"
  if [[ -n "${entry//[[:space:]]/}" ]]; then
    printf '## Highlights\n\n%s\n\n' "$entry"
  fi
fi

# 2. Commits (first parent: one line per merged pull request or direct commit).
total="$(git rev-list --first-parent --count "$RANGE")"
printf '## Commits %s\n\n' "$SINCE"
git log --first-parent --no-decorate --format='- %s (%h)' -n "$LIMIT" "$RANGE"
if (( total > LIMIT )); then printf -- '- ... and %d older commits\n' "$(( total - LIMIT ))"; fi
printf '\n'

# 3. Issues and pull requests referenced anywhere in the range (subjects and bodies, all parents).
mapfile -t refs < <(git log --format='%s%n%b' "$RANGE" | grep -oE '(^|[^A-Za-z0-9/&])#[0-9]+' | grep -oE '[0-9]+' | sort -n -u | tail -n 150)
if (( ${#refs[@]} )); then
  printf '## Issues and pull requests referenced\n\n'
  # One paginated listing (issues and pull requests share numbers) instead of a call per reference.
  declare -A titles=()
  if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
    slug="${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || true)}"
    if [[ -n "$slug" ]] && listing="$(gh api --paginate "repos/$slug/issues?state=all&per_page=100" \
        --jq '.[] | "\(.number)\t\(.title) (\(if .pull_request then "pull request" else "issue" end), \(.state))"' 2>/dev/null)"; then
      while IFS=$'\t' read -r number text; do
        [[ "$number" =~ ^[0-9]+$ ]] && titles[$number]="$text"
      done <<< "$listing"
    fi
  fi
  for n in "${refs[@]}"; do
    if [[ -n "${titles[$n]:-}" ]]; then printf -- '- #%s %s\n' "$n" "${titles[$n]}"; else printf -- '- #%s\n' "$n"; fi
  done
  printf '\n'
fi
