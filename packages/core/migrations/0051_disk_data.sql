-- SPDX-License-Identifier: AGPL-3.0-only
-- Infrastructure sizes remain diagnostic. Reprice the last sample without
-- refreshing its timestamp or changing the owner's cap. Older file totals
-- include temporary volumes until the next sample from the updated meter.
alter table weft_meta.disk_budget drop constraint disk_budget_measurement;
update weft_meta.disk_budget
   set used_bytes = database_bytes + files_bytes,
       cap_reached_at = case when database_bytes + files_bytes >= cap_bytes
                             then coalesce(cap_reached_at, measured_at) end
 where measured_at is not null;

alter table weft_meta.disk_budget add constraint disk_budget_measurement check (
    (measured_at is null) = (used_bytes is null)
    and (used_bytes is null or (
      images_bytes >= 0 and build_cache_bytes >= 0 and database_bytes >= 0
      and files_bytes >= 0 and logs_bytes >= 0 and free_bytes >= 0
      and used_bytes = database_bytes + files_bytes
    ))
  );

create or replace function weft.disk_status(b weft_meta.disk_budget) returns text
  language sql
  stable
  set search_path = ''
  as $$
    select case
      when b.used_bytes is null then case when b.managed then 'stale' else 'unmeasured' end
      when b.used_bytes >= b.cap_bytes + b.reserve_bytes then 'beyond_reserve'
      when b.used_bytes >= b.cap_bytes then 'full'
      when b.measured_at < pg_catalog.now() - weft.disk_stale_after() then 'stale'
      when b.used_bytes >= b.alert_bytes then 'alert'
      else 'ok'
    end
  $$;

create or replace function weft.disk_admits(p_kind text) returns void
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    b weft_meta.disk_budget%rowtype;
    status pg_catalog.text;
  begin
    if p_kind is null or p_kind not in ('record', 'upload', 'sign_in', 'authorise') then
      raise exception 'unknown kind of growth' using errcode = '22023';
    end if;
    select * into b from weft_meta.disk_budget;
    status := weft.disk_status(b);
    if status = 'beyond_reserve' and p_kind <> 'authorise' then
      raise exception using
        errcode = 'WFD02',
        message = pg_catalog.format(
          'the disk cap and its reserved margin are used up: Weft uses %s, its cap is %s and the margin %s',
          weft.disk_gb(b.used_bytes), weft.disk_gb(b.cap_bytes), weft.disk_gb(b.reserve_bytes)),
        hint = 'Nothing that grows is accepted, sign-in included, while measured usage reaches the reserved margin. Reads still work.';
    end if;
    if status = 'full' and p_kind in ('record', 'upload') then
      raise exception using
        errcode = 'WFD01',
        message = pg_catalog.format(
          'the disk cap is reached: Weft uses %s of its cap of %s',
          weft.disk_gb(b.used_bytes), weft.disk_gb(b.cap_bytes)),
        hint = 'New records and uploads are refused while measured usage is at or above the cap. Reads and sign-in still work.';
    end if;
    if status = 'stale' and p_kind in ('record', 'upload') then
      raise exception using
        errcode = 'WFD03',
        message = pg_catalog.format(
          'the disk needs a fresh measurement: the server has made none in the last %s minutes',
          (pg_catalog.date_part('epoch', weft.disk_stale_after()) / 60)::pg_catalog.int4),
        hint = 'New records and uploads are refused until the server measures the disk. The disk cap is not the cause. Reads and sign-in still work.';
    end if;
  end
  $$;

create or replace function weft.record_disk_measurement(
  p_images bigint,
  p_build_cache bigint,
  p_database bigint,
  p_files bigint,
  p_logs bigint,
  p_free bigint,
  p_alert bigint
) returns text
  language plpgsql
  volatile
  set search_path = ''
  as $$
  declare
    b weft_meta.disk_budget%rowtype;
  begin
    if pg_catalog.num_nulls(p_images, p_build_cache, p_database, p_files, p_logs, p_free, p_alert) > 0
       or least(p_images, p_build_cache, p_database, p_files, p_logs, p_free) < 0 then
      raise exception 'a measurement needs every part, none negative' using errcode = '22023';
    end if;
    select * into b from weft_meta.disk_budget for update;
    if p_alert <= 0 or p_alert >= b.cap_bytes then
      raise exception using
        errcode = '22023',
        message = pg_catalog.format(
          'the alert threshold must be above 0 and below the cap of %s', weft.disk_gb(b.cap_bytes));
    end if;
    update weft_meta.disk_budget d
       set measured_at = pg_catalog.clock_timestamp(),
           images_bytes = p_images,
           build_cache_bytes = p_build_cache,
           database_bytes = p_database,
           files_bytes = p_files,
           logs_bytes = p_logs,
           free_bytes = p_free,
           used_bytes = p_database + p_files,
           alert_bytes = p_alert,
           cap_reached_at = case
             when p_database + p_files >= d.cap_bytes
               then coalesce(d.cap_reached_at, pg_catalog.clock_timestamp())
           end
     returning d.* into b;
    return weft.disk_status(b);
  end
  $$;
