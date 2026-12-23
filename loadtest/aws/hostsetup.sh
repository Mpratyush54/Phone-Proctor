#!/bin/bash
# Run on each host after the code is unpacked: LiveKit CLI (for `lk load-test` bulk publishers).
set -e
if ! command -v lk >/dev/null; then
  url=$(curl -s https://api.github.com/repos/livekit/livekit-cli/releases/latest | jq -r '.assets[].browser_download_url' | grep 'linux_amd64.tar.gz$' | head -1)
  curl -fsSL "$url" | sudo tar -xz -C /usr/local/bin lk
fi
lk --version || true
/opt/venv/bin/python -c "import livekit.rtc, cv2, numpy; print('python', livekit.rtc.__version__, cv2.__version__)"
livekit-server --version
node --version
