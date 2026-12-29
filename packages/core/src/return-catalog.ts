// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";

// Use qualified names and logical positions. Dump/restore can change OIDs,
// dropped attribute slots, internal trigger names and the order of ACL entries.
const CATALOG = `
with spaces as (
  select * from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema'
), relations as (
  select c.*, format('%I.%I',nspname,relname) as path
    from pg_class c join spaces s on c.relnamespace=s.oid
   where nspname like 'weft%' and relkind in ('r','p','S','v','m','f')
), access(kind,name,owner,acl) as (
  select 'n'::"char",nspname::text,nspowner,nspacl from spaces
  union all
  select 'd','database',datdba,datacl from pg_database where datname=current_database()
), objects(kind,name,definition) as (
  select 'acl',name,json_build_array(pg_get_userbyid(owner),pg_get_userbyid(grantor),
      case when grantee=0 then 'PUBLIC' else pg_get_userbyid(grantee) end,privilege_type,is_grantable)::text
    from access cross join lateral aclexplode(coalesce(acl,acldefault(kind,owner)))
  union all
  select 'relation',path,json_build_array(relkind,pg_get_userbyid(relowner),relrowsecurity,
    relforcerowsecurity,relpersistence,reloptions,case when relkind in ('v','m') then pg_get_viewdef(oid) end)::text
    from relations
  union all
  select 'column',path||'.'||quote_ident(a.attname),json_build_array(
    row_number() over(partition by c.oid order by a.attnum),format_type(atttypid,atttypmod),
    attnotnull,attidentity,attgenerated,attcollation::regcollation::text,pg_get_expr(adbin,adrelid))::text
    from relations c join pg_attribute a on a.attrelid=c.oid
    left join pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum
   where a.attnum>0 and not a.attisdropped
  union all
  select 'constraint',path||'.'||quote_ident(conname),
    json_build_array(pg_get_constraintdef(k.oid,true),convalidated,conenforced,condeferrable,condeferred)::text
    from relations c join pg_constraint k on conrelid=c.oid
  union all
  select 'index',path||'.'||quote_ident(i.relname),json_build_array(pg_get_indexdef(i.oid),
    indisvalid,indisready,indislive,indisunique,indimmediate,indisreplident)::text
    from relations c join pg_index on indrelid=c.oid join pg_class i on indexrelid=i.oid
    -- Concurrent build and cleanup can leave an invalid index. Match the exact
    -- DDL emitted by buildIndex, including the build UUID on both sides.
    where not case when path='weft_index.keys' and i.relname ~ '^contact_index_[0-9a-f]{32}_[us]$'
      and not indisreplident and not indisclustered then
        pg_get_indexdef(i.oid) = format(case right(i.relname,1)
          when 'u' then 'CREATE UNIQUE INDEX %I ON weft_index.keys USING btree (company_id, key) WHERE (build_id = %L::uuid)'
          else 'CREATE INDEX %I ON weft_index.keys USING btree (company_id, key, contact_id) WHERE ((build_id = %L::uuid) AND live)'
        end, i.relname, substr(i.relname,15,32)::uuid)
      else false end
  union all
  select 'trigger',path||'.'||quote_ident(tgname),json_build_array(pg_get_triggerdef(t.oid),tgenabled)::text
    from relations c join pg_trigger t on tgrelid=c.oid where not tgisinternal
  union all
  select 'internal',path||'.'||quote_ident(conname),json_build_array(tgfoid::regprocedure::text,
    tgtype,tgenabled,tgdeferrable,tginitdeferred)::text
    from relations c join pg_trigger t on tgrelid=c.oid join pg_constraint k on tgconstraint=k.oid
   where tgisinternal
  union all
  select 'rule',path||'.'||quote_ident(rulename),json_build_array(pg_get_ruledef(r.oid),ev_enabled)::text
    from relations c join pg_rewrite r on ev_class=c.oid
  union all
  select 'event',evtname,json_build_array(evtevent,pg_get_userbyid(evtowner),evtenabled,
    evtfoid::regprocedure::text,evttags)::text from pg_event_trigger
  union all
  select 'policy',path||'.'||quote_ident(polname),json_build_array(polcmd,polpermissive,
      array(select case when r=0 then 'PUBLIC' else pg_get_userbyid(r) end from unnest(polroles) r),
      pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))::text
    from pg_policy join relations on polrelid=relations.oid
), routines as (
  select format('%I.%I(%s)',nspname,proname,pg_get_function_identity_arguments(p.oid)) as name,
    pg_get_functiondef(p.oid) as definition,
    json_build_array(pg_get_userbyid(p.proowner),l.lanname,p.prokind,p.prosecdef,p.proleakproof,
      p.proisstrict,p.proretset,p.provolatile,p.proparallel,p.procost,p.prorows,p.proconfig,
      p.prosupport::text,pg_get_function_result(p.oid),pg_get_function_arguments(p.oid),
      has_function_privilege(p.proowner,p.oid,'EXECUTE')) as attributes
    from pg_proc p join pg_namespace s on s.oid=p.pronamespace join pg_language l on l.oid=p.prolang
    -- FirstNormalObjectId includes user routines even in system schemas.
    where p.oid >= 16384
)
select kind,name,encode(sha256(convert_to(definition,'UTF8')),'hex') as checksum,null::text as attributes
  from objects
union all
select 'function',name,encode(sha256(convert_to(definition,'UTF8')),'hex'),attributes::text from routines`;

export type Entry = { kind: string; name: string; checksum: string; attributes: string | null };

export async function inventory(db: Pick<pg.ClientBase, "query">) {
  return (await db.query<Entry>(CATALOG)).rows;
}
