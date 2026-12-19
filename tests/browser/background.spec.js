import {test,expect} from '@playwright/test';

const base='http://127.0.0.1:'+Number(process.env.POKER_FIXTURE_PORT||4174);
const project='https://fixture.supabase.co';
const now=Date.UTC(2026,11,18,12);

async function fixture(request){
 const f=await (await request.post(base+'/fixture/reset')).json();
 const rpc=async(name,data={})=>{
  const response=await request.post(base+'/rest/v1/rpc/'+name,{
   headers:{authorization:'Bearer test-'+f.owner},data
  });
  expect(response.status()).toBe(200);
  return response.json();
 };
 const read=async()=>(await rpc('poker_snapshot')).sessions.find(s=>s.id===f.sid);
 async function play(){
  const s=await read(),playerId=f.ids[2],roundId=crypto.randomUUID();
  const send=async(type,payload)=>{
   const id=crypto.randomUUID();
   await rpc('poker_command',{command:{id,type,payload,sessionId:s.id,expectedRevision:s.revision}});
   return id;
  };
  const rebuyId=await send('rebuy',{playerId,amount:701});
  await send('round',{id:roundId,winners:[playerId],hand:'Um Par',expectedRoundRevision:-1,
   cards:['♠','♥'].map(suit=>({owner:playerId,rank:'A',suit}))});
  return {rebuyId,roundId};
 }
 return {...f,read,play,rpc};
}

async function openTable(page,id,loss){
 const state={pages:0,joins:0,refreshes:0,errors:[],commands:[],receipts:[],offline:false};
 page.on('pageerror',e=>state.errors.push(e.message));
 if(loss)await page.clock.setFixedTime(now);
 else await page.clock.install({time:now});
 await page.routeWebSocket('**/*',socket=>{
  socket.onMessage(raw=>{
   const msg=JSON.parse(raw);
   if(state.offline)return socket.close();
   if(msg.event==='phx_join'){
    expect(msg.topic).toBe('realtime:pokerzada');
    expect(msg.payload.access_token).toBe('test-'+id);
    state.socket=socket;state.joins++;
   }else if(msg.event!=='heartbeat')return;
   socket.send(JSON.stringify({topic:msg.topic,ref:msg.ref,event:'phx_reply',payload:{status:'ok',response:{}}}));
  });
 });
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());
  if(url.origin===base){
   if(req.isNavigationRequest())state.pages++;
   return route.continue();
  }
  if(url.origin!==project)return route.abort();
  const command=url.pathname.endsWith('/poker_command')?req.postDataJSON().command:null;
  if(command)state.commands.push(command.id);
  if(state.offline)return route.abort('internetdisconnected');
  if(url.pathname.endsWith('/poker_operation_status'))state.receipts.push(req.postDataJSON().operation_id);
  const res=await page.request.fetch(base+url.pathname+url.search,{
   method:req.method(),headers:req.headers(),data:req.postData()||undefined,maxRedirects:0
  });
  if(url.pathname==='/auth/v1/token'){
   const session=await res.json();
   session.expires_at=now/1000+(++state.refreshes===1?120:3600);
   return route.fulfill({response:res,json:session});
  }
  if(loss==='after'&&command&&state.commands.length===1){
   expect(res.ok()).toBe(true);
   return route.abort('connectionreset');
  }
  return route.fulfill({response:res});
 });
 await page.addInitScript(({project,id})=>{
  localStorage.setItem('pokerzada-cloud-v1',JSON.stringify({supabaseUrl:project,publishableKey:'local-fixture-public'}));
  sessionStorage.setItem('pokerzada-auth-v1',JSON.stringify({project,session:{user:{id},access_token:'test-'+id,refresh_token:'test-'+id}}));
  window.events=[];
  for(const type of ['freeze','resume','visibilitychange','offline','online']){
   window.addEventListener(type,()=>window.events.push([type,document.visibilityState]),true);
  }
 },{id,project});
 await page.goto(base+'/#mesa');
 await expect(page.locator('.live-side .total-value')).toContainText('50,00');
 await expect.poll(()=>state.joins).toBe(1);
 await page.waitForLoadState('networkidle');
 return state;
}

async function checkTable(page,f,state,other,own=false){
 await expect(page.locator('.live-side .total-value')).toContainText(own?'62,01':'57,01',{timeout:4500});
 await expect(page.locator('[aria-label="Rodadas registradas"] tbody tr').filter({hasText:'Um Par'})).toHaveCount(1);
 const saved=await f.read();
 const expected=own?[other.rebuyId,state.commands[0]]:[other.rebuyId];
 expect(saved.entries.filter(e=>e.kind==='rebuy').map(e=>e.id).sort()).toEqual(expected.sort());
 expect(saved.entries.reduce((sum,e)=>sum+e.amount,0)).toBe(own?6201:5701);
 expect(saved.rounds.map(r=>r.id)).toEqual([other.roundId]);
 expect(saved.rounds[0].winners).toEqual([f.ids[2]]);
 expect(state.pages).toBe(1);
 expect(state.errors).toEqual([]);
}

test('Aba congelada: recuperar mesa e canal após expiração da sessão e lançamentos externos',async({page,request})=>{
 const f=await fixture(request);
 const state=await openTable(page,f.member);
 const cdp=await page.context().newCDPSession(page);
 // Playwright emulates a focused tab, so Chrome may acknowledge the CDP
 // command without delivering visibilitychange or actually pausing timers.
 // Exercise both the CDP request and a deterministic suspended browser clock.
 await page.clock.pauseAt(await page.evaluate(()=>Date.now())+1500);
 await page.evaluate(()=>{
  Object.defineProperty(document,'hidden',{configurable:true,value:true});
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
  document.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('freeze'));
  window.tick=false;
  setTimeout(()=>window.tick=true,1);
 });
 await cdp.send('Page.setWebLifecycleState',{state:'frozen'});
 let other,start;
 try{
  // No notification for these updates. The new subscription must catch up.
  state.closing=state.socket.close({code:1012,reason:'suspensão'});
  other=await f.play();
 }finally{
  start=Date.now();
  await cdp.send('Page.setWebLifecycleState',{state:'active'});
 }
 await state.closing;
 await page.bringToFront();
 expect(await page.evaluate(()=>window.tick)).toBe(false);
 await page.clock.setSystemTime(now+180000);
 await page.evaluate(()=>{
  delete document.hidden;delete document.visibilityState;
  document.dispatchEvent(new Event('resume'));
  document.dispatchEvent(new Event('visibilitychange'));
 });
 await page.clock.resume();
 const events=await page.evaluate(()=>window.events);
 console.log(JSON.stringify({events}));
 expect(events).toContainEqual(['freeze','hidden']);
 expect(events).toContainEqual(['resume','visible']);
 await checkTable(page,f,state,other);
 await expect.poll(()=>state.joins).toBe(2);
 expect(state.refreshes).toBe(2);
 console.log(JSON.stringify({resumedMs:Date.now()-start,joins:state.joins,refreshes:state.refreshes}));
});

for(const loss of ['before','after']){
 test('Reconexão com Re-Buy pendente e terceiros, perda '+(loss==='before'?'antes':'depois')+' da gravação',async({page,request})=>{
  const f=await fixture(request),id=f.ids[1];
  await f.rpc('poker_command',{command:{id:crypto.randomUUID(),type:'role',payload:{userId:id,role:'organizer'}}});
  const state=await openTable(page,id,loss);
  const offline=async()=>{
   state.offline=true;
   await page.context().setOffline(true);
   await state.socket.close({code:1012});
   await expect.poll(()=>page.evaluate(()=>navigator.onLine)).toBe(false);
  };
  await page.locator('.arena .seat[data-id="'+id+'"]').click();
  if(loss==='before')await offline();
  await page.locator('#rebuy-form button.primary').click();
  await expect(page.locator('#rebuy-form .error')).toContainText('Não foi possível conectar');
  if(loss==='after')await offline();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-action=pending]')).toBeVisible();
  expect((await f.read()).entries.filter(e=>e.kind==='rebuy')).toHaveLength(loss==='before'?0:1);
  const other=await f.play();
  await page.clock.setFixedTime(now+180000);
  const start=Date.now();
  state.offline=false;
  await page.context().setOffline(false);
  await expect.poll(()=>page.evaluate(()=>navigator.onLine)).toBe(true);
  await expect.poll(()=>state.receipts.length).toBe(1);
  await expect(page.locator('[data-action=pending]')).toHaveCount(0);
  await checkTable(page,f,state,other,true);
  await expect.poll(()=>state.joins).toBe(2);
  expect(state.refreshes).toBe(2);
  expect(state.commands).toHaveLength(loss==='before'?2:1);
  expect(new Set(state.commands).size).toBe(1);
  expect(state.receipts).toEqual([state.commands[0]]);
  const events=await page.evaluate(()=>window.events.map(([type])=>type));
  expect(events).toEqual(expect.arrayContaining(['offline','online']));
  console.log(JSON.stringify({loss,recoveredMs:Date.now()-start,requests:state.commands.length,receipts:state.receipts.length}));
 });
}
