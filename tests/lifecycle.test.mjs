import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {Repository} from '../dist/js/repository.js';

const turn=()=>new Promise(resolve=>setImmediate(resolve));
const storage=()=>{
 const values=new Map();
 return {getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k),
  get length(){return values.size;},key:i=>[...values.keys()][i]};
};

async function fixture(t){
 t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:100000});
 const previous=globalThis.WebSocket,sockets=[],calls=[],errors=[];
 globalThis.document=new EventTarget();
 globalThis.window=new EventTarget();
 window.POKERZADA_CONFIG={supabaseUrl:'https://fixture.supabase.co',publishableKey:'mock'};
 globalThis.localStorage=storage();globalThis.sessionStorage=storage();
 globalThis.WebSocket=class{
  readyState=0;sent=[];
  constructor(){sockets.push(this);}
  open(){this.readyState=1;this.onopen();}
  close(){this.readyState=3;this.onclose();}
  send(raw){this.sent.push(JSON.parse(raw));}
  join(){
   this.open();
   this.onmessage({data:JSON.stringify({topic:'realtime:pokerzada',event:'phx_reply',ref:'1',payload:{status:'ok'}})});
  }
 };
 const repo=new Repository();
 t.after(()=>{repo.disconnect();globalThis.WebSocket=previous;});
 const session={user:{id:'user1'},access_token:'old',refresh_token:'refresh',expires_at:3700};
 repo.auth=session;
 repo.recoveryError=e=>errors.push(e);
 const request=async(path,body)=>{
  calls.push(path.split('/').at(-1));
  if(path.includes('refresh_token'))return {...session,access_token:'new',expires_at:8000};
  if(path.includes('operation_status'))return {applied:true};
  if(body?.command)throw Error('envio indevido');
  return {revision:calls.length};
 };
 repo.request=request;
 const tick=async(ms=100)=>{t.mock.timers.tick(ms);await turn();};
 const show=()=>window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
 const visible=()=>document.dispatchEvent(new Event('visibilitychange'));
 await repo.activate();sockets[0].join();await tick();calls.length=0;
 return {repo,request,tick,show,visible,sockets,calls,errors};
}

test('aba congelada com socket OPEN sem resposta volta a receber sem esperar dois heartbeats',async t=>{
 const {repo,visible,sockets,calls,tick}=await fixture(t);
 document.hidden=true;visible();
 t.mock.timers.setTime(Date.now()+90000);
 document.hidden=false;visible();await turn();
 assert.equal(sockets.length,2);
 assert.equal(sockets[0].readyState,3);
 sockets[1].join();await tick();
 assert.deepEqual(calls,['poker_snapshot']);
 assert.equal(repo.ws,sockets[1]);
});

test('pageshow preservado com token vencido restaura o canal somente com a sessão renovada',async t=>{
 const {repo,show,sockets,calls,tick}=await fixture(t);
 window.dispatchEvent(new Event('pageshow'));await tick();
 assert.deepEqual(calls,[]);assert.equal(sockets.length,1);
 repo.auth.expires_at=1;
 show();show();await turn();await tick();
 assert.equal(sockets.length,2);
 sockets[1].open();
 assert.equal(sockets[1].sent[0].payload.access_token,'new');
 assert.equal(calls.filter(x=>x.includes('refresh_token')).length,1);
});

test('relógio adiantado não causa renovação recursiva ao reabrir canal',async t=>{
 const {repo,show,sockets,request}=await fixture(t);
 repo.auth.expires_at=1;
 let refreshes=0;
 repo.request=async(path,body)=>{
  if(!path.includes('refresh_token'))return request(path,body);
  if(++refreshes>1)throw Error('refresh repetido');
  return {...repo.auth,access_token:'fresh'};
 };
 show();await turn();
 assert.equal(refreshes,1);
 assert.equal(sockets.length,2);
 sockets[1].open();
 assert.equal(sockets[1].sent[0].payload.access_token,'fresh');
});

test('saída durante renovação não abre canal antigo nem dispara leitura',async t=>{
 const {repo,show,sockets,tick}=await fixture(t);
 repo.auth.expires_at=1;
 const late=Promise.withResolvers();
 let calls=0;
 repo.request=()=>{calls++;return late.promise;};
 show();repo.disconnect();
 late.resolve({access_token:'stale'});await turn();await tick(60000);
 assert.equal(calls,1);assert.equal(sockets.length,1);
});

test('recibo temporariamente indisponível permanece salvo sem avisos repetidos',async t=>{
 const {repo,show,visible,tick,errors}=await fixture(t);
 let checks=0;
 repo.pending={id:'wait',type:'rebuy'};
 repo.request=async path=>{
  assert.ok(path.includes('operation_status'));checks++;
  throw Object.assign(Error('offline'),{transient:true});
 };
 show();visible();window.dispatchEvent(new Event('online'));await tick();
 assert.equal(repo.pending.id,'wait');
 assert.equal(checks,1);assert.deepEqual(errors,[]);
});

test('online e retorno à aba conferem o recibo já aplicado uma vez, sem reenvio',async t=>{
 const {repo,show,visible,calls,tick}=await fixture(t);
 repo.pending={id:'sent',type:'rebuy'};
 window.dispatchEvent(new Event('online'));show();visible();visible();await tick();
 assert.deepEqual(calls,['poker_operation_status','poker_snapshot']);
 assert.equal(repo.pending,null);
});

test('a mesma aba saudável não troca de canal nem multiplica leitura em andamento',async t=>{
 const {repo,request,visible,sockets,calls,tick}=await fixture(t);
 const late=Promise.withResolvers();
 let first=true;
 repo.request=(path,body)=>{if(first){first=false;return late.promise;}return request(path,body);};
 const old=repo.load();
 visible();visible();visible();await tick();
 late.resolve({revision:1});await old;await turn();
 assert.equal(sockets.length,1);assert.deepEqual(calls,['poker_snapshot']);
});

test('reativar a sessão e sair não acumula eventos ou tarefas atrasadas',async t=>{
 const {repo,show,visible,calls,tick}=await fixture(t);
 await repo.activate();await repo.activate();
 for(const [target,type] of [[window,'online'],[window,'pageshow'],[document,'visibilitychange']]){
  assert.equal(getEventListeners(target,type).length,1);
 }
 show();visible();repo.disconnect();calls.length=0;
 await tick(60000);
 assert.deepEqual(calls,[]);
 for(const [target,type] of [[window,'online'],[window,'pageshow'],[document,'visibilitychange']]){
  assert.equal(getEventListeners(target,type).length,0);
 }
});

test('retorno enquanto a resposta do Re-Buy ainda está em voo confere o recibo após falha tardia',async t=>{
 const {repo,request,show,tick,calls}=await fixture(t);
 const late=Promise.withResolvers();
 let sends=0;
 repo.request=(path,body)=>{
  if(body?.command){sends++;return late.promise;}
  return request(path,body);
 };
 const sent=assert.rejects(repo.send('rebuy',{amount:500},{id:'s',revision:1},'late'),/offline/);
 show();await tick();
 assert.equal(calls.includes('poker_operation_status'),false);
 late.reject(Object.assign(Error('offline'),{transient:true}));
 await sent;await tick();
 assert.equal(sends,1);
 assert.equal(calls.filter(p=>p==='poker_operation_status').length,1);
 assert.equal(repo.pending,null);
});

test('a primeira falha temporária do recibo é recuperada no ciclo periódico seguinte',async t=>{
 const {repo,show,request,tick,errors}=await fixture(t);
 let checks=0;
 repo.pending={id:'sent',type:'rebuy'};
 repo.request=async(path,body)=>{
  if(path.includes('operation_status')&&++checks===1)throw Object.assign(Error('offline'),{transient:true});
  return request(path,body);
 };
 show();await tick();assert.ok(repo.pending);
 await tick(12000);await tick();
 assert.equal(checks,2);assert.equal(repo.pending,null);assert.deepEqual(errors,[]);
});

test('falha persistente do recibo não impede atualização da mesa nem repete gravações',async t=>{
 const {repo,show,request,tick,calls}=await fixture(t);
 let checks=0;
 repo.pending={id:'wait',type:'round'};
 repo.request=async(path,body)=>{
  if(path.includes('operation_status')){checks++;throw Object.assign(Error('offline'),{transient:true});}
  return request(path,body);
 };
 show();await tick();
 for(let i=0;i<2;i++){await tick(12000);await tick();}
 assert.equal(checks,3);
 assert.deepEqual(calls,['poker_snapshot','poker_snapshot']);
 assert.equal(repo.pending.id,'wait');
});
test('recibo indisponível não consome a atualização da inscrição no retorno',async t=>{
 const {repo,show,sockets,request,tick,calls}=await fixture(t);
 repo.pending={id:'wait',type:'round'};
 repo.request=async(path,body)=>{
  if(path.includes('operation_status'))throw Object.assign(Error('offline'),{transient:true});
  return request(path,body);
 };
 show();sockets[1].join();await tick();
 assert.deepEqual(calls,['poker_snapshot']);
 assert.equal(repo.pending.id,'wait');
});

for(const saved of [true,false])test('segunda resposta perdida consulta o recibo sem novo envio, gravado='+saved,async t=>{
 const {repo,show,request,tick,errors}=await fixture(t);
 let checks=0,sends=0;
 repo.pending={id:'wait',type:'round'};
 repo.request=async(path,body)=>{
  if(path.includes('operation_status'))return {applied:++checks>1&&saved};
  if(body?.command){sends++;throw Object.assign(Error('offline'),{transient:true});}
  return request(path,body);
 };
 show();await tick();
 for(let i=0;i<3;i++){await tick(12000);await tick();}
 assert.equal(checks,2);
 assert.equal(sends,1);
 assert.equal(repo.pending?.id,saved?undefined:'wait');
 assert.deepEqual(errors,[]);
});
