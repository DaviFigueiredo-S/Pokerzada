-- Alter only the version checks in the existing locked command. Keep the original
-- command (including the caller's revision) in the deduplication receipt. Abort
-- on schema drift instead of silently replacing an operator's custom definition.
do $migration$
declare
  source text := pg_get_functiondef('poker_private.poker_command_before_legacy(jsonb)'::regprocedure);
  old_check constant text := $old$if (command->'expectedRevision' is null or (command->>'expectedRevision')::bigint is distinct from (s->>'revision')::bigint) and action not in ('count','final') and not (action='round' and not exists(select 1 from jsonb_array_elements(s->'rounds') item where item->>'id'=p->>'id')) then raise exception 'A sessão mudou em outro aparelho. Atualize e confira.';end if;$old$;
  new_check constant text := $new$-- concurrency-v1-start
 if (action in ('rebuy','round','deleteRound')
    or (action in ('count','final') and s ? 'openRevision'))
    and s->>'status'='active' and s->>'deletedAt' is null then
   -- A stale command is safe only inside the same open period. Legacy counts without a period marker retain per-player checks.
   if jsonb_typeof(command->'expectedRevision') is distinct from 'number'
      or (command->>'expectedRevision')::bigint not between
          coalesce((s->>'openRevision')::bigint, (s->'closures'->-1->>'revision')::bigint, 0)
          and (s->>'revision')::bigint then
     raise exception 'A sessão mudou em outro aparelho. Atualize e confira.' using errcode='40001';
   end if;
   if action in ('round','deleteRound') then
     pid := case when action='round' then p->>'id' else p->>'roundId' end;
     if pid is null or pid is distinct from pid::uuid::text then
       raise exception 'Identificador de rodada inválido';
     end if;
     select item into r from jsonb_array_elements(s->'rounds') item where item->>'id'=pid;
     if coalesce((r->>'deleted')::boolean,false) then
       raise exception 'Rodada não encontrada. Confira os dados atuais.' using errcode='40001';
     end if;
     if p ? 'expectedRoundRevision' then
       -- -1 creates, 0 edits a legacy row. Never trust a client-supplied new revision.
       if jsonb_typeof(p->'expectedRoundRevision') is distinct from 'number'
          or (p->'expectedRoundRevision') is distinct from
             (case when r is null then '-1'::jsonb else coalesce(r->'revision','0'::jsonb) end) then
         raise exception 'Esta rodada mudou. Confira os dados atuais antes de salvar.' using errcode='40001';
       end if;
     elsif (r is not null or action='deleteRound') and command->'expectedRevision' is distinct from s->'revision' then
       -- Older clients may append, but cannot overwrite a stale round.
       raise exception 'A sessão mudou em outro aparelho. Atualize e confira.' using errcode='40001';
     end if;
   end if;
 elsif action not in ('count','final') and (command->>'expectedRevision')::bigint is distinct from (s->>'revision')::bigint then
   raise exception 'A sessão mudou em outro aparelho. Atualize e confira.';
 end if;
 -- concurrency-v1-end$new$;
  round_write constant text := $old$r:=jsonb_build_object('id',(p->>'id')::uuid,'number',p->'number'$old$;
  session_write constant text := $old$s:=jsonb_set(s,'{revision}',to_jsonb((s->>'revision')::integer+1));$old$;
begin
  if strpos(source,'select data into s from public.poker_sessions where id=sid for update;')=0
     or array_length(string_to_array(source,old_check),1) is distinct from 2
     or array_length(string_to_array(source,round_write),1) is distinct from 2
     or array_length(string_to_array(source,session_write),1) is distinct from 2 then
    raise exception 'Versão inesperada de poker_command_before_legacy. Confira a definição antes da migração.';
  end if;
  source := replace(source,old_check,new_check);
  source := replace(source,round_write,round_write || $new$,'revision',coalesce((r->>'revision')::bigint,0)+1$new$);
  source := replace(source,session_write,session_write || $new$
 if action in ('reopen','restoreSession') then s:=jsonb_set(s,'{openRevision}',s->'revision');end if;$new$);
  execute source;
end;
$migration$;
