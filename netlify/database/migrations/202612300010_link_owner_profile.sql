-- Merge the two existing owner profiles atomically. Credentials and audit events
-- stay keyed to their original addresses, independent of the shared profile.
DO $$
DECLARE
  primary_email CONSTANT text := 'jb141598@gmail.com';
  school_email CONSTANT text := 'jb14296@bullischarterschool.com';
  main_id uuid;
  school_id uuid;
  school_username text;
BEGIN
  INSERT INTO wiki_members(email, role, assigned_by_email)
    VALUES (primary_email, 'owner', 'system')
    ON CONFLICT (email) DO UPDATE SET role='owner';
  DELETE FROM wiki_members WHERE email=school_email;

  INSERT INTO cf_profiles(email) VALUES (primary_email) ON CONFLICT (email) DO NOTHING;
  SELECT id INTO STRICT main_id FROM cf_profiles WHERE email=primary_email FOR UPDATE;
  SELECT id, username INTO school_id, school_username FROM cf_profiles WHERE email=school_email FOR UPDATE;
  IF school_id IS NOT NULL THEN
    UPDATE cf_cards SET assignee=main_id, version=version+1 WHERE assignee=school_id;
    UPDATE cf_cards SET creator=main_id WHERE creator=school_id;
    UPDATE cf_card_replies SET author=main_id WHERE author=school_id;
    UPDATE cf_notifications SET recipient=main_id WHERE recipient=school_id;
    UPDATE cf_push_devices SET member_id=main_id WHERE member_id=school_id;
    INSERT INTO cf_member_labels(member_id,option_id)
      SELECT main_id,option_id FROM cf_member_labels WHERE member_id=school_id
      ON CONFLICT DO NOTHING;
    DELETE FROM cf_profiles WHERE id=school_id;
    UPDATE cf_profiles SET username=COALESCE(username,school_username),
      labels_version=labels_version+1 WHERE id=main_id;
  END IF;
END $$;
