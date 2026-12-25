"""Optional Chromium smoke test. Starts a throwaway, loopback-only CRM demo."""
import os
import secrets
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright


def check(page):
    def card(i):
        return page.locator(f'.react-flow__node[data-id="{i}"]')

    def centre(locator):
        box = locator.bounding_box()
        return box["x"] + box["width"]/2, box["y"] + box["height"]/2

    def drag(a, b):
        page.mouse.move(*a)
        page.mouse.down()
        page.mouse.move(a[0]+7, a[1]+7, steps=4)
        page.mouse.move(*b, steps=24)
        page.mouse.up()

    def add(name):
        source = page.locator(".fs-list").get_by_text(name, exact=True)
        drag(centre(source), centre(page.locator(".fs-node.finish")))
        panel.locator("fieldset").wait_for()

    def done():
        panel.locator(".fs-done").click()

    def button(label):
        workspace.get_by_role("button", name=label, exact=True).click()

    workspace = page.locator("#graph-workspace")
    panel = workspace.locator(".fs-studio aside")
    workspace.locator("select").nth(2).select_option("scratch")
    card(-1).click()
    panel.locator("select").select_option("appointment.confirmed")
    done()
    add("If / else")
    panel.get_by_label("Tag", exact=True).fill("example")
    done()
    add("Wait")
    panel.locator('input[type="number"]').fill("30")
    done()
    add("Add tag")
    panel.get_by_label("Tag", exact=True).fill("ready")
    done()
    drag(centre(card(2)), centre(card(1)))
    card(1).get_by_text("Add tag", exact=True).wait_for()
    drag(centre(card(0).locator("[data-handleid=no]")),
         centre(card(2).locator("[data-handleid=jump]")))
    card(0).click()
    assert panel.locator("select").last.input_value() == "2"
    done()
    card(2).click()
    panel.locator(".fs-danger").click()
    assert "No path" in panel.get_by_role("alert").inner_text()
    done()
    workspace.get_by_title("Undo", exact=True).click()
    workspace.get_by_title("Redo", exact=True).click()
    button("Save draft")
    workspace.get_by_text("Draft saved.", exact=True).wait_for()
    button("Back to workflows")
    button("Untitled workflow")
    card(0).click()
    assert panel.locator("select").last.input_value() == "2"
    card(-1).get_by_text("Appointment booked",exact=True).wait_for()
    done()
    page.set_viewport_size({"width":390,"height":830})
    page.wait_for_function("""() => {
        const route = document.querySelector('[data-id="no0"] path');
        return route && route.getBoundingClientRect().right < innerWidth;
    }""")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


with tempfile.TemporaryDirectory() as scratch, sync_playwright() as p:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port = str(sock.getsockname()[1])
    password = secrets.token_urlsafe()
    env = dict(PATH=os.environ["PATH"],HOME=scratch,CRM_DEMO="1",
               CRM_DATA_DIR=scratch,CRM_PORT=port,CRM_ADMIN_PASSWORD=password)
    server = subprocess.Popen(["node","server.mjs"],env=env,
                              cwd=Path(__file__).resolve().parents[1])
    try:
        browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM"))
        page = browser.new_page(viewport={"width":1400,"height":880},
                                http_credentials={"username":"admin","password":password})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(7000)
        for _ in range(100):
            if server.poll() is not None:
                raise RuntimeError("Demo failed to start")
            with socket.socket() as probe:
                if not probe.connect_ex(("127.0.0.1",int(port))):
                    break
            time.sleep(0.05)
        else:
            raise RuntimeError("Demo startup timed out")
        page.goto(f"http://127.0.0.1:{port}/admin/automation")
        check(page)
        assert not errors, errors
        print("Passed workflow editor interactions")
    finally:
        server.terminate()
        server.wait(timeout=5)
