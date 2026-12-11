"""A sandbox function plugin for the VS Code test of debugpy (test/vscode/suite.cjs): with DEBUGPY_SANDBOX=1,
podman/stack.sh runs the stack's sandbox under debugpy with this folder on PYTHONPATH"""

from pyri.plugins.sandbox_functions import PyriSandboxFunctionsPluginFactory


def vscode_debugpy_scale(x):
    scaled = x * 3
    return scaled  # @plugin_bp


class _Factory(PyriSandboxFunctionsPluginFactory):
    def get_plugin_name(self):
        return "pyri-vscode-debugpy-plugin"

    def get_sandbox_function_names(self):
        return ["vscode_debugpy_scale"]

    def get_sandbox_functions(self):
        return {"vscode_debugpy_scale": vscode_debugpy_scale}


def get_sandbox_functions_factory():
    return _Factory()
