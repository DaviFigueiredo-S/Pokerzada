import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {database,user,command,session} from './database-helper.mjs';

const sql = path => readFile(new URL('../'+path,import.meta.url),'utf8');
const validate = (db,s) => db.query('select poker_private.poker_validate_session($1)',[JSON.stringify(s)]);

test('Rodadas em mesas longas: equivalência, ordem, custo e reversão',async t=>{
  const db=await database();
  t.after(()=>db.close());
  const owner=await user(db,'Davi303',{role:'owner'}), players=[owner];
  for(let i=1;i<10;i++)players.push(await user(db,'Jogador'+i));
  const chips=(await db.query('select data from poker_settings')).rows[0].data.chips;
  const id=crypto.randomUUID();
  await command(db,owner,'create',{id,name:'Mesa',ancient:'Teste',startedAt:new Date().toISOString(),
    mode:'full',variant:'texas',buyin:500,rebuy:500,chips,players});
  const base=await session(db,id);
  const hand=i=>({
    id:crypto.randomUUID(),number:i+1,revision:1,winners:[players[i%10]],hand:'Um Par',
    cards:['♠','♥'].map(suit=>({rank:'A',suit,owner:players[i%10]})),
    note:'',actor:'Davi303',at:base.startedAt,deleted:false
  });
  const rounds=Array.from({length:100},(_,i)=>hand(i));
  const entries=base.entries.concat(Array.from({length:28},(_,i)=>({
    ...base.entries[i%10],id:crypto.randomUUID(),kind:'rebuy'
  })));

  const cases=[];
  const cards=n=>['A','K','Q','J','10','9'].slice(0,n).map(rank=>({rank,suit:'♠',owner}));
  const add=(variant,list,error)=>cases.push([{...base,variant,rounds:[{...rounds[0],cards:list}]},error]);
  for(const [variant,limit] of [['texas',2],['omaha',4],['draw',5]]){
    for(let n=0;n<=6;n++){
      add(variant,cards(n),n>limit?'Cartas individuais em excesso':null);
      add(variant,cards(n).map(c=>({...c,owner:'board'})),n>(variant==='draw'?0:5)?'Quantidade de cartas comunitárias inválida':null);
    }
    add(variant,cards(limit+1).map((c,i)=>({...c,owner:players[i%2]})),null);
    add(variant,[...cards(2),...cards(1)],'Carta duplicada');
    add(variant,[{rank:'A',suit:'♠',owner:crypto.randomUUID()}],'Carta inválida');
  }
  cases.push([{...base,entries:[...base.entries,{...entries[10],kind:'adjustment',amount:-501,reason:'teste'}]},'Investimento negativo']);
  cases.push([{...base,status:'finished',endedAt:base.startedAt,finals:Object.fromEntries(players.map(p=>[p,500]))},null]);
  const compare=async()=>{
    const results=[];
    for(const [s,message] of cases){
      const outcome=await validate(db,s).then(()=>null,e=>[e.code,e.message]);
      assert.deepEqual(outcome,message?['P0001',message]:null);
      results.push(outcome);
    }
    return results;
  };

  const definition=async()=> (await db.query(`select
    pg_get_functiondef('poker_private.poker_validate_session(jsonb)'::regprocedure) as validator,
    pg_get_functiondef('poker_private.poker_command_before_legacy(jsonb)'::regprocedure) as command`)).rows[0];
  const forward=await sql('supabase/migrations/20261218170000_round_performance.sql');
  const rollback=await sql('scripts/rollback-round-performance.sql');
  const current=await definition();
  await db.exec(rollback);
  const earlier=await definition();
  assert.notEqual(earlier.validator,current.validator);
  assert.notEqual(earlier.command,current.command);
  const expected=await compare();
  await db.exec(forward);
  assert.deepEqual(await definition(),current);
  assert.deepEqual(await compare(),expected);

  // Every sample starts from the same synthetic row and rolls back the write.
  // POKERZADA_BENCH=1 enables repeated medians. CI checks results, not wall time.
  const repeat=process.env.POKERZADA_BENCH==='1'?9:1;
  const extra=hand(100);
  const measure=async n=>{
    const seed={...base,entries,rounds:rounds.slice(0,n)};
    await db.query('update poker_sessions set data=$1 where id=$2',[JSON.stringify(seed),id]);
    const times={};
    for(const [label,type,payload] of [
      ['validate'],['append','round',{...extra,expectedRoundRevision:-1}],
      ['edit','round',{...rounds[12],expectedRoundRevision:1,winners:[owner]}],
      ['rebuy','rebuy',{playerId:owner,amount:500}]
    ]){
      const op=JSON.stringify({id:crypto.randomUUID(),type,payload,sessionId:id,expectedRevision:seed.revision});
      const samples=[];
      for(let i=repeat===1?0:-2;i<repeat;i++){
        await db.exec('begin');
        try{
          if(type){
            await db.exec('set local role authenticated');
            await db.query("select set_config('request.jwt.claim.sub',$1,true)",[owner]);
          }
          const t0=performance.now();
          if(type)await db.query('select public.poker_command($1)',[op]);
          else await validate(db,seed);
          if(i>=0)samples.push(performance.now()-t0);
          if(i===0&&type){
            const after=await session(db,id);
            assert.equal(after.revision,seed.revision+1);
            assert.deepEqual(after.rounds.map(r=>r.id),seed.rounds.map(r=>r.id).concat(label==='append'?[extra.id]:[]));
            if(label==='edit'){
              assert.deepEqual(after.rounds[12].winners,[owner]);
              assert.equal(after.rounds[12].revision,2);
            }
            if(label==='rebuy')assert.equal(after.entries.length,entries.length+1);
          }
        }finally{await db.exec('rollback');}
      }
      times[label]=Number(samples.sort((a,b)=>a-b)[Math.floor(repeat/2)].toFixed(2));
    }
    assert.deepEqual(await session(db,id),seed);
    return times;
  };
  for(const n of repeat===1?[100]:[30,60,100]){
    await db.exec(rollback);
    assert.deepEqual(await definition(),earlier);
    const before=await measure(n);
    await db.exec(forward);
    const after=await measure(n);
    if(repeat>1)t.diagnostic(JSON.stringify({hands:n,medianMs:{before,after}}));
  }
  assert.deepEqual(await definition(),current);

  // A Linux deployment may be rolled back from Windows or vice versa.
  const concurrency=await sql('supabase/migrations/20261217235500_command_concurrency.sql');
  const legacy=await sql('supabase/migrations/20261218163000_legacy_open_revision.sql');
  const undoConcurrency=await sql('scripts/rollback-concorrencia.sql');
  await db.exec(rollback);
  await db.exec(undoConcurrency);
  const original=await definition();
  for(const newline of ['\n','\r\n']){
    const up=text=>text.replace(/\r?\n/g,newline);
    const down=text=>text.replace(/\r?\n/g,newline==='\n'?'\r\n':'\n');
    await db.exec(up(original.validator));
    await db.exec(up(original.command));
    const baseline=await definition();
    await db.exec(up(concurrency));
    await db.exec(up(legacy));
    const beforePerformance=await definition();
    await db.exec(up(forward));
    await db.exec(down(rollback));
    assert.deepEqual(await definition(),beforePerformance);
    await db.exec(down(undoConcurrency));
    assert.deepEqual(await definition(),baseline);
  }
});
