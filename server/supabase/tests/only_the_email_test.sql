begin;
select plan(10);

select hasnt_schema('heldout', 'nothing of the hosted store is left');
select is_empty($$select jobname from cron.job where jobname like 'heldout%'$$, 'its daily job is gone');

-- Auth writes with its own role, which this test may not take. The function runs as its owner, so the role does not matter.
select is_definer('email_only', 'keep', array[]::name[], 'the function runs as its owner');
insert into auth.users (id, email, raw_user_meta_data) values ('00000000-0000-4000-8000-00000000000a', 'a@example.com',
  '{"iss":"https://accounts.google.com","sub":"1","email":"a@example.com","email_verified":true,"phone_verified":false,"provider_id":"1","name":"Ada","full_name":"Ada","picture":"https://example.com/a","avatar_url":"https://example.com/a","custom_claims":{"hd":"example.com"}}');
insert into auth.identities (provider_id, user_id, provider, identity_data) values ('1', '00000000-0000-4000-8000-00000000000a', 'google',
  '{"iss":"https://accounts.google.com","sub":"1","email":"a@example.com","email_verified":true,"name":"Ada","picture":"https://example.com/a"}');
insert into auth.audit_log_entries (instance_id, id, payload) values ('00000000-0000-0000-0000-000000000000', '00000000-0000-4000-8000-00000000000b',
  '{"action":"login","actor_id":"1","actor_name":"Ada","actor_username":"a@example.com"}');
-- The next sign-in brings the name again.
insert into auth.users (id, email, raw_user_meta_data) values ('00000000-0000-4000-8000-00000000000c', 'c@example.com', '{"sub":"2"}');
update auth.users set raw_user_meta_data = raw_user_meta_data || '{"name":"Cid","avatar_url":"https://example.com/c"}', last_sign_in_at = now()
  where email = 'c@example.com';
insert into auth.users (id, email, raw_user_meta_data) values ('00000000-0000-4000-8000-00000000000d', 'd@example.com', null);

select is(raw_user_meta_data, '{"iss":"https://accounts.google.com","sub":"1","email":"a@example.com","email_verified":true,"phone_verified":false,"provider_id":"1"}',
  'a new user keeps no name and no picture') from auth.users where email = 'a@example.com';
select is(identity_data, '{"iss":"https://accounts.google.com","sub":"1","email":"a@example.com","email_verified":true}',
  'nor does the identity') from auth.identities where provider_id = '1';
select is(payload::jsonb, '{"action":"login","actor_id":"1","actor_username":"a@example.com"}',
  'nor does the audit log') from auth.audit_log_entries where id = '00000000-0000-4000-8000-00000000000b';
select is(raw_user_meta_data, '{"sub":"2"}', 'a later sign-in adds none') from auth.users where email = 'c@example.com';
select is(raw_user_meta_data, null, 'missing fields stay missing') from auth.users where email = 'd@example.com';

select ok(not has_schema_privilege('authenticated', 'email_only', 'usage'), 'users cannot reach the functions');
select ok(not has_function_privilege('authenticated', 'email_only.keep()', 'execute'), 'and cannot run them');

select * from finish();
rollback;
