import test from 'node:test';
import assert from 'node:assert/strict';
import {Repository} from '../dist/js/repository.js';

const storage=()=>{
 const map=new Map();
 return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k),
  get length(){return map.size;},key:i=>[...map.keys()][i]};
};
function setup(){
 globalThis.localStorage=storage();
 globalThis.sessionStorage=storage();
 globalThis.window=new EventTarget();
 window.POKERZADA_CONFIG={supabaseUrl:'https://mock.supabase.co',publishableKey:'mock'};
 const repo=new Repository();
 repo.mode='cloud';repo.auth={user:{id:'user1'},access_token:'t1',refresh_token:'r1'};
 return repo;
}
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const session={id:'s',revision:3,rounds:[{id:'existing',revision:7},{id:'legacy'}]};

test('duas abas conservam rascunhos diferentes e uma confirmação não limpa a outra',()=>{
 const a=setup(),tabA=globalThis.sessionStorage;
 const b=new Repository(),tabB=storage();
 b.mode=a.mode;b.auth=a.auth;
 const draft=n=>({sessionId:'s',playerId:'p',revision:3,countRevision:0,quantities:[n]});
 a.saveCountDraft('s','p',draft(5));
 globalThis.sessionStorage=tabB;
 b.saveCountDraft('s','p',draft(7));
 globalThis.sessionStorage=tabA;
 assert.deepEqual(a.countDraft('s','p'),draft(5));
 a.saveCountDraft('s','p',null);
 globalThis.sessionStorage=tabB;
 assert.deepEqual(b.countDraft('s','p'),draft(7));
 globalThis.sessionStorage=storage();
 assert.deepEqual(b.countDraft('s','p'),draft(7));
 b.saveCountDraft('s','p',null);
 assert.equal(b.countDraft('s','p'),null);
});

test('rodada nova, edição, legado e exclusão enviam a revisão correspondente',async()=>{
 const repo=setup();
 repo.execute=async cmd=>cmd.payload.expectedRoundRevision;
 for(const [type,payload,expected] of [['round',{id:'new'},-1],['round',{id:'existing'},7],
  ['round',{id:'legacy'},0],['deleteRound',{roundId:'existing'},7],['round',{id:'existing',expectedRoundRevision:4},4]]){
  assert.equal(await repo.send(type,payload,session),expected);
 }
});
test('a leitura leve usa fallback somente quando a RPC está ausente',async()=>{
 const repo=setup(),paths=[];
 repo.useLightSnapshot=true;
 repo.request=async path=>{
  paths.push(path.split('/').at(-1));
  if(path.endsWith('_light'))throw Object.assign(Error('absent'),{code:'PGRST202'});
  return {revision:1};
 };
 await repo.load();await repo.load();
 assert.deepEqual(paths,['poker_snapshot_light','poker_snapshot','poker_snapshot']);
 repo.disconnect();
 repo.request=async path=>{assert.ok(path.endsWith('_light'));throw Object.assign(Error('denied'),{httpStatus:403});};
 await assert.rejects(repo.load(),/denied/);
});
test('dez invalidações durante uma leitura geram uma única leitura posterior',async()=>{
 const repo=setup(),base=Promise.withResolvers();
 let calls=0;
 repo.request=async()=>++calls===1?base.promise:{revision:12};
 const old=repo.load(),updates=Array.from({length:10},()=>repo.load(true));
 assert.equal(calls,1);base.resolve({revision:1});
 await old;
 for(const value of await Promise.all(updates))assert.equal(value.revision,12);
 assert.equal(calls,2);
});
test('mudança de tela durante leitura leve não exibe snapshot parcial',async()=>{
 const repo=setup(),base=Promise.withResolvers(),renders=[];
 repo.useLightSnapshot=true;
 repo.changed=()=>renders.push(repo.state.audit);
 repo.request=async path=>path.endsWith('_light')?base.promise:{revision:2,audit:['audit']};
 const old=repo.load();
 repo.useLightSnapshot=false;
 const full=repo.load();base.resolve({revision:2,audit:[]});
 await Promise.all([old,full]);assert.deepEqual(renders,[['audit']]);
});
test('evento durante falha de leitura ainda agenda a recuperação',async()=>{
 const repo=setup(),base=Promise.withResolvers();
 let calls=0;repo.request=async()=>++calls===1?base.promise:{revision:4};
 const failed=assert.rejects(repo.load(),/offline/),recovery=repo.load(true);
 base.reject(Error('offline'));await failed;
 assert.equal((await recovery).revision,4);
});
test('leitura antiga não apaga a leitura em andamento de outra sessão',async()=>{
 const repo=setup(),old=Promise.withResolvers(),next=Promise.withResolvers();
 let calls=0;repo.request=()=>++calls===1?old.promise:next.promise;
 const first=repo.load();repo.disconnect();const current=repo.load();
 old.resolve({revision:15});await first;
 assert.equal(repo.loading,current);
 next.resolve({revision:1});await current;
 assert.equal(repo.state.revision,1);assert.equal(calls,2);
});
test('55P03 preserva a pendência e agrupa consultas simultâneas do mesmo recibo',async()=>{
 const repo=setup();let writes=0,checks=0;
 repo.request=async path=>{
  if(path.endsWith('poker_command')){writes++;throw Object.assign(Error('busy'),{code:'55P03',httpStatus:400});}
  if(path.endsWith('operation_status')){checks++;return {applied:true};}
  return {revision:2};
 };
 await assert.rejects(repo.send('rebuy',{playerId:'p',amount:500},session),/busy/);
 const key=repo.pendingKey;
 assert.equal(JSON.parse(localStorage.getItem(key)).id,repo.pending.id);
 await Promise.all([repo.retry(),repo.retry(),repo.reconcilePending()]);
 assert.equal(checks,1);assert.equal(writes,1);
 assert.equal(repo.pending,null);assert.equal(localStorage.getItem(key),null);
});
test('duas abas da mesma conta não apagam recibos uma da outra',async()=>{
 const a=setup(),b=new Repository();
 b.mode='cloud';b.auth=a.auth;
 a.request=b.request=async()=>{throw Error('timeout');};
 await Promise.all([a,b].map(repo=>assert.rejects(repo.send('rebuy',{playerId:'p',amount:500},session),/timeout/)));
 assert.notEqual(a.pendingKey,b.pendingKey);
 a.request=async path=>path.endsWith('operation_status')?{applied:true}:{revision:1};
 await a.retry();
 const reloaded=new Repository();reloaded.auth=b.auth;reloaded.restorePending();
 assert.equal(reloaded.pending.id,b.pending.id);
 assert.equal(localStorage.length,1);
});
test('pendência antiga persiste após atualização e envia novamente o mesmo ID',async()=>{
 const repo=setup();
 localStorage.setItem(repo.pendingKey,JSON.stringify({id:'operation',type:'rebuy',payload:{amount:400},sessionId:'s'}));
 repo.restorePending();
 const writes=[];
 repo.request=async(path,body)=>{
  if(path.endsWith('operation_status'))return {applied:false};
  if(body.command){writes.push(body.command.id);return {ok:true};}
  return {revision:3};
 };
 await repo.send('rebuy',{amount:400},session);
 assert.deepEqual(writes,['operation']);assert.equal(localStorage.length,0);
});
test('uma resposta tardia de renovação não restaura credenciais após desconexão',async()=>{
 const repo=setup(),auth=Promise.withResolvers();
 repo.request=()=>auth.promise;
 const refreshing=repo.refreshToken();repo.disconnect();repo.auth=null;
 auth.resolve({access_token:'expired'});await refreshing;
 assert.equal(repo.auth,null);assert.equal(sessionStorage.length,0);
});
for(const step of ['renovação recusada','renovação concluída','leitura recusada']){
 test('restauração atrasada não substitui login mais recente — '+step,async t=>{
  const repo=setup(),late=Promise.withResolvers(),fresh={user:{id:'new'},access_token:'new'};
  repo.saveAuth();
  repo.subscribe=()=>{};
  t.after(()=>repo.disconnect());
  let snapshots=0;
  repo.request=async path=>{
   if(path.includes('poker-auth'))return fresh;
   if(path.includes('refresh_token'))return step==='leitura recusada'?repo.auth:late.promise;
   if(++snapshots===1&&step==='leitura recusada')return late.promise;
   return {revision:3};
  };
  const restoring=repo.resume();
  await turn();
  await repo.login('new','test');
  const generation=repo.generation;
  if(step==='renovação concluída')late.resolve({user:{id:'old'},access_token:'old'});
  else late.reject(Object.assign(Error('expired'),{httpStatus:401}));
  assert.equal(await restoring,false);
  assert.equal(repo.auth,fresh);
  assert.equal(repo.generation,generation);
  assert.equal(repo.state.revision,3);
  assert.equal(JSON.parse(sessionStorage.getItem('pokerzada-auth-v1')).session.user.id,'new');
 });
}

test('login explícito prevalece quando a renovação automática termina primeiro',async t=>{
 const repo=setup(),auth=Promise.withResolvers(),refresh=Promise.withResolvers();
 repo.saveAuth();repo.subscribe=()=>{};t.after(()=>repo.disconnect());
 repo.request=async path=>path.includes('poker-auth')?auth.promise:path.includes('refresh_token')?refresh.promise:{revision:4};
 const restoring=repo.resume();
 const login=repo.login('new','test');
 refresh.resolve({user:{id:'old'},access_token:'old'});
 await turn();
 auth.resolve({user:{id:'new'},access_token:'new'});
 await login;
 assert.equal(await restoring,false);
 assert.equal(repo.auth.user.id,'new');
 assert.equal(JSON.parse(sessionStorage.getItem('pokerzada-auth-v1')).session.user.id,'new');
});

test('segunda resposta de saída atrasada não encerra uma sessão posterior',async t=>{
 const repo=setup(),late=Promise.withResolvers();
 repo.subscribe=()=>{};t.after(()=>repo.disconnect());
 let calls=0;
 repo.request=async path=>path.includes('logout')?(calls++?late.promise:{}):path.includes('poker-auth')?{user:{id:'new'},access_token:'new'}:{revision:5};
 const first=repo.logout(),second=repo.logout();
 await first;await repo.login('new','test');
 late.resolve({});await second;
 assert.equal(repo.auth?.user.id,'new');
 assert.equal(repo.state?.revision,5);
});

test('resposta de login tardia não reaproveita credenciais em outro projeto',async t=>{
 const repo=setup(),late=Promise.withResolvers();
 repo.subscribe=()=>{};
 t.after(()=>repo.disconnect());
 repo.request=async path=>path.includes('poker-auth')?late.promise:{revision:1};
 const login=repo.login('old','test');
 await repo.connect({supabaseUrl:'https://outro.supabase.co',publishableKey:'mock2'});
 late.resolve({user:{id:'old'},access_token:'old'});
 await assert.rejects(login,/Sessão alterada/);
 assert.equal(repo.auth,null);
 assert.equal(sessionStorage.length,0);
});

function realtimeTable(t){
 const repo=setup(),topic='realtime:pokerzada',previous=globalThis.WebSocket;
 t.mock.timers.enable({apis:['setTimeout','setInterval']});
 globalThis.WebSocket=class{readyState=1;send(){}close(){}};
 t.after(()=>{repo.disconnect();globalThis.WebSocket=previous;});
 const table=(revision=1)=>({id:'s',status:'active',mode:'full',variant:'texas',startedAt:'2026-12-18',name:'QA',ancient:'QA',buyin:500,rebuy:500,revision,participants:[],entries:[],rounds:[],counts:[],cashAdjustments:[],closures:[],chips:[],finals:{}});
 const snapshot=(revision=1)=>({revision,account:{user_id:'user1',approved:true,active:true},sessions:[table(revision)]});
 const frame=(data,extra={})=>repo.ws.onmessage({data:JSON.stringify({topic,event:'postgres_changes',payload:{data:{schema:'public',table:'poker_sessions',type:'UPDATE',record:{id:'s',data},...extra}}})});
 repo.useLightSnapshot=true;repo.state=snapshot();repo.subscribe();repo.ws.onopen();
 return {repo,table,snapshot,frame,tick:async(ms=100)=>{t.mock.timers.tick(ms);await turn();}};
}

test('uma rajada de dez atualizações completas usa a versão mais recente sem dez leituras',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 let reads=0,renders=0;
 repo.request=async()=>{reads++;return snapshot(1);};repo.changed=()=>renders++;
 for(const n of [2,3,5,4,6,7,8,10,11,9])frame(table(n));
 await tick();
 assert.equal(repo.state.sessions[0].revision,11);assert.equal(renders,1);assert.equal(reads,0);
 frame(table(8));await tick();
 assert.equal(repo.state.sessions[0].revision,11);assert.equal(renders,1);
});

test('fechamento completo confirma a nova revisão na tela sem reler o histórico',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 const end='2026-12-18T23:00:00Z';
 const close={...table(3),status:'finished',endedAt:end,finals:{p:500}};
 const complete={...close,closures:[{revision:3,at:end,snapshot:close}]};
 let reads=0;
 repo.request=async()=>{reads++;return snapshot(1);};
 frame(table(2));frame(complete);frame(table(2));
 await tick();
 assert.equal(reads,0);
 assert.deepEqual(repo.state.sessions[0],complete);
 frame(complete);await tick();
 assert.equal(reads,0);
 repo.request=async()=>{reads++;return snapshot(4);};
 frame(table(4));await tick();
 assert.equal(reads,1);
 assert.equal(repo.state.sessions[0].status,'active');
});

test('fechamento truncado ou sem a revisão da apuração exige uma leitura autenticada',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 let reads=0;
 repo.request=async()=>{reads++;return snapshot(1);};
 const close={...table(3),status:'finished',endedAt:'2026-12-18T23:00:00Z'};
 for(const closures of [[],[{revision:2,snapshot:close}],[{revision:3}]]){
  frame({...close,closures});await tick();
  assert.equal(repo.state.sessions[0].status,'active');
 }
 assert.equal(reads,3);
});

test('reabertura confirmada pelo banco volta ao jogo sem multiplicar consultas',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 repo.state.sessions[0]={...table(3),status:'finished'};
 let reads=0;
 repo.request=async()=>{reads++;return snapshot(4);};
 frame({...table(4),openRevision:4});await tick();
 assert.equal(reads,0);
 assert.equal(repo.state.sessions[0].status,'active');
 assert.equal(repo.state.sessions[0].openRevision,4);
});

test('uma consulta iniciada antes do evento não faz a mesa regredir',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 const pending=Promise.withResolvers();repo.request=()=>pending.promise;
 const loading=repo.load();frame(table(4));await tick();
 assert.equal(repo.state.sessions[0].revision,4);
 pending.resolve(snapshot(2));await loading;
 assert.equal(repo.state.sessions[0].revision,4);
 repo.request=async()=>({...snapshot(5),sessions:[]});
 await repo.load();assert.deepEqual(repo.state.sessions,[]);
 frame(table(6));await tick();assert.deepEqual(repo.state.sessions,[]);
});

test('evento incompleto, removido, de outra tabela ou com erro exige consulta autenticada',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 let reads=0;repo.request=async()=>snapshot(++reads+1);
 for(const [data,extra] of [[{id:'s',revision:100,status:'active'}],[{...table(100),startedAt:undefined,mode:undefined,name:undefined}],[{...table(100),deletedAt:'2026-12-18'}],[table(100),{table:'poker_players'}],[table(100),{errors:['oversize']}],[table(100),{type:'DELETE'}]]){
  frame(data,extra);await tick();
  assert.equal(repo.state.sessions[0].revision,reads+1);
 }
 assert.equal(reads,6);
 frame(table(101));repo.disconnect();await tick();
 assert.equal(repo.state.sessions[0].revision,7);
});

test('confirmação de escrita e linha recebida pelo canal dispensam busca apenas para o ID correto',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 let reads=0;
 repo.request=async path=>{
  if(path.endsWith('poker_command'))return {ok:true};
  reads++;return snapshot(5);
 };
 const send=repo.send('rebuy',{amount:500},table(1),'intent');
 await turn();frame({...table(2),entries:[{id:'intent',kind:'rebuy',amount:500}]});await tick(300);await send;
 assert.equal(reads,0);assert.equal(repo.pending,null);assert.equal(repo.state.sessions[0].revision,2);
 const other=repo.send('rebuy',{amount:600},table(2),'different');
 await turn();frame({...table(3),entries:[{id:'intent',kind:'rebuy',amount:500}]});await tick(1000);await other;
 assert.equal(reads,1);assert.equal(repo.state.sessions[0].revision,5);
});

test('a mesa confirmada depois de 500 ms libera o envio sem nova consulta',async t=>{
 const {repo,table,snapshot,frame,tick}=realtimeTable(t);
 let reads=0;repo.request=async path=>path.endsWith('poker_command')?{ok:true}:(reads++,snapshot(4));
 const command=repo.send('round',{id:'hand'},table(1),'new');
 await turn();await tick(500);
 frame({...table(2),rounds:[{id:'hand',revision:1}]});await tick();await command;
 assert.equal(reads,0);assert.equal(repo.state.sessions[0].revision,2);
});

test('a saída durante a confirmação não inicia outra consulta ou atualiza a nova conta',async t=>{
 const {repo,table,tick}=realtimeTable(t);
 repo.request=async path=>{assert.ok(path.endsWith('poker_command'));return {ok:true};};
 const command=repo.send('rebuy',{amount:500},table(1),'intent');
 await turn();const rejected=assert.rejects(command,/Sessão alterada/);
 repo.disconnect();await turn();assert.equal(repo.tableReceipt,null);await tick(1000);
 await rejected;
});

test('a inscrição PostgreSQL tardia recupera mudança entre o aceite do canal e o início dos eventos',async t=>{
 const repo=setup(),topic='realtime:pokerzada';
 t.mock.timers.enable({apis:['setTimeout','setInterval']});
 const previous=globalThis.WebSocket;
 globalThis.WebSocket=class{readyState=1;send(){}close(){}};
 t.after(()=>{repo.disconnect();globalThis.WebSocket=previous;});
 let revision=1,reads=0;
 repo.request=async()=>{reads++;return {revision};};
 await repo.activate();
 const emit=(event,payload,ref)=>repo.ws.onmessage({data:JSON.stringify({topic,event,payload,ref})});
 repo.ws.onopen();
 emit('phx_reply',{status:'ok'},'1');
 t.mock.timers.tick(100);await turn();
 assert.equal(repo.state.revision,1);
 revision=2;
 emit('system',{status:'ok',extension:'postgres_changes'});
 t.mock.timers.tick(100);await turn();
 assert.equal(repo.state.revision,2);
 assert.equal(reads,3);
});

test('socket rejeitado, reconexão, token, eventos em rajada e limpeza',async t=>{
 const repo=setup(),sockets=[];
 t.mock.timers.enable({apis:['setTimeout','setInterval']});
 const previous=globalThis.WebSocket;
 globalThis.WebSocket=class{
  constructor(){this.readyState=0;this.sent=[];sockets.push(this);}
  open(){this.readyState=1;this.onopen();}
  send(data){this.sent.push(JSON.parse(data));}
  receive(event,payload,ref){this.onmessage({data:JSON.stringify({event,payload,ref,topic:'realtime:pokerzada'})});}
  close(){this.readyState=3;this.onclose();}
 };
 t.after(()=>{repo.disconnect();globalThis.WebSocket=previous;});
 let reads=0,refreshes=0;
 repo.request=async path=>{
  if(path.includes('refresh_token')){refreshes++;return {access_token:'new',refresh_token:'r2',user:{id:'user1'}};}
  return {revision:++reads};
 };
 await repo.activate();
 const first=sockets[0];first.open();
 assert.equal(first.sent[0].event,'phx_join');
 first.receive('phx_reply',{status:'error'},'1');
 t.mock.timers.tick(1000);assert.equal(sockets.length,2);
 const current=sockets[1];current.open();current.receive('phx_reply',{status:'ok'},'1');
 current.receive('system',{status:'ok',extension:'postgres_changes'});
 t.mock.timers.tick(100);await turn();assert.equal(reads,2);
 await Promise.all([repo.refreshToken(),repo.refreshToken()]);
 assert.equal(refreshes,1);
 assert.equal(current.sent.at(-1).payload.access_token,'new');
 for(let i=0;i<10;i++)current.receive('postgres_changes',{});
 t.mock.timers.tick(100);await turn();assert.equal(reads,3);
 current.close();window.dispatchEvent(new Event('online'));
 assert.equal(sockets.length,3);
 repo.disconnect();
 t.mock.timers.tick(60000);assert.equal(sockets.length,3);assert.equal(reads,3);
});

test('a intenção do formulário sobrevive à conciliação automática antes do clique seguinte',async()=>{
 const repo=setup(),unique=new Set();
 repo.request=async(path,body)=>{
  if(body?.command){
   unique.add(body.command.id);
   if(!repo.state)throw Error('resposta perdida');
   return {ok:true};
  }
  return path.endsWith('operation_status')?{applied:true}:{revision:4};
 };
 await assert.rejects(repo.send('rebuy',{amount:500},session,'id-one'),/perdida/);
 await repo.reconcilePending();
 repo.lastSend=0;
 await repo.send('rebuy',{amount:500},session,'id-one');
 assert.deepEqual([...unique],['id-one']);
});
test('outro formulário de Re-Buy ou valor modificado requer conferência explícita',async()=>{
 for(const [id,amount] of [['new',500],['old',700]]){
  const repo=setup();
  repo.pending={id:'old',type:'rebuy',sessionId:'s',payload:{amount:500}};
  repo.request=async path=>{
   assert.ok(!path.endsWith('poker_command'));
   return path.endsWith('operation_status')?{applied:true}:{revision:4};
  };
  await assert.rejects(repo.send('rebuy',{amount},session,id),/Confira os lançamentos/);
 }
});
test('recarregar com dois recibos pendentes confere ambos sem reenviar o já aplicado',async()=>{
 const repo=setup(),queries=[],writes=[];
 for(const id of ['a','b'])localStorage.setItem(repo.pendingPrefix+':'+id,JSON.stringify({id,type:'rebuy',payload:{amount:300}}));
 repo.restorePending();
 repo.request=async(path,body)=>{
  if(path.endsWith('operation_status')){queries.push(body.operation_id);return {applied:body.operation_id==='a'};}
  if(body?.command){writes.push(body.command.id);return {ok:true};}
  return {revision:7};
 };
 await repo.reconcilePending();
 assert.deepEqual(queries,['a','b']);assert.deepEqual(writes,['b']);assert.equal(localStorage.length,0);
});
