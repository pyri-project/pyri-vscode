"""pyri_vscode_host.procedure_source, which needs no browser runtime: python -m pytest test/test_procedure_source.py"""

import json
import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).parent.parent / "runtime" / "python"))

from pyri_vscode_host.procedure_source import check_procedure_name, rename_in_procedure_source  # noqa: E402

PYRI = ["procedure:pyri"]
BLOCKLY = ["procedure:blockly"]


def test_pyri_procedure_def_renamed():
    src = "def helper():\n    pass\n\n\ndef old():\n    helper()\n    old_value = 1\n"
    assert rename_in_procedure_source(src, PYRI, "old", "new") == (
        "def helper():\n    pass\n\n\ndef new():\n    helper()\n    old_value = 1\n"
    )
    assert rename_in_procedure_source("async def old (x):\n    pass\n", PYRI, "old", "new") == (
        "async def new (x):\n    pass\n"
    )


def test_pyri_procedure_only_top_level_and_whole_name():
    src = "def older():\n    def old():\n        pass\n"
    assert rename_in_procedure_source(src, PYRI, "old", "new") == src


def test_blockly_definition_block_renamed():
    doc = {
        "blocks": {
            "languageVersion": 0,
            "blocks": [
                {"type": "procedures_defnoreturn", "id": "a", "fields": {"NAME": "old"}},
                {"type": "procedures_defnoreturn", "id": "b", "fields": {"NAME": "other"}},
            ],
        }
    }
    out = json.loads(rename_in_procedure_source(json.dumps(doc), BLOCKLY, "old", "new"))
    assert [b["fields"]["NAME"] for b in out["blocks"]["blocks"]] == ["new", "other"]


@pytest.mark.parametrize("src", ["not json", "{}", json.dumps({"blocks": {"blocks": []}})])
def test_blockly_unexpected_source_unchanged(src):
    assert rename_in_procedure_source(src, BLOCKLY, "old", "new") == src


def test_other_tags_unchanged():
    assert rename_in_procedure_source("def old():\n    pass\n", [], "old", "new") == "def old():\n    pass\n"


@pytest.mark.parametrize("name", ["", "1a", "a-b", "a b", None])
def test_invalid_names(name):
    with pytest.raises(ValueError, match="Invalid procedure name"):
        check_procedure_name(name)
    check_procedure_name("a_1")
