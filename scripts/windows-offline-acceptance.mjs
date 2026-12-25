// Run only a checked cache entry. The process tree receives synthetic data and loopback endpoints.
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {join,dirname,resolve} from 'node:path';
import {mkdirSync,readFileSync,writeFileSync,copyFileSync,readdirSync,mkdtempSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
const [, , binary, hash] = process.argv;
const read = p=>readFileSync(p,'utf8');
const digest = p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const info = JSON.parse(read(join(dirname(binary),'build-info.json')));
assert.equal(info.repository,'jacywallny/CodexPlusPlus');
assert.equal(info.buildMode,'checked');
assert.equal(info.testFilter,'');
assert.equal(digest(binary),hash);
const base = resolve('dist/offline-acceptance');
mkdirSync(base,{recursive:true});
const root = mkdtempSync(join(base,info.runId+'-'));
console.log('Test root',root);
const home=join(root,'home'), state=join(root,'state'), codex=join(home,'.codex'), project=join(home,'project');
const exe=join(root,'codex-plus-plus.exe');
copyFileSync(binary,exe);
const gateway=join(state,'gateway.json'), settings=join(state,'settings.json');
const gw=()=>JSON.parse(read(gateway)), direct=()=>JSON.parse(read(settings));
const json=(file,obj)=>writeFileSync(file,JSON.stringify(obj));
const agyConf=join(home,'.gemini/config/config.json');
const projectFile=join(project,'.codex/config.toml');
for(const dir of [codex,state,dirname(agyConf),join(project,'.git'),dirname(projectFile),'tmp','local','roam','webview','agy']){
  mkdirSync(resolve(root,dir),{recursive:true});
}
const ports = [];
while(ports.length<5) {
  const listener=createServer();
  await new Promise((ok,fail)=>listener.once('error',fail).listen(0,'127.0.0.1',ok));
  const {port}=listener.address();
  await new Promise(ok=>listener.close(ok));
  if (!ports.includes(port) && port!==57321) ports.push(port);
}
const [manager,launcher,proxy,debug,upstream]=ports;
const url='http://127.0.0.1:'+upstream;
const host=process.env.SystemRoot;
const env={
  SystemRoot:host,windir:host,ComSpec:join(host,'System32/cmd.exe'),PATH:join(host,'System32')+';'+host,
  HOME:home,USERPROFILE:home,APPDATA:join(root,'roam'),LOCALAPPDATA:join(root,'local'),
  TEMP:join(root,'tmp'),TMP:join(root,'tmp'),CODEX_HOME:codex,CODEX_SQLITE_HOME:codex,
  CODEX_PLUS_TEST_SANDBOX:root,CODEX_PLUS_STATE_DIR:state,CODEX_PLUS_AGY_USER_DATA_DIR:join(root,'agy'),
  CODEX_PLUS_MULTI_INSTANCE:'1',CODEX_PLUS_MANAGER_GUARD_PORT:String(manager),
  CODEX_PLUS_LAUNCHER_GUARD_PORT:String(launcher),CODEX_PLUS_PROTOCOL_PROXY_PORT:String(proxy),
  WEBVIEW2_USER_DATA_FOLDER:join(root,'webview'),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+debug+' --remote-debugging-address=127.0.0.1 --disable-background-networking --proxy-server=http://127.0.0.1:1 --proxy-bypass-list=tauri.localhost;localhost;127.0.0.1',
  HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',
};
const relay=(id,model,protocol='responses')=>({id,name:id,relayMode:'pureApi',protocol,model,modelList:model,baseUrl:url,upstreamBaseUrl:url,apiKey:'fixture',authContents:'{"OPENAI_API_KEY":"fixture"}',configContents:'model = "'+model+'"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="'+url+'"\nwire_api="responses"\n'});
const cm='gpt-5.4', am='gemini-4-neon';
const src=relay('C-Direct',cm), gem=relay('A-Pool',am,'geminiNative');
const trust='\n[projects.'+JSON.stringify(project)+']\ntrust_level = "trusted"\n';
src.configContents+=trust;
json(settings,{activeRelayId:src.id,relayProfiles:[src],autoCheckUpdate:false});
json(gateway,{providers:[{relay:{...src,id:'C-Pool'},source:'codex:C-Direct',linkedCodexRelay:src.id,enabled:true},
  {relay:gem,source:'agy:custom',enabled:true},{relay:relay('disabled',cm),source:'shared:custom',enabled:false}],
  bindings:{codex:{enabled:false,poolExclude:['disabled']},agy:{enabled:false}},
  agentGroups:{codex:[{id:'old',name:'old',members:[{model:'C-Pool/'+cm}]}]}});
const original=[read(gateway),read(settings)];
writeFileSync(join(codex,'config.toml'),src.configContents);
writeFileSync(join(codex,'auth.json'),src.authContents);
writeFileSync(projectFile,'[mcp_servers.local_srv]\ncommand = "fixture"\n');
json(agyConf,{plugins:{keep:true}});
let child,socket,serial=0;
async function evaluate(expression) {
  const id=++serial;
  return new Promise((ok,fail)=>{
    const timer=setTimeout(()=>fail(Error('WebView timeout')),45000);
    function receive(event) {
      const m=JSON.parse(event.data);
      if(m.id!==id)return;
      clearTimeout(timer);
      socket.removeEventListener('message',receive);
      if(m.error||m.result?.exceptionDetails)return fail(Error(m.result?.exceptionDetails?.exception?.description?.slice(0,200)||'WebView error'));
      ok(m.result.result.value);
    }
    socket.addEventListener('message',receive);
    socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
  });
}
async function invoke(command,args={}) {
  const value=await evaluate('window.__TAURI_INTERNALS__.invoke('+JSON.stringify(command)+','+JSON.stringify(args)+')');
  if(value?.status==='failed') throw Error(command+' '+value.message.slice(0,160));
  return value;
}
async function start() {
  assert.equal(digest(exe),hash);
  child=spawn(exe,[],{cwd:root,env,windowsHide:true,stdio:'ignore'});
  for(let i=0;i<120;i++){
    if(child.exitCode!==null)throw Error('Manager exit '+child.exitCode);
    await wait(300);
    const targets=await fetch('http://127.0.0.1:'+debug+'/json/list').then(r=>r.json()).catch(()=>[]);
    const target=targets.find(t=>t.type==='page' && /^https?:\/\/tauri\.localhost\/(?:$|index\.html)/.test(t.url));
    if(!target)continue;
    socket=new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok,fail)=>{socket.onopen=ok;socket.onerror=fail});
    if(await evaluate('!!window.__TAURI_INTERNALS__ && document.body.innerText.length>10')) {
      assert.equal(gw().independentPools,true);
      const payload=await invoke('load_gateway');
      assert(payload.agyDirectProviders.some(p=>p.id==='A-Pool'));
      return;
    }
    socket.close();
  }
  throw Error('No isolated manager page');
}
async function stop() {
  socket?.close();
  if(child?.pid && child.exitCode===null) {
    spawnSync(join(host,'System32/taskkill.exe'),['/pid',String(child.pid),'/t','/f'],{windowsHide:true});
    await wait(1300);
    assert(child.exitCode!==null,'test manager did not stop');
  }
}
const passes=[];
function pass(s){console.log('PASS',s);passes.push(s)}
const ids=()=>gw().providers.map(p=>p.relay.id);
const backups=()=>readdirSync(join(state,'backups')).filter(p=>p.startsWith('provider-pools-'));
const checkRoute=()=>assert.equal(gw().agentGroups.codex.find(g=>g.id==='old').members[0].model,'C-Pool/'+cm);
try {
  await start();
  assert.equal(backups().length,1);
  assert.deepEqual(['gateway.json','settings.json'].map(f=>read(join(state,'backups',backups()[0],f))),original);
  assert.deepEqual(ids(),['C-Pool','A-Pool','disabled']);
  assert.equal(gw().providers[2].enabled,false);
  assert.equal(direct().activeRelayId,src.id);
  assert.equal(gw().providers[0].linkedCodexRelay,undefined);
  checkRoute();
  pass('backup, migration, order, selection, disabled state, route');
  const mcp=(action,expected,body)=>invoke('codex_project_mcp_entry',{cwd:project,id:'local_srv',action,expected,body});
  const originalMcp=await mcp('read');
  assert(originalMcp.includes('fixture'));
  await mcp('save',originalMcp,originalMcp.replace('fixture','edited'));
  const updated=await mcp('read');
  assert(updated.includes('edited'));
  await assert.rejects(mcp('delete',originalMcp));
  await mcp('delete',updated);
  assert(!read(projectFile).includes('local_srv'));
  pass('project MCP read, edit, stale-write rejection and deletion');
  const input=(name,agy)=>({name,baseUrl:url,keys:['fixture'],model:agy?am:cm,modelList:agy?am:cm,protocol:agy?'geminiNative':'responses'});
  for(const agy of [false,true]) {
    const args=agy?{profileId:'A-Pool',poolOwner:'agy'}:{profileId:src.id};
    const before=ids();
    await invoke('copy_direct_provider_to_gateway',args);
    const id=ids().find(x=>!before.includes(x));
    assert(id);
    await invoke('update_gateway_provider',{id,input:input('edited-pool',agy)});
    await invoke('set_gateway_provider_enabled',{id,enabled:false});
    const pool=gw().providers.find(p=>p.relay.id===id);
    assert.equal(pool.relay.name,'edited-pool');
    assert.equal(pool.enabled,false);
    assert.equal(agy?gw().agyDirectProviders[0].relay.name:direct().relayProfiles.find(p=>p.id===src.id).name,args.profileId);
    await invoke('delete_gateway_provider',{id,poolOwner:args.poolOwner});
    assert.deepEqual(ids(),before);
    checkRoute();
    pass((agy?'AGY':'Codex')+' independent gateway copy, edit, disable, delete');
  }
  const manage=(action,id,input)=>invoke('manage_agy_direct',{action,id,input});
  await manage('create','',input('A-Direct',true));
  const aid=gw().agyDirectProviders.find(p=>p.relay.name==='A-Direct').relay.id;
  await manage('edit',aid,input('A-edited',true));
  await manage('toggle',aid);
  assert.equal(gw().agyDirectProviders.find(p=>p.relay.id===aid).enabled,false);
  await manage('delete',aid);
  assert.equal(gw().agyDirectProviders.length,1);
  await invoke('select_agy_direct',{id:'A-Pool'});
  assert.equal(JSON.parse(read(agyConf)).gateway.url,url);
  pass('AGY direct CRUD and selection');
  await stop();
  await start();
  assert.equal(backups().length,1);
  assert.deepEqual(ids(),['C-Pool','A-Pool','disabled']);
  assert.equal(JSON.parse(read(agyConf)).gateway.url,url);
  checkRoute();
  pass('restart without duplicate migration or relinking');
  for(const agent of ['agy','codex']){
    const model=agent==='agy'?'A-Pool/'+am:'C-Pool/'+cm;
    await invoke('save_gateway_binding',{agent,binding:{enabled:true,model}});
    assert(gw().bindings[agent].enabled);
    const {preview}=await invoke('preview_gateway_disconnect',{agent});
    assert(preview.previewToken);
    await invoke('disable_gateway_binding',{agent,previewToken:preview.previewToken});
    assert(!gw().bindings[agent]?.enabled);
    if(agent==='agy')assert.equal(JSON.parse(read(agyConf)).gateway.url,url);
    pass(agent+' gateway and direct switch');
  }
  await invoke('select_agy_direct',{id:null});
  assert.deepEqual(JSON.parse(read(agyConf)),{plugins:{keep:true}});
  assert.equal(direct().activeRelayId,src.id);
  checkRoute();
} finally {await stop()}
json(join(root,'verified.json'),{run:info.runId,attempt:info.runAttempt,commit:info.commit,sha256:hash,passes});
console.log('Verified',info.runAttempt+':'+hash);
