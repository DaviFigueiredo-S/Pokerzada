import {test,expect} from '@playwright/test';

const base='http://127.0.0.1:'+Number(process.env.POKER_FIXTURE_PORT||4174);
const project='https://fixture.supabase.co';
const topic='realtime:pokerzada';
const change=JSON.stringify({topic,event:'postgres_changes',payload:{data:{schema:'public',table:'poker_sessions',type:'UPDATE'}}});

// Auth and Phoenix envelopes are simulated. Only the local PGlite fixture
// handles requests. A separate reader must converge without navigation.
async function connect(browser,id,mobile,group){
 const page=await browser.newPage({serviceWorkers:'block',isMobile:mobile,hasTouch:mobile,
  viewport:mobile?{width:390,height:844}:{width:1440,height:900}});
 const client={page,joins:0,pages:0,offline:false};
 group.clients.push(client);
 page.on('pageerror',e=>group.errors.push(e.message));
 await page.routeWebSocket('**/*',socket=>{
  socket.onMessage(raw=>{
   const msg=JSON.parse(raw);
   const reply=()=>socket.send(JSON.stringify({event:'phx_reply',topic:msg.topic,ref:msg.ref,payload:{status:'ok',response:{}}}));
   if(msg.event==='heartbeat')return reply();
   if(msg.event!=='phx_join')return;
   expect(msg.topic).toBe(topic);
   expect(msg.payload.access_token).toBe('test-'+id);
   expect(msg.payload.config.postgres_changes.map(x=>x.table)).toContain('poker_sessions');
   const accept=()=>{client.socket=socket;client.joins++;reply();};
   if(client.offline)client.resume=accept;
   else accept();
  });
 });
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());
  if(url.origin===base){
   if(req.isNavigationRequest())client.pages++;
   return route.continue();
  }
  if(url.origin!==project||client.offline)return route.abort();
  const cmd=url.pathname.endsWith('/poker_command')?req.postDataJSON().command:null;
  if(cmd){
   group.commands.push(cmd);
   if(group.commands.length===2)group.release();
   await group.barrier;
  }
  const res=await page.request.fetch(base+url.pathname+url.search,{
   method:req.method(),headers:req.headers(),data:req.postData()||undefined,maxRedirects:0
  });
  if(cmd&&res.ok()){
   group.committed=Date.now();
   for(const c of group.clients)if(!c.offline)c.socket.send(change);
  }
  await route.fulfill({response:res});
 });
 await page.addInitScript(({project,id})=>{
  localStorage.setItem('pokerzada-cloud-v1',JSON.stringify({supabaseUrl:project,publishableKey:'local-fixture-public'}));
  sessionStorage.setItem('pokerzada-auth-v1',JSON.stringify({project,session:{user:{id},access_token:'test-'+id,refresh_token:'test-'+id}}));
 },{project,id});
 await page.goto(base+'/#mesa');
 await expect(page.locator('.arena .seat')).toHaveCount(10);
 await expect.poll(()=>client.joins).toBe(1);
 return client;
}

async function checkTable(page,rounds){
 await expect(page.locator('.live-side .total-value')).toContainText((50+rounds*5).toFixed(2).replace('.',','),{timeout:4000});
 await expect(page.locator('[aria-label="Rodadas registradas"] tbody tr').filter({hasText:'Um Par'})).toHaveCount(rounds,{timeout:4000});
}

test('Realtime simulado: recompras e mãos simultâneas, perda de canal e retorno sem recarregar',async({browser,request})=>{
 test.setTimeout(90000);
 const f=await (await request.post(base+'/fixture/reset')).json();
 const rpc=async(name,data={})=>{
  const res=await request.post(base+'/rest/v1/rpc/'+name,{headers:{authorization:'Bearer test-'+f.owner},data});
  expect(res.status()).toBe(200);return res.json();
 };
 await rpc('poker_command',{command:{id:crypto.randomUUID(),type:'role',payload:{userId:f.ids[1],role:'organizer'}}});
 const group={clients:[],errors:[]},entries=[],hands=[];
 try{
  const [desktop,mobile,observer]=await Promise.all(f.ids.slice(0,3).map((id,i)=>connect(browser,id,i!==0,group)));
  for(let n=1;n<=3;n++){
   const a=desktop.page,b=mobile.page,drop=n===2;
   await a.locator('.seat[data-id="'+f.ids[n-1]+'"]').click();
   await b.locator('.live-side [data-action=round]').click();
   await b.locator('#round-form [name=hand]').selectOption({label:'Um Par'});
   await b.locator('#round-form [name=winners][value="'+f.ids[1]+'"]').check();
   await b.locator('#round-form summary').click();
   await b.locator('#card-owner').selectOption(f.ids[1]);
   for(const suit of ['♠','♥'])await b.locator('[data-rank=A][data-suit="'+suit+'"]').click();
   if(drop){
    observer.offline=true;
    await observer.socket.close({code:1012,reason:'interrupção simulada'});
   }
   group.commands=[];
   group.barrier=new Promise(resolve=>{group.release=resolve;});
   const start=Date.now();
   const results=await Promise.all([[a,'rebuy'],[b,'round']].map(async([page,type])=>{
    const [r]=await Promise.all([
     page.waitForResponse(r=>r.url().endsWith('/poker_command'),{timeout:12000}),
     page.locator('#'+type+'-form .form-actions button').click()
    ]);
    return r.status();
   }));
   expect(results).toEqual([200,200]);
   expect(group.commands).toHaveLength(2);
   expect(new Set(group.commands.map(c=>c.expectedRevision)).size).toBe(1);
   entries.push(group.commands.find(c=>c.type==='rebuy').id);
   hands.push(group.commands.find(c=>c.type==='round').payload.id);
   const postMs=group.committed-start;
   let since=group.committed;
   if(drop){
    await expect.poll(()=>!!observer.resume,{timeout:5000}).toBe(true);
    await checkTable(observer.page,n-1);
    since=Date.now();
    observer.offline=false;observer.resume();
   }
   await Promise.all(group.clients.map(c=>checkTable(c.page,n)));
   const convergenceMs=Date.now()-since;
   console.log(JSON.stringify({cycle:n,drop,postMs,convergenceMs,joins:observer.joins}));
   expect(observer.joins).toBe(n===1?1:2);
   const saved=(await rpc('poker_snapshot')).sessions.find(s=>s.id===f.sid);
   expect(saved.entries.filter(e=>e.kind==='rebuy').map(e=>e.id)).toEqual(entries);
   expect(saved.entries.filter(e=>e.kind==='rebuy').map(e=>e.playerId)).toEqual(f.ids.slice(0,n));
   expect(saved.entries.reduce((sum,e)=>sum+e.amount,0)).toBe(5000+500*n);
   expect(saved.rounds.map(r=>r.id)).toEqual(hands);
   for(const r of saved.rounds){
    expect(r.hand).toBe('Um Par');
    expect(r.cards).toEqual(['♠','♥'].map(suit=>({rank:'A',suit,owner:f.ids[1]})));
   }
   await expect(a.locator('#rebuy-form[data-busy]')).toHaveCount(0);
   await a.keyboard.press('Escape');
   await expect(b.locator('#round-form')).toBeHidden();
  }
  expect(group.clients.map(c=>c.pages)).toEqual([1,1,1]);
  expect(group.errors).toEqual([]);
 }finally{
  group.release?.();
  await Promise.all(group.clients.map(c=>c.page.close()));
 }
});
