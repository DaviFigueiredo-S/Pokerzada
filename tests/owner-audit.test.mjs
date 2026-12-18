import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {database,user,asUser,command,session} from './database-helper.mjs';

test('somente o proprietário habilitado lê a auditoria por tabela e relatório',async t=>{
 const db=await database();t.after(()=>db.close());
 const owner=await user(db,'Davi303',{role:'owner'});
 const admin=await user(db,'Gestor',{role:'admin'});
 const org=await user(db,'Operador',{role:'organizer'});
 const member=await user(db,'Membro');
 const pending=await user(db,'Pendente',{approved:false});
 const chips=(await db.query('select data from public.poker_settings')).rows[0].data.chips;
 const id=crypto.randomUUID();
 await command(db,org,'create',{id,name:'Controle',ancient:'Teste',startedAt:new Date().toISOString(),mode:'full',variant:'texas',buyin:500,rebuy:500,chips,players:[org,admin,member]});
 const read=async actor=>(await asUser(db,actor,'select count(*)::int as direct from public.poker_audit')).rows[0].direct;
 const full=async actor=>(await asUser(db,actor,'select public.poker_snapshot() as data')).rows[0].data;
 const verify=async n=>{
  assert.equal(await read(owner),n);
  assert.equal((await full(owner)).audit.length,n);
  for(const actor of [admin,org,member,pending]){
   assert.equal(await read(actor),0);
   assert.deepEqual((await full(actor)).audit,[]);
  }
  assert.equal((await db.query("select has_table_privilege('anon','public.poker_audit','select') allowed")).rows[0].allowed,false);
  assert.equal((await db.query('select count(*)::int as n from public.poker_audit')).rows[0].n,n);
 };
 await verify(1);
 await command(db,admin,'rebuy',{playerId:member,amount:500},await session(db,id));
 await command(db,org,'rebuy',{playerId:member,amount:500},await session(db,id));
 assert.equal((await full(member)).sessions[0].entries.length,5);
 await verify(3);
 for(const field of ['active','approved']){
  await assert.rejects(db.query('update public.poker_accounts set '+field+'=false where user_id=$1',[owner]),/Conta principal protegida/);
 }
 await db.query('update public.poker_accounts set must_change_password=true where user_id=$1',[owner]);
 assert.equal(await read(owner),0);
 await db.query('update public.poker_accounts set must_change_password=false where user_id=$1',[owner]);
 const apply=await readFile(new URL('../supabase/migrations/20261218172000_owner_audit.sql',import.meta.url),'utf8');
 const undo=await readFile(new URL('../scripts/rollback-owner-audit.sql',import.meta.url),'utf8');
 await db.exec(undo);
 assert.equal(await read(org),3);
 await db.exec(apply);
 await db.exec(apply);
 await verify(3);
});
