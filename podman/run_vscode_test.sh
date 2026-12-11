#!/bin/sh
# Run the extension in VS Code (Xvfb) inside the stack's pod, with no network, and run test/vscode/suite.cjs.
# Needs podman/stack.sh start. Screenshots and logs go to $OUT (default /tmp/pyri-vscode-test).
# CAMERA_VIEW=mjpeg|pixijs: the camera view mode (setting pyri.cameraView, default mjpeg).
# THEME: a VS Code color theme, e.g. "Default Light Modern" (default: VS Code's default, dark).
# DEBUGPY_SANDBOX=1: also test VS Code's Python debugger (ms-python.debugpy) on a sandbox plugin; the stack must be
# started with DEBUGPY_SANDBOX=1 too.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
out="${OUT:-/tmp/pyri-vscode-test}"
rm -rf "$out"; mkdir -p "$out"
# Rebuilt when the Containerfile changes (the image is labeled with its hash)
hash="$(sha256sum "$here/Containerfile.vscode" | cut -d' ' -f1)"
if ! podman image exists localhost/pyri-vscode-test:latest \
    || [ "$(podman image inspect --format '{{index .Labels "containerfile-hash"}}' localhost/pyri-vscode-test:latest)" != "$hash" ]; then
    podman build --label "containerfile-hash=$hash" -t localhost/pyri-vscode-test:latest -f "$here/Containerfile.vscode" "$here"
fi
podman run --rm --pod pyri-vscode-stack --shm-size=1g -v "$repo:/w:Z" -v "$out:/out:Z" -w /w \
    -e PYRI_TEST_OUT=/out -e PYRI_CAMERA_VIEW="${CAMERA_VIEW:-mjpeg}" -e PYRI_THEME="${THEME:-}" -e PYRI_DEBUGPY_PORT="${DEBUGPY_SANDBOX:+5678}" -e ELECTRON_ENABLE_LOGGING="${ELECTRON_ENABLE_LOGGING:-}" localhost/pyri-vscode-test:latest \
    sh -c '{ dbus-run-session -- xvfb-run -a -s "-screen 0 1600x1000x24" node test/vscode/run.cjs; echo $? > /out/exit_code; } 2>&1 \
        | tee /out/vscode_test.txt; exit "$(cat /out/exit_code)"' && status=0 || status=$?
echo "Screenshots and logs: $out"
exit $status
