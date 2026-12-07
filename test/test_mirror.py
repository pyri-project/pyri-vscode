"""Step 4 check: the mirrored Jog and Devices panels in a real browser (Chromium via Playwright), against the shared
runtime in test/mirror_server.mjs. Run in the stack's pod (podman/run_mirror_test.sh)."""

import re
import time

import pytest
from playwright.sync_api import Page, expect

BASE = "http://localhost:8100"


def joint_pos(page: Page, i: int) -> float:
    return float(page.locator(f"#joint_pos_{i}").first.text_content())


def test_devices_panel(page: Page):
    page.goto(f"{BASE}/panel/devices")
    expect(page.locator("#mirror")).to_contain_text("ur5e_robot", timeout=30000)
    # bootstrap-table's rows rendered by the runtime, styled by the page's Bootstrap CSS
    assert page.locator("#mirror table").count() >= 1
    page.screenshot(path="/out/devices.png", full_page=True)


def test_jog_panel_moves_robot(page: Page):
    page.goto(f"{BASE}/panel/jog")
    expect(page.locator("#mirror")).to_contain_text("Joint Jog", timeout=30000)
    expect(page.locator("#joint_pos_0")).to_have_text(re.compile(r"-?\d+\.\d+"), timeout=30000)

    page.get_by_role("button", name="Enable Jog").click()
    expect(page.locator("#mirror")).to_contain_text("Mode: Jog", timeout=15000)

    # 100% speed, then hold J1+ for 2 s: the press and release are pointer events sent to the runtime
    page.locator("label", has_text="100%").click()
    before = joint_pos(page, 0)
    button = page.get_by_role("button", name="J1+")
    button.hover()
    page.mouse.down()
    time.sleep(2)
    page.mouse.up()
    time.sleep(1)
    after = joint_pos(page, 0)
    assert after > before + 1, f"J1 went from {before} to {after}"

    # The jog stopped on release: the position holds
    time.sleep(1)
    assert abs(joint_pos(page, 0) - after) < 0.5
    page.screenshot(path="/out/jog.png", full_page=True)
