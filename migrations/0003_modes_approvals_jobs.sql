-- Write modes, owner approvals, browser jobs for the Mac, and paired Macs. Times are Unix milliseconds.

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- A write waiting for the owner in "ask" mode. `call` is the encrypted tool call, bound to the account.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  call_ciphertext TEXT NOT NULL,
  call_iv TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | running | done | failed
  result_ciphertext TEXT,
  result_iv TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX approvals_status ON approvals(status, created_at);

-- Work for the Mac's browser (Instagram). Args and results are encrypted: they hold message text.
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  op TEXT NOT NULL,
  args_ciphertext TEXT NOT NULL,
  args_iv TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed
  result_ciphertext TEXT,
  result_iv TEXT,
  created_at INTEGER NOT NULL,
  -- The Mac gets the job only from this time on, which spaces actions out.
  not_before INTEGER NOT NULL,
  taken_at INTEGER
);
CREATE INDEX jobs_status ON jobs(status, not_before);
CREATE INDEX jobs_account ON jobs(account_id, op, created_at);

-- A Drive file a Mac job needs (a picture or video to post). The Mac downloads it through the Worker.
CREATE TABLE media (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  account_id TEXT NOT NULL, -- the Google account that holds the file
  file_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE devices (
  token_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
