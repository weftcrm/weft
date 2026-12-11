-- SPDX-License-Identifier: AGPL-3.0-only
-- Grants for the file functions created by 0024. 0024 revokes them from
-- public and grants nothing. A process built for S22 checks, on every new
-- connection, that it holds only the grants it already lists. A grant added
-- while that process is still running makes the next connection refuse to
-- work. Apply this file only after that process has been replaced.

grant execute on function weft.file_upload_store(uuid, bytea, bigint, text) to weft_runtime;
grant execute on function weft.file_upload_drop(uuid) to weft_runtime;
grant execute on function weft.file_publish(uuid) to weft_runtime;
grant execute on function weft.file_abandon(uuid) to weft_runtime;

grant execute on function weft.file_abandon(uuid) to weft_jobs;
grant execute on function weft.file_drop_done(bytea) to weft_jobs;
grant execute on function weft.file_drop_hold(bytea) to weft_jobs;
grant execute on function weft.file_pending_drops(integer) to weft_jobs;
grant execute on function weft.file_prune_capabilities(integer) to weft_jobs;
grant execute on function weft.file_prune_uploads(integer) to weft_jobs;
grant execute on function weft.file_publish(uuid) to weft_jobs;
grant execute on function weft.file_reap(integer) to weft_jobs;
grant execute on function weft.file_unpublished(integer) to weft_jobs;

grant execute on function weft.file_limits() to weft_business;
grant execute on function weft.contact_files_for(uuid) to weft_business;
grant execute on function weft.contact_file_capabilities_for(uuid) to weft_business;
grant execute on function weft.contact_file_add(uuid, uuid, uuid, uuid, text) to weft_business;
grant execute on function weft.contact_file_remove(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_file_restore(uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_file_capability_create(uuid, uuid, uuid, uuid, bytea) to weft_business;
grant execute on function weft.contact_file_capability_revoke(uuid, uuid, uuid, uuid) to weft_business;
grant execute on function weft.contact_file_download(uuid, uuid) to weft_business;
