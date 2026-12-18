import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { database, user, asUser, command, session } from './database-helper.mjs';

test('Comandos sob concorrência lógica (PGlite, revisões compartilhadas)', async t => {
  const db = await database();
  t.after(() => db.close());
  const owner = await user(db, 'Davi303', {role:'owner'});
  const org = await user(db, 'MesaDois', {role:'organizer'});
  const member = await user(db, 'Jogador');
  const chips = (await db.query('select data from poker_settings')).rows[0].data.chips;
  const create = async () => {
    const id = crypto.randomUUID();
    await command(db, owner, 'create', {id, name:'Mesa isolada', ancient:'Davi303', startedAt:new Date().toISOString(),
      mode:'full', variant:'texas', buyin:500, rebuy:500, chips, players:[owner,org,member]});
    return session(db,id);
  };
  const purchase = {playerId:member,amount:500};
  const play = () => ({id:crypto.randomUUID(),expectedRoundRevision:-1,winners:[member],hand:'Um Par',
    cards:[{rank:'A',suit:'♠',owner:member},{rank:'A',suit:'♥',owner:member}]});
  const replay = async (actor,c) => (await asUser(db,actor,'select poker_command($1) as result',[JSON.stringify(c)])).rows[0].result;

  await t.test('Re-Buys distintos, mesmo jogador, contagem em outro e repetição exata', async () => {
    const s = await create();
    await command(db,owner,'count',{playerId:owner,quantities:[0,0,0,0,5],expectedCountRevision:0,useFinal:true},s);
    const first = await command(db,org,'rebuy',purchase,s);
    await command(db,owner,'rebuy',purchase,s);
    await command(db,org,'rebuy',{...purchase,playerId:org},s);
    assert.equal((await replay(org,first)).duplicate,true);
    await assert.rejects(replay(owner,first),/Identificador/);
    await assert.rejects(replay(org,{...first,payload:{...purchase,amount:300}}),/Identificador/);
    const latest = await session(db,s.id);
    assert.equal(latest.finals[owner],500);
    assert.equal(latest.entries.length,6);
    assert.equal(latest.entries.reduce((sum,e)=>sum+e.amount,0),3000);
    assert.equal(latest.revision,s.revision+4);
    await assert.rejects(command(db,member,'rebuy',purchase,s),{code:'42501'});
    await assert.rejects(command(db,org,'rebuy',purchase,{...s,revision:1000}));
    await assert.rejects(command(db,org,'rebuy',purchase,{...s,revision:null}));
    await assert.rejects(command(db,org,'rebuy',{...purchase,playerId:crypto.randomUUID()},s));
    await assert.rejects(command(db,owner,'finalize',{},s),/mudou/);
    assert.deepEqual(await session(db,s.id),latest);
  });

  await t.test('Duas criações, edição e exclusão independentes, sem sobrescrever nem ressuscitar', async () => {
    const s = await create(), a = play(), b = play();
    await command(db,owner,'round',a,s);
    await command(db,org,'round',b,s);
    const shared = await session(db,s.id);
    assert.deepEqual(shared.rounds.map(r=>[r.number,r.revision]),[[1,1],[2,1]]);
    const edit = {...a,winners:[owner],expectedRoundRevision:1};
    const del = {roundId:a.id,reason:'teste',expectedRoundRevision:1};
    await command(db,owner,'rebuy',purchase,shared);
    await command(db,org,'round',edit,shared);
    await assert.rejects(command(db,owner,'round',edit,shared),{code:'40001'});
    await assert.rejects(command(db,owner,'deleteRound',del,shared),{code:'40001'});
    await assert.rejects(command(db,owner,'round',b,shared),{code:'40001'});
    await command(db,owner,'deleteRound',{...del,roundId:b.id},shared);
    const latest = await session(db,s.id);
    assert.deepEqual(latest.rounds[0].winners,[owner]);
    assert.equal(latest.rounds[0].revision,2);
    assert.equal(latest.rounds[1].deleted,true);
    await assert.rejects(command(db,org,'round',{...b,expectedRoundRevision:1},shared));
    await assert.rejects(command(db,org,'round',{...b,expectedRoundRevision:undefined},latest));
    assert.deepEqual(await session(db,s.id),latest);
  });

  await t.test('Fechamento, reabertura e restauração impedem lançamentos atrasados', async () => {
    const s = await create();
    for (const playerId of [owner,org,member]) {
      await command(db,owner,'final',{playerId,expectedCountRevision:0,amount:500},s);
    }
    const before = await session(db,s.id);
    await command(db,owner,'finalize',{},before);
    await assert.rejects(command(db,org,'rebuy',purchase,before));
    await command(db,owner,'reopen',{reason:'conferência'},await session(db,s.id));
    await assert.rejects(command(db,org,'rebuy',purchase,before));
    await assert.rejects(command(db,org,'round',play(),before));
    await assert.rejects(command(db,member,'final',{playerId:member,expectedCountRevision:1,amount:0},before),{code:'40001'});
    await assert.rejects(command(db,owner,'count',{playerId:member,expectedCountRevision:1,quantities:[0,0,0,0,0],useFinal:true},before),{code:'40001'});
    const reopened = await session(db,s.id);
    assert.equal(reopened.finals[member],500);
    await command(db,member,'final',{playerId:member,expectedCountRevision:1,amount:500},reopened);
    await command(db,org,'rebuy',purchase,reopened);
    await command(db,owner,'deleteSession',{reason:'teste'},await session(db,s.id));
    await command(db,owner,'restoreSession',{reason:'teste'},await session(db,s.id));
    await assert.rejects(command(db,org,'rebuy',purchase,reopened));
    await assert.rejects(command(db,member,'final',{playerId:member,expectedCountRevision:2,amount:0},reopened),{code:'40001'});
    await assert.rejects(command(db,owner,'count',{playerId:member,expectedCountRevision:2,quantities:[0,0,0,0,0],useFinal:true},reopened),{code:'40001'});
    const restored = await session(db,s.id);
    assert.equal(restored.finals[member],500);
    assert.equal(restored.entries.length,4);
    await command(db,member,'count',{playerId:member,expectedCountRevision:2,quantities:[0,0,0,0,5],useFinal:true},restored);
  });

  const forward = await readFile(new URL('../supabase/migrations/20261217235500_command_concurrency.sql',import.meta.url),'utf8');
  const upgrade = await readFile(new URL('../supabase/migrations/20261218163000_legacy_open_revision.sql',import.meta.url),'utf8');
  const rollback = await readFile(new URL('../scripts/rollback-concorrencia.sql',import.meta.url),'utf8');
  const audit = async c => (await db.query('select data from public.poker_audit where id=$1',[c.id])).rows[0].data;
  const count = {playerId:member,quantities:[0,0,0,0,5],useFinal:true,expectedCountRevision:0};

  await t.test('Auditoria de contagem e valor final conserva a revisão realmente anterior', async () => {
    let before = await create();
    for(const [type,payload] of [['count',count],['final',{playerId:member,amount:600,expectedCountRevision:1}]]){
      const receipt = await command(db,member,type,payload,before);
      const record = await audit(receipt), after = await session(db,before.id);
      assert.deepEqual(record.before,before);
      assert.deepEqual(record.after,after);
      before = after;
    }
  });

  await t.test('Mesas herdadas preservam o período de abertura, inclusive restauração sem fechamento', async () => {
    await db.exec(rollback);
    const ordinary = await create(), deleted = await create(), old = await create();
    const restore = async s => {
      await command(db,owner,'deleteSession',{reason:'teste'},s);
      await command(db,owner,'restoreSession',{reason:'teste'},await session(db,s.id));
      return session(db,s.id);
    };
    const restored = await restore(deleted);
    for(const playerId of [owner,org,member]){
      await command(db,owner,'final',{playerId,amount:500,expectedCountRevision:0},old);
    }
    const closing = await session(db,old.id);
    await command(db,owner,'finalize',{},closing);
    const closed = await session(db,old.id);
    await command(db,owner,'reopen',{reason:'revisão'},closed);
    const reopened = await session(db,old.id);
    await command(db,org,'rebuy',purchase,reopened);
    const previous = await session(db,old.id);
    await assert.rejects(db.exec(upgrade),/Versão inesperada/);
    await db.exec(forward);
    await db.exec(upgrade);
    assert.deepEqual(await session(db,old.id),previous);
    assert.deepEqual(await session(db,deleted.id),restored);
    await command(db,owner,'rebuy',purchase,ordinary);
    await command(db,org,'rebuy',purchase,ordinary);
    assert.equal((await session(db,ordinary.id)).entries.length,5);
    await assert.rejects(command(db,member,'count',{...count,expectedCountRevision:1},closing),{code:'40001'});
    await assert.rejects(command(db,org,'round',play(),closed),{code:'40001'});
    const valid = await command(db,member,'final',{playerId:member,amount:600,expectedCountRevision:1},reopened);
    assert.deepEqual((await audit(valid)).before,previous);
    assert.equal((await session(db,old.id)).openRevision,reopened.revision);
    await assert.rejects(command(db,org,'rebuy',purchase,deleted),{code:'40001'});
    await assert.rejects(command(db,org,'round',play(),deleted),{code:'40001'});
    await assert.rejects(command(db,member,'count',count,deleted),{code:'40001'});
    assert.deepEqual(await session(db,deleted.id),restored);
    const receipt = await command(db,org,'rebuy',purchase,restored);
    assert.deepEqual((await audit(receipt)).before,restored);
    await command(db,owner,'round',play(),restored);
    await command(db,member,'count',count,restored);
    assert.equal((await session(db,deleted.id)).openRevision,restored.revision);
    assert.equal((await replay(org,receipt)).duplicate,true);
  });

  await t.test('Uma restauração ou reabertura durante rollback invalida o marcador anterior', async () => {
    const s = await create(), read = () => session(db,s.id);
    const restore = async () => {
      await command(db,owner,'deleteSession',{reason:'teste'},await read());
      await command(db,owner,'restoreSession',{reason:'teste'},await read());
    };
    await restore();
    for(const playerId of [owner,org,member]){
      await command(db,owner,'final',{playerId,amount:500,expectedCountRevision:0},await read());
    }
    const first = await read();
    await db.exec(rollback);
    await restore();
    const second = await read();
    await db.exec(forward);
    await db.exec(upgrade);
    await assert.rejects(command(db,org,'rebuy',purchase,first),{code:'40001'});
    await command(db,owner,'round',play(),second);
    await command(db,org,'round',play(),second);
    const third = await read();
    await db.exec(rollback);
    await command(db,owner,'finalize',{},third);
    await command(db,owner,'reopen',{reason:'teste'},await read());
    const fourth = await read();
    await db.exec(forward);
    await db.exec(upgrade);
    await assert.rejects(command(db,org,'rebuy',purchase,third),{code:'40001'});
    await command(db,org,'rebuy',purchase,fourth);
    assert.equal((await read()).openRevision,fourth.revision);
  });

  await t.test('Rollback, comandos antigos e reaplicação preservam partidas e restrições', async () => {
    const definition = async () => (await db.query("select pg_get_functiondef('poker_private.poker_command_before_legacy(jsonb)'::regprocedure) as source")).rows[0].source;
    const current = await definition();
    const s = await create();
    const legacy = {...play(),expectedRoundRevision:undefined};
    const receipt = await command(db,org,'rebuy',purchase,s);
    const after = await session(db,s.id);
    await db.exec(rollback);
    assert.deepEqual(await session(db,s.id),after);
    assert.equal((await replay(org,receipt)).duplicate,true);
    await assert.rejects(command(db,owner,'rebuy',purchase,s),/mudou/);
    await command(db,owner,'round',legacy,after);
    const pre = await session(db,s.id);
    assert.equal(pre.rounds[0].revision,undefined);
    await db.exec(forward);
    await db.exec(upgrade);
    await db.exec(upgrade);
    assert.equal(await definition(),current);
    await command(db,owner,'rebuy',purchase,pre);
    await assert.rejects(command(db,org,'round',legacy,pre),{code:'40001'});
    await command(db,org,'round',{...legacy,expectedRoundRevision:0},pre);
    assert.equal((await session(db,s.id)).rounds[0].revision,1);
    const grants = await db.query("select has_function_privilege('authenticated','poker_private.poker_command_before_legacy(jsonb)','execute') as direct");
    assert.equal(grants.rows[0].direct,false);
  });
});
