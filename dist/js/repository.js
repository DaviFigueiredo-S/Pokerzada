import {initialState,applyCommand,uuid,validateBackup} from './domain.js';
const DEMO='pokerzada-demo-v1',AUTH='pokerzada-auth-v1',CONF='pokerzada-cloud-v1',PENDING='pokerzada-pending-v2';
const read=(storage,key,fallback=null)=>{try{return JSON.parse(storage.getItem(key)||'null')??fallback;}catch{return fallback;}};
const temporary=e=>e?.transient||e?.httpStatus===408||e?.httpStatus===429||e?.httpStatus>=500&&e?.code!=='40001';
export class Repository{
 constructor(){this.mode='none';this.state=null;this.auth=null;this.pending=null;this.generation=0;this.reconnectAttempts=0;this.useLightSnapshot=false;this.changed=()=>{};this.status=()=>{};this.config=read(localStorage,CONF)||window.POKERZADA_CONFIG||{};}
 startDemo(){this.disconnect();this.mode='demo';this.auth=null;this.pending=null;const saved=read(localStorage,DEMO);this.state=saved?validateBackup(saved):initialState();this.state.account={...initialState().account,preferences:this.state.account?.preferences||{}};this.state.accounts=[];this.status('Demonstração • somente neste navegador');return this.state;}
 async connect(config){const u=new URL(config.supabaseUrl);if(u.protocol!=='https:'||!u.hostname.endsWith('.supabase.co'))throw Error('Use a URL HTTPS do seu projeto Supabase.');if(!config.publishableKey||config.publishableKey.startsWith('sb_secret_'))throw Error('Informe somente a chave publicável do projeto.');if(config.publishableKey.startsWith('eyJ')){try{const claims=JSON.parse(atob(config.publishableKey.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')));if(claims.role!=='anon')throw Error();}catch{throw Error('Chave inválida. Nunca use service_role.');}}if(this.config.supabaseUrl!==u.origin){this.disconnect();this.auth=null;sessionStorage.removeItem(AUTH);}this.config={supabaseUrl:u.origin,publishableKey:config.publishableKey};localStorage.setItem(CONF,JSON.stringify(this.config));}
 saveAuth(){sessionStorage.setItem(AUTH,JSON.stringify({project:this.config.supabaseUrl,session:this.auth}));}
 async register(username,password,confirmPassword){return this.request('/functions/v1/poker-auth',{action:'register',username,password,confirmPassword},false);}
 async deleteAccount(userId){await this.request('/functions/v1/poker-auth',{action:'deleteAccount',userId});await this.load();}
 async characterRead(playerId){return this.request('/functions/v1/poker-profile',{action:'read',playerId});}
 async characterSave(playerId,payload){const result=await this.request('/functions/v1/poker-profile',{action:'save',playerId,...payload});await this.load().catch(()=>this.status('Personagem salvo. Aguardando atualização da tela.'));return result;}
 async changePassword(currentPassword,password,confirmPassword){await this.request('/functions/v1/poker-auth',{action:'password',currentPassword,password,confirmPassword});await this.load();}
 async login(username,password){
  // A nova entrada deve prevalecer mesmo se a renovação anterior terminar primeiro.
  if(this.resuming){
   this.disconnect();this.auth=null;this.mode='none';this.state=null;sessionStorage.removeItem(AUTH);
  }
  const generation=this.generation;
  const session=await this.request('/functions/v1/poker-auth',{action:'login',username,password},false);
  if(generation!==this.generation)throw Error('Sessão alterada.');
  this.auth=session;this.saveAuth();
  let active;
  try{active=await this.activate();}
  catch(e){this.disconnect();this.auth=null;this.mode='none';this.state=null;sessionStorage.removeItem(AUTH);this.changed();throw e;}
  if(!active)throw Error('Sessão alterada.');
 }
 async resume(){
  const saved=read(sessionStorage,AUTH),generation=this.generation;
  if(!saved?.session||saved.project!==this.config.supabaseUrl)return false;
  const attempt=this.resuming={};
  this.auth=saved.session;
  try{
   try{await this.refreshToken();}
   catch(e){
    if(generation!==this.generation)return false;
    if(!temporary(e))throw e;
    this.status('Conexão instável • tentando renovar a sessão');
   }
   if(generation!==this.generation)return false;
   return await this.activate();
  }catch{this.disconnect();this.auth=null;this.mode='none';this.state=null;sessionStorage.removeItem(AUTH);return false;}
  finally{if(this.resuming===attempt)this.resuming=null;}
 }
 get countDraftPrefix(){return 'pokerzada-count-v1:'+this.mode+':'+this.config.supabaseUrl+':'+(this.auth?.user?.id||'demo')+':';}
 countDraft(sid,pid){
  const key=this.countDraftPrefix+sid+':'+pid;
  return read(sessionStorage,key)??read(localStorage,key);
 }
 saveCountDraft(sid,pid,draft){
  // Prefer this tab on reload. Keep the latest browser copy for a new session.
  const key=this.countDraftPrefix+sid+':'+pid;
  if(draft){
   const data=JSON.stringify(draft);
   localStorage.setItem(key,data);
   sessionStorage.setItem(key,data);
  }else{
   const own=sessionStorage.getItem(key);
   if(!own||localStorage.getItem(key)===own)localStorage.removeItem(key);
   sessionStorage.removeItem(key);
  }
 }
 countDrafts(){const out=[];for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(key?.startsWith(this.countDraftPrefix)){const d=read(localStorage,key);if(d)out.push(d);}}return out;}
 get pendingPrefix(){return PENDING+':'+this.config.supabaseUrl+':'+this.auth?.user?.id;}
 get pendingKey(){return this.pendingStorageKey||this.pendingPrefix;}
 // Cada envio tem seu próprio recibo. A chave antiga continua recuperável após atualização.
 restorePending(){
  const prefix=this.pendingPrefix;
  this.pendingQueue=[prefix];
  for(let i=0;i<localStorage.length;i++){
   const key=localStorage.key(i);
   if(key?.startsWith(prefix+':'))this.pendingQueue.push(key);
  }
  this.selectPending();
 }
 selectPending(){
  this.pending=null;this.pendingStorageKey=null;
  while(this.pendingQueue?.length){
   const key=this.pendingQueue.shift(),cmd=read(localStorage,key);
   if(!cmd?.id||!(key===this.pendingPrefix||key===this.pendingPrefix+':'+cmd.id))continue;
   this.pendingStorageKey=key;this.pending=cmd;return;
  }
 }
 clearPending(key,cmd){
  if(this.verifyOnly===cmd)this.verifyOnly=null;
  if(this.retryReceipt===cmd)this.retryReceipt=null;
  if(read(localStorage,key)?.id===cmd.id)localStorage.removeItem(key);
  if(this.pending===cmd)this.selectPending();
 }
 async activate(){
  this.disconnect();this.mode='cloud';this.state=null;this.restorePending();
  const generation=this.generation;
  this.timer=setInterval(()=>{
   if(globalThis.document?.hidden||this.loading||this.needsRecovery||this.reconciling)return;
   this.poll();
  },10000+Math.floor(Math.random()*2000));
  this.tokenTimer=setInterval(()=>this.refreshToken().catch(()=>this.status('Conexão instável • renovação da sessão pendente')),1800000);
  this.resumeChannel=event=>{
   if(generation!==this.generation||globalThis.document?.hidden||(event.type==='pageshow'&&!event.persisted))return;
   // Depois de uma suspensão o navegador ainda pode indicar OPEN para um
   // canal morto. Preserve o canal se a aba só ficou oculta por pouco tempo.
   const interrupted=event.type!=='visibilitychange'||Date.now()-this.channelAt>30000;
   if(interrupted&&!this.restarting){
    this.restarting=true;
    const old=this.ws;this.ws=null;
    clearInterval(this.heartbeat);clearTimeout(this.joinTimer);clearTimeout(this.reconnectTimer);
    old?.close();
   }
   if(!this.ws||this.ws.readyState>=2)this.subscribe();
   if(this.sending&&this.pending)this.resumeAfterSend=this.pending;
   this.needsRecovery=true;
   this.scheduleSync();
  };
  globalThis.document?.addEventListener?.('visibilitychange',this.resumeChannel);
  globalThis.document?.addEventListener?.('resume',this.resumeChannel);
  window.addEventListener?.('online',this.resumeChannel);
  window.addEventListener?.('pageshow',this.resumeChannel);
  this.subscribe();
  try{await this.load();}
  catch(e){
   if(generation!==this.generation)return false;
   if(!temporary(e))throw e;
   this.status('Conexão instável • tentando carregar os dados');
  }
  if(this.pending&&generation===this.generation)await this.reconcilePending().catch(e=>{if(generation===this.generation)this.status(e.message);});
  return generation===this.generation;
 }
 poll(fresh=false){
  const generation=this.generation;
  this.load(fresh).then(()=>{
   // A mesa continua atualizando mesmo se a consulta de recibos estiver indisponível.
   if(!fresh&&generation===this.generation&&this.retryReceipt&&this.pending===this.retryReceipt&&!this.sending){
    this.retryReceipt=null;this.needsRecovery=true;this.scheduleSync();
   }
  }).catch(()=>{if(generation===this.generation)this.status('Sem conexão • última leitura preservada');});
 }
 async refreshToken(){
  if(!this.auth?.refresh_token)return;
  if(this.refreshing)return this.refreshing;
  const generation=this.generation,auth=this.auth;
  const refresh=this.request('/auth/v1/token?grant_type=refresh_token',{refresh_token:auth.refresh_token},false).then(session=>{
   if(this.generation!==generation||auth!==this.auth)return;
   this.auth=session;this.saveAuth();
   if(this.ws?.readyState===1){
    try{this.ws.send(JSON.stringify({topic:'realtime:pokerzada',event:'access_token',payload:{access_token:session.access_token},ref:uuid()}));}
    catch{this.ws.close();}
   }
  });
  this.refreshing=refresh;
  try{await refresh;}finally{if(this.refreshing===refresh)this.refreshing=null;}
 }
 async request(path,body,authorize=true){
  if(authorize&&this.auth?.refresh_token&&this.auth.expires_at<=Date.now()/1000+60){
   const generation=this.generation;
   await this.refreshToken();
   if(generation!==this.generation)throw Error('Sessão alterada.');
  }
  let response;try{response=await fetch(this.config.supabaseUrl+path,{method:body?'POST':'GET',headers:{apikey:this.config.publishableKey,'Content-Type':'application/json',...(authorize?{Authorization:'Bearer '+this.auth?.access_token}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(path.includes('poker_command')?45000:30000)});}catch(cause){const error=Error(cause?.name==='TimeoutError'||cause?.name==='AbortError'?'O servidor demorou a responder. Sua tentativa será conferida antes de qualquer reenvio.':'Não foi possível conectar ao servidor. Verifique a conexão e tente novamente.');error.transient=true;throw error;}const data=await response.json().catch(()=>{if(response.ok&&response.status!==204)throw Object.assign(Error('Resposta incompleta do servidor.'),{transient:true});return {};});if(!response.ok){const error=Error(data.message||data.error_description||data.msg||'Não foi possível acessar o banco.');error.httpStatus=response.status;error.code=data.code;throw error;}return data;}
 async snapshot(light,generation){
  const atStart=this.state;
  let state;
  if(light&&!this.lightUnavailable){
   try{state=await this.request('/rest/v1/rpc/poker_snapshot_light',{});}
   catch(e){
    if(e.code!=='PGRST202'&&e.httpStatus!==404)throw e;
    if(this.generation!==generation)return this.state;
    this.lightUnavailable=true;
   }
  }
  if(!light||this.lightUnavailable)state=await this.request('/rest/v1/rpc/poker_snapshot',{});
  if(generation!==this.generation||this.mode!=='cloud'||light!==this.useLightSnapshot)return this.state;
  if(!Number.isSafeInteger(state?.revision))throw Object.assign(Error('Resposta incompleta do banco.'),{transient:true});
  if(this.state&&state.revision<this.state.revision)return this.state;
  // Uma leitura em voo pode preceder uma atualização recebida pelo canal.
  // Nunca reinserir mesas ausentes da resposta (remoção ou perda de acesso).
  if(light&&this.state!==atStart&&this.state?.sessions&&state.sessions){
   const live=new Map(this.state.sessions.map(s=>[s.id,s]));
   state.sessions=state.sessions.map(s=>{
    const newer=live.get(s.id);
    return newer?.revision>s.revision?newer:s;
   });
  }
  const changed=JSON.stringify(this.state)!==JSON.stringify(state);
  this.state=state;
  this.status('Sincronizado • '+new Date().toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}));
  if(changed)this.changed();
  return state;
 }
 // Leituras comuns compartilham uma consulta. Uma alteração recebida durante a
 // leitura exige outra consulta iniciada depois do evento, mesmo se a primeira falhar.
 load(fresh=true){
  if(this.loading){
   if(!fresh&&this.readingLight===this.useLightSnapshot)return this.loading;
   if(!this.nextLoad){
    const generation=this.generation;
    const again=()=>{
     if(this.generation!==generation)return this.state;
     this.nextLoad=null;
     return this.load(false);
    };
    this.nextLoad=this.loading.then(again,again);
   }
   return this.nextLoad;
  }
  this.readingLight=this.useLightSnapshot;
  const task=this.snapshot(this.readingLight,this.generation).finally(()=>{if(this.loading===task)this.loading=null;});
  this.loading=task;
  return task;
 }
 async send(type,payload={},s=null,operationId=null){
  if(this.sending)throw Error('Aguarde o envio em andamento.');
  const signature=JSON.stringify([type,payload,s?.id]),generation=this.generation;
  if(this.pending){
   const previous=this.pending;
   await this.reconcilePending();
   if(generation!==this.generation)throw Error('Sessão alterada.');
   if(this.pending)throw Error('Aguardando conexão para conferir '+this.pending.type+'. Sua tentativa está preservada.');
   // O mesmo formulário pode ser submetido novamente após uma resposta perdida.
   const same=previous.type===type&&previous.sessionId===(s?.id||null)&&
    Object.keys(payload).every(k=>JSON.stringify(previous.payload?.[k])===JSON.stringify(payload[k]));
   if(type==='rebuy'&&previous.type==='rebuy'&&operationId&&(!same||previous.id!==operationId)){
    throw Error('Re-Buy anterior conferido. Confira os lançamentos antes de confirmar outro.');
   }
   if(same)return this.state;
  }
  if(signature===this.lastSignature&&Date.now()-this.lastSend<900)throw Error('Aguarde um instante antes de repetir o lançamento.');
  this.lastSignature=signature;this.lastSend=Date.now();
  if(['count','final'].includes(type)&&payload.expectedCountRevision===undefined)payload={...payload,expectedCountRevision:s?.countRevisions?.[payload.playerId]??0};
  if(['round','deleteRound'].includes(type)&&payload.expectedRoundRevision===undefined){
   const round=s?.rounds?.find(r=>r.id===(type==='round'?payload.id:payload.roundId));
   payload={...payload,expectedRoundRevision:round?.revision??(type==='round'&&!round?-1:0)};
  }
  const cmd={id:operationId??uuid(),type,payload,sessionId:s?.id||null,expectedRevision:s?.revision??null};
  return this.execute(cmd);
 }
 async execute(cmd){
  if(this.mode==='demo'){const latest=read(localStorage,DEMO)||this.state;latest.account={...initialState().account,preferences:latest.account?.preferences||{}};latest.accounts=[];const next=applyCommand(latest,cmd);localStorage.setItem(DEMO,JSON.stringify(next));this.state=next;this.changed();return next;}
  if(this.mode!=='cloud'||!this.auth)throw Error('Entre como organizador.');
  if(this.sending)throw Error('Aguarde o envio atual.');
  const generation=this.generation;
  this.sending=true;
  if(!this.pendingStorageKey)this.pendingStorageKey=this.pendingPrefix+':'+cmd.id;
  this.pending=cmd;
  const key=this.pendingKey;
  try{
   localStorage.setItem(key,JSON.stringify(cmd));this.status('Salvando…');
   try{await this.request('/rest/v1/rpc/poker_command',{command:cmd});}
   catch(e){
    if(this.generation!==generation)throw e;
    if(e.code==='40001'||(e.code!=='55P03'&&e.httpStatus>=400&&e.httpStatus<500&&![408,429].includes(e.httpStatus))){
     this.clearPending(key,cmd);this.changed();this.status(e.message);
    }else this.status('Envio não confirmado • conferir pendência');
    throw e;
   }
   if(this.generation!==generation)throw Error('Sessão alterada.');
   this.clearPending(key,cmd);
   const visible=await this.confirmTable(cmd,generation);
   if(this.generation===generation){
    if(visible)this.status('Sincronizado • '+new Date().toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}));
    else await this.load().catch(()=>{if(this.generation===generation)this.status('Salvo. Aguardando conexão para atualizar a tela.');});
   }
   if(this.generation!==generation)throw Error('Sessão alterada.');
   return this.state;
  }finally{
   if(this.generation===generation){
    this.sending=false;
    // Ao despertar, o navegador pode avisar que voltou antes de rejeitar o HTTP anterior.
    if(this.resumeAfterSend===cmd){
     this.resumeAfterSend=null;
     if(this.pending===cmd){this.needsRecovery=true;this.scheduleSync();}
    }
   }
  }
 }
 async reconcilePending(automatic=false){
  if(this.reconciling)return this.reconciling;
  if(!this.pending||this.sending)return;
  const task=this.recoverAll(automatic);
  this.reconciling=task;
  try{return await task;}finally{if(this.reconciling===task)this.reconciling=null;}
 }
 async recoverAll(automatic){
  const generation=this.generation;
  while(this.pending&&this.generation===generation){
   const cmd=this.pending;
   const verify=automatic&&this.verifyOnly===cmd;
   await this.recover(verify);
   if(verify&&this.pending===cmd)return;
   if(this.pending===cmd)throw Error('Confira o envio pendente antes de continuar.');
  }
 }
 async recover(verify=false){
  const cmd=this.pending,key=this.pendingKey,generation=this.generation;
  let result;
  try{result=await this.request('/rest/v1/rpc/poker_operation_status',{operation_id:cmd.id});}
  catch(e){
   if(this.generation===generation&&this.pending===cmd&&temporary(e))this.retryReceipt=cmd;
   throw e;
  }
  if(this.retryReceipt===cmd)this.retryReceipt=null;
  if(this.generation!==generation||this.pending!==cmd)return;
  if(result.applied){this.clearPending(key,cmd);await this.load();return;}
  // Se o próprio reenvio ficou sem resposta, o próximo ciclo só confere o
  // recibo. A ausência dele não deve disparar uma sequência de gravações.
  if(this.verifyOnly===cmd)this.verifyOnly=null;
  if(verify)return;
  try{return await this.execute(cmd);}
  catch(e){
   if(this.generation===generation&&this.pending===cmd&&temporary(e)){
    this.verifyOnly=this.retryReceipt=cmd;
   }
   throw e;
  }
 }
 async retry(){if(this.pending)return this.reconcilePending();}
 async discardPending(){
  if(this.sending||this.reconciling)throw Error('Aguarde a confirmação em andamento.');
  const cmd=this.pending,key=this.pendingKey,generation=this.generation;
  await this.load();
  if(cmd&&this.generation===generation&&this.pending===cmd&&!this.sending&&!this.reconciling){this.clearPending(key,cmd);this.changed();}
 }
 // Somente a linha completa, confirmada pelo PostgreSQL e já visível para a conta.
 // Outros eventos precisam da leitura autenticada para filtrar acesso e exclusões.
 queueTable(data){
  if(!this.useLightSnapshot||this.lightUnavailable||data?.schema!=='public'||data.table!=='poker_sessions'||
     data.type!=='UPDATE'||data.errors?.length)return false;
  const row=data.record?.data,account=this.state?.account;
  if(!row||!account?.approved||!account.active||account.must_change_password||account.user_id!==this.auth?.user?.id||
     !row.name||!row.mode||!row.variant||!row.startedAt||row.id!==data.record.id||!['active','finished'].includes(row.status)||row.deletedAt||!Number.isSafeInteger(row.revision)||
     !['participants','chips','entries','counts','rounds','cashAdjustments','closures'].every(key=>Array.isArray(row[key]))||
     !row.finals||typeof row.finals!=='object')return false;
  // O fechamento já traz a apuração na linha confirmada. Só dispense a
  // leitura simultânea de todo o histórico se o fechamento for desta revisão.
  if(row.status==='finished'){
   const last=row.closures.at(-1);
   if(!row.endedAt||last?.revision!==row.revision||last.snapshot?.id!==row.id||last.snapshot.status!=='finished')return false;
  }
  const old=this.state.sessions?.find(s=>s.id===row.id);
  if(!old||old.deletedAt)return false;
  if(old.status==='finished'&&row.status==='finished'&&old.revision===row.revision)return true;
  const reopened=old.status==='finished'&&row.status==='active'&&row.openRevision===row.revision&&row.revision>old.revision;
  if(old.status!=='active'&&!reopened)return false;
  if(row.revision<=old.revision)return true;
  this.liveTables??=new Map();
  if((this.liveTables.get(row.id)?.revision??0)<row.revision)this.liveTables.set(row.id,row);
  return true;
 }
 flushTables(){
  const rows=this.liveTables;
  this.liveTables=null;
  if(!rows||!this.state?.sessions||!this.useLightSnapshot)return;
  let changed=false;
  const sessions=this.state.sessions.map(s=>{
   const newer=rows.get(s.id);
   if(!newer||!['active','finished'].includes(s.status)||s.deletedAt||newer.revision<=s.revision)return s;
   changed=true;return newer;
  });
  if(changed){
   this.state={...this.state,sessions};
   this.tableReceipt?.();
   this.changed();
  }
 }
 async confirmTable(cmd,generation){
  const rebuy=cmd.type==='rebuy',newRound=cmd.type==='round'&&cmd.payload.expectedRoundRevision===-1;
  if(!(rebuy||newRound)||!this.useLightSnapshot||this.ws?.readyState!==1)return false;
  const seen=()=>{
   const s=this.state?.sessions?.find(row=>row.id===cmd.sessionId);
   if(!s||s.revision<=cmd.expectedRevision)return false;
   return rebuy?s.entries.some(e=>e.id===cmd.id):s.rounds.some(r=>r.id===cmd.payload.id);
  };
  // O canal pode chegar depois do HTTP. Libere o formulário assim que o ID
  // aparecer e use a consulta autenticada se o evento não chegar a tempo.
  if(seen())return true;
  return new Promise(resolve=>{
   const finish=(abort=false)=>{
    const confirmed=generation===this.generation&&seen();
    if(!confirmed&&!abort)return;
    clearTimeout(timer);this.tableReceipt=null;resolve(confirmed);
   };
   const timer=setTimeout(()=>finish(true),850);
   this.tableReceipt=finish;
  });
 }
 // Agrupe os avisos de retorno, da inscrição e de alterações na mesma janela.
 scheduleSync(){
  if(this.eventTimer)return;
  const generation=this.generation;
  this.eventTimer=setTimeout(()=>{
   this.eventTimer=null;
   if(generation!==this.generation)return;
   const recover=this.needsRecovery,read=this.needsPoll;
   this.restarting=this.needsRecovery=this.needsPoll=false;
   this.flushTables();
   if(recover&&this.pending&&!this.sending){
    // A conciliação já consulta a mesa ao confirmar o recibo.
    this.reconcilePending(true).catch(e=>{
     if(generation!==this.generation)return;
     if(read)this.poll(true);
     if(temporary(e))this.status('Sem conexão • última leitura preservada');
     else this.recoveryError?.(e);
    });
   }else if(recover||read)this.poll(true);
  },80);
 }
 subscribe(renewed=false){
  if(this.mode!=='cloud'||!this.auth||this.ws?.readyState<=1)return;
  clearTimeout(this.reconnectTimer);
  const generation=this.generation,topic='realtime:pokerzada';
  // Uma única renovação por tentativa, mesmo se o relógio local estiver adiantado.
  if(!renewed&&this.auth.refresh_token&&this.auth.expires_at<=Date.now()/1000+60){
   if(this.joiningAfterRefresh)return;
   this.joiningAfterRefresh=true;
   this.refreshToken().then(()=>{
    if(generation!==this.generation)return;
    this.joiningAfterRefresh=false;
    this.subscribe(true);
   },()=>{
    if(generation!==this.generation)return;
    this.joiningAfterRefresh=false;
    this.reconnectTimer=setTimeout(()=>{if(generation===this.generation)this.subscribe();},10000);
   });
   return;
  }
  let ws,waitingForHeartbeat;
  const current=()=>this.generation===generation&&this.ws===ws;
  const reconnect=()=>{
   if(!current())return;
   this.ws=null;clearInterval(this.heartbeat);clearTimeout(this.joinTimer);
   ws?.close();
   const delay=Math.min(30000,500*2**this.reconnectAttempts++)+Math.random()*500;
   this.reconnectTimer=setTimeout(()=>{if(this.generation===generation)this.subscribe();},delay);
  };
  try{
   ws=new WebSocket(this.config.supabaseUrl.replace('https:','wss:')+'/realtime/v1/websocket?apikey='+encodeURIComponent(this.config.publishableKey)+'&vsn=1.0.0');
  }catch{this.ws=undefined;reconnect();return;}
  this.ws=ws;this.channelAt=Date.now();
  this.joinTimer=setTimeout(reconnect,10000);
  ws.onclose=ws.onerror=reconnect;
  ws.onopen=()=>{
   if(!current())return;
   try{ws.send(JSON.stringify({topic,event:'phx_join',payload:{config:{postgres_changes:[{event:'*',schema:'public',table:'poker_sessions'},{event:'*',schema:'public',table:'poker_players'}]},access_token:this.auth.access_token},ref:'1'}));}
   catch{reconnect();return;}
   this.heartbeat=setInterval(()=>{
    if(!current())return;
    if(waitingForHeartbeat||ws.readyState!==1){reconnect();return;}
    waitingForHeartbeat=uuid();
    try{ws.send(JSON.stringify({topic:'phoenix',event:'heartbeat',payload:{},ref:waitingForHeartbeat}));}
    catch{reconnect();}
   },25000);
  };
  ws.onmessage=e=>{
   if(!current())return;
   this.channelAt=Date.now();
   let data;
   try{data=JSON.parse(e.data);}catch{return;}
   if(data?.event==='phx_reply'&&data.ref===waitingForHeartbeat){waitingForHeartbeat=null;return;}
   if(data?.topic!==topic)return;
   if(data.event==='phx_error'||data.event==='phx_close'||data.payload?.status==='error'){reconnect();return;}
   const joined=data.event==='phx_reply'&&data.ref==='1'&&data.payload?.status==='ok';
   if(joined){
    clearTimeout(this.joinTimer);
    this.reconnectAttempts=0;
   }
   // O canal pode abrir antes da inscrição no banco. Agrupe os dois avisos
   // quando próximos e confira a mesa novamente se a inscrição vier depois.
   const subscribed=data.event==='system'&&data.payload?.status==='ok'&&data.payload.extension==='postgres_changes';
   if(joined||subscribed||data.event==='postgres_changes'){
    if(joined||subscribed||!this.queueTable(data.payload?.data))this.needsPoll=true;
    this.scheduleSync();
   }
  };
 }
 disconnect(){
  this.liveTables=null;this.needsPoll=false;
  this.restarting=this.needsRecovery=this.joiningAfterRefresh=false;
  this.retryReceipt=this.resumeAfterSend=this.verifyOnly=null;
  this.generation++;this.tableReceipt?.(true);this.loading=null;this.nextLoad=null;this.reconciling=null;
  this.sending=false;this.refreshing=null;this.pendingQueue=[];this.pendingStorageKey=null;this.lastSignature=null;
  this.lightUnavailable=false;this.reconnectAttempts=0;
  clearInterval(this.timer);clearInterval(this.tokenTimer);clearInterval(this.heartbeat);
  clearTimeout(this.reconnectTimer);clearTimeout(this.joinTimer);clearTimeout(this.eventTimer);this.eventTimer=null;
  if(this.resumeChannel){
   globalThis.document?.removeEventListener?.('visibilitychange',this.resumeChannel);
   globalThis.document?.removeEventListener?.('resume',this.resumeChannel);
   window.removeEventListener?.('online',this.resumeChannel);
   window.removeEventListener?.('pageshow',this.resumeChannel);
  }
  this.ws?.close();this.ws=null;
 }
 async logout(){
  const generation=this.generation;
  if(this.mode==='cloud')await this.request('/auth/v1/logout',{}).catch(()=>{});
  if(generation!==this.generation)return;
  this.disconnect();this.auth=null;this.mode='none';this.state=null;sessionStorage.removeItem(AUTH);this.pending=null;
 }
 resetDemo(){if(this.mode!=='demo')throw Error('Disponível somente na demonstração.');const next=initialState();localStorage.setItem(DEMO,JSON.stringify(next));this.state=next;this.changed();}
 restoreDemo(data){if(this.mode!=='demo')throw Error('Disponível somente na demonstração.');const next=validateBackup(data);next.account=initialState().account;next.accounts=[];localStorage.setItem(DEMO,JSON.stringify(next));this.state=next;this.changed();}
}
