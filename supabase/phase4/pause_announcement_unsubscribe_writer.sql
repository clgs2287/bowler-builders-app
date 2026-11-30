-- Containment if the dedicated credential must be disabled. Mute announcement
-- sending first and maintain the verified manual opt-out procedure during a pause.
-- This script preserves all suppression rows and never reopens the legacy RPC.
begin;
set local lock_timeout = '5s';
alter role bb_announcement_unsubscribe_writer nologin;
revoke execute on function announcement_unsubscribe.write_suppression(text)
  from bb_announcement_unsubscribe_writer;
commit;

-- Recovery after resolving the incident: separately approve re-provisioning or
-- rotating only the dedicated writer password. Restore LOGIN and the single
-- function grant, verify the protected endpoint, then restore announcement sending.
