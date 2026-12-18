import {test,expect} from '@playwright/test';

const base='http://127.0.0.1:'+Number(process.env.POKER_FIXTURE_PORT||4174);
const project='https://fixture.supabase.co';
async function prepare(page,request,intercept=()=>{}){
 const f=await (await request.post(base+'/fixture/reset')).json();
 const rpc=async(name,data={})=>{
  const response=await request.post(base+'/rest/v1/rpc/'+name,{headers:{authorization:'Bearer test-'+f.owner},data});
  expect(response.ok(),await response.text()).toBeTruthy();return response.json();
 };
 const read=async(sid=f.sid)=>(await rpc('poker_snapshot')).sessions.find(x=>x.id===sid);
 async function command(type,payload,sid=f.sid){
  const s=await read(sid);
  return rpc('poker_command',{command:{id:crypto.randomUUID(),type,payload,sessionId:sid,expectedRevision:s.revision}});
 }
 const sent=[];
 await page.routeWebSocket('**/*',ws=>ws.close());
 await page.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());
  if(u.origin===base)return route.continue();
  if(u.origin!==project)return route.abort();
  const cmd=u.pathname.endsWith('/poker_command')?req.postDataJSON().command:null;
  if(cmd)sent.push(cmd);
  const mode=cmd&&intercept(cmd,sent.length);
  if(mode==='offline')return route.abort();
  const response=await page.request.fetch(base+u.pathname+u.search,{method:req.method(),headers:req.headers(),data:req.postData()||undefined});
  if(typeof mode==='function')await mode(command);
  return mode==='lost'?route.abort():route.fulfill({response});
 });
 await page.addInitScript(({id,project})=>{
  localStorage.setItem('pokerzada-cloud-v1',JSON.stringify({supabaseUrl:project,publishableKey:'local-fixture-public'}));
  sessionStorage.setItem('pokerzada-auth-v1',JSON.stringify({project,session:{access_token:'test-'+id,refresh_token:'test-'+id,user:{id}}}));
 },{id:f.owner,project});
 await page.goto(base+'/#mesa');await expect(page.locator('.arena .seat')).toHaveCount(10);
 return {...f,read,command,sent};
}
const openCount=async page=>page.getByRole('button',{name:'Contar minhas fichas'}).click();
const quantity=page=>page.locator('#count-form [name=q4]');
const save=page=>page.locator('#count-form button.primary');
const verify=page=>page.locator('[data-action=resolveCount]');
const status=page=>page.locator('#count-status');
const remoteCount=(playerId,value,expectedCountRevision)=>({playerId,expectedCountRevision,quantities:[0,0,0,0,value],useFinal:true});
test('resposta perdida e outra contagem confirmada não autorizam sobrescrita',async({page,request})=>{
 const f=await prepare(page,request,(_,n)=>n===1?'lost':null);
 await openCount(page);await quantity(page).fill('5');
 await expect(status(page)).toContainText('Não salvo');
 await f.command('count',remoteCount(f.owner,7,1));
 await page.waitForTimeout(950); // outside the 900ms double-click guard
 await save(page).click();
 await expect.poll(async()=>page.locator('#count-form').getAttribute('data-busy')).toBeNull();
 expect((await f.read()).finals[f.owner]).toBe(700);
 expect(f.sent).toHaveLength(1);
 await expect(quantity(page)).toHaveValue('5');
 await verify(page).click();
 await expect(status(page)).toContainText('7,00');
 await save(page).click();
 await expect(page.locator('#dialog')).toBeHidden();
 expect((await f.read()).finals[f.owner]).toBe(500);
});

test('conferir fichas preserva recibo de Re-Buy pendente de outro jogador',async({page,request})=>{
 const f=await prepare(page,request,(_,n)=>n===1?'offline':null);
 await page.locator('.seat[data-id="'+f.member+'"]').click();
 await page.locator('#rebuy-form button.primary').click();
 await expect(page.locator('#rebuy-form .error')).toContainText('Não foi possível conectar');
 await page.keyboard.press('Escape');await openCount(page);
 await verify(page).click();
 await expect(status(page)).toContainText('Valor confirmado');
 const pending=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('pokerzada-pending-')).map(k=>JSON.parse(localStorage[k])));
 expect(pending.map(x=>x.id)).toEqual([f.sent[0].id]);
 await page.keyboard.press('Escape');
 await page.locator('[data-action=pending]').click();await page.locator('[data-action=retry]').click();
 await expect(page.locator('#dialog')).toBeHidden();
 expect((await f.read()).entries.filter(e=>e.kind==='rebuy').map(e=>e.id)).toEqual([f.sent[0].id]);
});

test('conferir dados atuais pausa o envio automático até nova confirmação',async({page,request})=>{
 const f=await prepare(page,request);
 await openCount(page);
 await f.command('count',remoteCount(f.owner,7,0));
 await quantity(page).fill('5');
 await verify(page).click();await expect(status(page)).toContainText('7,00');
 await page.waitForTimeout(950); // beyond 650 ms debounce
 expect((await f.read()).finals[f.owner]).toBe(700);expect(f.sent).toHaveLength(0);
 await expect(quantity(page)).toHaveValue('5');
 await save(page).click();await expect(page.locator('#dialog')).toBeHidden();
 expect((await f.read()).finals[f.owner]).toBe(500);
});

test('rascunho de apuração fica na mesa de origem ao navegar pelo início',async({page,request})=>{
 const f=await prepare(page,request);
 const other=(await (await request.post(base+'/fixture/many')).json()).sid;
 await f.command('count',remoteCount(f.owner,7,0),other);
 await page.reload();await page.locator('#session-select').selectOption(f.sid);
 await page.goto(base+'/#placar');
 const field=page.locator('#final-'+f.owner);
 await field.fill('5,00');
 await page.goto(base+'/#inicio');
 await page.locator('.session-row [data-action=open][data-id="'+other+'"]').click();
 await expect(page.locator('#session-select')).toHaveValue(other);
 await page.goto(base+'/#placar');
 await expect(field).toHaveValue('7.00');
 await f.command('count',remoteCount(f.member,4,0),other);
 const updated=page.waitForResponse(r=>r.url().includes('/rpc/poker_snapshot'));
 await page.evaluate(()=>window.dispatchEvent(new Event('online')));await updated;
 await expect(page.locator('#final-'+f.member)).toHaveValue('4.00');
 await page.locator('[data-action=saveFinal][data-id="'+f.owner+'"]').click();
 await expect.poll(()=>f.sent.length).toBe(1);
 expect(f.sent[0].sessionId).toBe(other);expect(f.sent[0].payload.amount).toBe(700);
 expect((await f.read()).finals[f.owner]).toBeUndefined();
});

test('nova digitação enquanto outra sessão salva não herda a revisão externa',async({page,request})=>{
 let firstResponse,release;
 const intercepted=new Promise(done=>firstResponse=done),unblock=new Promise(done=>release=done);
 const f=await prepare(page,request,(cmd,n)=>n===1?async command=>{
  await command('count',remoteCount(cmd.payload.playerId,7,1));
  firstResponse();await unblock;
 }:null);
 await openCount(page);await quantity(page).fill('5');await intercepted;
 await quantity(page).fill('6');release();
 await expect(status(page)).toContainText('A contagem mudou');
 await page.waitForTimeout(800); // no stale autosave after conflict
 expect((await f.read()).finals[f.owner]).toBe(700);
 await expect(quantity(page)).toHaveValue('6');
 expect(f.sent).toHaveLength(1);
});
