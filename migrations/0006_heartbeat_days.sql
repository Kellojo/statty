-- Per-monitor, per-UTC-day check counts, so the status page's 90 day bars and the 30 day
-- uptime read a few thousand rows instead of scanning every check (millions with many
-- monitors). A trigger keeps it in step with heartbeats; pruning deletes old days too.
-- `day` is checked_at / 86400000 (days since the epoch, UTC).
--
-- Rollback: DROP TRIGGER heartbeats_count_day; DROP TABLE heartbeat_days;
CREATE TABLE heartbeat_days (
	monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
	day INTEGER NOT NULL,
	up INTEGER NOT NULL DEFAULT 0,
	down INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (monitor_id, day)
) WITHOUT ROWID;

INSERT INTO heartbeat_days (monitor_id, day, up, down)
SELECT monitor_id, checked_at / 86400000,
	SUM(CASE WHEN status = 'up' THEN 1 ELSE 0 END),
	SUM(CASE WHEN status = 'down' THEN 1 ELSE 0 END)
FROM heartbeats
WHERE status IN ('up', 'down')
GROUP BY monitor_id, checked_at / 86400000;

CREATE TRIGGER heartbeats_count_day AFTER INSERT ON heartbeats
WHEN NEW.status IN ('up', 'down')
BEGIN
	INSERT INTO heartbeat_days (monitor_id, day, up, down)
	VALUES (
		NEW.monitor_id,
		NEW.checked_at / 86400000,
		NEW.status = 'up',
		NEW.status = 'down'
	)
	ON CONFLICT (monitor_id, day) DO UPDATE SET
		up = up + excluded.up,
		down = down + excluded.down;
END;
