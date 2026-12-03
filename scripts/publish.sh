#!/usr/bin/env bash
# Publishes this repo's committed files to the public repo, which GitHub Pages
# serves from its docs/ folder. Internal notes (PLAN*.md) and the template
# tool stay private. If the "Make a copy" template exists, its code is updated too.
# Usage: npm run release   (or: scripts/publish.sh <git-remote-url>)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PUBLIC_REMOTE="${1:-https://github.com/Cube-VG/splitbot-web.git}"
PRIVATE_ONLY='^(PLAN[^/]*\.md|scripts/template-sync\.js)$'
SECRET_RE='gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}|sk-ant-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY'

cd "$ROOT"
if [ -n "$(git status --porcelain)" ]; then
  echo "Commit or stash your changes first; only committed files are published." >&2
  exit 1
fi
npm run -s build:gas >/dev/null
if [ -n "$(git status --porcelain)" ]; then
  echo "The build changed dist/ or docs/version.json. Commit them, then publish again." >&2
  exit 1
fi
npm run -s check:gas
npm test >/dev/null

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone -q --depth 1 "$PUBLIC_REMOTE" "$TMP/pub"
(cd "$TMP/pub" && git rm -rq --ignore-unmatch . && git clean -fdxq)
git ls-files | grep -Ev "$PRIVATE_ONLY" | while IFS= read -r f; do
  mkdir -p "$TMP/pub/$(dirname "$f")"
  cp -p "$f" "$TMP/pub/$f"
done

if grep -rIlE "$SECRET_RE" "$TMP/pub" --exclude-dir=.git; then
  echo "Something that looks like a key or token is in the files above. Nothing was published." >&2
  exit 1
fi

cd "$TMP/pub"
git add -A
VERSION="$(node -p "require('$ROOT/docs/version.json').version")"
if git diff --cached --quiet; then
  echo "The public repo is already up to date."
else
  git -c user.name="Cube-VG" -c user.email="333407666+Cube-VG@users.noreply.github.com" \
    commit -qm "SplitBot $VERSION: $(git -C "$ROOT" log -1 --format=%s)"
  git push -q origin HEAD:main
  echo "Published SplitBot $VERSION to $PUBLIC_REMOTE"
fi
if [ -f "$HOME/.config/splitbot/template.json" ]; then
  node "$ROOT/scripts/template-sync.js" push || echo "The template Sheet was NOT updated. Run: node scripts/template-sync.js push" >&2
fi
