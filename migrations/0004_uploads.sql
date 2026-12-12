-- Files handed to Switchboard: ones Claude or the owner uploads to send somewhere, and pictures the Mac reads from
-- Instagram chats. Encrypted in pieces, because D1 holds at most 2 MB in one row. Deleted after a day.

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  PRIMARY KEY (upload_id, n)
);
