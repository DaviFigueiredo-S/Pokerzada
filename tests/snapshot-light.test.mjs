import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {database,user,asUser,command,session} from './database-helper.mjs';

test('snapshot leve preserva todos os perfis e separa histórico sem excluir dados',async t=>{
 const db=await database();
 try{
  const owner=await user(db,'Davi303',{role:'owner'});
  const users=[owner,await user(db,'AdminTeste',{role:'admin'}),await user(db,'OrgTeste',{role:'organizer'}),await user(db,'Integrante'),await user(db,'Pendente',{approved:false})];
  const chips=(await db.query('select data from public.poker_settings')).rows[0].data.chips;
  const id=crypto.randomUUID();
  await command(db,owner,'create',{id,name:'Mesa temporária',ancient:'Davi303',startedAt:new Date().toISOString(),mode:'full',variant:'texas',buyin:500,rebuy:500,chips,players:users.slice(0,4)});
  for(let i=0;i<40;i++)await command(db,owner,'rebuy',{playerId:users[i%4],amount:500},await session(db,id));
  const read=async (who,light)=>(await asUser(db,who,'select public.poker_snapshot'+(light?'_light':'')+'() as s')).rows[0].s;
  for(const who of users){
   const full=await read(who,false),small=await read(who,true);
   assert.deepEqual(small,{...full,audit:[]});
   if(who===owner)assert.equal(full.audit.length,41);
   else assert.deepEqual(full.audit,[]);
  }
  assert.equal((await db.query("select has_function_privilege('anon','public.poker_snapshot_light()','execute') allowed")).rows[0].allowed,false);
  const samples=[[],[]];
  for(let i=0;i<12;i++)for(const j of [i%2,1-i%2]){
   const start=performance.now(),s=await read(owner,!!j);
   samples[j].push({ms:performance.now()-start,bytes:Buffer.byteLength(JSON.stringify(s))});
  }
  t.diagnostic(JSON.stringify(samples.map(a=>({medianMs:a.map(x=>x.ms).sort((a,b)=>a-b)[6].toFixed(2),bytes:a[0].bytes}))));
  assert.ok(samples[1][0].bytes<samples[0][0].bytes);
  const before=await read(owner,false);
  await db.exec(await readFile(new URL('../scripts/rollback-snapshot.sql',import.meta.url),'utf8'));
  assert.deepEqual(await read(owner,false),before);
  await assert.rejects(read(owner,true),/does not exist/);
 }finally{await db.close();}
});
