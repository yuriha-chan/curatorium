from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import hashlib, os, shlex
base = Path(__file__).resolve().parent.parent / "priv" / "static"
image = 'sha256:' + 'a'*64
def definition(name,kind='task',endpoint=None):
    return dict(manifest=dict(name=name,kind=kind,image=image,command=['python3','/curatorium/code/main.py'],files={'main.py':'print("hi")','helper.py':'hi'},security='security',network=False,shared=False,endpoint=endpoint),running=True,generation='g1')
defs={name:definition(name,kind,endpoint) for name,kind,endpoint in [('dialogue','task','user'),('root','task','admin'),('http','service',None),('shell','service',None),('memory','task',None)]}
status=dict(epoch=3,containers={n:dict(running=True,generation='g1',**{k:d['manifest'][k] for k in ['kind','image','network','shared','endpoint']}) for n,d in defs.items()},runtime={n:'running' for n in defs},privileges={'dialogue':['propose:define','events:read'],'root':['inspect']},access=[['dialogue','shell']],messages=[['root','dialogue']],scheduler={'decider':'memory','targets':['dialogue'],'minutes':5})
proposals=[]
posted=[]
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
        elif path=='/api/events': result=[]
        elif path=='/api/events/stream': return r.fulfill(status=200,content_type='text/event-stream',body='event: denied\ndata: {"error":"events_denied"}\n\n')
        elif path=='/api/chat': result={'models':[]}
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
                proposals.append(dict(id=result,epoch=3,actor='root',status='pending',created=1700000000,review=None,change=q['change']))
            elif op=='review':
                result=True
                next(x for x in proposals if x['id']==q['id'])['review']='Review text'
            elif op=='decide':
                posted.append(q)
                result=True
                next(x for x in proposals if x['id']==q['id'])['status']='approved' if q['approve'] else 'rejected'
            elif op=='task_history': result=dict(epoch=3,revisions=[dict(epoch=1,at=1700000000)])
            elif op=='task_revision': result=dict(current_epoch=3,current=snapshot(q['name']),snapshot=snapshot(q['name']))
            elif op=='rollback_task':
                posted.append(q)
                result=True
            elif op=='audit': result=[dict(at=1700000000,actor='root',event='approved',detail={'id':'p1','epoch':3})]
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
        click('変更を提案')
        expect(detail).to_contain_text('提案ID')
        expect(detail).to_contain_text('承認待ち')
        assert posted[-1]=={'op':'propose','change':expected},posted[-1]
        expect(page.locator('#proposal-json')).not_to_be_visible()
    # existing files and metadata preserved; add and remove sources
    row('dialogue').get_by_role('button',name='定義',exact=True).click()
    expect(detail).to_contain_text(image)
    click('定義を編集')
    detail.locator('input[type=file]').set_input_files([{'name':'main.py','mimeType':'text/plain','buffer':b'print(42)'},{'name':'dialogue.md','mimeType':'text/plain','buffer':b'changed security'},{'name':'extra.py','mimeType':'text/plain','buffer':b'extra'}])
    expect(page.locator('#notice')).to_contain_text('取り込んだ')
    detail.locator('summary').filter(has_text='helper.py').click()
    detail.locator('details').filter(has_text='helper.py').get_by_role('button',name='ファイルを削除').click()
    expected={**defs['dialogue']['manifest'],'files':{'main.py':'print(42)','extra.py':'extra'},'security':'changed security'}
    submit({'action':'define','manifest':expected})
    click('レビューを生成')
    expect(detail).to_contain_text('Review text')
    click('承認')
    expect(detail).to_contain_text('承認済み')
    assert posted[-1]['review_digest']==hashlib.sha256(b'Review text').hexdigest()
    # State and privileges
    row('dialogue').get_by_role('button',name='停止を提案').click()
    submit({'action':'state','name':'dialogue','running':False})
    row('dialogue').get_by_role('button',name='権限を編集').click()
    detail.get_by_label('実行イベントの参照 (events:read)',exact=True).uncheck()
    detail.get_by_label('実行イベントの購読 (events:stream)',exact=True).check()
    submit({'action':'privilege','name':'dialogue','privileges':['events:stream','propose:define']})
    # ACLs, scheduler
    page.locator('#configuration').get_by_role('button',name='許可を追加').first.click()
    detail.get_by_label('送信元').select_option('shell')
    detail.get_by_label('接続先サービス').select_option('http')
    submit({'action':'access','from':'shell','to':'http','allow':True})
    page.locator('#configuration').get_by_role('button',name='撤回').nth(1).click()
    submit({'action':'message_access','from':'root','to':'dialogue','allow':False})
    page.locator('#configuration').get_by_role('button',name='編集',exact=True).click()
    detail.get_by_label('実行間隔（分）').fill('10')
    detail.get_by_label('memory',exact=True).check()
    submit({'action':'scheduler','settings':{'decider':'memory','targets':['dialogue','memory'],'minutes':10}})
    page.locator('#configuration').get_by_role('button',name='編集',exact=True).click()
    detail.get_by_label('スケジューラーを有効にする').uncheck()
    submit({'action':'scheduler','settings':None})
    # New service
    page.get_by_role('button',name='コンテナを追加').click()
    detail.get_by_label('名前',exact=True).fill('database')
    detail.get_by_label('種類').select_option('service')
    detail.get_by_label('既存コンテナのイメージを使用',exact=True).select_option('dialogue')
    expect(detail.get_by_label('イメージID',exact=True)).to_have_value(image)
    detail.get_by_label('コマンド引数').fill('python3')
    click('引数を追加')
    detail.get_by_label('コマンド引数').nth(1).fill('/curatorium/code/db.py')
    click('ファイルを手入力で追加')
    detail.get_by_label('ファイル名',exact=True).fill('db.py')
    detail.get_by_label('内容',exact=True).fill('db code')
    detail.get_by_label('セキュリティ設計文書',exact=True).fill('db security')
    detail.get_by_label('サービスのプロトコル（任意）').fill('database protocol')
    submit({'action':'define','manifest':{'name':'database','kind':'service','image':image,'command':['python3','/curatorium/code/db.py'],'files':{'db.py':'db code'},'security':'db security','network':False,'shared':False,'endpoint':None,'protocol':'database protocol'}})
    # Rollback
    row('dialogue').get_by_role('button',name='復元履歴').click()
    click('確認')
    expect(detail).to_contain_text('復元するタスク構成')
    click('この構成に復元')
    expect(detail).to_contain_text('epoch 1')
    assert posted[-1]=={'op':'rollback_task','name':'dialogue','revision':1,'expected_epoch':3}
    page.get_by_role('button',name='取得',exact=True).click()
    expect(page.locator('#audit-log')).to_contain_text('提案承認')
    # Advanced fallback still works
    page.locator('.advanced-config summary').click()
    page.locator('#proposal-json').fill('{"action":"state","name":"dialogue","running":true}')
    page.locator('#proposal-form button').click()
    expect(detail).to_contain_text('変更前の起動設定')
    assert posted[-1]['change']=={'action':'state','name':'dialogue','running':True}
    # Mobile layout: no horizontal clipping on main screen or editor
    page.set_viewport_size({'width':390,'height':844})
    page.get_by_role('button',name='コンテナを追加').click()
    expect(detail.get_by_label('名前',exact=True)).to_be_visible()
    assert page.locator('#admin-view').evaluate('(e)=>e.scrollWidth <= e.clientWidth')
    assert detail.evaluate('(e)=>e.scrollWidth <= e.clientWidth')
    print('Browser UI verified:',len(posted),'writes; desktop and mobile; no raw JSON needed')
    assert not errors,errors
    browser.close()
