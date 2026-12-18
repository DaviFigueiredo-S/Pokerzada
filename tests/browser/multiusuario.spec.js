import {test, expect} from '@playwright/test';

// Real UI and SQL. The fixture serializes DB calls; this barrier forces every
// browser to submit against the same starting revision before the first write.
const base = 'http://127.0.0.1:' + Number(process.env.POKER_FIXTURE_PORT || 4174);
const fixtureOrigin = 'https://fixture.supabase.co';

async function operator(browser, id, group, errors) {
  const context = await browser.newContext({serviceWorkers:'block'});
  group.contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.routeWebSocket('**/*', socket => socket.close());
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin === base) return route.continue();
    if (url.origin !== fixtureOrigin) return route.abort();
    const cmd = url.pathname.endsWith('/poker_command') ? req.postDataJSON().command : null;
    if (cmd) {
      group.commands.push(cmd);
      if (group.commands.length === group.size) group.release();
      await group.barrier;
    }
    const response = await page.request.fetch(base + url.pathname + url.search, {
      method:req.method(), headers:req.headers(), data:req.postData() || undefined, maxRedirects:0
    });
    await route.fulfill({response});
  });
  await page.addInitScript(({id, project}) => {
    localStorage.setItem('pokerzada-cloud-v1', JSON.stringify({supabaseUrl:project, publishableKey:'local-fixture-public'}));
    sessionStorage.setItem('pokerzada-auth-v1', JSON.stringify({project, session:{
      access_token:'test-'+id, refresh_token:'test-'+id, user:{id}
    }}));
  }, {id, project:fixtureOrigin});
  await page.goto(base + '/#mesa');
  await expect(page.locator('.arena .seat')).toHaveCount(10, {timeout:15000});
  return page;
}

async function submitTogether(pages, group, type) {
  group.commands = [];
  group.barrier = new Promise(resolve => { group.release = resolve; });
  const started = Date.now();
  const results = await Promise.all(pages.map(async page => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/poker_command'), {timeout:20000}),
      page.locator('#'+type+'-form .form-actions button').click()
    ]);
    return response.status();
  }));
  console.log(JSON.stringify({type, clients:pages.length, results, wallMs:Date.now()-started}));
  expect(results).toEqual(pages.map(() => 200));
  expect(group.commands).toHaveLength(pages.length);
  expect(new Set(group.commands.map(c => c.expectedRevision)).size).toBe(1);
  expect(new Set(group.commands.map(c => c.id)).size).toBe(pages.length);
  return group.commands;
}

for (const size of [1,2,3,5,10]) {
  test('mesa compartilhada com '+size+' operador(es), recompras e pares de ases', async ({browser,request}) => {
    test.setTimeout(150000);
    const f = await (await request.post(base+'/fixture/reset')).json();
    const ids = f.ids.slice(0,size);
    const rpc = async (name, data={}) => {
      const response = await request.post(base+'/rest/v1/rpc/'+name, {
        headers:{authorization:'Bearer test-'+f.owner}, data
      });
      expect(response.ok(), await response.text()).toBeTruthy();
      return response.json();
    };
    const read = async () => (await rpc('poker_snapshot')).sessions.find(s => s.id===f.sid);
    for (const userId of ids.slice(1)) {
      await rpc('poker_command', {command:{id:crypto.randomUUID(), type:'role', payload:{userId,role:'organizer'}}});
    }
    const group = {contexts:[],size}, errors = [];
    try {
      const pages = await Promise.all(ids.map(id => operator(browser,id,group,errors)));
      const each = fn => Promise.all(pages.map(fn));
      const rebuys = [], rounds = [];
      for (let cycle=0; cycle<2; cycle++) {
        // First different players, then distinct purchases for the same player.
        await each(async (page,i) => {
          const target = ids[cycle ? 0 : i];
          await page.locator('.seat[data-id="'+target+'"]').click();
          await page.locator('#rebuy-form input').fill(cycle ? '7,01' : '5,00');
        });
        const commands = await submitTogether(pages,group,'rebuy');
        rebuys.push(...commands.map(c => ({id:c.id, amount:c.payload.amount, playerId:c.payload.playerId})));
        const session = await read();
        const entries = session.entries.filter(e=>e.kind==='rebuy');
        expect(entries).toHaveLength(rebuys.length);
        expect(entries).toEqual(expect.arrayContaining(rebuys.map(r=>expect.objectContaining(r))));
        const cents = 5000 + size*(cycle ? 1201 : 500);
        expect(session.entries.reduce((n,e)=>n+e.amount,0)).toBe(cents);
        const money = (cents/100).toFixed(2).replace('.',',');
        await each(async (page,i) => {
          await expect(page.locator('#rebuy-form[data-busy]')).toHaveCount(0);
          await expect(page.locator('#dialog .label-value b').filter({hasText:/^Re-buy$/}).first()).toBeVisible();
          await page.keyboard.press('Escape');
          // Simulate browser network recovery; local fixture has no Realtime.
          await page.evaluate(()=>window.dispatchEvent(new Event('online')));
          await expect(page.locator('.live-side .total-value')).toContainText(money,{timeout:15000});
          await page.locator('.live-side [data-action="round"]').click();
          await page.locator('#round-form [name=hand]').selectOption({label:'Um Par'});
          await page.locator('#round-form [name=winners][value="'+ids[i]+'"]').check();
          await page.locator('#round-form summary').click();
          await page.locator('#card-owner').selectOption(ids[i]);
          for (const suit of ['♠','♥']) await page.locator('[data-rank=A][data-suit="'+suit+'"]').click();
        });
        const hands = await submitTogether(pages,group,'round');
        rounds.push(...hands.map(c=>c.payload.id));
        await each(async page=>{
          await expect(page.locator('#round-form')).toBeHidden({timeout:15000});
          await page.reload();
          await expect(page.locator('.live-side .total-value')).toContainText(money);
          await expect(page.locator('[aria-label="Rodadas registradas"] tbody tr').filter({hasText:'Um Par'})).toHaveCount(rounds.length);
          await expect(page.locator('.live-side .label-value').filter({hasText:'Re-buys'}).locator('b')).toHaveText(String(rebuys.length));
        });
        const saved = await read();
        expect(saved.entries).toEqual(session.entries);
        expect(saved.rounds.map(r=>r.id).sort()).toEqual([...rounds].sort());
        expect(saved.rounds.map(r=>r.number)).toEqual(rounds.map((_,i)=>i+1));
        for (const r of saved.rounds) {
          expect(r.hand).toBe('Um Par');
          expect(r.cards).toEqual(['♠','♥'].map(suit=>({rank:'A',suit,owner:r.winners[0]})));
        }
      }
      expect(errors).toEqual([]);
    } finally {
      group.release?.();
      await Promise.all(group.contexts.map(c=>c.close()));
    }
  });
}
