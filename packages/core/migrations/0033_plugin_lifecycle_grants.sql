-- SPDX-License-Identifier: AGPL-3.0-only
-- Apply after the S26 processes know these connection grants.
grant execute on function weft.plugin_install(text, uuid, text, timestamptz) to weft_runtime;
grant execute on function weft.plugin_change(text, text, timestamptz) to weft_business;
grant execute on function weft.plugins_for(timestamptz) to weft_business;
grant execute on function weft.plugin_declarations(text, text) to weft_business;
grant execute on function weft.plugin_data_put(text, text, text, text, jsonb) to weft_business;
grant execute on function weft.plugin_search(text, text) to weft_business;
grant execute on function weft.plugin_job_queue(text, text) to weft_jobs;
grant execute on function weft.sweep_plugins(timestamptz) to weft_jobs;
