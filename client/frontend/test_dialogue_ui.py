from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import base64, json, os, shlex

static = Path(__file__).resolve().parent.parent / "priv" / "static"
svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" onload="window.invalid=true"><script>window.invalid=true</script><rect width="64" height="64" fill="red"/></svg>'
wasm = bytes.fromhex("0061736d0100000001060160017c017c03020100070b0107636f6d7075746500000a0901070020002000a20b")
widget = {"widgets":[{"type":"text","text":"Square"},{"type":"number","id":"x","value":2},{"type":"output","label":"Result"}],"wasm":"/shared/workspace/square.wasm"}
shared = {"workspace/picture.svg":svg,"workspace/widget.json":json.dumps(widget).encode(),"workspace/square.wasm":wasm}
messages = [{"role":"assistant","id":1,"content": """![SVG](/shared/workspace/picture.svg)

```mermaid
flowchart TD
A --> B
```

```widget
{"path":"/shared/workspace/widget.json","data":{"x":3}}
```
"""}]
settings = {1:{"selection":{"provider":"chatgpt","model":"a"},"effort":"high"},2:{"selection":None,"effort":None}}
writes = []
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"),headless=True,args=shlex.split(os.getenv("CHROMIUM_ARGS","")))
    page = browser.new_page(viewport={"width":390,"height":844})
    def route(r):
        path = r.request.url.split("?")[0].removeprefix("http://localhost:8099")
        if path == "/api/session": result={"initialized":True,"authenticated":True,"sudo":True}
        elif path == "/api/events": result={"items":[],"next_before":None}
        elif path == "/api/events/stream": return r.fulfill(status=200,content_type="text/event-stream",body="event: denied\ndata: {\"error\":\"events_denied\"}\n\n")
        elif path == "/api/chat":
            q=r.request.post_data_json
            op=q.get("op")
            if op=="models":result={"models":[{"provider":"chatgpt","model":"a","name":"a"}]}
            elif op=="conversations":result=[{"id":i,"title":f"Conversation {i}"} for i in settings]
            elif op=="history":result={"messages":messages if q["conversation"]==1 else [],"active":None,"usage":{"input_tokens":32000,"cached_tokens":24000},**settings[q["conversation"]]}
            elif op=="conversation_settings":
                settings[q["conversation"]]={"selection":q["selection"],"effort":q["effort"]};result=True
            elif op=="workspace_get":result={"name":q["path"],"data":base64.b64encode(shared[q["path"]]).decode()}
            elif op=="workspace_list":result=[]
            elif op=="workspace_put":
                writes.append(q)
                return r.fulfill(status=200,json={"error":"workspace_operation_failed","detail":"Permission denied (test fixture)"})
            else:raise RuntimeError(q)
        elif path=="/widget-worker.js":
            return r.fulfill(status=200,path=str(static/"widget-worker.js"),headers={"Content-Type":"text/javascript","Content-Security-Policy":"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'"})
        else:
            name="index.html" if path=="/" else path[1:]
            return r.fulfill(status=200,path=str(static/name),headers={"Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; worker-src 'self'; connect-src 'self'; object-src 'none'"})
        return r.fulfill(status=200,json={"ok":result})
    page.route("http://localhost:8099/**",route)
    page.goto("http://localhost:8099/")
    expect(page.locator("#selected-model")).to_contain_text("high")
    expect(page.locator("#context-usage")).to_contain_text("32K / キャッシュ済み 24K")
    expect(page.locator(".inline-image img")).to_be_visible()
    expect(page.locator(".mermaid-view img")).to_be_visible(timeout=15000)
    expect(page.locator(".widget-body output")).to_have_text("9")
    page.locator(".widget-body input").fill("5")
    expect(page.locator(".widget-body output")).to_have_text("25")
    assert not page.evaluate("window.invalid === true")
    page.locator("#menu-toggle").click()
    page.locator("[data-conversation='2']").click()
    expect(page.locator("#messages .empty-chat")).to_be_visible()
    page.locator("#chat-settings-open").click()
    page.locator("#chat-effort").select_option("medium")
    page.wait_for_function("document.querySelector('#chat-effort').value === 'medium'")
    page.locator("#chat-settings-close").click()
    page.locator("#menu-toggle").click()
    page.locator("[data-conversation='1']").click()
    expect(page.locator("#selected-model")).to_contain_text("high")
    widget["widgets"][0]["text"]="Updated square"
    shared["workspace/widget.json"]=json.dumps(widget).encode()
    page.reload()
    expect(page.locator(".widget-body")).to_contain_text("Updated square")
    page.locator("#menu-toggle").click()
    page.locator('[data-view=workspace]').click()
    page.locator(".upload-panel summary").click()
    page.locator("#workspace-upload").set_input_files({"name":"failure.bin","mimeType":"application/octet-stream","buffer":b"abc"})
    assert not writes
    page.locator("#workspace-upload-submit").click()
    expect(page.locator("#upload-status")).to_contain_text("Permission denied (test fixture)")
    assert len(writes)==1
    page.locator("#menu-toggle").click()
    page.locator('[data-view=dialogue]').click()
    expect(page.locator(".message-tools button[aria-label=コピー]")).to_be_visible()
    with page.expect_file_chooser() as picker:
        page.locator("#chat-attachment-open").click()
    picker.value.set_files({"name":"broken.png","mimeType":"image/png","buffer":b"abc"})
    expect(page.locator("#attachment-status")).to_contain_text("Permission denied (test fixture)")
    expect(page.locator("#send-chat")).to_be_disabled()
    page.get_by_role("button",name="添付を取り除く broken.png").click()
    expect(page.locator("#send-chat")).to_be_enabled()
    assert writes[-1]["path"].startswith("attachment/")
    browser.close()
    print("Conversation selection, preferences, token usage, Mermaid, sanitized SVG, WASM, live definition reload and upload error verified")
