#!/usr/bin/env bash
# Supervises the desktop. If any core process dies the container exits non-zero
# and Docker restarts it. Chromium alone is simply relaunched.
set -euo pipefail

: "${CLACK_CONTROL_TOKEN:?CLACK_CONTROL_TOKEN is required}"
: "${CLACK_VNC_PASSWORD:?CLACK_VNC_PASSWORD is required}"

RUN=/run/clack
PROFILE=/data/chrome-profile
SCREEN="${CLACK_SCREEN_WIDTH}x${CLACK_SCREEN_HEIGHT}"

control_token=$CLACK_CONTROL_TOKEN
(umask 077; printf '%s\n' "$CLACK_VNC_PASSWORD" > "$RUN/vncpasswd")
# Keep secrets out of the environment of everything started below.
unset CLACK_CONTROL_TOKEN CLACK_VNC_PASSWORD

mkdir -p "$HOME" "$PROFILE" /data/screenshots
rm -f "$RUN/chromium.pid" "$RUN/stopping" "/tmp/.X${DISPLAY#:}-lock"
# Left over when the profile last ran in another container; Chromium would
# refuse to start, believing the profile is open on a different computer.
rm -f "$PROFILE"/Singleton{Lock,Cookie,Socket}

chromium_flags=(
  --user-data-dir="$PROFILE"
  --no-first-run
  --no-default-browser-check
  --restore-last-session
  --hide-crash-restore-bubble
  --password-store=basic
  --disable-gpu
  --disk-cache-size=104857600
  --window-position=0,0
  --window-size="${CLACK_SCREEN_WIDTH},${CLACK_SCREEN_HEIGHT}"
  --start-maximized
)
case "$CLACK_CHROMIUM_SANDBOX" in
  userns)
    if ! unshare --user true 2>/dev/null; then
      echo "clack: this host forbids unprivileged user namespaces, which Chromium's sandbox needs." >&2
      echo "clack: enable them on the host, or set CHROMIUM_SANDBOX=none to accept running without it." >&2
      exit 78
    fi ;;
  none) chromium_flags+=(--no-sandbox --test-type) ;;
  *) echo "clack: invalid CLACK_CHROMIUM_SANDBOX" >&2; exit 78 ;;
esac

run_chromium() {
  while [ ! -e "$RUN/stopping" ]; do
    # Bash starts background jobs with SIGINT ignored; undo that so shutdown()
    # also works while Chromium is still starting.
    env --default-signal=INT /usr/bin/chromium "${chromium_flags[@]}" >/dev/null 2>&1 &
    echo $! > "$RUN/chromium.pid"
    wait $! || true
    sleep 1
  done
}

shutdown() {
  trap '' TERM INT
  touch "$RUN/stopping"
  # Chromium goes first, while X is still up, so it flushes cookies and tabs.
  # It must be SIGINT: on SIGTERM Chromium takes a fast exit path that drops any
  # login from the last 30 seconds or so.
  local pid
  if pid=$(cat "$RUN/chromium.pid" 2>/dev/null) && kill -INT "$pid" 2>/dev/null; then
    for _ in $(seq 100); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "clack: Chromium did not exit within 10s; recent browser data may be lost" >&2
    fi
  fi
  # shellcheck disable=SC2046
  kill $(jobs -p) 2>/dev/null || true
  exit "$1"
}
trap 'shutdown 0' TERM INT

Xvfb "$DISPLAY" -screen 0 "${SCREEN}x24" -nolisten tcp &
for _ in $(seq 100); do
  xdpyinfo >/dev/null 2>&1 && break
  sleep 0.1
done
xdpyinfo >/dev/null

openbox &
x11vnc -display "$DISPLAY" -localhost -rfbport 5900 -passwdfile "$RUN/vncpasswd" \
  -forever -shared -xkb -quiet -o "$RUN/x11vnc.log" &
websockify 0.0.0.0:6080 127.0.0.1:5900 >/dev/null 2>&1 &
CLACK_CONTROL_TOKEN=$control_token node /opt/clack/src/daemon/main.ts &
run_chromium &

status=0
wait -n || status=$?
echo "clack: a core desktop process exited (status $status); shutting down" >&2
shutdown 1
