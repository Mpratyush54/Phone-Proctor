#!/usr/bin/env bash
# CI: install a pinned livekit-server (linux amd64) into <dest>/livekit-server and verify its checksum.
# usage: tools/ci/fetch_livekit.sh <dest-dir>
# Same version as loadtest/aws/bootstrap.sh and the local .local/livekit/bin binary.
set -euo pipefail
VERSION=1.13.11
SHA256=1e9ee90ca301e1842b2887fc77cb122759756a9c8aeb4334ee91de3325ec43fb
DEST=${1:?usage: fetch_livekit.sh <dest-dir>}
mkdir -p "$DEST"
if [ -x "$DEST/livekit-server" ] && "$DEST/livekit-server" --version | grep -q "$VERSION"; then
  echo "livekit-server $VERSION cached"
  exit 0
fi
TARBALL=$(mktemp)
curl -fsSL --retry 3 -o "$TARBALL" "https://github.com/livekit/livekit/releases/download/v${VERSION}/livekit_${VERSION}_linux_amd64.tar.gz"
echo "$SHA256  $TARBALL" | sha256sum -c -
tar -xzf "$TARBALL" -C "$DEST" livekit-server
rm -f "$TARBALL"
"$DEST/livekit-server" --version
