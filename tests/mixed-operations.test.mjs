import {test} from 'node:test';
import assert from 'node:assert/strict';
import {database,user,asUser,session,command} from './database-helper.mjs';

test('30 mesas, cinco operadores: alternar ordem, repetir recibo e conferir o fechamento',async()=>{
 const db=await database();
 try{
  const owner=await user(db,'Davi303',{role:'owner'}),players=[owner];
  for(let i=1;i<5;i++)players.push(await user(db,'Operador'+i,{role:'organizer'}));
  const chips=(await db.query('select data from public.poker_settings')).rows[0].data.chips;
  for(let n=0;n<30;n++){
   const id=crypto.randomUUID();
   await command(db,owner,'create',{id,name:'Mesa '+n,ancient:'Davi303',startedAt:new Date().toISOString(),mode:'full',variant:'texas',buyin:500,rebuy:500,chips,players});
   const s=await session(db,id);
   const jobs=players.map((p,i)=>[p,'count',{playerId:p,expectedCountRevision:0,quantities:[0,0,0,0,5],useFinal:true}]);
   for(let i=0;i<3;i++){
    jobs.push([players[i],'rebuy',{playerId:players[n%2?i:0],amount:500}]);
    jobs.push([players[i],'round',{id:crypto.randomUUID(),expectedRoundRevision:-1,winners:[players[i]],hand:'Um Par',cards:[{rank:'A',suit:'♠',owner:players[i]},{rank:'A',suit:'♥',owner:players[i]}]}]);
   }
   const ordered=jobs.slice(n%11).concat(jobs.slice(0,n%11));
   if(n%2)ordered.reverse();
   for(const [actor,type,payload] of ordered){
    const receipt=await command(db,actor,type,payload,s);
    if(type==='rebuy'){
     const check=await asUser(db,actor,'select poker_command($1) as result',[JSON.stringify(receipt)]);
     assert.equal(check.rows[0].result.duplicate,true);
    }
   }
   const latest=await session(db,id);
   assert.equal(latest.rounds.length,3);
   assert.equal(latest.entries.length,8);
   assert.equal(latest.entries.reduce((v,e)=>v+e.amount,0),4000);
   assert.equal(Object.values(latest.finals).reduce((a,b)=>a+b,0),2500);
   await assert.rejects(command(db,owner,'finalize',{},s));
   await assert.rejects(command(db,owner,'finalize',{},latest));
   await command(db,owner,'final',{playerId:owner,expectedCountRevision:1,amount:2000},latest);
   const ready=await session(db,id);
   await command(db,owner,'finalize',{},ready);
   await assert.rejects(command(db,owner,'rebuy',{playerId:owner,amount:500},ready));
   const closed=await session(db,id);
   assert.equal(closed.status,'finished');
   assert.deepEqual(closed.entries,latest.entries);
   assert.deepEqual(closed.rounds,latest.rounds);
  }
 }finally{await db.close();}
});
