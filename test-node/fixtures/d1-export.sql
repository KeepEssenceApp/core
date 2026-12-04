PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(1,'0001_init.sql','2026-12-04 03:56:21');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(2,'0002_notes_fts.sql','2026-12-04 03:56:21');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(3,'0003_admin.sql','2026-12-04 03:56:21');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(4,'0004_analysis_attempts.sql','2026-12-04 03:56:21');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(5,'0005_login_code_lang.sql','2026-12-04 03:56:22');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(6,'0006_feedback.sql','2026-12-04 03:56:22');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(7,'0007_fetch.sql','2026-12-04 03:56:22');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(8,'0008_video.sql','2026-12-04 03:56:22');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(9,'0009_always_my_language.sql','2026-12-04 03:56:23');
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  lang TEXT NOT NULL DEFAULT 'en',
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  notify INTEGER NOT NULL DEFAULT 1,
  rules TEXT NOT NULL DEFAULT '',
  preference TEXT,
  expiry_options TEXT NOT NULL DEFAULT '[7,30,90,365]',
  role_analysis TEXT,
  role_digest TEXT,
  role_deep_read TEXT,
  role_deep_dive TEXT,
  calendar_enabled INTEGER NOT NULL DEFAULT 0,
  calendar_secret TEXT UNIQUE,
  created_at INTEGER NOT NULL
, suspended_at INTEGER, always_my_language INTEGER NOT NULL DEFAULT 0);
INSERT INTO "users" ("id","email","timezone","lang","storage_bytes","notify","rules","preference","expiry_options","role_analysis","role_digest","role_deep_read","role_deep_dive","calendar_enabled","calendar_secret","created_at","suspended_at","always_my_language") VALUES('usr_zlw2pofvq8PMGPPI','ann@example.com','Australia/Sydney','en',190017,1,'',NULL,'[7,30,90,365]','ast_l2DiRy6V-8hEbRx9','ast_l2DiRy6V-8hEbRx9',NULL,NULL,0,NULL,1796356584911,NULL,0);
INSERT INTO "users" ("id","email","timezone","lang","storage_bytes","notify","rules","preference","expiry_options","role_analysis","role_digest","role_deep_read","role_deep_dive","calendar_enabled","calendar_secret","created_at","suspended_at","always_my_language") VALUES('usr_rLKrbb_qoGw7Wcsy','bob@example.com','Australia/Sydney','en',908,1,'',NULL,'[7,30,90,365]','ast_qo7QmF6nR7jyDZMg','ast_qo7QmF6nR7jyDZMg',NULL,NULL,0,NULL,1796356584949,NULL,0);
CREATE TABLE invites (
  email TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
INSERT INTO "invites" ("email","created_at") VALUES('ann@example.com',1796356584865);
INSERT INTO "invites" ("email","created_at") VALUES('bob@example.com',1796356584925);
CREATE TABLE login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
, lang TEXT DEFAULT NULL);
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  client TEXT NOT NULL,
  tier TEXT NOT NULL,
  credential_hash TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
INSERT INTO "devices" ("id","user_id","name","client","tier","credential_hash","created_at","last_used_at","revoked_at") VALUES('dev_Ztd9JK5gViEVOT5P','usr_zlw2pofvq8PMGPPI','V1 的设备 ''ann@example.com''','web','manage','8e8db69a625c70262ef5b201482cf56d4aad3937da4b6820b01c825e901030b1',1796356584914,1796356584969,NULL);
INSERT INTO "devices" ("id","user_id","name","client","tier","credential_hash","created_at","last_used_at","revoked_at") VALUES('dev_20fjbB4sUdEs_-IZ','usr_rLKrbb_qoGw7Wcsy','V1 的设备 ''bob@example.com''','web','manage','cb8fc65b099a180f3e0dfaee3150cbafeb3e5ff60a610b935d1d4c421cae31ca',1796356584951,1796356585158,NULL);
CREATE TABLE device_codes (
  code_hash TEXT PRIMARY KEY,
  poll_secret_hash TEXT NOT NULL,
  device_name TEXT NOT NULL,
  client TEXT NOT NULL,
  requested_tier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  user_id TEXT,
  device_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE push_targets (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE notify_batches (
  user_id TEXT PRIMARY KEY,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  events TEXT NOT NULL
);
CREATE TABLE assistants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  steps TEXT NOT NULL,
  built_in TEXT,
  client_id TEXT,
  runs_at TEXT,
  connected_at INTEGER,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
INSERT INTO "assistants" ("id","user_id","name","kind","steps","built_in","client_id","runs_at","connected_at","last_seen_at","revoked_at") VALUES('ast_6vxdZ6Sckbnt-AGJ','usr_zlw2pofvq8PMGPPI','Dispatch assistant','scheduled','["triage"]','dispatch',NULL,NULL,1796356584911,NULL,NULL);
INSERT INTO "assistants" ("id","user_id","name","kind","steps","built_in","client_id","runs_at","connected_at","last_seen_at","revoked_at") VALUES('ast_l2DiRy6V-8hEbRx9','usr_zlw2pofvq8PMGPPI','Built-in assistant','scheduled','["analysis","digest"]','worker',NULL,NULL,1796356584911,NULL,NULL);
INSERT INTO "assistants" ("id","user_id","name","kind","steps","built_in","client_id","runs_at","connected_at","last_seen_at","revoked_at") VALUES('ast_sbSv-ndw_9B2iy1n','usr_rLKrbb_qoGw7Wcsy','Dispatch assistant','scheduled','["triage"]','dispatch',NULL,NULL,1796356584949,NULL,NULL);
INSERT INTO "assistants" ("id","user_id","name","kind","steps","built_in","client_id","runs_at","connected_at","last_seen_at","revoked_at") VALUES('ast_qo7QmF6nR7jyDZMg','usr_rLKrbb_qoGw7Wcsy','Built-in assistant','scheduled','["analysis","digest"]','worker',NULL,NULL,1796356584949,NULL,NULL);
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  client_uri TEXT,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE oauth_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_uri TEXT,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  code_challenge TEXT NOT NULL,
  steps TEXT NOT NULL,
  resource TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE oauth_access (
  credential_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE oauth_refresh (
  credential_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER
);
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT,
  url_key TEXT,
  title TEXT NOT NULL DEFAULT '',
  title_from TEXT NOT NULL DEFAULT 'none',
  site TEXT,
  opening TEXT NOT NULL DEFAULT '',
  body TEXT,
  asset_id TEXT,
  source TEXT NOT NULL DEFAULT '',
  content_unavailable INTEGER NOT NULL DEFAULT 0,
  fetch_state TEXT NOT NULL DEFAULT 'none',
  fetch_attempts INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  expiry_days INTEGER NOT NULL DEFAULT 30,
  expires_at INTEGER NOT NULL,
  hard_expires_at INTEGER NOT NULL,
  queue_holds INTEGER NOT NULL DEFAULT 0,
  dispatch_to TEXT,
  triaged_at INTEGER,
  analysed_at INTEGER,
  digest_day TEXT,
  signal TEXT,
  viewed_at INTEGER,
  claim_id TEXT,
  claim_expires_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
, analysis_attempts INTEGER NOT NULL DEFAULT 0, fetch_job TEXT, fetch_deadline INTEGER, video_state TEXT, recognized_text TEXT, video_done_at INTEGER);
INSERT INTO "items" ("id","user_id","kind","url","url_key","title","title_from","site","opening","body","asset_id","source","content_unavailable","fetch_state","fetch_attempts","pinned","expiry_days","expires_at","hard_expires_at","queue_holds","dispatch_to","triaged_at","analysed_at","digest_day","signal","viewed_at","claim_id","claim_expires_at","archived_at","created_at","analysis_attempts","fetch_job","fetch_deadline","video_state","recognized_text","video_done_at") VALUES('itm_qCF61Wdey1JJGc_D','usr_zlw2pofvq8PMGPPI','text',NULL,'text:ec6b2d641d323447144ab2e4728dfa533f9ce37383c764d7d023ea0c41096dc1','引号 '' 和 "双引号"','client',NULL,replace('It''s a "quoted" line; with a semicolon\nINSERT INTO users VALUES(''x'');\n第二行：中文和表情 🙂\nback\slash and a tab	here\n-- not a comment','\n',char(10)),replace('It''s a "quoted" line; with a semicolon\nINSERT INTO users VALUES(''x'');\n第二行：中文和表情 🙂\nback\slash and a tab	here\n-- not a comment','\n',char(10)),NULL,'web',0,'none',0,0,30,1798948584972,1827892584972,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1796356584972,0,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "items" ("id","user_id","kind","url","url_key","title","title_from","site","opening","body","asset_id","source","content_unavailable","fetch_state","fetch_attempts","pinned","expiry_days","expires_at","hard_expires_at","queue_holds","dispatch_to","triaged_at","analysed_at","digest_day","signal","viewed_at","claim_id","claim_expires_at","archived_at","created_at","analysis_attempts","fetch_job","fetch_deadline","video_state","recognized_text","video_done_at") VALUES('itm_PFqGwXwXp5mz2OZG','usr_zlw2pofvq8PMGPPI','text',NULL,'text:57082a45ec2daa0d4f927e7fbd67aba0dd26dc8dc20dce08be9589b6119b94bf','A plain second item.','derived',NULL,'A plain second item.','A plain second item.',NULL,'web',0,'none',0,0,30,1798948584989,1827892584989,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1796356584989,0,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "items" ("id","user_id","kind","url","url_key","title","title_from","site","opening","body","asset_id","source","content_unavailable","fetch_state","fetch_attempts","pinned","expiry_days","expires_at","hard_expires_at","queue_holds","dispatch_to","triaged_at","analysed_at","digest_day","signal","viewed_at","claim_id","claim_expires_at","archived_at","created_at","analysis_attempts","fetch_job","fetch_deadline","video_state","recognized_text","video_done_at") VALUES('itm_40_j2ES3jq3LGPHb','usr_zlw2pofvq8PMGPPI','image',NULL,NULL,'an image','client',NULL,'',NULL,'fil_xybRG5jAyjiRrs9b','web',0,'none',0,0,30,1798948585075,1827892585075,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1796356585075,0,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "items" ("id","user_id","kind","url","url_key","title","title_from","site","opening","body","asset_id","source","content_unavailable","fetch_state","fetch_attempts","pinned","expiry_days","expires_at","hard_expires_at","queue_holds","dispatch_to","triaged_at","analysed_at","digest_day","signal","viewed_at","claim_id","claim_expires_at","archived_at","created_at","analysis_attempts","fetch_job","fetch_deadline","video_state","recognized_text","video_done_at") VALUES('itm_Rk17qbtXIgwrsmho','usr_zlw2pofvq8PMGPPI','file',NULL,NULL,'a pdf','client',NULL,'',NULL,'fil_l9CoPLBUFlMmcLVR','web',0,'none',0,0,30,1798948585145,1827892585145,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1796356585145,0,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "items" ("id","user_id","kind","url","url_key","title","title_from","site","opening","body","asset_id","source","content_unavailable","fetch_state","fetch_attempts","pinned","expiry_days","expires_at","hard_expires_at","queue_holds","dispatch_to","triaged_at","analysed_at","digest_day","signal","viewed_at","claim_id","claim_expires_at","archived_at","created_at","analysis_attempts","fetch_job","fetch_deadline","video_state","recognized_text","video_done_at") VALUES('itm_4AhrtrARCMt90KxO','usr_rLKrbb_qoGw7Wcsy','text',NULL,'text:79186f42b264f441070f09781cc88ea34e1da9c576824e5198485d7f951f6134','Bob''s only text.','derived',NULL,'Bob''s only text.','Bob''s only text.',NULL,'web',0,'none',0,0,30,1798948585160,1827892585160,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1796356585160,0,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "items" ("id","user_id","kind","url","url_key","title","title_from","site","opening","body","asset_id","source","content_unavailable","fetch_state","fetch_attempts","pinned","expiry_days","expires_at","hard_expires_at","queue_holds","dispatch_to","triaged_at","analysed_at","digest_day","signal","viewed_at","claim_id","claim_expires_at","archived_at","created_at","analysis_attempts","fetch_job","fetch_deadline","video_state","recognized_text","video_done_at") VALUES('itm_p7HHI4ManUaY_KsI','usr_rLKrbb_qoGw7Wcsy','image',NULL,NULL,'','derived',NULL,'',NULL,'fil_mpzlVj7K_K5wM50G','web',0,'none',0,0,30,1798948585220,1827892585220,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1796356585220,0,NULL,NULL,NULL,NULL,NULL);
CREATE TABLE item_tags (
  item_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  set_by TEXT NOT NULL,
  PRIMARY KEY (item_id, kind)
);
INSERT INTO "item_tags" ("item_id","user_id","kind","value","set_by") VALUES('itm_qCF61Wdey1JJGc_D','usr_zlw2pofvq8PMGPPI','source','web','core');
INSERT INTO "item_tags" ("item_id","user_id","kind","value","set_by") VALUES('itm_PFqGwXwXp5mz2OZG','usr_zlw2pofvq8PMGPPI','source','web','core');
INSERT INTO "item_tags" ("item_id","user_id","kind","value","set_by") VALUES('itm_40_j2ES3jq3LGPHb','usr_zlw2pofvq8PMGPPI','source','web','core');
INSERT INTO "item_tags" ("item_id","user_id","kind","value","set_by") VALUES('itm_Rk17qbtXIgwrsmho','usr_zlw2pofvq8PMGPPI','source','web','core');
INSERT INTO "item_tags" ("item_id","user_id","kind","value","set_by") VALUES('itm_4AhrtrARCMt90KxO','usr_rLKrbb_qoGw7Wcsy','source','web','core');
INSERT INTO "item_tags" ("item_id","user_id","kind","value","set_by") VALUES('itm_p7HHI4ManUaY_KsI','usr_rLKrbb_qoGw7Wcsy','source','web','core');
CREATE TABLE analyses (
  item_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  unavailable INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  key_fact TEXT,
  points TEXT NOT NULL DEFAULT '[]',
  verdict TEXT,
  related_hint TEXT,
  assistant_id TEXT NOT NULL,
  claim_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE digests (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'due',
  summary TEXT,
  question TEXT,
  worth TEXT,
  entries TEXT,
  covers TEXT,
  assistant_id TEXT,
  due_at INTEGER,
  created_at INTEGER,
  read_at INTEGER,
  claim_id TEXT,
  claim_expires_at INTEGER,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE deep_read_queue (
  item_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  report TEXT,
  assistant_id TEXT,
  entry TEXT,
  went_at INTEGER,
  went_to TEXT,
  fetched_at INTEGER,
  last_activity_at INTEGER NOT NULL,
  claim_id TEXT,
  claim_expires_at INTEGER
);
CREATE TABLE deep_dive_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  opening_line TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  UNIQUE (user_id, item_id, assistant_id)
);
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  item_id TEXT,
  item_title TEXT,
  item_url TEXT,
  digest_day TEXT,
  sources TEXT NOT NULL DEFAULT '[]',
  asset_ids TEXT NOT NULL DEFAULT '[]',
  assistant_id TEXT,
  assistant_name TEXT NOT NULL DEFAULT '',
  submitted_by TEXT NOT NULL DEFAULT 'assistant',
  created_at INTEGER NOT NULL
);
INSERT INTO "notes" ("id","user_id","title","body","item_id","item_title","item_url","digest_day","sources","asset_ids","assistant_id","assistant_name","submitted_by","created_at") VALUES('note_qW03vu5_D0LeJ6u3','usr_zlw2pofvq8PMGPPI','A note; with ''quotes''',replace('# 标题\n\nsearchable-word-zebra and more.\n','\n',char(10)),NULL,NULL,NULL,NULL,'[]','[]',NULL,'','user',1796356585233);
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  refs INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, sha256)
);
INSERT INTO "assets" ("id","user_id","sha256","r2_key","bytes","content_type","refs","status","created_at") VALUES('fil_xybRG5jAyjiRrs9b','usr_zlw2pofvq8PMGPPI','2cc71c92389b2d09ebb948aa7b594c3d07046d3ba62b6323ba5226cc7cc35674','u/usr_zlw2pofvq8PMGPPI/2cc71c92389b2d09ebb948aa7b594c3d07046d3ba62b6323ba5226cc7cc35674',150008,'image/png',1,'stored',1796356585009);
INSERT INTO "assets" ("id","user_id","sha256","r2_key","bytes","content_type","refs","status","created_at") VALUES('fil_l9CoPLBUFlMmcLVR','usr_zlw2pofvq8PMGPPI','d96dbaa4ae99171eab6aa2b49115630bf5b80c9b10a44ee6420eb78c314c10f8','u/usr_zlw2pofvq8PMGPPI/d96dbaa4ae99171eab6aa2b49115630bf5b80c9b10a44ee6420eb78c314c10f8',40009,'application/pdf',1,'stored',1796356585095);
INSERT INTO "assets" ("id","user_id","sha256","r2_key","bytes","content_type","refs","status","created_at") VALUES('fil_mpzlVj7K_K5wM50G','usr_rLKrbb_qoGw7Wcsy','bc9f084fda693063324afc77209d2ffeea5e88157af1ea008120e0e689a4644d','u/usr_rLKrbb_qoGw7Wcsy/bc9f084fda693063324afc77209d2ffeea5e88157af1ea008120e0e689a4644d',908,'image/png',1,'stored',1796356585176);
CREATE TABLE claims (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  refs TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
CREATE TABLE submissions (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, ref)
);
CREATE TABLE usage_records (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  claim_id TEXT,
  kind TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  self_reported INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE daily_counts (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  saved INTEGER NOT NULL DEFAULT 0,
  analysed INTEGER NOT NULL DEFAULT 0,
  digests INTEGER NOT NULL DEFAULT 0,
  notes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, source)
);
INSERT INTO "daily_counts" ("user_id","day","source","saved","analysed","digests","notes") VALUES('usr_zlw2pofvq8PMGPPI','2026-12-04','web',4,0,0,0);
INSERT INTO "daily_counts" ("user_id","day","source","saved","analysed","digests","notes") VALUES('usr_rLKrbb_qoGw7Wcsy','2026-12-04','web',2,0,0,0);
INSERT INTO "daily_counts" ("user_id","day","source","saved","analysed","digests","notes") VALUES('usr_zlw2pofvq8PMGPPI','2026-12-04','',0,0,0,1);
CREATE TABLE daily_caps (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, kind)
);
CREATE TABLE idempotency (
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0,
  body TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope, key_hash)
);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_zlw2pofvq8PMGPPI','saveItem','97372a83d617aa2dfe537ce2d59fff7a98953548733fb4f310a401d0d6591b6d',201,'{"status":"saved","item_id":"itm_qCF61Wdey1JJGc_D","message_key":"saved","message":"Saved."}',1796356584971);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_zlw2pofvq8PMGPPI','saveItem','c03cbcc1568b6f8bd72d4a99e9bcd657170b3c38578a3f0b0d8c77a879e261ee',201,'{"status":"saved","item_id":"itm_PFqGwXwXp5mz2OZG","message_key":"saved","message":"Saved."}',1796356584988);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_zlw2pofvq8PMGPPI','saveItem','db15361af7286e485bf7e53fe9f8cf5eae4c02bbf462d82353352aad917ca80a',201,'{"status":"saved","item_id":"itm_40_j2ES3jq3LGPHb","message_key":"saved","message":"Saved.","image_stored":true}',1796356585074);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_zlw2pofvq8PMGPPI','saveItem','b7414c8e8ad5968be9fcb2109254eeb731b52709e59e78472126df6823f67ac0',201,'{"status":"saved","item_id":"itm_Rk17qbtXIgwrsmho","message_key":"saved","message":"Saved.","image_stored":true}',1796356585144);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_rLKrbb_qoGw7Wcsy','saveItem','fb935b96d2cf6fc827efed5b04a08c3f9a500f76548b1da34b551c8c499cb110',201,'{"status":"saved","item_id":"itm_4AhrtrARCMt90KxO","message_key":"saved","message":"Saved."}',1796356585159);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_rLKrbb_qoGw7Wcsy','saveItem','0f6dc0a3d8021cfad1f4e61fb04c6121190ee7f2e7c291e898f48b61414c18a5',201,'{"status":"saved","item_id":"itm_p7HHI4ManUaY_KsI","message_key":"saved","message":"Saved.","image_stored":true}',1796356585220);
INSERT INTO "idempotency" ("user_id","scope","key_hash","status","body","created_at") VALUES('usr_zlw2pofvq8PMGPPI','pasteNote','5380b2dedf7c2f5d6c5efb4e9a08c10f20d788c5f090ccbf2d753badcb04ce53',201,'{"id":"note_qW03vu5_D0LeJ6u3","title":"A note; with ''quotes''","body":"# 标题\n\nsearchable-word-zebra and more.\n","created_at":"2026-12-04T03:56:25.233Z","assistant":{"id":"","name":"","submitted_by_user":true},"origin":null,"sources":[],"asset_ids":[]}',1796356585232);
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  win INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (key, win)
);
INSERT INTO "rate_limits" ("key","win","count","expires_at") VALUES('sign-in:d4481dd56f1c882efc19c0dc393e8894',2993927,2,1796356800000);
INSERT INTO "rate_limits" ("key","win","count","expires_at") VALUES('save:dev_Ztd9JK5gViEVOT5P',29939276,4,1796356620000);
INSERT INTO "rate_limits" ("key","win","count","expires_at") VALUES('save:dev_20fjbB4sUdEs_-IZ',29939276,2,1796356620000);
CREATE TABLE admin_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'core'
);
INSERT INTO "admin_audit" ("seq","id","at","action","target","detail","source") VALUES(1,'aud_0b105a92bceba50d4e18e4f7',1796356584870,'invite.add','ann@example.com','','core');
INSERT INTO "admin_audit" ("seq","id","at","action","target","detail","source") VALUES(2,'aud_iDNfsokUsVkmL-MR',1796356584882,'login_code.mint','ann@example.com','','core');
INSERT INTO "admin_audit" ("seq","id","at","action","target","detail","source") VALUES(3,'aud_d00e89a40161a94c1b569b97',1796356584926,'invite.add','bob@example.com','','core');
INSERT INTO "admin_audit" ("seq","id","at","action","target","detail","source") VALUES(4,'aud_KG0qbVRl99Mwa_Uq',1796356584937,'login_code.mint','bob@example.com','','core');
CREATE TABLE core_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  doing TEXT NOT NULL DEFAULT '',
  wrong TEXT NOT NULL,
  wish TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'en',
  created_at INTEGER NOT NULL,
  -- Where it was passed on to (an issue's address), when forwarding is configured.
  issue_url TEXT,
  forward_attempts INTEGER NOT NULL DEFAULT 0,
  forward_error TEXT
);
CREATE TABLE fetch_stats (
  day TEXT NOT NULL,
  platform TEXT NOT NULL,
  path TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, platform, path)
);