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
assert.equal(info.ref,'refs/heads/main');
assert.equal(info.runnerOS,'Windows');
assert.match(String(info.runId),/^[1-9]\d{0,19}$/);
assert.match(String(info.runAttempt),/^[1-9]\d{0,3}$/);
assert.match(info.commit,/^[a-f0-9]{40}$/);
assert.equal(info.buildMode,'checked');
assert.equal(info.testFilter,'');
const cacheKey = [info.runId,info.runAttempt,info.commit,'checked-exe'].join('-');
assert.equal(resolve(binary),resolve('dist/windows-acceptance-cache',cacheKey,'codex-plus-plus.exe'));
assert.match(hash,/^[a-f0-9]{64}$/);
const entries = read(join(dirname(binary),'SHA256SUMS.txt')).split(/\r?\n/).filter(line=>/\s\*?codex-plus-plus\.exe$/i.test(line));
assert.equal(entries.length,1,'Expected one EXE checksum');
assert.equal(entries[0].split(/\s+/)[0].toLowerCase(),hash);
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
while(ports.length<6) {
  const listener=createServer();
  await new Promise((ok,fail)=>listener.once('error',fail).listen(0,'127.0.0.1',ok));
  const {port}=listener.address();
  await new Promise(ok=>listener.close(ok));
  if (!ports.includes(port) && (port<57318 || port>57321)) ports.push(port);
}
const [manager,launcher,proxy,upstream,client,helper]=ports;
const url='http://127.0.0.1:'+upstream;
const host=process.env.SystemRoot;
const env={
  ...Object.fromEntries(['ProgramFiles','ProgramFiles(x86)','ProgramW6432','SystemDrive','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','OS','PATHEXT','CommonProgramFiles','CommonProgramFiles(x86)'].filter(k=>process.env[k]).map(k=>[k,process.env[k]])),
  SystemRoot:host,windir:host,ComSpec:join(host,'System32/cmd.exe'),PATH:join(host,'System32')+';'+host,
  HOME:home,USERPROFILE:home,APPDATA:join(root,'roam'),LOCALAPPDATA:join(root,'local'),
  TEMP:join(root,'tmp'),TMP:join(root,'tmp'),CODEX_HOME:codex,CODEX_SQLITE_HOME:codex,
  CODEX_PLUS_TEST_SANDBOX:root,CODEX_PLUS_STATE_DIR:state,CODEX_PLUS_AGY_USER_DATA_DIR:join(root,'agy'),
  CODEX_PLUS_MULTI_INSTANCE:'1',CODEX_PLUS_MANAGER_GUARD_PORT:String(manager),
  CODEX_PLUS_LAUNCHER_GUARD_PORT:String(launcher),CODEX_PLUS_PROTOCOL_PROXY_PORT:String(proxy),
  WEBVIEW2_USER_DATA_FOLDER:join(root,'webview'),
  WEBVIEW2_BROWSER_EXECUTABLE_FOLDER:process.env.WEBVIEW2_BROWSER_EXECUTABLE_FOLDER,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--proxy-server=http://127.0.0.1:1 --proxy-bypass-list=tauri.localhost;localhost;127.0.0.1 --disable-background-networking',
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
json(join(codex,'.codex-global-state.json'),{'active-workspace-roots':[project]});
json(agyConf,{plugins:{keep:true}});
let child;
function stage(name){console.log('CHECK '+name)}
process.on('uncaughtExceptionMonitor', error=>{
  const line=error.stack?.match(/windows-offline-acceptance\.mjs:(\d+):/);
  if(line) stage('node-failure line '+line[1]);
});
async function start(restart=false) {
  stage(restart?'restart':'initial-start');
  assert.equal(digest(exe),hash);
  json(join(state,'latest-status.json'),{status:'stopped',message:'',started_at_ms:0,debug_port:client,helper_port:helper});
  child=spawn(exe,[],{cwd:root,env,windowsHide:true,stdio:'ignore'});
  await wait(3200);
  assert.equal(child.exitCode,null,'manager exited early');
  assert(!read(join(state,'codex-plus.log')).includes('launcher.phase'),'unexpected launcher');
  const args=['-NoProfile','-File','scripts/Test-OfflinePoolUI.ps1',String(child.pid),root];
  if(restart)args.push('-Restart');
  const view=spawnSync('pwsh.exe',args,{windowsHide:true,encoding:'utf8',timeout:120000});
  console.log(view.stdout);
  if(view.status!==0) {
    const line=view.stderr?.match(/Test-OfflinePoolUI\.ps1:(\d+)/);
    if(line) stage('ui-failure line '+line[1]);
  }
  if(view.error)throw view.error;
  assert.equal(view.status,0,view.stderr);
  assert.equal(gw().independentPools,true);
  assert(!read(join(state,'codex-plus.log')).includes('launcher.phase'),'unexpected launcher');
}
async function stop() {
  if(child?.pid && child.exitCode===null) {
    spawnSync(join(host,'System32/taskkill.exe'),['/pid',String(child.pid),'/t','/f'],{windowsHide:true});
    for(let i=0;i<100 && child.exitCode===null && child.signalCode===null;i++) await wait(100);
    assert(child.exitCode!==null || child.signalCode!==null,'test manager did not stop');
    stage('manager-exited');
  }
}
const passes=[];
function pass(s){console.log('PASS',s);passes.push(s)}
// Check the persisted records after the UI round trip.
const ids=()=>gw().providers.map(p=>p.relay.id);
const backups=()=>readdirSync(join(state,'backups')).filter(p=>p.startsWith('provider-pools-'));
const checkRoute=()=>assert.equal(gw().agentGroups.codex.find(g=>g.id==='old').members[0].model,'C-Pool/'+cm);
try {
  await start();
  stage('backup-and-migration');
  assert.equal(backups().length,1);
  assert.deepEqual(['gateway.json','settings.json'].map(f=>read(join(state,'backups',backups()[0],f))),original);
  assert.deepEqual(ids(),['C-Pool','A-Pool','disabled']);
  assert.equal(gw().providers[2].enabled,false);
  assert.equal(direct().activeRelayId,src.id);
  assert.equal(gw().providers[0].linkedCodexRelay,undefined);
  checkRoute();
  pass('backup, migration, order, selection, disabled state, route');
  stage('project-and-direct-state');
  assert(read(projectFile).includes('edited'));
  pass('project MCP edit persisted and toolbar buttons aligned');
  pass('in-page Codex and Antigravity pools, copy, toggle, delete and direct-only view');
  pass('Codex and Antigravity aggregate and direct switches');
  assert.equal(JSON.parse(read(agyConf)).gateway.url,url);
  await stop();
  await start(true);
  stage('verify-restart');
  assert.equal(backups().length,1);
  assert.deepEqual(ids(),['C-Pool','A-Pool','disabled']);
  assert.equal(JSON.parse(read(agyConf)).gateway.url,url);
  assert.equal(direct().activeRelayId,src.id);
  checkRoute();
  pass('restart without duplicate migration or relinking');
} finally {await stop()}
assert.equal(digest(exe),hash);
json(join(root,'verified.json'),{run:info.runId,attempt:info.runAttempt,commit:info.commit,sha256:hash,passes});
console.log('Verified',info.runAttempt+':'+hash);
