from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import hashlib, os, shlex, json, base64
base = Path(__file__).resolve().parent.parent / "priv" / "static"
runtime = 'python'
def definition(name,kind='task',endpoint=None):
    return dict(manifest=dict(name=name,kind=kind,runtime=runtime,command=['python3','/curatorium/code/main.py'],files={'main.py':'print("hi")','helper.py':'hi'},security='security',network=False,shared=False,endpoint=endpoint),running=True,generation='g1')
defs={name:definition(name,kind,endpoint) for name,kind,endpoint in [('dialogue','task','user'),('root','task','admin'),('http','service',None),('shell','service',None),('memory','task',None)]}
status=dict(epoch=3,head="a"*40,runtimes=["python"],hooks=[],containers={n:dict(running=True,generation='g1',**{k:d['manifest'][k] for k in ['kind','runtime','network','shared','endpoint']}) for n,d in defs.items()},runtime={n:'running' for n in defs},privileges={'dialogue':['propose:define','events:read'],'root':['inspect']},access=[['dialogue','shell']],messages=[['root','dialogue']],scheduler={'decider':'memory','targets':['dialogue'],'minutes':5})
status.update(types={n:dict(**{k:d["manifest"][k] for k in ["kind","runtime","network","shared","endpoint"]},build_status="ready",has_build=False,instantiable=n=="shell") for n,d in defs.items()},instance_access=[],instance_messages=[],retired={})
for n,d in status["containers"].items():
    d.update(type=n,instance="default",allow_privileges=[],deny_privileges=[])

proposals=[]
posted=[]
expected_changes=[]
history={"messages":[{"role":"assistant","content":"# Heading\n\n```python\nprint(42)\n```"}],"active":None}
files={"sample.txt":b"hello"}
def snapshot(name):
    return dict(manifest=defs[name]['manifest'],running=True,privileges=status['privileges'].get(name,[]),access=[x for x in status['access'] if x[0]==name],messages=[x for x in status['messages'] if name in x])
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"),headless=True,args=shlex.split(os.getenv("CHROMIUM_ARGS", "")))
    page=browser.new_page(viewport={'width':1280,'height':850})
    errors=[]
    page.set_default_timeout(7000)
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.on('dialog', lambda d:d.accept())
    def route(r):
        url=r.request.url.split('?')[0]
        path=url.removeprefix('http://localhost:8099')
        if path=='/api/session': result={'initialized':True,'authenticated':True,'sudo':True}
        elif path=='/api/events':
            older='before=2' in r.request.url
            result={'items':[dict(id=1 if older else 2,at=1700000000,actor='dialogue',kind='activity',title='Older event' if older else 'Recent event',state='done',parent=None,related=None)],'next_before':None if older else 2}
        elif path=='/api/events/stream': return r.fulfill(status=200,content_type='text/event-stream',body='event: denied\ndata: {"error":"events_denied"}\n\n')
        elif path=='/api/chat':
            q=r.request.post_data_json
            if q.get("stream"):
                posted.append(q)
                history["messages"] += [{"role":"user","content":q["text"]},{"role":"assistant","content":"**Streamed** response"}]
                frames=[{"event":"activity","title":"Processing"},{"event":"delta","text":"**Streamed** "},{"event":"delta","text":"response"},{"event":"result","response":{"ok":{"text":"**Streamed** response","proposal_ids":[]}}}]
                return r.fulfill(status=200,content_type="application/x-ndjson",body="".join(json.dumps(x)+"\n" for x in frames))
            elif q["op"]=="models": result={"models":[]}
            elif q["op"]=="conversations": result=[{"id":1,"title":"Conversation"}]
            elif q["op"]=="conversation_create": result=1
            elif q["op"]=="conversation_settings": history.update(selection=q.get("selection"),effort=q.get("effort")); result=True
            elif q["op"]=="history": result=history
            elif q["op"]=="clear_history": history["messages"]=[]; result=True
            elif q["op"]=="cancel": posted.append(q); history["active"]=None; result=True
            elif q["op"]=="workspace_list": result=[{"name":name,"directory":False,"size":len(data)} for name,data in files.items()]
            elif q["op"]=="workspace_get": result={"name":q["path"],"data":base64.b64encode(files[q["path"]]).decode()}
            elif q["op"]=="workspace_put": files[q["path"]]=base64.b64decode(q["data"]); result=True
            else: raise RuntimeError(q)
        elif path=='/api/admin':
            q=r.request.post_data_json
            op=q['op']
            if op=='status': result=status
            elif op=='definition': result=defs.get(q['name'])
            elif op=='proposals': result=proposals
            elif op=='proposal': result=next(x for x in proposals if x['id']==q['id'])
            elif op=='propose':
                posted.append(q)
                result='p'+str(len(proposals)+1)
                proposals.append(dict(id=result,commit=result.ljust(40,'0'),base=status['head'],latest=result.ljust(40,'0'),versions=[dict(commit=result.ljust(40,'0'),actor='root',created=1700000000)],comments=[],reviews=[],stale=False,epoch=3,actor='root',status='pending',created=1700000000,review=None,changes=q['changes'],title=q['title'],review_required=any(c['action']!='state' for c in q['changes'])))
            elif op=='apply_changes': posted.append(q); result={'epoch':4}
            elif op=='review':
                posted.append(q)
                result=True
                item=next(x for x in proposals if x['id']==q['id'])
                item.update(review='Review text',review_epoch=3,reviews=[dict(actor='root',at=1700000000,epoch=3,review='Review text')])
            elif op=='decide':
                posted.append(q)
                result=True
                next(x for x in proposals if x['id']==q['id'])['status']='approved' if q['approve'] else 'rejected'
            elif op=='task_history': result=dict(epoch=3,revisions=[dict(epoch=1,at=1700000000)])
            elif op=='task_revision': result=dict(current_epoch=3,current=snapshot(q['name']),snapshot=snapshot(q['name']))
            elif op=='rollback_task':
                posted.append(q)
                result=True
            elif op=='audit':
                older=q.get('before')==2
                result={'items':[dict(id=1 if older else 2,at=1700000000,actor='root',event='bootstrap' if older else 'approved',detail={'id':'p1','epoch':3})],'next_before':None if older else 2}
            else: raise RuntimeError(q)
        else: return r.fulfill(status=200,path=str(base/('index.html' if path=='/' else path[1:])))
        r.fulfill(status=200,json={'ok':result})
    page.route('http://localhost:8099/**',route)
    page.goto('http://localhost:8099/')
    page.locator('[data-view=admin]').click()
    expect(page.locator('#containers')).to_contain_text('dialogue')
    expect(page.locator('#proposal-json')).not_to_be_visible()
    detail=page.locator('#proposal-detail')
    def row(name):
        return page.locator('.config-container').filter(has=page.get_by_text(name,exact=True))
    def click(button): detail.get_by_role('button',name=button,exact=True).click()
    def submit(expected):
        click('変更セットに追加')
        expect(page.locator('#draft-panel')).to_be_visible()
        expect(detail).not_to_be_visible()
        expected_changes.append(expected)
        expect(page.locator('#draft-changes > div')).to_have_count(len(expected_changes))
        expect(page.locator('#proposal-json')).not_to_be_visible()
    # existing files and metadata preserved; add and remove sources
    row('dialogue').get_by_role('button',name='定義',exact=True).click()
    expect(detail).to_contain_text(runtime)
    click('定義を編集')
    detail.get_by_label('テキストファイルを選択して追加・置換', exact=False).set_input_files([{'name':'main.py','mimeType':'text/plain','buffer':b'print(42)'},{'name':'dialogue.md','mimeType':'text/plain','buffer':b'changed security'},{'name':'extra.py','mimeType':'text/plain','buffer':b'extra'}])
    expect(page.locator('#notice')).to_contain_text('取り込んだ')
    detail.locator('summary').filter(has_text='helper.py').click()
    detail.locator('details').filter(has_text='helper.py').get_by_role('button',name='ファイルを削除').click()
    expected={**defs['dialogue']['manifest'],'files':{'main.py':'print(42)','extra.py':'extra'},'security':'changed security'}
    submit({'action':'define','manifest':expected})
    # State and privileges
    row('dialogue').get_by_role('button',name='停止').click()
    submit({'action':'state','name':'dialogue','running':False})
    row('dialogue').get_by_role('button',name='権限を編集').click()
    detail.get_by_label('実行イベントの参照 (events:read)',exact=True).uncheck()
    detail.get_by_label('実行イベントの購読 (events:stream)',exact=True).check()
    submit({'action':'privilege','name':'dialogue','privileges':['events:stream','propose:define']})
    page.locator('[data-admin-tab=connections]').click()
    # ACLs, scheduler
    page.locator('#configuration').get_by_role('button',name='許可を追加').first.click()
    detail.get_by_label('送信元').select_option('shell')
    detail.get_by_label('接続先サービス').select_option('http')
    submit({'action':'access','from':'shell','to':'http','allow':True})
    page.locator('#configuration .config-inline').filter(has_text='root → dialogue').get_by_role('button',name='撤回').click()
    submit({'action':'message_access','from':'root','to':'dialogue','allow':False})
    page.locator('#configuration').get_by_role('button',name='編集',exact=True).click()
    detail.get_by_label('実行間隔（分）').fill('10')
    detail.get_by_label('memory',exact=True).check()
    submit({'action':'scheduler','settings':{'decider':'memory','targets':['dialogue','memory'],'minutes':10}})
    page.locator('#configuration').get_by_role('button',name='編集',exact=True).click()
    detail.get_by_label('スケジューラーを有効にする').uncheck()
    submit({'action':'scheduler','settings':None})
    page.locator('[data-admin-tab=containers]').click()
    # New service
    page.get_by_role('button',name='コンテナを追加').click()
    detail.get_by_label('名前',exact=True).fill('database')
    detail.get_by_label('種類').select_option('service')
    expect(detail.get_by_label('ランタイム',exact=True)).to_have_value(runtime)
    detail.get_by_label('コマンド引数').fill('python3')
    click('引数を追加')
    detail.get_by_label('コマンド引数').nth(1).fill('/curatorium/code/db.py')
    click('ファイルを手入力で追加')
    detail.get_by_label('ファイル名',exact=True).fill('db.py')
    detail.get_by_label('内容',exact=True).fill('db code')
    detail.get_by_label('セキュリティ設計文書',exact=True).fill('db security')
    detail.get_by_label('サービスのプロトコル（任意）').fill('database protocol')
    submit({'action':'define','manifest':{'name':'database','kind':'service','runtime':runtime,'command':['python3','/curatorium/code/db.py'],'files':{'db.py':'db code'},'security':'db security','network':False,'shared':False,'endpoint':None,'protocol':'database protocol'}})
    row('database').get_by_role('button',name='起動',exact=True).click()
    submit({'action':'state','name':'database','running':True})
    page.locator('#draft-title').fill('Database and related configuration')
    page.locator('#propose-draft').click()
    expect(detail).to_contain_text('承認待ち')
    assert posted[-1]['changes']==expected_changes,posted[-1]
    assert posted[-1]['title']=='Database and related configuration'
    detail.get_by_label('レビュー言語（任意）').fill('日本語')
    detail.get_by_label('レビューの分量（任意）').fill('要点のみ')
    click('レビューを生成')
    expect(detail).to_contain_text('Review text')
    assert posted[-1]['language']=='日本語' and posted[-1]['length']=='要点のみ'
    click('承認')
    expect(detail).to_contain_text('承認済み')
    assert posted[-1]['review_digest']==hashlib.sha256(b'Review text').hexdigest()
    assert posted[-1]['expected_epoch']==3
    page.locator('[data-admin-tab=containers]').click()
    row('dialogue').get_by_role('button',name='停止',exact=True).click()
    click('変更セットに追加')
    page.locator('#propose-draft').click()
    expect(detail).to_contain_text('レビューは不要')
    click('承認')
    expect(detail).to_contain_text('承認済み')
    assert posted[-1]['review_digest'] is None
    page.locator('[data-admin-tab=containers]').click()
    row('dialogue').get_by_role('button',name='停止',exact=True).click()
    click('変更セットに追加')
    page.locator('#apply-draft').click()
    expect(page.locator('#notice')).to_contain_text('適用した')
    assert posted[-1]['op']=='apply_changes' and posted[-1]['changes']==[{'action':'state','name':'dialogue','running':False}]
    page.locator('[data-admin-tab=containers]').click()
    # Rollback
    row('dialogue').get_by_role('button',name='復元履歴').click()
    click('確認')
    expect(detail).to_contain_text('復元するタスク構成')
    click('この構成に復元')
    expect(detail).to_contain_text('epoch 1')
    assert posted[-1]=={'op':'rollback_task','name':'dialogue','revision':1,'expected_epoch':3}
    page.locator('[data-admin-tab=audit]').click()
    page.get_by_role('button',name='取得',exact=True).click()
    expect(page.locator('#audit-log')).to_contain_text('提案承認')
    page.locator('#older-audit').click()
    expect(page.locator('#audit-log')).to_contain_text('初期化')
    expect(page.locator('#audit-log')).to_contain_text('提案承認')
    page.locator('[data-view=activity]').click()
    expect(page.locator('#full-event-tree')).to_contain_text('Recent event')
    page.locator('#older-events').click()
    expect(page.locator('#full-event-tree')).to_contain_text('Older event')
    expect(page.locator('#full-event-tree')).to_contain_text('Recent event')
    expect(page.locator('#older-events')).not_to_be_visible()
    page.locator('[data-view=admin]').click()
    page.locator('[data-admin-tab=advanced]').click()
    # Advanced fallback still works
    page.locator('.advanced-config summary').click()
    page.locator('#proposal-json').fill('{"action":"state","name":"dialogue","running":true}')
    page.locator('#proposal-form button').click()
    expect(page.locator('#draft-panel')).to_be_visible()
    page.locator('#apply-draft').click()
    expect(page.locator('#notice')).to_contain_text('適用した')
    assert posted[-1]['changes']==[{'action':'state','name':'dialogue','running':True}]
    page.locator('[data-admin-tab=containers]').click()
    # Type and instance forms, build recipe, instance ACL selectors.
    row('shell').get_by_role('button',name='インスタンスを生成').click()
    detail.get_by_label('論理インスタンス名').fill('worker-a')
    click('変更セットに追加')
    expect(row('shell')).to_contain_text('worker-a')
    page.locator('[data-admin-tab=connections]').click()
    page.locator('#configuration').get_by_role('button',name='個別指定を追加').first.click()
    detail.get_by_label('送信元').select_option(label='shell/worker-a')
    detail.get_by_label('宛先').select_option(label='http（全インスタンス）')
    detail.get_by_label('操作').select_option('deny')
    click('変更セットに追加')
    page.locator('#apply-draft').click()
    expect(page.locator('#notice')).to_contain_text('適用した')
    assert posted[-1]['changes']==[
        {'action':'instantiate','type':'shell','instance':'worker-a'},
        {'action':'instance_access','from':{'type':'shell','instance':'worker-a'},'to':{'type':'http'},'allow':False}]
    page.locator('[data-admin-tab=containers]').click()
    row('shell').get_by_role('button',name='定義',exact=True).click()
    click('定義を編集')
    detail.get_by_label('承認後にイメージをビルド').check()
    detail.get_by_label('ビルド時のHTTP(S)プロキシ').check()
    detail.get_by_label('Containerfile（FROMは論理ランタイム名）').fill('FROM '+runtime+'\nRUN echo hi')
    click('コンテキストファイルを追加')
    detail.get_by_label('コンテキスト相対パス').fill('requirements.txt')
    detail.get_by_label('ファイルの内容').fill('requests')
    click('変更セットに追加')
    page.locator('#apply-draft').click()
    expect(page.locator('#notice')).to_contain_text('適用した')
    assert posted[-1]['changes'][0]['manifest']['build']=={'containerfile':'FROM '+runtime+'\nRUN echo hi','context':{'requirements.txt':'requests'},'network':True}
    # Mobile layout: no horizontal clipping on main screen or editor
    page.set_viewport_size({'width':390,'height':844})
    page.locator('[data-admin-tab=containers]').click()
    page.get_by_role('button',name='コンテナを追加').click()
    expect(detail.get_by_label('名前',exact=True)).to_be_visible()
    assert page.locator('#admin-view').evaluate('(e)=>e.scrollWidth <= e.clientWidth')
    assert detail.evaluate('(e)=>e.scrollWidth <= e.clientWidth')
    page.locator('#menu-toggle').click()
    page.locator('[data-view=dialogue]').click()
    expect(page.locator('#messages h1')).to_have_text('Heading')
    expect(page.locator('#messages code .hljs-built_in')).to_have_text('print')
    page.locator('#chat-settings-open').click()
    page.locator('#chat-effort').select_option('high')
    page.locator('#chat-settings-close').click()
    page.locator('#chat-input').fill('Stream text')
    with page.expect_file_chooser() as picker:
        page.locator('#chat-attachment-open').click()
    picker.value.set_files({"name":"notes.txt","mimeType":"text/plain","buffer":b"attached"})
    expect(page.locator("#attachment-status")).to_contain_text("添付済み")
    attachment=next(path for path in files if path.startswith("attachment/"))
    assert files[attachment]==b"attached"
    page.locator('#send-chat').click()
    expect(page.locator('#messages strong')).to_have_text('Streamed')
    assert posted[-1]['effort']=='high'
    assert posted[-1]['text']=="Stream text\n[notes.txt](/shared/"+attachment+")"
    expect(page.locator("#attachment-status")).not_to_be_visible()
    expect(page.locator(".message.assistant .message-tools button").last).to_be_visible()
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    page.locator(".message.assistant .message-tools button").last.click()
    assert page.evaluate("navigator.clipboard.readText()")=="**Streamed** response"
    page.locator('#chat-settings-open').click()
    page.locator('#clear-history').click()
    page.locator('#chat-settings-close').click()
    expect(page.locator('#messages .empty-chat')).to_be_visible()
    history["active"]="another-generation"
    page.locator('#menu-toggle').click()
    page.locator('[data-view=workspace]').click()
    expect(page.locator('#workspace-files')).to_contain_text('sample.txt')
    with page.expect_download() as download:
        page.locator('#workspace-files .container-row').filter(has_text='sample.txt').get_by_role('button',name='ダウンロード').click()
    assert download.value.suggested_filename=='sample.txt'
    page.locator('.upload-panel summary').click()
    page.locator('#workspace-upload').set_input_files({"name":"upload.bin","mimeType":"application/octet-stream","buffer":b"\x00abc"})
    page.locator("#workspace-upload-submit").click()
    expect(page.locator('#workspace-files')).to_contain_text('upload.bin')
    assert files["upload.bin"]==b"\x00abc"
    page.locator('#menu-toggle').click()
    page.locator('[data-view=dialogue]').click()
    expect(page.locator('#stop-chat')).to_be_visible()
    page.locator('#stop-chat').click()
    expect(page.locator('#stop-chat')).not_to_be_visible()
    assert posted[-1]=={"op":"cancel","conversation":1,"request_id":"another-generation"}
    print('Browser UI verified:' ,len(posted),'writes; desktop and mobile; no raw JSON needed')
    assert not errors,errors
    browser.close()
