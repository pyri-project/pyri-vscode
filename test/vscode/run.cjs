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
runTests({
    vscodeExecutablePath: fs.readFileSync("/opt/vscode-test/executable", "utf8").trim(),
    extensionDevelopmentPath: repo,
    extensionTestsPath: path.join(__dirname, "suite.cjs"),
    launchArgs: ["--disable-extensions", "--no-sandbox", "--disable-gpu", "--disable-workspace-trust",
                 "--user-data-dir=" + userDir, "--extensions-dir=/tmp/vscode-ext", "--skip-welcome",
                 "--skip-release-notes", "--window-size=1600,1000"],
}).then(() => process.exit(0), (e) => { console.error(`Tests failed: ${e}`); process.exit(1); });
