import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/index.js';
import {
	createMonitor,
	findMonitor,
	listPublicMonitors,
	MonitorInputError,
	pruneHeartbeats,
	recentHeartbeats,
	recordCheck,
	statusChanges,
	updateMonitor,
	uptimes
} from '../db/repo/monitors.js';
import { overallStatus } from '$lib/status.js';
import { judgeContainer, parseDockerHost } from './docker-check.js';
import { isAcceptedStatus, monitorCreateSchema } from './input.js';

const fresh = () => openDatabase(':memory:');

describe('accepted statuses', () => {
	it('matches codes and ranges', () => {
		expect(isAcceptedStatus(204, '200-299')).toBe(true);
		expect(isAcceptedStatus(301, '200-299, 301')).toBe(true);
		expect(isAcceptedStatus(404, '200-299,301')).toBe(false);
	});

	it('rejects malformed lists', () => {
		const parsed = monitorCreateSchema.safeParse({
			name: 'x',
			type: 'http',
			url: 'https://a',
			acceptedStatuses: '2xx'
		});
		expect(parsed.success).toBe(false);
	});
});

describe('docker', () => {
	it('parses hosts', () => {
		expect(parseDockerHost('unix:///var/run/docker.sock')).toEqual({
			kind: 'socket',
			socketPath: '/var/run/docker.sock'
		});
		expect(parseDockerHost('npipe:////./pipe/docker_engine')).toEqual({
			kind: 'socket',
			socketPath: '\\\\.\\pipe\\docker_engine'
		});
		expect(parseDockerHost('tcp://10.0.0.2:2375')).toEqual({
			kind: 'tcp',
			baseUrl: 'http://10.0.0.2:2375',
			tls: false
		});
	});

	it('judges container states', () => {
		expect(judgeContainer({ State: { Running: true, Status: 'running' } }).status).toBe('up');
		expect(
			judgeContainer({ State: { Running: true, Health: { Status: 'starting' } } }).status
		).toBe('pending');
		expect(
			judgeContainer({ State: { Running: true, Health: { Status: 'unhealthy' } } }).status
		).toBe('down');
		expect(judgeContainer({ State: { Running: false, Status: 'exited', ExitCode: 1 } })).toEqual({
			status: 'down',
			message: 'Exited (exit code 1)'
		});
	});
});

describe('monitors repo', () => {
	it('needs a target for the type', () => {
		const db = fresh();
		expect(() => createMonitor(db, { name: 'a', type: 'http' }, null)).toThrow(MonitorInputError);
		expect(() => createMonitor(db, { name: 'b', type: 'docker' }, null)).toThrow(MonitorInputError);
	});

	it('keeps names unique, ignoring case', () => {
		const db = fresh();
		createMonitor(db, { name: 'Web', type: 'http', url: 'https://a' }, null);
		expect(() => createMonitor(db, { name: 'web', type: 'http', url: 'https://b' }, null)).toThrow(
			/already exists/
		);
		expect(findMonitor(db, 'WEB')?.url).toBe('https://a');
	});

	it('rejects a timeout longer than the interval', () => {
		const db = fresh();
		const m = createMonitor(db, { name: 'a', type: 'http', url: 'https://a' }, null);
		expect(() => updateMonitor(db, m.id, { intervalSeconds: 10, timeoutSeconds: 30 })).toThrow(
			/timeout/
		);
	});

	it('goes down only after the retries run out', () => {
		const db = fresh();
		const m = createMonitor(db, { name: 'a', type: 'http', url: 'https://a', retries: 1 }, null);
		const down = { status: 'down' as const, latencyMs: null, message: 'boom' };
		expect(recordCheck(db, m.id, down, 1000)?.status).toBe('pending');
		expect(recordCheck(db, m.id, down, 2000)?.status).toBe('down');
		expect(recordCheck(db, m.id, { status: 'up', latencyMs: 5, message: null }, 3000)?.status).toBe(
			'up'
		);
		expect(statusChanges(db, m.id).map((c) => c.status)).toEqual(['up', 'down', 'pending']);
	});

	it('lists status changes and the latest checks per monitor', () => {
		const db = fresh();
		const a = createMonitor(db, { name: 'a', type: 'http', url: 'https://a', retries: 0 }, null);
		const b = createMonitor(db, { name: 'b', type: 'docker', container: 'b', retries: 0 }, null);
		const statuses = ['up', 'up', 'down', 'down', 'up', 'up', 'up'] as const;
		statuses.forEach((status, i) => {
			recordCheck(db, a.id, { status, latencyMs: i, message: null }, (i + 1) * 1000);
			recordCheck(db, b.id, { status: 'up', latencyMs: i, message: null }, (i + 1) * 1000 + 1);
		});
		expect(statusChanges(db, a.id).map((c) => [c.status, c.checkedAt])).toEqual([
			['up', 5000],
			['down', 3000],
			['up', 1000]
		]);
		expect(statusChanges(db, b.id, 10)).toHaveLength(1);

		const recent = recentHeartbeats(db, [a.id, b.id], 3);
		expect(recent.get(a.id)!.map((h) => h.checkedAt)).toEqual([5000, 6000, 7000]);
		expect(recent.get(b.id)!.map((h) => h.latencyMs)).toEqual([4, 5, 6]);

		// Pruned checks take their changes with them.
		pruneHeartbeats(db, 1, 4000 + 86_400_000);
		expect(statusChanges(db, a.id).map((c) => c.checkedAt)).toEqual([5000]);
	});

	it('goes down after three failed checks in a row by default', () => {
		const db = fresh();
		const m = createMonitor(db, { name: 'a', type: 'http', url: 'https://a' }, null);
		expect(m.retries).toBe(2);
		const down = { status: 'down' as const, latencyMs: null, message: 'boom' };
		const up = { status: 'up' as const, latencyMs: 5, message: null };
		expect(recordCheck(db, m.id, down, 1000)?.status).toBe('pending');
		expect(recordCheck(db, m.id, down, 2000)?.status).toBe('pending');
		// A pass in between starts the count again.
		expect(recordCheck(db, m.id, up, 3000)?.status).toBe('up');
		expect(recordCheck(db, m.id, down, 4000)?.status).toBe('pending');
		expect(recordCheck(db, m.id, down, 5000)?.status).toBe('pending');
		expect(recordCheck(db, m.id, down, 6000)?.status).toBe('down');
	});

	it('pauses and resets', () => {
		const db = fresh();
		const m = createMonitor(db, { name: 'a', type: 'http', url: 'https://a' }, null);
		recordCheck(db, m.id, { status: 'up', latencyMs: 5, message: null });
		expect(updateMonitor(db, m.id, { enabled: false })?.status).toBe('paused');
		// A paused monitor ignores a check that finishes late.
		expect(recordCheck(db, m.id, { status: 'down', latencyMs: null, message: 'x' })).toBe(
			undefined
		);
		const resumed = updateMonitor(db, m.id, { enabled: true });
		expect(resumed?.status).toBe('unknown');
		expect(resumed?.lastCheckedAt).toBe(null);
	});

	it('computes uptime and public daily buckets', () => {
		const db = fresh();
		const m = createMonitor(db, { name: 'a', type: 'http', url: 'https://a', retries: 0 }, null);
		const now = Date.now();
		recordCheck(db, m.id, { status: 'up', latencyMs: 1, message: null }, now - 3000);
		recordCheck(db, m.id, { status: 'up', latencyMs: 1, message: null }, now - 2000);
		recordCheck(db, m.id, { status: 'up', latencyMs: 1, message: null }, now - 1500);
		recordCheck(db, m.id, { status: 'down', latencyMs: null, message: 'x' }, now - 1000);
		expect(uptimes(db, [m.id], now).get(m.id)?.day).toBe(75);
		const [pub] = listPublicMonitors(db, 90, now);
		expect(pub.days).toHaveLength(90);
		expect(pub.days.at(-1)?.down).toBe(1);
		expect(pub).not.toHaveProperty('url');
	});

	it('matches the raw checks across day boundaries and after pruning', () => {
		const db = fresh();
		const m = createMonitor(db, { name: 'a', type: 'http', url: 'https://a', retries: 0 }, null);
		const DAY = 86_400_000;
		const now = Math.floor(Date.now() / DAY) * DAY + 6 * 3_600_000; // 06:00 UTC today
		// Every 3 hours for 40 days; every 4th check down.
		let i = 0;
		for (let t = now - 40 * DAY; t <= now; t += 3 * 3_600_000, i++) {
			const status = i % 4 === 0 ? 'down' : 'up';
			recordCheck(db, m.id, { status, latencyMs: 1, message: null }, t);
		}
		const raw = (from: number) => {
			const r = db
				.prepare(
					`SELECT SUM(status = 'up') AS up, COUNT(*) AS n FROM heartbeats
					WHERE monitor_id = ? AND checked_at >= ?`
				)
				.get(m.id, from) as { up: number; n: number };
			return Math.round((r.up / r.n) * 10_000) / 100;
		};
		const up = uptimes(db, [m.id], now).get(m.id)!;
		expect(up.day).toBe(raw(now - DAY));
		expect(up.week).toBe(raw(now - 7 * DAY));
		expect(up.month).toBe(raw(now - 30 * DAY));
		const [pub] = listPublicMonitors(db, 90, now);
		expect(pub.days.filter((d) => d.uptime !== null)).toHaveLength(41);
		expect(pub.days.at(-2)).toMatchObject({ uptime: 75, down: 2 });

		pruneHeartbeats(db, 10, now);
		const [pruned] = listPublicMonitors(db, 90, now);
		expect(pruned.days.filter((d) => d.uptime !== null)).toHaveLength(11);
	});
});

describe('overall status', () => {
	it('summarises', () => {
		expect(overallStatus([])).toBe('unknown');
		expect(overallStatus(['up', 'paused'])).toBe('operational');
		expect(overallStatus(['up', 'down'])).toBe('degraded');
		expect(overallStatus(['down', 'unknown'])).toBe('outage');
	});
});
