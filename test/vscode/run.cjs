// Launch VS Code (downloaded in the test image) with the extension, and run test/vscode/suite.cjs in it
const fs = require("node:fs");
const path = require("node:path");
const { runTests } = require("@vscode/test-electron");

const repo = path.resolve(__dirname, "..", "..");
const userDir = (process.env.PYRI_TEST_OUT ?? "/tmp") + "/vscode-user";
// The camera view mode under test (setting pyri.cameraView)
fs.mkdirSync(path.join(userDir, "User"), { recursive: true });
fs.writeFileSync(path.join(userDir, "User", "settings.json"),
                 JSON.stringify({ "pyri.cameraView": process.env.PYRI_CAMERA_VIEW ?? "mjpeg",
                                 // VS Code's built-in chat (agent host) crashed the renderer in some runs (code 133)
                                 "chat.disableAIFeatures": true,
                                 // THEME (podman/run_vscode_test.sh): a color theme, e.g. "Default Light Modern"
                                 ...(process.env.PYRI_THEME ? { "workbench.colorTheme": process.env.PYRI_THEME } : {}) },
                                 null, 2));
// PYRI_DEBUGPY_PORT (run_vscode_test.sh DEBUGPY_SANDBOX=1): the image's Python debugger extension is enabled, for the
// test of debugging a sandbox plugin; otherwise all installed extensions are disabled
const debugpy = !!process.env.PYRI_DEBUGPY_PORT;
const extensionsDir = "/tmp/vscode-ext";
if (debugpy) fs.cpSync("/opt/vscode-extensions", extensionsDir, { recursive: true });
runTests({
    vscodeExecutablePath: fs.readFileSync("/opt/vscode-test/executable", "utf8").trim(),
    extensionDevelopmentPath: repo,
    extensionTestsPath: path.join(__dirname, "suite.cjs"),
    launchArgs: [...(debugpy ? [] : ["--disable-extensions"]), "--no-sandbox", "--disable-gpu",
                 "--disable-workspace-trust", "--user-data-dir=" + userDir, "--extensions-dir=" + extensionsDir,
                 "--skip-welcome",
                 "--skip-release-notes", "--window-size=1600,1000"],
}).then(() => process.exit(0), (e) => { console.error(`Tests failed: ${e}`); process.exit(1); });
