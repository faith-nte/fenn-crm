"""Optional Chromium smoke test. Starts a throwaway, loopback-only CRM demo."""
import os
import secrets
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright


def check_contrast(page):
    # Check the actual inherited text and nearest opaque background for the
    # controls that once mixed light and dark themes in the workflow editor.
    measurements = page.evaluate("""() => {
        const selectors = ['#graph-workspace h2','.wf-tabs .wf-selected',
             '.fs-heading', '.fs-studio fieldset label', '.fs-studio select',
             '.fs-studio summary', '.fs-done', '.fs-node strong'];
        const luminance = colour => {
            const [r,g,b]=colour.match(/[0-9.]+/g).map(Number).slice(0,3).map(x=>{
                const c=x/255;
                return c<=0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4;
            });
            return 0.2126*r+0.7152*g+0.0722*b;
        };
        return selectors.map(selector=>{
            const el=[...document.querySelectorAll(selector)].find(e=>e.getClientRects().length);
            if(!el)throw Error('Missing '+selector);
            let surface=el;
            while(surface && getComputedStyle(surface).backgroundColor==='rgba(0, 0, 0, 0)')surface=surface.parentElement;
            const a=luminance(getComputedStyle(el).color);
            const b=luminance(getComputedStyle(surface).backgroundColor);
            return [selector,(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)];
        });
    }""")
    for name, ratio in measurements:
        assert ratio >= 4.5, (name,ratio)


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

    response=page.request.post(page.url.split("/admin/")[0]+"/admin/api/marketing/templates",
       headers={"Origin":page.url.split("/admin/")[0]},
       data={"name":"Welcome Email","kind":"transactional","subject":"Welcome, {{name}}","body":"Hello {{name}}, your appointment is booked."})
    assert response.ok,response.text()
    response=page.request.post(page.url.split("/admin/")[0]+"/admin/api/contacts",
       headers={"Origin":page.url.split("/admin/")[0]},
       data={"firstName":"Rae","lastName":"Example","email":"rae@example.invalid"})
    assert response.ok,response.text()
    page.reload()
    workspace = page.locator("#graph-workspace")
    panel = workspace.locator(".fs-studio aside")
    page.keyboard.press("Control+k")
    search = page.locator("#quick-filter")
    search.fill("calendar")
    assert page.locator("#quick-nav-list a:visible").count() == 1
    page.keyboard.press("Escape")
    button("+ Create workflow")
    card(-1).click()
    check_contrast(page)
    page.once("dialog",lambda d: d.accept())
    button("Back to workflows")
    page.locator("#theme-switch").click()
    workspace.locator("select").nth(2).select_option("scratch")
    card(-1).click()
    panel.locator("select").select_option("appointment.confirmed")
    check_contrast(page)
    done()
    button("Test workflow")
    dialog=page.locator("dialog.wf-test")
    dialog.get_by_text("Add an action",exact=False).wait_for()
    page.keyboard.press("Escape")
    add("Wait")
    panel.locator('input[type="number"]').fill("30")
    done()
    add("Send email")
    panel.locator("select").last.select_option(label="Welcome Email")
    done()
    for width in (1400,390):
        page.set_viewport_size({"width":width,"height":830})
        button("Test workflow")
        dialog.get_by_label("Find contact").fill("rae@example.invalid")
        dialog.get_by_role("button",name="Rae Example",exact=False).click()
        dialog.get_by_role("button",name="Preview workflow").click()
        dialog.get_by_text("Subject: Welcome, Rae").wait_for()
        assert "missing email permission" in dialog.inner_text()
        assert not dialog.get_by_role("button",name="Send test email").count()
        dialog.get_by_role("button",name="Change contact").click()
        dialog.get_by_label("Test contact").select_option("manual")
        dialog.get_by_label("Email address",exact=True).fill("unmatched@example.invalid")
        dialog.get_by_label("Name for unmatched preview",exact=False).fill("Robin")
        dialog.get_by_role("button",name="Preview workflow").click()
        dialog.get_by_text("Subject: Welcome, Robin").wait_for()
        assert "No CRM match" in dialog.inner_text()
        dialog.get_by_role("button",name="Change contact").click()
        dialog.get_by_label("Test contact").select_option("sample")
        dialog.get_by_role("button",name="Preview workflow").click()
        dialog.get_by_text("Subject: Welcome, Alex").wait_for()
        assert "Hello Alex, your appointment is booked." in dialog.inner_text()
        assert "After 30 min" in dialog.inner_text()
        assert dialog.evaluate("el=>el.scrollWidth<=el.clientWidth")
        dialog.get_by_role("button",name="Close").click()
    # Intercept both preview and send in the demo to exercise the confirmation
    # without enabling any delivery setting or contacting a provider.
    sent=[]
    def simulate(route):
        payload=route.request.post_data_json
        if payload["operation"]=="send_test_email":
            sent.append(payload)
            route.fulfill(json={"accepted":True})
        elif payload["operation"]=="test":
            data=route.fetch().json()
            data["testDeliveryEnabled"]=True
            step=data["steps"][-1]
            step.pop("blocked",None)
            step["fingerprint"]="demo"
            route.fulfill(json=data)
        else:
            route.continue_()
    url="**/admin/api/automation/graphs"
    page.route(url,simulate)
    button("Test workflow")
    dialog.get_by_role("button",name="Rae Example",exact=False).click()
    dialog.get_by_role("button",name="Preview workflow").click()
    send=dialog.get_by_role("button",name="Send test email")
    page.once("dialog",lambda d:d.dismiss())
    send.click()
    assert not sent
    page.once("dialog",lambda d:d.accept())
    send.click()
    dialog.get_by_text("Test email accepted by SMTP.",exact=True).wait_for()
    assert len(sent)==1 and sent[0]["step"]==2 and send.is_disabled()
    dialog.get_by_role("button",name="Close").click()
    page.unroute(url,simulate)
    page.set_viewport_size({"width":1400,"height":880})
    page.once("dialog",lambda d:d.accept())
    button("Back to workflows")
    button("+ Create workflow")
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
