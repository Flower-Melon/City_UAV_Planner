import json,os,subprocess,sys,time,threading,urllib.request as http
from pathlib import Path
root=Path(sys.argv[1]).resolve()
env=dict(os.environ,PATH=r"C:\Windows\System32;C:\Windows",YOLO_CONFIG_DIR=str(root/"check-yolo"))
for v in list(env):
    if v.startswith(("CONDA","PYTHON","OPENAI","OLLAMA")):env.pop(v)
proc=subprocess.Popen([root/"node.exe","app/service.cjs"],env=env,cwd=root,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,encoding='utf8',errors='replace')
def read():
    for line in proc.stdout:print(line.strip()[:350],flush=True)
threading.Thread(target=read,daemon=True).start()
def get(url,**kwargs):
    with http.urlopen(http.Request(url,**kwargs),timeout=25) as r:return r.read()
try:
    proc.stdin.write('Forest\n');proc.stdin.flush()
    for port,size in [(8775,5),(8765,10)]:
        base=f'http://127.0.0.1:{port}'
        for k in range(150):
            time.sleep(1)
            assert proc.poll() is None
            try:
                s=json.loads(get(base+'/api/airsim/state?capture=false'))
            except OSError as e:
                if k%10==0:print(e,flush=True)
                continue
            if k%10==0:print('state',port,str(s)[:215],flush=True)
            if json.loads(get(base+'/desktop/status')).get('fleetReady') and s['connected'] and len(s['drones'])==size and (port==8775 or all(d.get("position_m") for d in s['drones'])):break
        else:raise RuntimeError(port)
        assert b'desktop.js' in get(base+'/')
        assert b'/desktop/sim/launch' in get(base+'/shared/js/desktop.js')
        assert json.loads(get(base+'/desktop/status'))['simActive']==('Forest' if port==8775 else 'City')
        print('OK',port,len(s['drones']),flush=True)
        time.sleep(3)
        if port==8775:
            state=json.loads(get(base+'/api/fires'))
            assert not state['items']
            for items in [[dict(key="check01",kind="fire",position=[742.43,-912.70])],[]]:
                state=json.loads(get(base+'/api/fires/apply',method="POST",headers={"Content-Type":"application/json","Origin":base},data=json.dumps(dict(items=items,revision=state["revision"])).encode()))
                print("fire",str(state)[:370],flush=True)
                assert not state['failures'] and len(state['items'])==len(items)
        else:print("positions",s['drones'][0]['position_m'],flush=True)
        if port==8775:
            target='http://127.0.0.1:8765'
            req=http.Request(target+'/desktop/sim/launch',method='POST',headers={'Origin':target,'X-UAV-Desktop':'1'})
            with http.urlopen(req,timeout=155) as r:assert json.load(r)['simActive']=='City'
finally:
    if proc.poll() is None:
        proc.stdin.write('quit\n');proc.stdin.flush()
        proc.wait(timeout=12)
    print("Exit",proc.returncode)

