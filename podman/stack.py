"""Start the PyRI stack for the tests (in the pod's stack container): the mini training sim (headless), pyri-core
(all services + pyri-webui-server on :8000), and the sim robot, gripper and camera added as robot, tool and camera.
Prints STACK READY, then runs until stopped. Reuses pyri-integration-tests' helpers (mounted at /work)."""

import os
import shutil
import signal
import subprocess
import sys
import time

sys.path.insert(0, "/work/pyri-integration-tests/tests")
import pyri_test_util as util  # noqa: E402

log_dir = os.environ.get("PYRI_STACK_LOG_DIR", "/out")
os.makedirs(log_dir, exist_ok=True)
procs = []


def start(args, name):
    log = open(os.path.join(log_dir, name), "w")
    p = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT)
    procs.append(p)
    return p


def stop(*_):
    for p in reversed(procs):
        p.send_signal(signal.SIGINT)
    for p in reversed(procs):
        try:
            p.wait(20)
        except subprocess.TimeoutExpired:
            p.kill()
    sys.exit(0)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)

sim = start([shutil.which("robotraconteur-mini-training-sim"), "--headless"], "mini_sim.txt")
util.wait_connect(util.SIM_ROBOT_URL, timeout=60, process=sim)
core_args = [shutil.which("pyri-core"), "--db-file=/tmp/pyri.db"]
if os.environ.get("PYRI_STACK_DEBUGPY") == "1":
    # The sandbox under debugpy, with the test plugin (stack.sh DEBUGPY_SANDBOX=1)
    core_args.append("--debugpy-service=sandbox:5678")
    os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, ["/w/test/debugpy_plugin", os.environ.get("PYTHONPATH")]))
core = start(core_args, "pyri_core.txt")
device_manager = util.wait_connect(util.DEVICE_MANAGER_URL, timeout=60, process=core)
util.wait_for(
    lambda: util.DEFAULT_DEVICES <= {d.nickname for d in device_manager.getf_active_devices()},
    timeout=90,
    message="the default devices were not added",
)

detected = util.wait_for(
    lambda: (lambda n: n if set(util.SIM_DEVICES.values()) <= set(n) else None)(
        {str(d.device.name): d.device for d in device_manager.getf_detected_devices()}
    ),
    timeout=60,
    message="the simulator devices were not detected",
)
for nickname, device_name in util.SIM_DEVICES.items():
    device_manager.add_device(detected[device_name], nickname, [])
devices_states = util.connect(util.DEVICES_STATES_URL)
util.wait_for(
    lambda: all(
        n in s and s[n].connected and s[n].ready
        for s in [devices_states.devices_states.PeekInValue()[0].devices_states]
        for n in util.SIM_DEVICES
    ),
    timeout=60,
    message="the simulator devices are not ready",
)

# A procedure and a global to look at
var_storage = util.connect(util.VARIABLE_STORAGE_URL)
util.add_procedure(var_storage, "hello_vscode", 'def hello_vscode():\n    print("Hello from PyRI")\n', "pyri")
util.add_global(var_storage, "greeting", "string", "hello")
# A second configuration, for the status bar's configuration selector
if "vscode_other" not in [c.name for c in var_storage.getf_configurations()]:
    var_storage.add_configuration("vscode_other", "integration test")
# A bundle: a folder in the Globals tree. vscode_capture_state is quiet: it shows only in the folder, or with Show quiet
util.add_global(var_storage, "vscode_capture", "string", "image", tags=["bundle:vscode_capture=1"])
util.add_global(
    var_storage, "vscode_capture_state", "string", "state", tags=["bundle:vscode_capture=2", "display:quiet"]
)
print("STACK READY", flush=True)

while True:
    time.sleep(1)
    for p in procs:
        if p.poll() is not None:
            print(f"Process {p.args[0]} exited with {p.returncode}", flush=True)
            stop()
