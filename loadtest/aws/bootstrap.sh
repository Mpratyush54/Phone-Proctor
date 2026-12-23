#!/bin/bash
# EC2 user data for every load-test host (Ubuntu 24.04). Synthetic data only; the host stops itself
# after 3 hours and instance-initiated shutdown terminates it (set at launch).
shutdown -h +180 "phone-proctor load test: 3 hour cap"
set -x
export DEBIAN_FRONTEND=noninteractive
cat > /etc/sysctl.d/90-loadtest.conf <<'EOF'
net.core.rmem_max=26214400
net.core.rmem_default=26214400
net.core.wmem_max=26214400
net.core.wmem_default=26214400
net.core.somaxconn=4096
net.ipv4.ip_local_port_range=10000 65000
fs.file-max=2000000
EOF
sysctl --system
cat > /etc/security/limits.d/90-loadtest.conf <<'EOF'
* soft nofile 1000000
* hard nofile 1000000
EOF
apt-get update -y
apt-get install -y python3-venv python3-dev postgresql postgresql-contrib chrony jq iproute2 sysstat libgl1 libglib2.0-0
systemctl disable --now postgresql || true
cd /opt
curl -fsSL https://nodejs.org/dist/v22.13.0/node-v22.13.0-linux-x64.tar.xz | tar -xJ
ln -sf /opt/node-v22.13.0-linux-x64/bin/node /usr/local/bin/node
ln -sf /opt/node-v22.13.0-linux-x64/bin/npm /usr/local/bin/npm
ln -sf /opt/node-v22.13.0-linux-x64/bin/npx /usr/local/bin/npx
curl -fsSL https://github.com/livekit/livekit/releases/download/v1.13.11/livekit_1.13.11_linux_amd64.tar.gz | tar -xz -C /usr/local/bin livekit-server
python3 -m venv /opt/venv
/opt/venv/bin/pip install --quiet livekit==1.2.1 opencv-python-headless==5.1.0.95 numpy==2.5.5 requests psutil
mkdir -p /opt/pp && chown ubuntu:ubuntu /opt/pp
touch /var/tmp/bootstrap-done
