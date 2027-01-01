from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import hashlib, os, shlex, json, re, time, io, zipfile
from urllib.parse import parse_qs, urlparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
base = Path(__file__).resolve().parent.parent / "priv" / "static"
runtime = 'python'
def definition(name,kind='task',endpoint=None):
    return dict(manifest=dict(name=name,kind=kind,runtime=runtime,command=['python3','/curatorium/code/main.py'],files={'main.py':'print("hi")','helper.py':'hi'},security='security',network=False,shared=False,endpoint=endpoint),running=True,generation='g1')
defs={name:definition(name,kind,endpoint) for name,kind,endpoint in [('dialogue','task','user'),('root','task','admin'),('http','service',None),('shell','service',None),('memory','task',None)]}
status=dict(epoch=3,head="a"*40,runtimes=["python"],hooks=[],containers={n:dict(running=True,generation='g1',**{k:d['manifest'][k] for k in ['kind','runtime','network','shared','endpoint']}) for n,d in defs.items()},runtime={n:'running' for n in defs},privileges={'dialogue':['propose:define','events:read'],'root':['inspect']},access=[['dialogue','shell']],messages=[['root','dialogue']],scheduler={'decider':'memory','targets':['dialogue'],'minutes':5})
status.update(types={n:dict(**{k:d["manifest"][k] for k in ["kind","runtime","network","shared","endpoint"]},build_status="ready",has_build=False,instantiable=n=="shell") for n,d in defs.items()},instance_access=[],instance_messages=[],retired={})
for n,d in status["containers"].items():
    d.update(type=n,instance="default",allow_privileges=[],deny_privileges=[])
status["types"]["shell"].update(workspace_allocatable={"project":"rw","shared":"rw"},effective_security_models=[{"type":"shell","subtype":None,"security":"shell base security"}])
status["subtypes"]={"shell":{
    "restricted":dict(security="restricted security",allow_privileges=["events:read"],deny_privileges=[],workspace_allocatable={"project":"ro"},effective_security_models=[{"type":"shell","subtype":None,"security":"shell base security"},{"type":"shell","subtype":"restricted","security":"restricted security"}]),
    "legacy":dict(security="legacy security",allow_privileges=[],deny_privileges=[],effective_security_models=[{"type":"shell","subtype":None,"security":"shell base security"},{"type":"shell","subtype":"legacy","security":"legacy security"}]),
}}
status["containers"]["shell/restricted-a"]=dict(running=True,generation='g1',kind='service',runtime='python',network=False,shared=False,endpoint=None,type='shell',instance='restricted-a',subtype='restricted',title='Restricted A',sleeping=True,allow_privileges=[],deny_privileges=[],workspace_allocation={'project':'ro'})
status["containers"]["shell/stop-a"]=dict(running=False,generation='g1',kind='service',runtime='python',network=False,shared=False,endpoint=None,type='shell',instance='stop-a',subtype=None,title='Stopped A',sleeping=False,allow_privileges=[],deny_privileges=[],workspace_allocation={})
status["containers"]["memory"]["sleeping"]=False
status["runtime"]["shell/restricted-a"]="running"
status["runtime"]["shell/stop-a"]="stopped"
status["instance_access"]=[{"from":{"type":"shell","subtype":"restricted"},"to":{"type":"http"},"allow":True,"scope":["basic"]},{"from":{"type":"shell","subtype":"legacy"},"to":{"type":"http"},"allow":True,"scope":["basic"]}]

proposals=[]
secrets=[]
remotes=[dict(name='community',url='https://example.com/config.git',ref='refs/heads/main',commit='b'*40)]
conversations=[
    {"id":1,"title":"Conversation"},
    {"id":2,"title":"Project conversation","project":"demo"},
    {"id":3,"title":"Subagent conversation","parent":2,"project":"demo"},
]
provider_state={"chatgpt":{"connected":False},"opencode-go":{"connected":False},"compatible":{"connected":False},"active":None,"auxiliary":None}
posted=[]
expected_changes=[]
history={"messages":[{"role":"assistant","content":"# Heading\n\n```python\nprint(42)\n```"},{"id":2,"role":"agent","sender":6,"content":"Agent report"}],"active":None}
files={"sample.txt":b"hello", "alpha.txt":b"alpha", "zeta.txt":b"zeta", "large.bin":b"\x00"*(300*1024), "conversation/1/context/context.txt":b"!messages[1-]\n"}
def zip_data(target):
    prefix=target+"/" if target else ""
    buffer=io.BytesIO()
    with zipfile.ZipFile(buffer,"w",zipfile.ZIP_DEFLATED) as archive:
        for name,data in files.items():
            if name.startswith(prefix):
                archive.writestr(name[len(prefix):],data)
    filename=(target.split("/")[-1] if target else "shared")+".zip"
    return buffer.getvalue(),filename

class DownloadHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed=urlparse(self.path)
        if parsed.path!='/api/workspace/zip':
            self.send_error(404)
            return
        target=parse_qs(parsed.query).get('path',[''])[0]
        body,filename=zip_data(target)
        self.send_response(200)
        self.send_header('Content-Type','application/zip')
        self.send_header('Content-Disposition',f'attachment; filename="{filename}"')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self,*args): pass

downloads=ThreadingHTTPServer(('127.0.0.1',8099),DownloadHandler)
downloads.daemon_threads=True
threading.Thread(target=downloads.serve_forever,daemon=True).start()

modified={"alpha.txt":1000, "sample.txt":2000, "zeta.txt":3000, "large.bin":1500}
context_saves=[]
workspace_paths=[]
workspace_gets=[]
event_stream=[]
at=int(time.time())-60
def activity(id,title,state,parent=None,actor='dialogue',metadata=None):
    return dict(id=id,at=at+id,actor=actor,kind='activity',title=title,state=state,parent=parent,metadata=metadata)
def snapshot(name):
    return dict(manifest=defs[name]['manifest'],running=True,privileges=status['privileges'].get(name,[]),access=[x for x in status['access'] if x[0]==name],messages=[x for x in status['messages'] if name in x])
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"),headless=True,args=shlex.split(os.getenv("CHROMIUM_ARGS", "")))
    page=browser.new_page(viewport={'width':1280,'height':850})
    errors=[]
    page.set_default_timeout(7000)
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.on('dialog', lambda d:d.accept())
    signed_in=False
    def route(r):
        parsed=urlparse(r.request.url)
        path=parsed.path
        method=r.request.method
        if path=='/api/session': result={'initialized':True,'authenticated':signed_in,'sudo':signed_in}
        elif path=='/api/events':
            older='before=2' in r.request.url
            items=[dict(activity(1,'Earlier activity','done'),at=at-25*3600)] if older else [
                activity(2,'Recent activity','start'),
                activity(3,'Nested activity','done',parent=2,actor='shell',metadata={'command':'python3 tool.py'}),
                activity(4,'Agent activity','done',parent=2,actor='agent/a-1'),
                *(activity(i,f'Activity {i}','done') for i in range(5,28)),
                activity(28,'Dialogue group','done'),
                activity(29,'Same actor child','done',parent=28,actor='dialogue'),
            ]
            result={'items':items,'next_before':None if older else 2}
        elif path=='/api/events/stream':
            event_stream.append(r)
            return
        elif path=='/api/chat':
            q=r.request.post_data_json
            if q.get("op")=="watch":
                return r.fulfill(status=200,content_type="application/x-ndjson",body=json.dumps({"event":"delta","text":""})+"\n")
            if q.get("stream"):
                posted.append(q)
                progress={"id":4,"role":"assistant","content":"Checking the context."}
                history["messages"] += [{"id":3,"role":"user","content":q["text"]},progress,{"id":5,"role":"assistant","content":"**Streamed** response"}]
                frames=[{"event":"activity","title":"Processing"},{"event":"delta","text":progress["content"]},{"event":"message","message":progress},{"event":"text","text":""},{"event":"delta","text":"**Streamed** "},{"event":"delta","text":"response"},{"event":"result","response":{"ok":{"text":"**Streamed** response","proposal_ids":[]}}}]
                return r.fulfill(status=200,content_type="application/x-ndjson",body="".join(json.dumps(x)+"\n" for x in frames))
            elif q["op"]=="models": result={"models":[]}
            elif q["op"]=="conversations": result=conversations
            elif q["op"]=="conversation_create": result=1
            elif q["op"]=="distribution_merge_create":
                assert (q["name"], q["commit"]) == (remotes[0]["name"], remotes[0]["commit"])
                conversations.append({"id":4,"title":"Distribution merge"})
                result=4
            elif q["op"]=="conversation_settings": history.update(selection=q.get("selection"),effort=q.get("effort")); result=True
            elif q["op"]=="history": result=history
            elif q["op"]=="cancel": posted.append(q); history["active"]=None; result=True
            elif q["op"]=="projects": result=[{"name":"demo","title":"Demo project"}]
            else: raise RuntimeError(q)
        elif path.startswith('/api/workspace/'):
            endpoint=path.removeprefix('/api/workspace/')
            target=parse_qs(parsed.query).get('path',[''])[0]
            payload=r.request.post_data_json if method=='POST' else None
            if endpoint=='list' and method=='GET':
                workspace_paths.append(target)
                prefix=target+"/" if target else ""
                entries={}
                for name,data in files.items():
                    if name.startswith(prefix):
                        leaf,sep,_=name[len(prefix):].partition("/")
                        entries[leaf]={"name":leaf,"directory":bool(sep),"size":len(data),"modified":modified.get(prefix+leaf,500)}
                result=list(entries.values())
            elif endpoint=='stat' and method=='GET':
                if target in files:
                    result={"directory":False,"size":len(files[target]),"modified":modified.get(target,500)}
                else:
                    result={"directory":True,"modified":modified.get(target,500)}
            elif endpoint=='file' and method=='GET':
                workspace_gets.append(target)
                if target not in files:
                    return r.fulfill(status=400,json={'error':'workspace_operation_failed'})
                return r.fulfill(status=200,content_type='application/octet-stream',body=files[target])
            elif endpoint=='file' and method=='PUT':
                if target=='conversation/1/context/context.txt':
                    context_saves.append(r)
                    return
                files[target]=r.request.post_data_buffer
                result=True
            elif endpoint=='zip' and method=='GET':
                body,filename=zip_data(target)
                return r.fulfill(status=200,content_type='application/zip',body=body,headers={'Content-Disposition':f'attachment; filename="{filename}"'})
            elif endpoint=='delete' and method=='POST':
                path=payload['path']
                for key in [x for x in files if x==path or x.startswith(path+"/")]:
                    del files[key]
                result=True
            elif endpoint=='copy' and method=='POST':
                path,to=payload['path'],payload['to']
                for key in [x for x in files if x==path or x.startswith(path+"/")]:
                    files[to+key[len(path):]]=files[key]
                result=True
            elif endpoint=='move' and method=='POST':
                path,to=payload['path'],payload['to']
                for key in [x for x in files if x==path or x.startswith(path+"/")]:
                    files[to+key[len(path):]]=files[key]
                    del files[key]
                result=True
            else: raise RuntimeError((endpoint,method,target))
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
                proposals.append(dict(id=result,commit=result.ljust(40,'0'),base=status['head'],latest=result.ljust(40,'0'),versions=[dict(commit=result.ljust(40,'0'),actor='root',created=1700000000)],comments=[],reviews=[],stale=False,epoch=3,actor='root',status='pending',created=1700000000,review=None,changes=q['changes'],before_definitions={c['manifest']['name']:defs[c['manifest']['name']]['manifest'] for c in q['changes'] if c['action']=='define' and c['manifest']['name'] in defs},title=q['title'],review_required=any(c['action']!='state' for c in q['changes'])))
            elif op=='apply_changes': posted.append(q); result={'epoch':4}
            elif op in ('review', 'submit_review'):
                posted.append(q)
                result=True
                item=next(x for x in proposals if x['id']==q['id'])
                text=q['review'] if op=='submit_review' else 'Review text'
                item.update(review=text,review_epoch=item['epoch'])
                item['reviews'].append(dict(actor='root',at=1700000000,epoch=item['epoch'],commit=item['commit'],review=text))
            elif op=='decide':
                posted.append(q)
                result=True
                next(x for x in proposals if x['id']==q['id'])['status']='approved' if q['approve'] else 'rejected'
            elif op=='task_history': result=dict(epoch=3,revisions=[dict(epoch=1,at=1700000000)])
            elif op=='task_revision': result=dict(current_epoch=3,current=snapshot(q['name']),snapshot=snapshot(q['name']))
            elif op=='rollback_task':
                posted.append(q)
                result=True
            elif op=='secret_list': result=secrets
            elif op=='secret_set':
                posted.append(q)
                secrets.append({'name':q['name'],'consumers':q['consumers']})
                result=True
            elif op=='secret_consumers':
                posted.append(q)
                next(x for x in secrets if x['name']==q['name'])['consumers']=q['consumers']
                result=True
            elif op=='secret_delete':
                posted.append(q)
                secrets[:]=[x for x in secrets if x['name']!=q['name']]
                result=True
            elif op=='provider_status': result=provider_state
            elif op=='credential_status': result={'configured':False}
            elif op=='oauth_begin': result={'url':'https://auth.openai.com/authorize?fixture=1'}
            elif op=='oauth_finish':
                posted.append(q)
                provider_state['chatgpt']['connected']=True
                result=True
            elif op=='provider_models': result=[{'id':'model-a','name':'Model A'}]
            elif op=='provider_select':
                posted.append(q)
                provider_state['active']={'provider':q['provider'],'model':q['model']}
                result=True
            elif op=='auxiliary_select':
                posted.append(q)
                provider_state['auxiliary']={'provider':q['provider'],'model':q['model']}
                result=True
            elif op=='remotes': result=remotes
            elif op=='audit':
                older=q.get('before')==2
                result={'items':[dict(id=1 if older else 2,at=1700000000,actor='root',event='bootstrap' if older else 'approved',detail={'id':'p1','epoch':3})],'next_before':None if older else 2}
            else: raise RuntimeError(q)
        elif path=='/':
            return r.fulfill(status=200,content_type='text/html',body=(base/'index.html').read_text().replace('__CSP_NONCE__','testnonce'),headers={'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'nonce-testnonce'; img-src 'self' blob:; worker-src 'self'; connect-src 'self'; object-src 'none'"})
        else: return r.fulfill(status=200,path=str(base/path[1:]))
        r.fulfill(status=200,json={'ok':result})
    page.route('http://localhost:8099/**',route)
    page.goto('http://localhost:8099/')
    day=page.get_by_role('button',name='ダークモードに切り替える')
    night=page.get_by_role('button',name='デイモードに切り替える')
    expect(day).to_be_visible()
    expect(page.locator('html')).to_have_css('color-scheme','light')
    login=page.get_by_role('button',name='パスキーでログイン')
    expect(login).to_be_visible()
    day.click()
    expect(night).to_be_visible()
    expect(page.locator('html')).to_have_css('color-scheme','dark')
    signed_in=True
    page.reload()
    expect(night).to_be_visible()
    expect(page.get_by_text('管理権限',exact=True)).to_be_visible()
    expect(page.locator('html')).to_have_css('color-scheme','dark')
    sidebar=page.locator('.sidebar')
    dark_sidebar=sidebar.evaluate('(el) => getComputedStyle(el).backgroundColor')
    project=sidebar.get_by_role('button',name='Demo project',exact=True)
    project_chat=sidebar.get_by_role('button',name='Project conversation',exact=True)
    subagent=sidebar.get_by_role('button',name='Subagent conversation',exact=True)
    expect(project).to_have_attribute('aria-expanded','false')
    expect(project_chat).not_to_be_visible()
    project.click()
    expect(project_chat).to_be_visible()
    expect(subagent).not_to_be_visible()
    project_chat.click()
    expect(subagent).to_be_visible()
    subagent.click()
    expect(subagent).to_have_class('active')
    sidebar.get_by_role('button',name='Conversation',exact=True).click()
    expect(subagent).not_to_be_visible()
    project.click()
    expect(project_chat).not_to_be_visible()
    page.get_by_role('button',name='構成管理',exact=True).click()
    expect(page.locator('.container-grid')).to_contain_text('dialogue')
    modal=page.get_by_role('dialog')
    def row(name):
        return page.locator('.container-card').filter(has=page.locator('.entity-link').filter(has_text=__import__('re').compile('^'+name+'$')))
    def click(name):
        modal.get_by_role('button',name=name,exact=True).click()
    def submit():
        click('変更セットに追加')
        expect(modal).not_to_be_visible()
        expect(page.locator('.draft-bar')).to_be_visible()
    def tab(name):
        page.locator('.tabs').get_by_role('button',name=name,exact=True).click()
    def instances(name):
        details=row(name).locator('.instance-list')
        if details.get_attribute('open') is None:
            details.locator('summary').click()
        return details
    def direct():
        page.locator('.draft-bar').get_by_role('button',name='直接適用').click()
        expect(page.locator('.global-notice')).to_contain_text('適用した')
    expect(row('dialogue').locator('.instance-row')).to_be_hidden()
    expect(row('dialogue').locator('.instance-list').locator('summary')).to_contain_text('インスタンス (1)')
    shell_instances=instances('shell')
    sleeping=shell_instances.locator('.instance-row').filter(has_text='Restricted A')
    expect(sleeping.get_by_role('img',name='休眠中')).to_be_visible()
    expect(sleeping).to_contain_text('起動設定 · 稼働中')
    expect(sleeping.get_by_role('button',name='停止',exact=True)).to_be_visible()
    stopped=shell_instances.locator('.instance-row').filter(has_text='Stopped A')
    expect(stopped).to_be_visible()
    shell_instances.get_by_role('button',name='停止中',exact=True).click()
    expect(stopped).to_be_visible()
    expect(sleeping).not_to_be_visible()
    shell_instances.get_by_role('button',name='稼働中',exact=True).click()
    expect(sleeping).to_be_visible()
    expect(stopped).not_to_be_visible()
    shell_instances.get_by_role('button',name='全て',exact=True).click()
    expect(stopped).to_be_visible()
    expect(row('memory').get_by_role('img',name='休眠中')).to_have_count(0)
    expect(row('dialogue').get_by_role('img',name='休眠中')).to_have_count(0)
    row('dialogue').get_by_role('button',name='定義',exact=True).click()
    expect(modal).to_have_css('color-scheme','dark')
    click('定義を編集')
    modal.locator('input[type=file]').set_input_files([{'name':'main.py','mimeType':'text/plain','buffer':b'print(42)'},{'name':'dialogue.md','mimeType':'text/plain','buffer':b'changed security'},{'name':'extra.py','mimeType':'text/plain','buffer':b'extra'}])
    expect(modal.get_by_text('extra.py',exact=True)).to_be_visible()
    modal.locator('summary').filter(has_text='helper.py').click()
    modal.locator('details').filter(has_text='helper.py').get_by_role('button',name='ファイルを削除').click()
    submit()
    instances('dialogue').get_by_role('button',name='停止',exact=True).click()
    submit()
    row('dialogue').get_by_role('button',name='権限',exact=True).click()
    modal.get_by_label('実行イベントの参照 (events:read)',exact=True).uncheck()
    modal.get_by_label('実行イベントの購読 (events:stream)',exact=True).check()
    submit()
    tab('接続・スケジュール')
    page.get_by_role('button',name='追加',exact=True).first.click()
    modal.get_by_label('送信元').select_option('shell')
    modal.get_by_label('宛先').select_option('http')
    submit()
    page.locator('.edge').filter(has_text='root').filter(has_text='dialogue').get_by_role('button',name='変更').click()
    submit()
    page.get_by_role('button',name='編集',exact=True).first.click()
    modal.get_by_label('実行間隔（分）').fill('10')
    modal.get_by_label('memory',exact=True).check()
    submit()
    page.locator('.draft-bar').get_by_role('button',name='提案を登録').click()
    expect(page.locator('.pr-header')).to_be_visible()
    changes=posted[-1]['changes']
    assert changes[0]['manifest']['files']=={'main.py':'print(42)','extra.py':'extra'}
    assert changes[0]['manifest']['security']=='changed security'
    assert changes[1]=={'action':'state','name':'dialogue','running':False}
    assert set(changes[2]['privileges'])=={'events:stream','propose:define'}
    assert changes[3]=={'action':'access','from':'shell','to':'http','allow':True,'scope':['basic']}
    assert changes[4]=={'action':'message_access','from':'root','to':'dialogue','allow':False}
    assert changes[5]['settings']['minutes']==10
    page.get_by_role('button',name='変更内容 (6)').click()
    expect(page.locator('.diff .added').filter(has_text='print(42)')).to_be_visible()
    page.get_by_role('button',name='議論・履歴').click()
    expect(page.get_by_role('button',name='この提案を承認')).to_be_disabled()
    page.get_by_role('button',name='レビューを生成').click()
    expect(page.get_by_text('Review text',exact=True)).to_be_visible()
    expect(page.locator('.commit-link').first).to_be_visible()
    manual_review='  変更セットを確認しました。\n承認は別途行います。  '
    field=page.get_by_label('手動レビュー')
    field.fill(manual_review)
    page.get_by_role('button',name='レビューを記録').click()
    expect(page.get_by_text('変更セットを確認しました。 承認は別途行います。',exact=True)).to_be_visible()
    expect(field).to_have_value('')
    assert posted[-1]==dict(op='submit_review',id='p1',commit='p1'.ljust(40,'0'),expected_epoch=3,review=manual_review)
    assert proposals[0]['status']=='pending'
    page.get_by_role('button',name='この提案を承認').click()
    expect(page.locator('.pr-header')).to_contain_text('承認済み')
    assert posted[-1]['review_digest']==hashlib.sha256(manual_review.encode()).hexdigest()
    assert posted[-1]['commit']=='p1'.ljust(40,'0')
    tab('コンテナ')
    row('shell').get_by_role('button',name='生成',exact=True).click()
    modal.get_by_label('論理インスタンス名').fill('worker-a')
    submit()
    tab('接続・スケジュール')
    page.get_by_role('button',name='追加',exact=True).nth(2).click()
    modal.get_by_label('送信元').select_option(label='shell/worker-a')
    modal.get_by_label('宛先').select_option(label='http（全インスタンス）')
    modal.get_by_label('操作').select_option('deny')
    submit()
    direct()
    assert posted[-1]['changes']==[
        {'action':'instantiate','type':'shell','instance':'worker-a'},
        {'action':'instance_access','from':{'type':'shell','instance':'worker-a'},'to':{'type':'http'},'allow':False,'scope':['basic']}]
    tab('コンテナ')
    row('shell').get_by_role('button',name='定義',exact=True).click()
    click('定義を編集')
    modal.get_by_label('承認後にイメージをビルド').check()
    modal.get_by_label('ビルド時のHTTP(S)プロキシ').check()
    modal.get_by_label('Containerfile（FROMは論理ランタイム名）').fill('FROM '+runtime+'\nRUN echo hi')
    modal.locator('input[type=file]').first.set_input_files({'name':'requirements.txt','mimeType':'text/plain','buffer':b'requests'})
    expect(modal.get_by_text('requirements.txt',exact=True)).to_be_visible()
    submit()
    direct()
    assert posted[-1]['changes'][0]['manifest']['build']=={'containerfile':'FROM '+runtime+'\nRUN echo hi','context':{'requirements.txt':'requests'},'network':True}
    row('dialogue').get_by_role('button',name='復元履歴').click()
    click('確認')
    click('この構成に復元')
    expect(modal).not_to_be_visible()
    assert posted[-1]['op']=='rollback_task'
    tab('コンテナ')
    subtype=lambda name:row('shell').locator('.instance-row').filter(has_text=__import__('re').compile('^'+name))
    expect(subtype('restricted')).to_contain_text('サブタイプ · 許可 1')
    expect(instances('shell').locator('.instance-row').filter(has_text='Restricted A')).to_contain_text('サブタイプ: restricted')
    expect(subtype('restricted').get_by_role('button',name='サブタイプを削除',exact=True)).to_be_disabled()
    row('shell').get_by_role('button',name='サブタイプを追加',exact=True).click()
    modal.get_by_label('サブタイプ名').fill('sandbox')
    expect(modal).to_contain_text('親のセキュリティモデル')
    modal.get_by_label('追加セキュリティモデル').fill('sandbox security')
    modal.get_by_label('動的に割り当て可能な共有領域を絞り込む',exact=True).check()
    click('共有領域を追加')
    modal.get_by_label('共有領域の相対パス').fill('project')
    modal.get_by_label('許可').select_option('rw')
    submit()
    expect(subtype('sandbox')).to_contain_text('下書き')
    row('shell').get_by_role('button',name='生成',exact=True).click()
    modal.get_by_label('論理インスタンス名').fill('runner')
    modal.get_by_label('所属').select_option('sandbox')
    click('領域を割り当てる')
    expect(modal.get_by_label('承認済み親領域').locator('option')).to_have_count(1)
    modal.get_by_label('サブディレクトリ').fill('data')
    modal.get_by_label('許可').select_option('rw')
    submit()
    expect(instances('shell').locator('.instance-row').filter(has_text='runner')).to_contain_text('サブタイプ: sandbox')
    subtype('restricted').get_by_role('button',name='サブタイプ権限',exact=True).click()
    for p in ['レビューの記録 (review)','管理用構成の参照 (inspect)','サブタイプ定義の承認 (approve:define_subtype)']:
        assert '許可' not in modal.get_by_label(p).locator('option').all_inner_texts()
    expect(modal.get_by_label('実行イベントの参照 (events:read)')).to_have_value('allow')
    modal.get_by_label('実行イベントの参照 (events:read)').select_option('deny')
    modal.get_by_label('実行イベントの購読 (events:stream)').select_option('allow')
    submit()
    subtype('restricted').get_by_role('button',name='サブタイプ定義',exact=True).click()
    expect(modal.get_by_label('サブタイプ名')).to_have_value('restricted')
    expect(modal.get_by_label('追加セキュリティモデル')).to_have_value('restricted security')
    modal.get_by_label('追加セキュリティモデル').fill('restricted security with read-only project')
    submit()
    tab('接続・スケジュール')
    page.locator('.edge').filter(has_text='shell（サブタイプ restricted）').get_by_role('button',name='変更').click()
    expect(modal.get_by_label('送信元')).to_have_value('{"type":"shell","subtype":"restricted"}')
    modal.get_by_label('宛先').select_option(label='http（直接所属のみ）')
    modal.get_by_label('操作').select_option('inherit')
    submit()
    page.get_by_role('button',name='追加',exact=True).nth(3).click()
    modal.get_by_label('送信元').select_option(label='shell（サブタイプ sandbox）')
    modal.get_by_label('宛先').select_option(label='http（直接所属のみ）')
    modal.get_by_label('操作').select_option('deny')
    submit()
    tab('コンテナ')
    subtype('legacy').get_by_role('button',name='サブタイプを削除',exact=True).click()
    submit()
    tab('接続・スケジュール')
    expect(page.locator('.edge').filter(has_text='legacy')).to_have_count(0)
    direct()
    assert posted[-1]['changes']==[
      {'action':'define_subtype','type':'shell','name':'sandbox','security':'sandbox security','workspace_allocatable':{'project':'rw'}},
      {'action':'instantiate','type':'shell','instance':'runner','subtype':'sandbox','workspace':{'project/data':'rw'}},
      {'action':'subtype_privilege','type':'shell','name':'restricted','allow':['events:stream'],'deny':['events:read']},
      {'action':'define_subtype','type':'shell','name':'restricted','security':'restricted security with read-only project','workspace_allocatable':{'project':'ro'}},
      {'action':'instance_access','from':{'type':'shell','subtype':'restricted'},'to':{'type':'http','subtype':None},'allow':None,'scope':['basic']},
      {'action':'instance_message_access','from':{'type':'shell','subtype':'sandbox'},'to':{'type':'http','subtype':None},'allow':False},
      {'action':'destroy_subtype','type':'shell','name':'legacy'},
    ]
    tab('シークレット')
    page.get_by_role('button',name='新規登録').click()
    modal.get_by_label('名前',exact=True).fill('search-key')
    modal.get_by_label('値',exact=True).fill('fixture-secret')
    modal.get_by_label('shell（全インスタンス）',exact=True).check()
    click('保存')
    expect(page.locator('.secret-row')).to_contain_text('search-key')
    assert posted[-1]=={'op':'secret_set','name':'search-key','value':'fixture-secret','consumers':[{'type':'shell'}]}
    page.locator('.secret-row').get_by_role('button',name='編集').click()
    expect(modal.get_by_label('値（空欄は変更しない）')).to_have_value('')
    modal.get_by_label('dialogue（全インスタンス）',exact=True).check()
    click('保存')
    expect(page.locator('.secret-row')).to_contain_text('dialogue')
    assert posted[-1]['op']=='secret_consumers'
    page.locator('.secret-row').get_by_role('button',name='削除').click()
    expect(page.locator('.secret-row')).to_have_count(0)
    tab('監査')
    expect(page.locator('.audit-row')).to_have_count(1)
    page.get_by_role('button',name='過去の監査記録を取得').click()
    expect(page.locator('.audit-row')).to_have_count(2)
    tab('配信')
    page.get_by_role('button',name='エージェントで統合を提案',exact=True).click()
    expect(page.locator('.chat-view')).to_be_visible()
    expect(page.locator('.conversation-list button.active')).to_have_text('Distribution merge')
    sidebar.get_by_role('button',name='Conversation',exact=True).click()
    page.get_by_role('button',name='実行イベント',exact=True).click()
    events=page.locator('.event-list')
    rows=events.locator(':scope > .event')
    expect(events.get_by_role('button',name='Agent activity',exact=True)).to_be_visible()
    expect(events.get_by_role('button',name='Recent activity',exact=True)).not_to_be_visible()
    page.get_by_text('エージェントのみ',exact=True).click()
    expect(rows.first).to_have_attribute('data-event-id','2')
    expect(rows.last).to_have_attribute('data-event-id','28')
    expect(rows.last).to_be_in_viewport()
    event=page.locator('[data-event-id="2"]')
    toggle=event.get_by_role('button',name='子イベントを表示')
    expect(event.get_by_text('実行中',exact=True)).to_be_visible()
    expect(event.get_by_text('Nested activity')).to_be_visible()
    expect(page.locator('[data-event-id="3"]')).to_contain_text('shell')
    child=page.locator('[data-event-id="29"]')
    expect(child).to_contain_text('Same actor child')
    expect(child).not_to_contain_text('dialogue')
    expect(child.locator('.event-row')).to_contain_text(re.compile(r'\d{2}:\d{2}:\d{2}'))
    page.locator('[data-event-id="3"]').get_by_role('button',name='Nested activity',exact=True).click()
    expect(modal.get_by_role('heading',name='Nested activity',exact=True)).to_be_visible()
    expect(modal).to_contain_text('shell')
    expect(modal).to_contain_text('python3 tool.py')
    modal.get_by_role('button',name='閉じる').click()
    expect(modal).to_have_count(0)
    assert toggle.evaluate('(el) => getComputedStyle(el).color === getComputedStyle(el.parentElement).color')
    toggle.click()
    expect(toggle).to_have_attribute('aria-expanded','false')
    expect(event.get_by_text('Nested activity')).to_have_count(0)
    finish=activity(30,'Result saved','done',parent=2)
    event_stream[0].fulfill(status=200,content_type='text/event-stream',body=f'data: {json.dumps(finish)}\n\n')
    completion=event.get_by_text('完了',exact=True)
    expect(completion).to_be_visible()
    dot=event.locator('.event-dot.done')
    before=completion.evaluate('(el) => getComputedStyle(el).color')
    expect(dot).to_have_css('background-color',before)
    page.evaluate("document.documentElement.style.setProperty('--theme-success-fg', 'color-mix(in srgb, var(--theme-success-solid) 50%, transparent)')")
    expect(completion).not_to_have_css('color',before)
    after=completion.evaluate('(el) => getComputedStyle(el).color')
    expect(dot).to_have_css('background-color',after)
    page.evaluate("document.documentElement.style.removeProperty('--theme-success-fg')")
    expect(event.get_by_text('Result saved',exact=True)).to_be_visible()
    expect(event.locator('.event-row')).to_contain_text(re.compile(r'\d{2}:\d{2}:\d{2}- \(28秒\)'))
    expect(page.locator('[data-event-id="30"]')).to_have_count(0)
    expect(toggle).to_have_attribute('aria-expanded','false')
    toggle.click()
    expect(event.get_by_text('Nested activity')).to_be_visible()
    page.get_by_role('button',name='過去のイベントを取得').click()
    expect(rows.first).to_contain_text('Earlier activity')
    expect(rows.first.locator('time')).not_to_have_text(re.compile(r'^\d{2}:\d{2}:\d{2}$'))
    page.get_by_text('エージェントのみ',exact=True).click()
    expect(rows).to_have_count(1)
    expect(rows.first).to_contain_text('Agent activity')
    page.get_by_text('エージェントのみ',exact=True).click()
    expect(rows.first).to_contain_text('Earlier activity')
    page.get_by_role('button',name='LLM接続',exact=True).click()
    page.get_by_role('button',name='Continue with ChatGPT').click()
    expect(page.get_by_role('link',name='認証ページを開く')).to_have_attribute('href','https://auth.openai.com/authorize?fixture=1')
    page.get_by_label('認証後のアドレス').fill('http://127.0.0.1:1455/auth/callback?code=test&state=test')
    page.get_by_role('button',name='認証を完了').click()
    expect(page.get_by_role('combobox',name='モデル',exact=True)).to_be_visible()
    page.get_by_role('combobox',name='モデル',exact=True).select_option('model-a')
    page.get_by_role('button',name='利用モデルを設定').click()
    expect(page.locator('.global-notice')).to_contain_text('利用モデルを設定した')
    assert posted[-1]=={'op':'provider_select','provider':'chatgpt','model':'model-a'}
    page.get_by_role('combobox',name='タイトル生成モデル',exact=True).select_option('model-a')
    page.get_by_role('button',name='タイトル生成モデルを設定').click()
    expect(page.locator('.global-notice')).to_contain_text('タイトル生成モデルを設定した')
    assert posted[-1]=={'op':'auxiliary_select','provider':'chatgpt','model':'model-a'}
    page.set_viewport_size({'width':390,'height':844})
    def nav(name):
        page.get_by_role('button',name='メニュー',exact=True).click()
        page.locator('.main-nav').get_by_role('button',name=name,exact=True).click()
    nav('構成管理')
    tab('コンテナ')
    page.get_by_role('button',name='コンテナを追加').click()
    expect(modal.get_by_label('名前',exact=True)).to_be_visible()
    assert modal.evaluate('(e)=>e.scrollWidth <= e.clientWidth')
    click('閉じる')
    nav('対話')
    expect(page.locator('#messages h1')).to_have_text('Heading')
    expect(page.locator('.message.agent .message-role')).to_have_text('エージェント 6 · 2')
    expect(page.locator('#messages code .hljs-built_in')).to_have_text('print')
    page.locator('.model-label').click()
    page.locator('#chat-effort').select_option('high')
    click('閉じる')
    composer = page.locator('#chat-input')
    send_chat = page.locator('#send-chat')
    expect(send_chat).to_be_disabled()
    single_line_height = composer.evaluate('(e) => e.offsetHeight')
    composer.fill('First line\nSecond line\nThird line')
    expect(send_chat).to_be_enabled()
    assert composer.evaluate('(e) => e.offsetHeight') > single_line_height
    composer.fill('Stream text')
    assert composer.evaluate('(e) => e.offsetHeight') == single_line_height
    with page.expect_file_chooser() as picker:
        page.locator('#chat-attachment-open').click()
    picker.value.set_files({"name":"notes.txt","mimeType":"text/plain","buffer":b"attached"})
    page.locator('.attachment-list').get_by_role('button',name='アップロード').click()
    expect(page.locator('.attachment-list')).to_contain_text("添付済み")
    attachment=next(path for path in files if path.startswith("attachment/"))
    assert files[attachment]==b"attached"
    page.locator('#send-chat').click()
    expect(page.locator('#messages strong')).to_have_text('Streamed')
    expect(composer).to_have_value('')
    expect(send_chat).to_be_disabled()
    assert composer.evaluate('(e) => e.offsetHeight') == single_line_height
    expect(page.get_by_text('Checking the context.', exact=True)).to_have_count(1)
    expect(page.locator('.message.user .message-role')).to_contain_text('あなた')
    assert posted[-1]['after_message']==2
    assert posted[-1]['effort']=='high'
    assert posted[-1]['text']=="Stream text\n[notes.txt](/shared/"+attachment+")"
    expect(page.locator('.attachment-list')).not_to_be_visible()
    expect(page.locator(".message.assistant .message-tools button").last).to_be_visible()
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    page.locator(".message.assistant .message-tools button").last.click()
    assert page.evaluate("navigator.clipboard.readText()")=="**Streamed** response"
    page.get_by_role('button',name='この対話の共有ディレクトリを開く').click()
    expect(page.locator('.breadcrumbs')).to_contain_text('conversation')
    page.locator('.file-open').filter(has_text='context').click()
    page.locator('.file-open').filter(has_text='context.txt').click()
    expect(modal).to_contain_text('/shared/conversation/1/context/context.txt')
    assert workspace_paths[-2:]==['conversation/1','conversation/1/context']
    modal.get_by_role('button',name='編集',exact=True).click()
    editor=modal.get_by_role('textbox',name='ファイルの本文')
    expect(editor).to_have_value('!messages[1-]\n')
    updated='@./メモ.md\n!messages[1-]\n'
    editor.fill(updated)
    modal.get_by_role('button',name='保存',exact=True).click()
    expect(modal.get_by_role('button',name='保存',exact=True)).to_be_disabled()
    saved=modal.get_by_role('status')
    expect(saved).to_have_text('保存中…')
    context_saves[0].fulfill(status=400,json={'error':'workspace_operation_failed'})
    failure=modal.locator('.notice')
    expect(failure).to_contain_text('保存失敗')
    expect(saved).to_be_empty()
    expect(editor).to_have_value(updated)
    modal.get_by_role('button',name='保存',exact=True).click()
    expect(modal.get_by_role('button',name='保存',exact=True)).to_be_disabled()
    expect(saved).to_have_text('保存中…')
    path='conversation/1/context/context.txt'
    files[path]=context_saves[1].request.post_data_buffer
    context_saves[1].fulfill(json={'ok':True})
    expect(saved).to_have_text('保存済み')
    expect(editor).to_have_value(updated)
    expect(editor).to_be_enabled()
    assert files[path]==updated.encode()
    editor.fill(updated+'unsaved')
    expect(saved).to_be_empty()
    click('閉じる')
    page.locator('.breadcrumbs').get_by_role('button',name='/shared',exact=True).click()
    page.locator('.file-open').filter(has_text='sample.txt').click()
    expect(modal).to_contain_text('hello')
    with page.expect_download() as download:
        modal.get_by_role('link',name='ダウンロード').click()
    assert download.value.suggested_filename=='sample.txt'
    click('閉じる')
    page.get_by_role('button',name='アップロード',exact=True).click()
    modal.locator('input[type=file]').set_input_files({"name":"upload.bin","mimeType":"application/octet-stream","buffer":b"\x00abc"})
    click('アップロード')
    expect(modal).to_contain_text('アップロード完了')
    assert files["upload.bin"]==b"\x00abc"
    click('閉じる')
    page.locator('.file-open').filter(has_text='upload.bin').click()
    expect(modal).to_contain_text('この形式はダウンロードして確認する。')
    expect(modal.get_by_role('button',name='編集',exact=True)).to_have_count(0)
    click('閉じる')
    search=page.get_by_label('ファイル名で検索')
    search.fill('sample')
    expect(page.locator('.file-row')).to_have_count(1)
    expect(page.locator('.file-row')).to_contain_text('sample.txt')
    search.fill('')
    def row_names():
        return page.locator('.file-row .file-open span').all_text_contents()
    page.get_by_role('button',name=re.compile('^日時')).click()
    assert row_names()[:2]==['zeta.txt','sample.txt']
    page.get_by_role('button',name=re.compile('^名前')).click()
    assert row_names()[0]=='alpha.txt'
    page.get_by_role('button',name=re.compile('^名前')).click()
    assert row_names()[0]=='zeta.txt'
    page.get_by_role('button',name=re.compile('^名前')).click()
    assert row_names()[0]=='alpha.txt'
    page.get_by_role('button',name='sample.txt のパスをコピー',exact=True).click()
    assert page.evaluate("navigator.clipboard.readText()")=="/shared/sample.txt"
    page.get_by_role('button',name='sample.txt をコピー',exact=True).click()
    copy_dialog=page.get_by_role('dialog')
    copy_dialog.get_by_label('コピー先のパス').fill('sample-copy.txt')
    copy_dialog.get_by_role('button',name='コピー',exact=True).click()
    expect(page.locator('.file-open').filter(has_text='sample-copy.txt')).to_be_visible()
    assert files['sample-copy.txt']==b'hello'
    page.get_by_role('button',name='sample-copy.txt を移動',exact=True).click()
    move_dialog=page.get_by_role('dialog')
    move_dialog.get_by_label('移動先のパス').fill('renamed.txt')
    move_dialog.get_by_role('button',name='移動',exact=True).click()
    expect(page.locator('.file-open').filter(has_text='renamed.txt')).to_be_visible()
    expect(page.locator('.file-open').filter(has_text='sample-copy.txt')).to_have_count(0)
    assert 'renamed.txt' in files and 'sample-copy.txt' not in files
    page.get_by_role('button',name='renamed.txt を削除',exact=True).click()
    delete_dialog=page.get_by_role('dialog')
    delete_dialog.get_by_role('button',name='削除',exact=True).click()
    expect(page.locator('.file-open').filter(has_text='renamed.txt')).to_have_count(0)
    assert 'renamed.txt' not in files
    workspace_gets.clear()
    page.locator('.file-open').filter(has_text='large.bin').click()
    expect(modal).to_contain_text('既定では読み込まない')
    assert 'large.bin' not in workspace_gets
    modal.get_by_role('button',name='読み込む',exact=True).click()
    expect(modal).to_contain_text('この形式はダウンロードして確認する。')
    assert 'large.bin' in workspace_gets
    click('閉じる')
    with page.expect_download() as zip_download:
        page.get_by_role('button',name='ZIPでダウンロード',exact=True).click()
    archive_download=zip_download.value
    assert archive_download.suggested_filename=='shared.zip'
    with zipfile.ZipFile(archive_download.path()) as archive:
        assert archive.read('sample.txt')==b'hello'
        assert archive.read('alpha.txt')==b'alpha'
        assert archive.read('upload.bin')==b'\x00abc'
    history["active"]="another-generation"
    page.reload()
    expect(page.locator('#stop-chat')).to_be_visible()
    page.locator('#stop-chat').click()
    expect(page.locator('#stop-chat')).not_to_be_visible()
    assert posted[-1]=={"op":"cancel","conversation":1,"request_id":"another-generation"}
    night.click()
    expect(day).to_be_visible()
    expect(page.locator('html')).to_have_css('color-scheme','light')
    expect(sidebar).not_to_have_css('background-color',dark_sidebar)
    print('Browser UI verified:',len(posted),'writes; desktop and mobile; no raw JSON needed')
    assert not errors,errors
    browser.close()
downloads.shutdown()
downloads.server_close()
