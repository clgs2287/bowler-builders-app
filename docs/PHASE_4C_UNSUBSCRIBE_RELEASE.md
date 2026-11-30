# Phase 4C unsubscribe security

## Changes

This release limits suppression writes to a dedicated server role and requires
verified unsubscribe requests.

The new endpoint requires a per-recipient versioned signature. An ordinary
link opens a simple confirmation page. Only an explicit confirmation POST or
an RFC 8058 one-click POST changes preferences. No bowler account is required.
The announcement writer runs through one parameterized SQL function in a
private schema. Existing announcement opt-outs and other suppression records
stay in their original tables. Reservation confirmation delivery remains
independent of both lists.

The authorized administrator announcement flow still uses the same provider
selection. If suppression data is unavailable, the announcement stops rather
than send to a recipient whose preferences cannot be verified. Test
announcements also honor those preferences. Signing and writer configuration
must be present before generating new announcement links.

## Server configuration

Set these variables in the server environment. Do not add the signing keys or
password to the repository, client-prefixed environment variables, or logs.

| Variable | Value |
| --- | --- |
| ANNOUNCEMENT_UNSUBSCRIBE_SIGNING_KEY | A new random 32-byte secret encoded as 64 hexadecimal characters. Keep stable so new versioned links remain usable. |
| ANNOUNCEMENT_UNSUBSCRIBE_DB_PROJECT_REF | The exact Supabase project reference for this deployment. |
| ANNOUNCEMENT_UNSUBSCRIBE_DB_POOLER_HOST | The shared transaction pooler hostname shown by Supabase, without a port or URL prefix. |
| ANNOUNCEMENT_UNSUBSCRIBE_DB_CA | The project provider's PEM root CA. |
| ANNOUNCEMENT_UNSUBSCRIBE_DB_PASSWORD | The password for the dedicated writer only. |
| ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_KEY | Optional private key confirmed to have signed previously issued links. |
| ANNOUNCEMENT_UNSUBSCRIBE_LEGACY_UNTIL | Required when accepting a legacy key. Use a fixed UTC cutoff formatted as YYYY-MM-DDTHH:MM:SSZ. |
| ANNOUNCEMENT_UNSUBSCRIBE_PREVIEW_PROJECT_REF | Set only on an approved protected staging Preview that needs synthetic writes. |
| BOWLER_BUILDERS_PRODUCTION_SUPABASE_PROJECT_REF | Existing Production pin. For an approved staging Preview with writes, explicitly supply the real Production pin as an exclusion. |

The writer uses TLS hostname and certificate verification and the transaction
pooler on port 6543. Its login is derived from the dedicated role and exact
project reference. The server and client Supabase URLs must agree when both are
present. Preview writes require a separate staging pin and are disabled by
default. Development writes are blocked. These settings do not enable email
sending. The existing Production-only email guard remains in force.

Use only the most recent verified private legacy key for the initial cutover.
If a Mailjet key was actually used by the old signing precedence, configure a
copy of that exact private key for verification only. Do not rotate provider
credentials solely for this transition. Keep signed URLs out of application logs and support transcripts. A recommended initial window is 90
days after cutover. Before choosing the cutoff, confirm applicable retention
requirements and the last announcement date. A public fallback signature is
never accepted. Keep the published manual opt-out route available if a legacy
key cannot be verified or its window has ended.

## Migration and cutover order

1. Apply the restricted writer preparation SQL. It creates the role without
   login credentials and leaves the legacy application working.
2. Review effective grants before enabling login. In particular, check
   inherited PUBLIC grants on application tables and non-trigger
   SECURITY DEFINER functions. The role must have no unrelated private reads or
   writes. Resolve any pre-existing broad grants under separate review. Do not
   substitute an owner, an administrator, or a service-role key.
3. Provision the approved writer password using the PostgreSQL client's
   interactive password prompt and enable login for the dedicated role.
   Configure the exact Production deployment with the server-only settings.
   Verify database target, TLS, and the new handler before serving the live
   announcement link hostname. Prepare the compatible muted rollback artifact.
4. Route the public unsubscribe URL to the new handler, then immediately apply
   the legacy RPC restriction SQL. Verify effective EXECUTE permissions for
   PUBLIC, anon, authenticated, service_role, and the writer. A legacy
   deployment relying on the anonymous RPC can no longer write. Keep the
   legacy grant closed during rollback and keep the updated unsubscribe
   handler serving the existing link path. Check the hosts actually used in older links. If an immutable old hostname cannot route to the new handler, retain the manual opt-out path.
5. Before re-enabling announcements, confirm the active provider's DKIM
   signature covers both RFC 8058 list headers. Verify the header URL accepts
   an unauthenticated, cookie-free POST without a redirect. Mocked transport
   payload checks alone cannot verify provider DKIM behavior.

The containment SQL disables the writer and removes its single function grant
while preserving all suppression records. Pause announcements and use manual
opt-out handling until the writer is repaired and verified. Recovery must not
restore anonymous execution on the legacy function.

## Writer grant review

Run this read-only query separately in each target before enabling the writer
login. Review returned routines for unrelated private reads and writes. The
checked-in base schema still exposes some unrelated routines via inherited
PUBLIC permissions. Hosted grants can differ. Resolve unrelated privileged
access before approving the login.

```sql
select n.nspname as schema_name, p.oid::regprocedure as routine,
       p.provolatile as volatility
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'announcement_unsubscribe')
  and p.prosecdef
  and p.prorettype <> 'trigger'::regtype
  and has_function_privilege('bb_announcement_unsubscribe_writer', p.oid, 'EXECUTE')
order by 1, 2;
```

## Staging-specific migration

Use `prepare_announcement_unsubscribe.staging.sql` on staging after approval
and a fresh verified backup. Staging already lacks the legacy unsubscribe RPC.
The migration checks that it stays absent. Do not recreate that function or
run the production legacy-revocation script against that staging state.

The staging migration revokes EXECUTE inherited through PUBLIC and preserves
current explicit administrator helper privileges. The browser administrator
bootstrap and announcement API use the profile helper with a verified user
session. Recheck effective grants and dependent policies on the deployment
target.

The migration creates the writer with NOLOGIN. It verifies effective function
and table permissions before committing, including column grants. Recheck
those permissions after deployment approval and before enabling the login.
If isolation fails, the transaction rolls back. If a problem is found after
migration, pause the writer with the existing containment script. Leave the
legacy RPC absent and the PUBLIC grants closed. Review any verified caller
regression for a narrowly scoped explicit grant before making another change.

The production preparation and legacy revocation SQL are unchanged. Their
strict legacy prerequisite remains until an independent production review.

## Focused staging acceptance

Use a separately authorized protected staging deployment with synthetic email
addresses and independent staging-only signing and writer credentials. Compare
pre-test and post-test suppression inventories and remove only the tracked
synthetic rows. Keep provider delivery disabled throughout.

- Verify the staging project mapping, writer role grants, and rejection of
  anonymous legacy and direct write attempts.
- Verify a signed GET creates no row, the confirmation button does, and
  repeated POSTs preserve a single row. Verify both RFC 8058 form encodings,
  tampering, an expired legacy window, and an accepted synthetic private
  legacy signature. Confirm that a publicly known fallback signature fails.
- Use mocked providers for announcement headers, suppression filtering, and
  reservation confirmation isolation. Do not use production signing keys in
  staging or repeat Phase 4B browser acceptance.
