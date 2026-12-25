#!/usr/bin/env bash
# Installs one sampler as a systemd user service and starts it, in place of the one installed before:
# observe.py (also sends session states) with Python 3.9+, else sampler.py.
# Undo: systemctl --user disable --now hub-machine-status && rm -r ~/.local/share/hub/machine-status ~/.config/systemd/user/hub-machine-status.service
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
dir="$HOME/.local/share/hub/machine-status"
py=/usr/bin/python3
# The reading stays on this machine: it only shows that observe.py works here.
if "$py" -I -c 'import sys; sys.exit(sys.version_info < (3, 9))' && "$py" -I "$src/observe.py" >/dev/null; then
  script=observe.py other=sampler.py args=" --publish" python="$py -I" cpu=20% mem=128M
else
  echo "Python 3.9+ not usable at $py: installing the older sampler, which sends no session states" >&2
  script=sampler.py other=observe.py args="" python="$py" cpu=5% mem=64M
fi
mkdir -p "$dir" "$HOME/.config/systemd/user"
cp "$src/$script" "$dir/"
cat > "$HOME/.config/systemd/user/hub-machine-status.service" <<UNIT
[Unit]
Description=Hub machine status sampler
After=network-online.target

[Service]
ExecStart=$python $dir/$script$args
Restart=always
RestartSec=5
Nice=10
CPUQuota=$cpu
MemoryMax=$mem

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable hub-machine-status
# restart, not start: a sampler that is already running would keep the old script.
systemctl --user restart hub-machine-status
rm -f "$dir/$other"
echo "hub-machine-status running ($script)"
# A sampler started another way would overwrite this one's readings with its own.
main="$(systemctl --user show -p MainPID --value hub-machine-status || true)"
extra="$(pgrep -u "$(id -u)" -f 'python[^ ]* .*(observe\.py --publish|machine-status/sampler\.py)' | grep -vx "${main:-0}" || true)"
if [ -n "$extra" ]; then echo "Another sampler is running too; stop it: pid" $extra >&2; fi
