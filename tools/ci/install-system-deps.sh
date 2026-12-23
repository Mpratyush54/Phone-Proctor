#!/usr/bin/env bash
# CI (Ubuntu 24.04): system libraries that PySide6 (QtGui offscreen, QtWebEngine, QtMultimedia)
# and OpenCV need, plus ffmpeg for the VP8 still-encoding test. GitHub's runner image lacks most of them.
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends \
  ffmpeg \
  libegl1 libgl1 libopengl0 libglib2.0-0t64 libdbus-1-3 libfontconfig1 libfreetype6 \
  libxkbcommon0 libxkbcommon-x11-0 libx11-xcb1 libxcb-cursor0 libxcb-icccm4 libxcb-image0 \
  libxcb-keysyms1 libxcb-randr0 libxcb-render-util0 libxcb-shape0 libxcb-xinerama0 libxcb-xkb1 \
  libnss3 libnspr4 libxcomposite1 libxdamage1 libxrandr2 libxtst6 libxkbfile1 libxshmfence1 \
  libgbm1 libdrm2 libasound2t64 libpulse0 libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 \
  > /dev/null
