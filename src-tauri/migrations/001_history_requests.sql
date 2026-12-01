-- A fresh installation may not have a history table yet.
CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY, text TEXT, source TEXT, target TEXT,
    service TEXT, result TEXT, timestamp INTEGER
);

CREATE TABLE request_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT UNIQUE,
    text TEXT NOT NULL,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    results TEXT NOT NULL,
    timestamp INTEGER NOT NULL
);

-- Historical entries have no request ID. New requests cannot overwrite them.
INSERT INTO request_history (id, text, source, target, results, timestamp)
SELECT id, text, source, target, json_object(service, result), timestamp
FROM history;

DROP TABLE history;
ALTER TABLE request_history RENAME TO history;
CREATE INDEX history_recent ON history (timestamp DESC, id DESC);
