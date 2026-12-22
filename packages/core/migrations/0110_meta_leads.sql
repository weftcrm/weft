-- SPDX-License-Identifier: AGPL-3.0-only
create table weft.meta_apps(
 company_id uuid primary key references weft.companies, sealed bytea not null, proof bytea not null,
 id uuid not null default gen_random_uuid(), unique(company_id,id)
);
create table weft.meta_forms(
 company_id uuid not null, page text not null, form text not null, account text not null,
 label text not null, site uuid not null, agent uuid, author uuid not null,
 sealed bytea not null, expires timestamptz, mapping jsonb not null, routes jsonb not null,
 scanned timestamptz, started timestamptz, paused timestamptz, trouble timestamptz,
 notice text, reminded timestamptz, authorized uuid,
 checkpoint text, due timestamptz not null default now(), failed boolean not null default false,
 id uuid not null default gen_random_uuid(), unique(company_id,id),
 lease uuid, primary key(company_id,page,form), foreign key(company_id,site) references weft.sites(company_id,id)
);
create index meta_forms_due on weft.meta_forms(company_id,due);
-- One permanent idempotency key across webhook batches, history and recovery.
create table weft.meta_requests(
 company_id uuid not null references weft.companies, lead text, lead_key bytea not null, page text, form text,
 id uuid not null default gen_random_uuid() unique, due timestamptz not null default now(),
 lease uuid, failed boolean not null default false, contact uuid, site uuid, details jsonb,
 authorized uuid, arrived timestamptz not null default now(), attempts int not null default 0,
 queued boolean not null default false, check (details is null or contact is not null),
 review uuid[] not null default '{}', family boolean not null default false,
 unique(company_id,id),primary key(company_id,lead_key),foreign key(company_id,contact) references weft.contacts(company_id,id)
);
create index meta_pending on weft.meta_requests(company_id,page,form,due) where details is null;
create table weft.meta_quarantine(
 company_id uuid not null references weft.companies, fingerprint text not null, sealed bytea not null,
 expires timestamptz not null default now()+interval '30 days',
 id uuid not null default gen_random_uuid(), unique(company_id,id), primary key(company_id,fingerprint)
);
do $$
declare tab text;
begin
 foreach tab in array array['meta_apps','meta_forms','meta_requests','meta_quarantine'] loop
 execute format('alter table weft.%I enable row level security',tab);
 execute format('alter table weft.%I force row level security',tab);
 execute format('create policy meta_company on weft.%I using(company_id=weft.current_company_id())',tab);
 end loop;
end $$;

create function weft.meta_enabled() returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.plugins where company_id=weft.require_company()
 and plugin_id='com.weft.meta' and manifest->>'publisher'='weft' and state='enabled')
$$;
create function weft.meta_inbound(events jsonb, proof_key bytea, blocked bytea)
returns bytea language plpgsql security definer set search_path='' as $$
declare t uuid:=weft.require_company(); app weft.meta_apps;
begin
 if not weft.meta_enabled() then return null; end if;
 select * into app from weft.meta_apps where company_id=t for share;
 if events is null then return app.sealed; end if;
 if not found or proof_key is null or sha256(proof_key)<>app.proof then return null; end if;
 insert into weft.meta_requests(company_id,page,form,lead)
 select t,e->>'page',e->>'form',e->>'lead' from jsonb_array_elements(events->'rows') e
 order by e->>'lead' on conflict do nothing;
 if blocked is not null then
 insert into weft.meta_quarantine(company_id,fingerprint,sealed) values(t,events->>'hash',blocked) on conflict do nothing;
 end if;
 return ''::bytea;
end $$;

-- Compare equal tokens first, then pair remaining initials with full words.
create function weft.meta_compatible(a text,b text) returns boolean language plpgsql immutable set search_path='' as $$
declare lefts text[]:=string_to_array(weft.duplicate_name_key(a),' ');
 rights text[]:=string_to_array(weft.duplicate_name_key(b),' '); i integer; j integer; pass integer;
begin
 if b is null then return true; end if;
 if lefts is null or rights is null or cardinality(lefts)<>cardinality(rights) then return false; end if;
 for pass in 1..2 loop
 for i in 1..cardinality(lefts) loop
 for j in 1..cardinality(rights) loop
 if lefts[i]=rights[j] or (pass=2 and (length(lefts[i])=1 or length(rights[j])=1)
 and left(lefts[i],1)=left(rights[j],1)) then
 lefts[i]:=null; rights[j]:=null; exit;
 end if;
 end loop;
 end loop;
 end loop;
 return not exists(select from unnest(lefts) x where x is not null);
end $$;

-- Keep the original anchor for undo and person rights. Resolve the current
-- contact on every read and under the team lock for assignment.
create function weft.meta_contact(anchor uuid, loc uuid) returns uuid language sql stable strict set search_path='' as $$
 select c.id from weft.contacts c where c.company_id=weft.require_company()
 and c.id=weft.conversation_contact(anchor) and c.site_id=loc and c.erased_at is null and c.merged_into is null
$$;
revoke all on function weft.meta_contact(uuid,uuid) from public;

create function weft.meta_can_read(person uuid, target uuid) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.contacts c where c.company_id=weft.require_company()
 and c.id=target and c.erased_at is null and c.merged_into is null and c.site_id=any(weft.person_sites(person)) and
 array['name','email','phone','source','address','notes'] <@ weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee))
$$;

alter table weft.notifications drop constraint notifications_kind,
 add constraint notifications_kind check(kind in
 ('task_assigned','assistant_confirmation','assistant_reuse','assistant_connected','ai_limit','mail_blocked','mail_expiring','ai_suspended','meta_request','meta_review','meta_expiring','meta_blocked','meta_queue'));
create function weft.meta_manager(person uuid,loc uuid) returns boolean language sql stable set search_path='' as $$
 select loc=any(weft.person_sites(person)) and exists(
 select from weft.user_roles ur join weft.roles r on r.id=ur.role_id
 where ur.company_id=weft.require_company() and ur.user_id=person and r.ready_key in ('owner','site_manager'))
$$;
create function weft.meta_agent(person uuid,loc uuid) returns boolean language sql stable set search_path='' as $$
 select exists(select from weft_auth.users u where u.id=person and u.deactivated_at is null
 and loc=any(weft.person_sites(person)) and weft.grant_covers(person,'contact','read','{name,email,phone,source,address,notes}',null,array[loc],person))
$$;
create function weft.meta_notice(recipient_id uuid,event text,subject uuid) returns void language plpgsql set search_path='' as $$
declare t uuid:=weft.require_company();
begin
 perform weft.notification_person_lock(t,recipient_id);
 if event='meta_queue' then
 delete from weft.notifications where company_id=t and recipient=recipient_id and kind=event;
 end if;
 insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
 values(t,gen_random_uuid(),recipient_id,event,subject,true,false);
 delete from weft.notifications where company_id=t and id in (
 select n.id from weft.notifications n where n.company_id=t and n.recipient=recipient_id
 order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
end $$;
revoke all on function weft.meta_notice(uuid,text,uuid),weft.meta_manager(uuid,uuid),weft.meta_agent(uuid,uuid) from public;
alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_meta;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
 select case when p_notification.kind in ('meta_expiring','meta_blocked') then
 p_person=p_notification.recipient and weft.meta_enabled() and weft.sales_owner(p_person)
 and exists(select from weft.meta_forms a where a.id=p_notification.subject_id and a.notice=p_notification.kind)
 when p_notification.kind='meta_queue' then p_person=p_notification.recipient and weft.meta_enabled()
 and exists(select from weft.meta_requests m where m.queued and weft.meta_manager(p_person,m.site) and weft.meta_can_read(p_person,weft.meta_contact(m.contact,m.site)))
 when p_notification.kind in ('meta_request','meta_review') then
 p_person=p_notification.recipient and weft.meta_enabled() and exists(
 select from weft.meta_requests r where r.company_id=weft.require_company() and r.id=p_notification.subject_id and weft.meta_contact(r.contact,r.site) is not null
 and case when p_notification.kind='meta_review' then weft.sales_owner(p_person) and r.site=any(weft.person_sites(p_person))
 else weft.meta_can_read(p_person,weft.meta_contact(r.contact,r.site)) and exists(select from weft.contacts c where c.id=weft.meta_contact(r.contact,r.site) and c.assignee=p_person) end)
 else weft.notification_visible_before_meta(p_person,p_notification) end
$$;
alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_meta;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
 select case when p_notification.kind in ('meta_expiring','meta_blocked') then
 (select jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,'createdAt',p_notification.created_at,'read',p_notification.read_at is not null,
 'days',greatest(0,90-floor(extract(epoch from now()-coalesce(a.trouble,now()))/86400))) from weft.meta_forms a where a.id=p_notification.subject_id)
 when p_notification.kind in ('meta_request','meta_review','meta_queue') then
 jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
 else weft.notification_view_before_meta(p_person,p_notification) end
 where weft.notification_visible(p_person,p_notification)
$$;

create function weft.meta_deliver(req weft.meta_requests, f weft.meta_forms, d jsonb)
returns void language plpgsql set search_path='' as $$
declare
 t uuid:=weft.require_company(); v jsonb:=d->'values'; loc uuid:=coalesce((f.routes->>(v->>'site'))::uuid,f.site);
 matches uuid[]; nearby uuid[]; target uuid; agent uuid:=f.agent; relative boolean:=false; candidate weft.contacts; recipient_id uuid;
begin
 perform weft.lock_team(t);
 select array_agg(c.id) filter(where c.site_id=loc and hit),array_agg(c.id)
 into matches,nearby from weft.contacts c cross join lateral (
 select exists(select from weft.contact_channels h where h.company_id=t and h.contact_id=c.id and
 ((h.kind='phone' and weft.duplicate_phone_key(h.value)=weft.duplicate_phone_key(v->>'phone'))
 or (h.kind='email' and h.value=v->>'email'))) hit
 ) k where c.company_id=t and c.erased_at is null and c.merged_into is null and
 (hit or weft.duplicate_name_key(c.name)=weft.duplicate_name_key(v->>'name'));
 if cardinality(matches)=1 then
 select * into strict candidate from weft.contacts where id=matches[1] and company_id=t and merged_into is null for update;
 agent:=candidate.assignee;
 if not weft.meta_can_read(agent,candidate.id) or exists(select from weft.meta_requests where queued and weft.meta_contact(contact,site)=candidate.id)
 then agent:=null; end if;
 if weft.meta_compatible(candidate.name,v->>'name') then target:=candidate.id;
 else relative:=true; end if;
 end if;
 if not weft.meta_agent(agent,loc) then agent:=null; end if;
 if target is null then
 target:=gen_random_uuid();
 insert into weft.contacts(company_id,id,kind,name,source,address,site_id,assignee,created_by)
 values(t,target,'person',coalesce(v->>'name',v->>'phone',left(v->>'email',200),'Meta'),'advertising',v->>'city',loc,coalesce(agent,f.author),f.author);
 insert into weft.contact_channels(company_id,contact_id,kind,value)
 select t,target,k,v->>k from unnest(array['email','phone']) k where v->>k is not null;
 end if;
 update weft.meta_requests set queued=agent is null,contact=target,site=loc,details=d||jsonb_build_object('account',f.account,'label',f.label),
 review=coalesce(array_remove(nearby,target),'{}'),family=relative,lease=null,failed=false where id=req.id;
 if agent is not null then perform weft.meta_notice(agent,'meta_request',req.id); end if;
 if agent is null or d->>'health'='true' or jsonb_array_length(d->'review')>0 then
 for recipient_id in select u.id from weft_auth.users u where u.deactivated_at is null and weft.sales_owner(u.id) and loc=any(weft.person_sites(u.id)) order by u.id loop
 if agent is null then perform weft.meta_notice(recipient_id,'meta_queue',t);
 else perform weft.meta_notice(recipient_id,'meta_review',req.id); end if;
 end loop;
 end if;
end $$;

-- Re-evaluate form ownership on each claim and again before committing its response.
create function weft.meta_custodian(f weft.meta_forms) returns uuid language sql stable set search_path='' as $$
 select u.id from weft_auth.users u where u.deactivated_at is null and weft.sales_owner(u.id)
 and f.site=any(weft.person_sites(u.id))
 and not exists(select from jsonb_each_text(f.routes) route where not route.value::uuid=any(weft.person_sites(u.id)))
 order by (u.id=f.author) desc,u.id limit 1
$$;
create function weft.meta_monitor() returns void language plpgsql set search_path='' as $$
declare f weft.meta_forms; owner_id uuid; event text; since_at timestamptz; t uuid:=weft.require_company();
begin
 for f in select * from weft.meta_forms where company_id=t loop
 select min(arrived) into since_at from weft.meta_requests m where m.company_id=t and m.page=f.page and m.form=f.form
 and m.details is null and (m.attempts>=3 or m.arrived<=now()-interval '1 hour');
 if f.expires<=now() or weft.meta_custodian(f) is null or f.trouble is not null or since_at is not null then
 event:='meta_blocked';
 elsif f.expires<=now()+interval '7 days' then event:='meta_expiring';
 else event:=null; end if;
 if f.notice is distinct from event or (event is not null and f.reminded<=now()-interval '7 days') then
 update weft.meta_forms set notice=event,reminded=now(),
 trouble=case when event='meta_blocked' then least(f.trouble,since_at,f.expires,now()) end where id=f.id;
 delete from weft.notifications where company_id=t and subject_id=f.id and kind in ('meta_expiring','meta_blocked');
 if event is not null then
 for owner_id in select u.id from weft_auth.users u where u.deactivated_at is null and weft.sales_owner(u.id) order by u.id loop
 perform weft.meta_notice(owner_id,event,f.id);
 end loop;
 end if;
 end if;
 end loop;
end $$;
revoke all on function weft.meta_custodian(weft.meta_forms),weft.meta_monitor() from public;

create function weft.meta_job(ticket uuid, result jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare t uuid:=weft.require_company(); f weft.meta_forms; r weft.meta_requests; claim uuid:=gen_random_uuid(); pick record;
begin
 if not weft.meta_enabled() then return null; end if;
 perform weft.lock_team(t);
 perform 1 from weft.plugins where company_id=t and plugin_id='com.weft.meta' and state='enabled' for share;
 if not found then return null; end if;
 perform weft.meta_monitor();
 select * into pick from (
 select a.page,a.form,b.lead,b.due,b.authorized as holder from weft.meta_forms a join weft.meta_requests b using(company_id,page,form)
 where a.company_id=t and b.details is null and case when ticket is null then b.due<=now() else b.lease=ticket end
 union all select a.page,a.form,null,a.due,a.authorized from weft.meta_forms a where a.company_id=t and
 case when ticket is null then a.due<=now() else a.lease=ticket end
 ) q join weft.meta_forms x using(page,form)
 where x.company_id=t and (x.expires is null or x.expires>clock_timestamp())
 and (x.paused is null or x.paused<=now())
 and weft.meta_custodian(x) is not null
 and (ticket is null or q.holder=weft.meta_custodian(x))
 order by q.due,q.lead limit 1;
 if not found then return null; end if;
 select * into strict f from weft.meta_forms where company_id=t and page=pick.page and form=pick.form for update;
 if pick.lead is not null then
 select * into strict r from weft.meta_requests where company_id=t and lead=pick.lead for update;
 end if;
 f.author:=weft.meta_custodian(f);
 if ticket is null then

 if pick.lead is null then
 update weft.meta_forms set authorized=f.author,started=coalesce(started,now()),lease=claim,due=now()+interval '1 minute' where company_id=t and page=f.page and form=f.form;
 else update weft.meta_requests set authorized=f.author,lease=claim,due=now()+interval '1 minute' where id=r.id; end if;
 return jsonb_build_object('ticket',claim,'form',f.form,'account',f.account,'page',f.page,'lead',r.lead,
 'since',floor(extract(epoch from f.scanned-interval '15 minutes')),'cursor',f.checkpoint,'mapping',f.mapping,'sealed',encode(f.sealed,'hex'));
 end if;
 if result is null or result ? 'problem' then
 if pick.lead is not null then
 update weft.meta_requests set failed=true,attempts=attempts+1,lease=null,due=now()+interval '15 minutes' where id=r.id;
 end if;
 update weft.meta_forms set
 lease=case when pick.lead is not null then lease end,
 due=case when pick.lead is not null then due else now()+interval '15 minutes' end,
 checkpoint=case when result->>'problem'='cursor' then null else checkpoint end,
 paused=case when result->>'problem' in ('limit','access') then now()+make_interval(mins=>coalesce((result->>'minutes')::int,15)) end,
 failed=true,trouble=coalesce(trouble,now()) where id=f.id;
 perform weft.meta_monitor();
 elsif pick.lead is not null then
 perform weft.meta_deliver(r,f,result);
 else
 insert into weft.meta_requests(company_id,page,form,lead)
 select t,f.page,f.form,x from jsonb_array_elements_text(result->'ids') x order by x on conflict do nothing;
 update weft.meta_forms set lease=null,failed=false,trouble=null,paused=null,
 checkpoint=result->>'cursor',scanned=case when result->>'cursor' is null then started else scanned end,
 started=case when result->>'cursor' is not null then started end,
 due=case when result->>'cursor' is not null then now() else now()+interval '15 minutes' end
 where id=f.id;
 perform weft.meta_monitor();
 end if;
 return 'true';
end $$;

create function weft.meta_web(op text, d jsonb, secret bytea) returns jsonb language plpgsql security definer set search_path='' as $$
declare t uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); own boolean:=weft.sales_owner(viewer);
 f weft.meta_forms; r weft.meta_requests; selected uuid;
begin
 if not weft.meta_enabled() then return null; end if;
 if op='queued' then
 return to_jsonb(exists(select from weft.meta_requests m where m.queued and weft.meta_contact(m.contact,m.site)=(d->>'contact')::uuid and weft.meta_can_read(viewer,(d->>'contact')::uuid)));
 end if;
 if op='view' then
 return jsonb_build_object('owner',own,
 'blocked',case when own then (select count(*) from weft.meta_quarantine)+(select count(*) from weft.meta_requests m
 where m.failed or (m.details is null and m.lead is not null and m.arrived<=now()-interval '1 hour') or (m.lead is not null and m.details is null and not exists(select from weft.meta_forms a where a.page=m.page and a.form=m.form)))+(select count(*) from weft.meta_forms where notice='meta_blocked') end,
 'forms',case when own then (select jsonb_agg(to_jsonb(a)-'sealed'-'checkpoint'-'lease') from weft.meta_forms a) end,
 'sites',case when own then (select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name)) from weft.sites s where s.id=any(weft.person_sites(viewer))) end,
 'agents',case when own then (select jsonb_agg(jsonb_build_object('id',u.id,'name',u.name)) from weft_auth.users u where u.deactivated_at is null and exists(select from weft.user_roles ur where ur.user_id=u.id and ur.company_id=t)) end,
 'alerts',case when own then (select jsonb_agg(jsonb_build_object('id',m.id,'label',m.details->>'label','health',m.details->'health','review',m.details->'review','site',s.name,'queued',m.queued))
 from weft.meta_requests m join weft.sites s on s.id=m.site where s.id=any(weft.person_sites(viewer)) and m.details is not null and weft.meta_contact(m.contact,m.site) is not null and
 (m.queued or m.details->>'health'='true' or jsonb_array_length(m.details->'review')>0)) end,
 'requests',(select jsonb_agg(jsonb_build_object('id',m.id,'contact',c.id,'name',c.name,'form',m.form,'page',m.page,
 'queued',m.queued,'choices',case when m.queued and weft.meta_manager(viewer,m.site) then
 (select jsonb_agg(jsonb_build_object('id',u.id,'name',u.name) order by u.name,u.id) from weft_auth.users u where weft.meta_agent(u.id,m.site)) end,
 'details',m.details-'review'-'health','warning',case when exists(
 select from unnest(m.review) other where weft.conversation_contact(other)<>c.id)
 and not exists(select from unnest(m.review) other where not weft.meta_can_read(viewer,weft.conversation_contact(other)))
 then case when m.family then 'family' else 'duplicate' end end) order by m.details->>'at' desc)
 from weft.meta_requests m join weft.contacts c on c.id=weft.meta_contact(m.contact,m.site)
 where weft.meta_can_read(viewer,c.id) and c.site_id=m.site));
 end if;
 if op='assign' then
 perform weft.lock_team(t);
 if not weft.meta_enabled() then return null; end if;
 selected:=(d->>'contact')::uuid;
 select * into r from weft.meta_requests where company_id=t and queued and weft.meta_contact(contact,site)=selected
 order by arrived,id limit 1 for update;
 if not found or not weft.meta_manager(viewer,r.site) or not weft.meta_can_read(viewer,selected)
 or not weft.meta_agent((d->>'agent')::uuid,r.site) then return null; end if;
 update weft.contacts set assignee=(d->>'agent')::uuid where company_id=t and id=selected and site_id=r.site and merged_into is null and erased_at is null;
 if not found then return null; end if;
 update weft.meta_requests set queued=false where company_id=t and queued and weft.meta_contact(contact,site)=selected;
 perform weft.meta_notice((d->>'agent')::uuid,'meta_request',r.id);
 return 'true';
 end if;
 if not own then raise exception 'Owner required'; end if;
 perform weft.lock_team(t);
 perform 1 from weft.plugins where company_id=t and plugin_id='com.weft.meta' and state='enabled' for share;
 if not found or not weft.sales_owner(viewer) then return null; end if;
 if op='app' then
 insert into weft.meta_apps(company_id,sealed,proof) values(t,secret,decode(d->>'proof','hex'))
 on conflict(company_id) do update set sealed=excluded.sealed,proof=excluded.proof;
 elsif op='history' then
 select weft.meta_contact(c.id,c.site_id) into selected from weft.contacts c where c.company_id=t and c.id=(d->>'contact')::uuid;
 if not weft.meta_can_read(viewer,selected) then return null; end if;
 insert into weft.meta_requests(company_id,lead,page,form,contact,site,details)
 select t,d->>'lead',d->>'page',d->>'form',c.id,c.site_id,d->'details' from weft.contacts c where c.id=(d->>'contact')::uuid
 on conflict(company_id,lead_key) do update set contact=excluded.contact,site=excluded.site,
 details=excluded.details,lease=null,failed=false where weft.meta_requests.details is null
 and weft.meta_requests.page=excluded.page and weft.meta_requests.form=excluded.form;
 elsif op='save' then
 if ((d->>'site')::uuid=any(weft.person_sites(viewer))) is not true or
 exists(select from jsonb_each_text(d->'routes') x where (x.value::uuid=any(weft.person_sites(viewer))) is not true)
 then return null; end if;
 insert into weft.meta_forms(company_id,page,form,account,label,site,agent,author,sealed,expires,mapping,routes)
 values(t,d->>'page',d->>'form',d->>'account',d->>'label',(d->>'site')::uuid,nullif(d->>'agent','')::uuid,viewer,secret,
 nullif(d->>'expires','')::timestamptz,d->'mapping',d->'routes')
 on conflict(company_id,page,form) do update set account=excluded.account,label=excluded.label,site=excluded.site,
 agent=excluded.agent,author=viewer,sealed=excluded.sealed,expires=excluded.expires,mapping=excluded.mapping,routes=excluded.routes,
 due=now(),lease=null,paused=null,authorized=null;
 elsif op='remove' then
 delete from weft.meta_forms where company_id=t and page=d->>'page' and form=d->>'form';
 elsif op='recover' then
 update weft.meta_forms set due=now(),lease=null where company_id=t and page=d->>'page' and form=d->>'form';
 else return null;
 end if;
 if op in ('save','remove','recover') then
 update weft.meta_requests set lease=null,due=now() where company_id=t and page=d->>'page' and form=d->>'form' and details is null;
 if op='save' then perform weft.meta_monitor(); end if;
 end if;
 return 'true';
end $$;
revoke all on function weft.meta_enabled(),weft.meta_inbound(jsonb,bytea,bytea),weft.meta_compatible(text,text),
 weft.meta_can_read(uuid,uuid),weft.meta_deliver(weft.meta_requests,weft.meta_forms,jsonb),weft.meta_job(uuid,jsonb),
 weft.meta_web(text,jsonb,bytea),weft.notification_visible(uuid,weft.notifications),weft.notification_view(uuid,weft.notifications) from public;
grant execute on function weft.meta_inbound(jsonb,bytea,bytea),weft.meta_web(text,jsonb,bytea) to weft_business;
grant execute on function weft.meta_job(uuid,jsonb) to weft_jobs;

-- Never revive a credential or a worker claim after removal.
create function weft.meta_disable() returns trigger language plpgsql set search_path='' as $$
begin
 if old.plugin_id='com.weft.meta' and old.manifest->>'publisher'='weft' and
 (tg_op='DELETE' or new.state<>'enabled') then
 delete from weft.meta_apps where company_id=old.company_id;
 delete from weft.meta_forms where company_id=old.company_id;
 update weft.meta_requests set lease=null where company_id=old.company_id and lease is not null;
 if tg_op='DELETE' then
 delete from weft.meta_quarantine where company_id=old.company_id;
 delete from weft.meta_requests where company_id=old.company_id and lead is not null;
 end if;
 end if;
 return null;
end $$;
revoke all on function weft.meta_disable() from public;
create trigger meta_disable after update of state or delete on weft.plugins
 for each row execute function weft.meta_disable();

-- A replay, even after removal and reinstallation, must not recreate a
-- request whose subject was erased. Retain only the tenant-scoped digest.
create function weft.meta_key() returns trigger language plpgsql set search_path='' as $$
begin
 if new.lead is null then raise exception 'missing lead'; end if;
 new.lead_key:=sha256(convert_to(new.company_id::text||':meta:'||new.lead,'UTF8'));
 return new;
end $$;
revoke all on function weft.meta_key() from public;
create trigger meta_key before insert on weft.meta_requests for each row execute function weft.meta_key();
create trigger rights_guard before insert or update on weft.meta_requests
 for each row execute function weft.guard_erased('contact');

-- Reuse the exact visible merge tree, grants and replay path from person rights.
do $migration$
declare definition text; needle text;
begin
 definition:=pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
 needle:=$find$'mailOppositions',array($find$;
 if strpos(definition,needle)=0 then raise exception 'missing export point'; end if;
 execute replace(definition,needle,$add$'metaRequests',array(
   select jsonb_build_object('lead',m.lead,'page',m.page,'form',m.form,'request',m.details-'review'-'health')
   from weft.meta_requests m where m.company_id=tenant and m.contact=any(visible)
   and m.site=any(weft.person_sites(viewer))
   and array['name','email','phone','source','address','notes'] <@ fields order by m.id),
   $add$||needle);
 definition:=pg_get_functiondef('weft.erase_subject(uuid)'::regprocedure);
 needle:='perform weft.erase_calendar(p_subject);';
 if strpos(definition,needle)=0 then raise exception 'missing erasure point'; end if;
 execute replace(definition,needle,needle||$add$
   delete from weft.notifications n using weft.meta_requests m where n.company_id=tenant
    and m.company_id=tenant and n.kind in ('meta_request','meta_review') and n.subject_id=m.id and m.contact=p_subject;
   update weft.meta_requests set authorized=null,queued=false,lead=null,page=null,form=null,details=null,site=null,contact=null,
    review='{}',family=false,lease=null,failed=false,due='infinity'
    where company_id=tenant and contact=p_subject;
   update weft.meta_requests set review=array_remove(review,p_subject),family=false
    where company_id=tenant and p_subject=any(review);
 $add$);
 definition:=pg_get_functiondef('weft.mail_sweep()'::regprocedure);
 needle:='perform weft.lock_team(tenant);';
 if strpos(definition,needle)=0 then raise exception 'missing quarantine sweep'; end if;
 execute replace(definition,needle,needle||$add$
  delete from weft.meta_quarantine where company_id=tenant and expires<=now();
 $add$);
end $migration$;
