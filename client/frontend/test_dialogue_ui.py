from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import base64, json, os, shlex, re

static = Path(__file__).resolve().parent.parent / "priv" / "static"
svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" onload="window.invalid=true"><script>window.invalid=true</script><rect width="64" height="64" fill="red"/></svg>'
wasm = bytes.fromhex("0061736d0100000001060160017c017c03020100070b0107636f6d7075746500000a0901070020002000a20b")
widget = {"widgets":[{"type":"text","text":"Square"},{"type":"number","id":"x","value":2},{"type":"output","label":"Result"}],"wasm":"/shared/workspace/square.wasm"}
shared = {"workspace/picture.svg":svg,"workspace/widget.json":json.dumps(widget).encode(),"workspace/square.wasm":wasm}
# v2 state / action ABI: total + action, write back total.
widget2 = {"version":2,"state":[{"id":"total","value":0},{"id":"x","value":3},{"id":"rgb","value":16711680}],"wasm":"/shared/workspace/adder.wasm","writeback":["total"],"layout":{"type":"column","children":[
    {"type":"output","label":"Total","ref":"total"},
    {"type":"grid","columns":2,"children":[{"type":"button","label":"Add 1","action":1},{"type":"button","label":"Add 2","action":2}]},
    {"type":"range","id":"x","label":"X","min":0,"max":10,"step":1},
    {"type":"graph","xMin":0,"xMax":10,"yMin":0,"yMax":10,"series":[{"points":[{"x":0,"y":0},{"x":{"ref":"x"},"y":5}]}]},
    {"type":"canvas","shapes":[{"type":"polygon","draggable":True,"points":[{"x":{"ref":"x"},"y":1},{"x":9,"y":1},{"x":9,"y":9},{"x":1,"y":9}]}]},
    {"type":"color","id":"rgb","label":"Color"},
    {"type":"diff","before":"old\n","after":"new\n"}
]}}
# compute signature accepts all three state values, then action.
adder = bytes.fromhex("0061736d0100000001090160047c7c7c7c017c03020100070b0107636f6d7075746500000a0901070020002003a00b")
shared.update({"workspace/adder.wasm":adder,"workspace/widget2.json":json.dumps(widget2).encode()})
# A custom RGB picker that renders two independent pixel surfaces in WASM.
fixture = Path(__file__).resolve().parent / "test-fixtures"
picker = json.loads((fixture/"color-picker.json").read_text())
picker["layout"]["children"].append({"type":"output","ref":"pressed","label":"Pressed"})
shared.update({"workspace/color-picker.wasm":(fixture/"color-picker.wasm").read_bytes(),
               "workspace/color-picker.json":json.dumps(picker).encode()})
messages = [{"role":"assistant","id":1,"content": """![SVG](/shared/workspace/picture.svg)

$\\frac{1}{2}$

```mermaid
flowchart TD
A --> B
```

```widget
{"path":"/shared/workspace/widget.json","data":{"x":3}}
```

```widget
{"path":"/shared/workspace/widget2.json"}
```

```widget
{"path":"/shared/workspace/color-picker.json"}
```
"""}]
settings = {1:{"selection":{"provider":"chatgpt","model":"a"},"effort":"high"},2:{"selection":None,"effort":None}}
writes = []
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"),headless=True,args=shlex.split(os.getenv("CHROMIUM_ARGS","")))
    page = browser.new_page(viewport={"width":390,"height":844})
    page.on("pageerror", lambda error: print("PAGE ERROR:",error))
    errors=[]
    page.on("pageerror",lambda e: errors.append(str(e)))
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
        elif path=="/":
            return r.fulfill(status=200,content_type="text/html",body=(static/"index.html").read_text().replace("__CSP_NONCE__","testnonce"),headers={"Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self' 'nonce-testnonce'; img-src 'self' blob:; worker-src 'self'; connect-src 'self'; object-src 'none'"})
        else:
            name=path[1:]
            return r.fulfill(status=200,path=str(static/name),headers={"Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; worker-src 'self'; connect-src 'self'; object-src 'none'"})
        return r.fulfill(status=200,json={"ok":result})
    page.route("http://localhost:8099/**",route)
    page.goto("http://localhost:8099/")
    expect(page.locator('.model-label')).to_contain_text("high")
    expect(page.locator('.chat-model-row small')).to_contain_text("32K / キャッシュ済み 24K")
    expect(page.locator('img[alt="SVG"]')).to_be_visible()
    expect(page.locator('img[alt="Mermaid"]')).to_be_visible(timeout=15000)
    expect(page.locator('.dynamic-widget').first.locator('output')).to_have_text("9")
    page.locator('.dynamic-widget').first.locator('input').fill("5")
    expect(page.locator('.dynamic-widget').first.locator('output')).to_have_text("25")
    expect(page.locator("math")).to_be_visible()
    v2=page.locator('.dynamic-widget').nth(1)
    expect(v2.get_by_role('button',name='Add 2')).to_be_enabled()
    v2.get_by_role('button',name='Add 2').click()
    expect(v2.locator('.widget-output output')).to_have_text('2')
    v2.get_by_role('button',name='Add 1').click()
    expect(v2.locator('.widget-output output')).to_have_text('3')
    expect(v2.locator('.diff .added')).to_have_text('new\n')
    expect(v2.locator('.diff .removed')).to_have_text('old\n')
    expect(v2.locator('input[type=color]')).to_have_value('#ff0000')
    expect(v2.locator('polygon')).to_be_visible()
    # parameterized graph shares numeric state with draggable polygon
    v2.locator('input[type=range]').fill('7')
    expect(v2.locator('polyline')).to_have_attribute('points','24,220 270.4,122')
    expect(v2.locator('polygon')).to_have_attribute('points',re.compile(r'^270\.4'))
    v2.locator('polygon').scroll_into_view_if_needed()
    vertex=v2.locator('circle.draggable').first
    rect=vertex.bounding_box()
    page.mouse.move(rect['x']+rect['width']/2,rect['y']+rect['height']/2)
    page.mouse.down()
    page.mouse.move(rect['x']+rect['width']/2-25,rect['y']+rect['height']/2,steps=4)
    page.mouse.up()
    assert float(vertex.get_attribute('cx'))<270.4

    v3=page.locator('.dynamic-widget').nth(2)
    plane=v3.get_by_label("Color plane")
    swatch=v3.get_by_label("Selected color")
    expect(plane).to_be_visible()
    expect(swatch).to_be_visible()
    assert v3.locator('input[type=color]').count()==0
    pixel=lambda canvas,x,y: canvas.evaluate("(c,p)=>Array.from(c.getContext('2d').getImageData(p[0],p[1],1,1).data)",[x,y])
    assert pixel(plane,10,20)==[10,20,128,255]
    assert pixel(swatch,10,10)==[0,0,128,255]
    v3.get_by_label('Blue').fill('200')
    page.wait_for_function("(c)=>c.getContext('2d').getImageData(10,20,1,1).data[2]===200",arg=plane.element_handle())
    plane.scroll_into_view_if_needed()
    box=plane.bounding_box()
    pos=lambda x,y: (box["x"]+(x+0.5)*box["width"]/256,box["y"]+(y+0.5)*box["height"]/256)
    page.mouse.move(*pos(20,30))
    page.mouse.down()
    expect(v3.locator('.widget-output output').last).to_have_text("1")
    page.mouse.move(*pos(120,140),steps=5)
    page.mouse.up()
    expect(v3.locator('.widget-output output').last).to_have_text("0")
    expect(v3.locator('.widget-output output').first).to_have_text(str((120<<16)|(140<<8)|200))
    assert pixel(swatch,10,10)==[120,140,200,255]
    # Crosshair belongs to the module, not the host.
    assert pixel(plane,120,140)==[135,115,55,255]
    assert pixel(plane,10,20)==[10,20,200,255]

    assert not page.evaluate("window.invalid === true")
    page.locator('button[aria-label="メニュー"]').click()
    page.locator("[data-conversation='2']").click()
    expect(page.locator("#messages .empty-chat")).to_be_visible()
    page.locator('.model-label').click()
    page.locator("#chat-effort").select_option("medium")
    page.wait_for_function("document.querySelector('#chat-effort').value === 'medium'")
    page.locator('[role="dialog"] button[aria-label="閉じる"]').click()
    page.locator('button[aria-label="メニュー"]').click()
    page.locator("[data-conversation='1']").click()
    expect(page.locator('.model-label')).to_contain_text("high")
    widget["widgets"][0]["text"]="Updated square"
    shared["workspace/widget.json"]=json.dumps(widget).encode()
    page.reload()
    expect(page.locator('.dynamic-widget').first).to_contain_text("Updated square")
    page.locator('button[aria-label="メニュー"]').click()
    page.locator('.main-nav button:has-text("共有ファイル")').click()
    page.get_by_role("button",name="アップロード",exact=True).click()
    page.locator('[role="dialog"] input[type=file]').set_input_files({"name":"failure.bin","mimeType":"application/octet-stream","buffer":b"abc"})
    assert not writes
    page.get_by_role("dialog").get_by_role("button",name="アップロード",exact=True).click()
    expect(page.locator('[role="dialog"]')).to_contain_text("Permission denied (test fixture)")
    assert len(writes)==1
    page.get_by_role("dialog").get_by_role("button",name="閉じる").click()
    page.locator('button[aria-label="メニュー"]').click()
    page.locator('.main-nav button:has-text("対話")').click()
    expect(page.locator(".message-tools button[aria-label=コピー]")).to_be_visible()
    with page.expect_file_chooser() as picker:
        page.locator("#chat-attachment-open").click()
    picker.value.set_files({"name":"broken.png","mimeType":"image/png","buffer":b"abc"})
    page.locator(".attachment-list").get_by_role("button",name="アップロード").click()
    expect(page.locator('.attachment-list')).to_contain_text("Permission denied (test fixture)")
    expect(page.locator("#send-chat")).to_be_disabled()
    page.get_by_role("button",name="添付を除く").click()
    page.locator("#chat-input").fill("test")
    expect(page.locator("#send-chat")).to_be_enabled()
    assert writes[-1]["path"].startswith("attachment/")
    assert not errors, errors
    browser.close()
    print("Conversation selection, preferences, token usage, Mermaid, sanitized SVG, WASM, vertex dragging, custom WASM color picker, live definition reload and upload error verified")
