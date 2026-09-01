-- Re-tokenise the messages FTS index as trigram.
--
-- 001_init created messages_fts with fts5's default `unicode61` tokenizer,
-- which splits on whitespace/punctuation only. An unbroken run of Han
-- characters therefore becomes ONE token, so a Cantonese query matched only
-- when the author happened to put a space exactly where the query started —
-- e.g. `重啟咗` never matched `琴日重啟咗個 daemon`. Trigram indexes every
-- 3-character window instead, giving true substring matching for CJK while
-- keeping ASCII substring/word matching.
--
-- Trade-off (deliberate, and handled in the repo layer): trigram cannot answer
-- a query shorter than 3 characters at all — `重啟` returns nothing from FTS.
-- messages.ts falls back to a LIKE scan for those; see `search()`.
--
-- The FTS table is external-content (content='messages'), so dropping and
-- recreating it loses no message data; `rebuild` repopulates from `messages`.

DROP TRIGGER IF EXISTS messages_ai;
DROP TRIGGER IF EXISTS messages_ad;
DROP TRIGGER IF EXISTS messages_au;
DROP TABLE IF EXISTS messages_fts;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  content,
  content='messages',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;

CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;

INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
