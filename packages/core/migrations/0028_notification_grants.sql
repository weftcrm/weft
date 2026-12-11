-- SPDX-License-Identifier: AGPL-3.0-only
-- Grants for the notification functions of 0027, and the event itself. 0027
-- grants nothing and creates no trigger. A process built for S23 checks, on
-- every new connection, that it holds only the grants it already lists, and
-- its worker does not know the notification email. Apply this file only
-- after the S23 app and worker have been replaced.

-- The business role reads and changes only the proved person's own
-- notifications and choices.
grant execute on function weft.notifications_for(uuid) to weft_business;
grant execute on function weft.notification_unread_count() to weft_business;
grant execute on function weft.notification_entry(uuid) to weft_business;
grant execute on function weft.notification_open(uuid) to weft_business;
grant execute on function weft.notification_mark_read(uuid) to weft_business;
grant execute on function weft.notifications_mark_all_read() to weft_business;
grant execute on function weft.notification_preferences_for() to weft_business;
grant execute on function weft.notification_preferences_set(text, boolean, boolean, text)
  to weft_business;

-- The jobs role removes old and read notifications in bounded batches, and
-- asks, for an email effect it has claimed, whether and to whom it may go.
grant execute on function weft.sweep_notifications() to weft_jobs;
grant execute on function weft.notification_mail_target(uuid, text, uuid) to weft_jobs;

-- A write that makes someone the assignee of a task notifies them, in the
-- same transaction. Only the schema owner can change these triggers and the
-- functions they run.
create trigger activities_notify
  after insert or update of assignee on weft.activities
  for each row execute function weft.activities_notify();
create trigger activities_forget_notifications
  after delete on weft.activities
  for each row execute function weft.activities_forget_notifications();
