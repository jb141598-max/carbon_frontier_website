-- Only the primary account owns the site. Remove stale grants, including the
-- second Gmail seed, without changing those users' profiles or activity.
DO $$
DECLARE
  main_email CONSTANT text := 'jb141598@gmail.com';
  alias_email CONSTANT text := 'jb14296@bullischarterschool.com';
BEGIN
  INSERT INTO wiki_members (email,role,assigned_by_email) VALUES (main_email,'owner','system')
    ON CONFLICT (email) DO UPDATE SET role='owner';
  DELETE FROM wiki_members WHERE role='owner' AND email<>main_email;
  ALTER TABLE wiki_members ADD CONSTRAINT wiki_single_owner
    CHECK (role<>'owner' OR email='jb141598@gmail.com');

  -- The preceding migration merged profiles. Keep one password and lockout
  -- counter too. Prefer the verified primary login if both had passwords.
  INSERT INTO wiki_accounts AS target
    (email,password_hash,email_verified_at,created_at,updated_at,last_login_at,failed_login_attempts,locked_until)
    SELECT main_email,password_hash,email_verified_at,created_at,NOW(),last_login_at,failed_login_attempts,locked_until
    FROM wiki_accounts WHERE email=alias_email AND email_verified_at IS NOT NULL
    ON CONFLICT (email) DO UPDATE SET
      password_hash=EXCLUDED.password_hash, email_verified_at=EXCLUDED.email_verified_at,
      updated_at=NOW(), last_login_at=EXCLUDED.last_login_at,
      failed_login_attempts=EXCLUDED.failed_login_attempts, locked_until=EXCLUDED.locked_until
    WHERE target.email_verified_at IS NULL;
  DELETE FROM wiki_accounts WHERE email=alias_email;
  DELETE FROM wiki_email_codes WHERE email IN (main_email,alias_email);
END $$;
