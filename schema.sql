CREATE TABLE rooms (code TEXT PRIMARY KEY, host TEXT NOT NULL, guest TEXT, offer TEXT NOT NULL, answer TEXT, created INTEGER NOT NULL);
CREATE TABLE rally_progress (user_id TEXT NOT NULL, stage INTEGER NOT NULL, best_time REAL NOT NULL, PRIMARY KEY(user_id, stage));
CREATE TABLE room_live (code TEXT NOT NULL, member TEXT NOT NULL, slot INTEGER NOT NULL, seen INTEGER NOT NULL, state TEXT, cue TEXT, cue_seen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(code,member));
