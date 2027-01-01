from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import json, os, shlex, re
from urllib.parse import parse_qs, urlparse

static = Path(__file__).resolve().parent.parent / "priv" / "static"
fixture = Path(__file__).resolve().parent / "test-fixtures"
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
    json.loads((fixture/"view-diff.json").read_text())["layout"]
]}}
# compute signature accepts all three state values, then action.
adder = bytes.fromhex("0061736d0100000001090160047c7c7c7c017c03020100070b0107636f6d7075746500000a0901070020002003a00b")
shared.update({"workspace/adder.wasm":adder,"workspace/widget2.json":json.dumps(widget2).encode()})
# A custom RGB picker that renders two independent pixel surfaces in WASM.
picker = json.loads((fixture/"color-picker.json").read_text())
picker["layout"]["children"].append({"type":"output","ref":"pressed","label":"Pressed"})
shared.update({"workspace/color-picker.wasm":(fixture/"color-picker.wasm").read_bytes(),
               "workspace/color-picker.json":json.dumps(picker).encode()})
novel = json.loads((fixture/"novel.json").read_text())
# Separate widget intentionally requests a malformed output after a click.
bad_novel = {**novel, "layout":{"type":"column","children":[
    novel["layout"], {"type":"button","label":"Invalid view","action":99}
]}}
shared.update({"workspace/novel.wasm":(fixture/"novel.wasm").read_bytes(),
               "workspace/novel.json":json.dumps(novel).encode(),
               "workspace/bad-novel.json":json.dumps(bad_novel).encode()})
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

```widget
{"path":"/shared/workspace/novel.json"}
```

```widget
{"path":"/shared/workspace/bad-novel.json"}
```
"""}]
settings = {1:{"selection":{"provider":"chatgpt","model":"a"},"effort":"high"},2:{"selection":None,"effort":None}}
conversations = {1:"Conversation 1",2:"Conversation 2"}
writes = []
renames = []
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"),headless=True,args=shlex.split(os.getenv("CHROMIUM_ARGS","")))
    page = browser.new_page(viewport={"width":390,"height":844})
    page.on("pageerror", lambda error: print("PAGE ERROR:",error))
    errors=[]
    page.on("pageerror",lambda e: errors.append(str(e)))
    def route(r):
        parsed=urlparse(r.request.url)
        path = parsed.path
        target=parse_qs(parsed.query).get("path",[""])[0]
        if path == "/api/session": result={"initialized":True,"authenticated":True,"sudo":True}
        elif path == "/api/events": result={"items":[],"next_before":None}
        elif path == "/api/events/stream": return r.fulfill(status=200,content_type="text/event-stream",body="event: denied\ndata: {\"error\":\"events_denied\"}\n\n")
        elif path == "/api/chat":
            q=r.request.post_data_json
            op=q.get("op")
            if op=="models":result={"models":[{"provider":"chatgpt","model":"a","name":"a"}]}
            elif op=="projects":result=[]
            elif op=="conversations":result=[{"id":i,"title":t} for i,t in conversations.items()]
            elif op=="conversation_create":
                i=max(conversations,default=0)+1;conversations[i]=f"会話 {i}";settings[i]={"selection":None,"effort":None};result=i
            elif op=="conversation_rename":
                renames.append(q);conversations[q["conversation"]]=q["title"];result=True
            elif op=="history":result={"messages":messages if q["conversation"]==1 else [],"active":None,"usage":{"input_tokens":32000,"cached_tokens":24000},**settings.get(q["conversation"],{"selection":None,"effort":None})}
            elif op=="conversation_settings":
                settings[q["conversation"]]={"selection":q["selection"],"effort":q["effort"]};result=True
            else:raise RuntimeError(q)
        elif path=="/api/workspace/list" and r.request.method=="GET":
            return r.fulfill(status=200,json={"ok":[]})
        elif path=="/api/workspace/file" and r.request.method=="GET":
            if target not in shared:
                return r.fulfill(status=400,json={"error":"workspace_operation_failed"})
            return r.fulfill(status=200,content_type="application/octet-stream",body=shared[target])
        elif path=="/api/workspace/file" and r.request.method=="PUT":
            writes.append({"path":target})
            return r.fulfill(status=400,json={"error":"workspace_operation_failed","detail":"Permission denied (test fixture)"})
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
    # Simulate a slow calculation without changing the worker or production
    # execution. The fixed control slot has the same geometry before/during/after.
    square=page.locator('.dynamic-widget').first
    controls=square.locator('.widget-runtime-controls')
    stop=controls.locator('button')
    expect(stop).to_be_hidden()
    height=lambda: square.evaluate("(node)=>node.getBoundingClientRect().height")
    idle_height=height()
    page.evaluate("""() => {
        const send = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(message) {
            if (message.op === 'compute') {
                setTimeout(() => send.call(this, message), 900);
            } else {
                send.call(this, message);
            }
        };
        window.restoreWidgetPostMessage = () => {
            Worker.prototype.postMessage = send;
        };
    }""")
    square.locator('input').fill("6")
    expect(stop).to_be_visible()
    assert height()==idle_height
    expect(square.locator('output')).to_have_text("36")
    expect(stop).to_be_hidden()
    assert height()==idle_height
    page.evaluate("() => window.restoreWidgetPostMessage()")
    expect(page.locator("math")).to_be_visible()
    v2=page.locator('.dynamic-widget').nth(1)
    expect(v2.get_by_role('button',name='Add 2')).to_be_enabled()
    v2.get_by_role('button',name='Add 2').click()
    expect(v2.locator('.widget-output output')).to_have_text('2')
    v2.get_by_role('button',name='Add 1').click()
    expect(v2.locator('.widget-output output')).to_have_text('3')
    view = v2.locator('.widget-view')
    expect(view.get_by_text('− old', exact=True)).to_have_css('background-color','rgb(255, 237, 240)')
    expect(view.locator('.widget-view-inline')).to_have_css('background-color','rgb(230, 246, 237)')
    expect(view.get_by_text('new', exact=True)).to_have_css('font-weight','700')
    assert v2.locator('.diff').count()==0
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

    v4=page.locator('.dynamic-widget').nth(3)
    expect(v4.get_by_text('The crossroads')).to_be_visible()
    expect(v4.get_by_text('lantern')).to_have_css('color','rgb(180, 83, 9)')
    v4.get_by_role('button',name='Forest').click()
    expect(v4.get_by_text('木々の間に小屋が見える。')).to_have_css('background-color','rgb(220, 252, 231)')
    expect(v4.get_by_role('button',name='Return')).to_be_enabled()
    v4.get_by_role('button',name='Return').click()
    expect(v4.get_by_text('The crossroads')).to_be_visible()
    v4.get_by_role('button',name='River').click()
    expect(v4.get_by_text('水面に月が映る。')).to_have_css('background-color','rgb(219, 234, 254)')
    expect(v4.get_by_role('button',name='Cross')).to_be_disabled()
    expect(v4.get_by_text('<img src="/api/never" onerror="window.invalid=true">',exact=True)).to_be_visible()
    assert v4.locator('img').count()==0
    v4.get_by_role('button',name='Return').click()
    expect(v4.get_by_text('The crossroads')).to_be_visible()

    v5=page.locator('.dynamic-widget').nth(4)
    v5.get_by_role('button',name='Invalid view').click()
    expect(v5).to_contain_text('viewの色はRGB/RGBAの16進表記で指定する。')
    expect(v5.get_by_role('button',name='再起動')).to_be_visible()
    v5.get_by_role('button',name='再起動').click()
    expect(v5.get_by_text('The crossroads')).to_be_visible()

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
    page.locator('button[aria-label="メニュー"]').click()
    page.locator('button[aria-label="新規会話"]').click()
    expect(page.locator('[role="dialog"]')).to_have_count(0)
    expect(page.locator("#messages .empty-chat")).to_be_visible()
    page.locator('button[aria-label="メニュー"]').click()
    expect(page.locator("[data-conversation='3']")).to_contain_text("会話 3")
    page.locator("[data-conversation='3']").click()
    page.locator('.model-label').click()
    title_input=page.locator('[role="dialog"]').get_by_label("タイトル",exact=True)
    expect(title_input).to_have_value("会話 3")
    title_input.fill("変更後の会話")
    page.get_by_role("button",name="タイトルを変更").click()
    expect(page.locator('.global-notice')).to_contain_text("タイトルを変更した。")
    page.locator('[role="dialog"] button[aria-label="閉じる"]').click()
    page.locator('button[aria-label="メニュー"]').click()
    expect(page.locator("[data-conversation='3']")).to_contain_text("変更後の会話")
    assert renames==[{"op":"conversation_rename","conversation":3,"title":"変更後の会話"}]
    assert not errors, errors
    browser.close()
    print("Conversation selection, immediate creation, title rename, preferences, token usage, Mermaid, sanitized SVG, WASM, vertex dragging, custom WASM color picker, structured colored text, WASM branching novel, invalid view rejection, live definition reload and upload error verified")
