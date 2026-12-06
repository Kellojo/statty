-- The checks whose status differs from the monitor's check before (or that are its first),
-- so a monitor's incident list reads a few rows instead of running LAG() over every check
-- it has (90 days of a 60s monitor is ~130k rows). A trigger keeps it in step with
-- heartbeats; pruning or deleting a check deletes its row by the cascade.
--
-- Rollback: DROP TRIGGER heartbeats_status_change; DROP TABLE status_changes;
CREATE TABLE status_changes (
	heartbeat_id INTEGER PRIMARY KEY REFERENCES heartbeats(id) ON DELETE CASCADE,
	monitor_id TEXT NOT NULL,
	checked_at INTEGER NOT NULL
);
CREATE INDEX idx_status_changes_monitor_time ON status_changes(monitor_id, checked_at);

INSERT INTO status_changes (heartbeat_id, monitor_id, checked_at)
SELECT id, monitor_id, checked_at FROM (
	SELECT id, monitor_id, checked_at, status,
		LAG(status) OVER (PARTITION BY monitor_id ORDER BY checked_at) AS prev
	FROM heartbeats
) WHERE prev IS NULL OR prev <> status;

CREATE TRIGGER heartbeats_status_change AFTER INSERT ON heartbeats
WHEN NEW.status IS NOT (
	SELECT status FROM heartbeats
	WHERE monitor_id = NEW.monitor_id AND checked_at < NEW.checked_at
	ORDER BY checked_at DESC LIMIT 1
)
BEGIN
	INSERT INTO status_changes (heartbeat_id, monitor_id, checked_at)
	VALUES (NEW.id, NEW.monitor_id, NEW.checked_at);
END;
