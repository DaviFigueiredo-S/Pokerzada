-- Preserve the full RPC for old clients, reports, audits and JSON backups.
begin;
create function poker_private.poker_snapshot_light() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare account jsonb; base jsonb; owner boolean; result jsonb; pending jsonb;
begin
 select to_jsonb(a) into account from public.poker_accounts a where user_id=auth.uid() and active;
 if account is null then raise exception 'Conta não autorizada' using errcode='42501';end if;
 base:=jsonb_build_object('schema',1,'revision',(select count(*) from public.poker_operations),'account',account,'players','[]'::jsonb,'sessions','[]'::jsonb,'settings',(select data from public.poker_settings where id=1),'audit','[]'::jsonb,'operations','[]'::jsonb,'accounts','[]'::jsonb,'deletedSessions','[]'::jsonb);
 if not poker_private.poker_is_member() then return base;end if;
 owner:=poker_private.poker_is_owner();
 result:=base||jsonb_build_object(
 'players',coalesce((select jsonb_agg(data order by created_at,id) from public.poker_players),'[]'::jsonb),
 'sessions',coalesce((select jsonb_agg(data order by data->>'startedAt',id) from public.poker_sessions where data->>'deletedAt' is null),'[]'::jsonb),
 'accounts',case when poker_private.poker_is_admin() then coalesce((select jsonb_agg(to_jsonb(a) order by lower(username)) from public.poker_accounts a),'[]'::jsonb) else '[]'::jsonb end,
 'deletedSessions',case when owner then coalesce((select jsonb_agg(data order by data->>'deletedAt') from public.poker_sessions where data->>'deletedAt' is not null),'[]'::jsonb) else '[]'::jsonb end);
 if poker_private.poker_is_admin() then
  select coalesce(jsonb_agg(jsonb_build_object('user_id',j.target_id,'username','Exclusão pendente '||left(j.target_id::text,8),'role',j.target_role,'active',false,'approved',false,'deletion_pending',true)),'[]'::jsonb) into pending
  from poker_private.account_deletions j where j.completed_at is null
  and not exists(select 1 from public.poker_accounts a where a.user_id=j.target_id)
  and (j.target_role<>'admin' or poker_private.poker_is_owner());
  result:=jsonb_set(result,'{accounts}',result->'accounts'||pending);
 end if;
 return result;
end;$$;
revoke all on function poker_private.poker_snapshot_light() from public,anon;
grant execute on function poker_private.poker_snapshot_light() to authenticated;
create function public.poker_snapshot_light() returns jsonb language sql stable security invoker set search_path='' as $$select poker_private.poker_snapshot_light();$$;
revoke all on function public.poker_snapshot_light() from public,anon;
grant execute on function public.poker_snapshot_light() to authenticated;
commit;
