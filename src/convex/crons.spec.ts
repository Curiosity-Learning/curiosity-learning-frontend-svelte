import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal } from './_generated/api';
import schema from './schema';

vi.mock('./monitoring', () => ({ reportConvexError: vi.fn(async () => undefined) }));

const modules = import.meta.glob('./**/*.ts');

// An expired confirmation row is what the job visibly cleans up, so it tells whether it ran.
const expiredRowSurvives = async (cloudUrl: string, args: { runOutsideProduction?: boolean }) => {
	vi.stubEnv('CONVEX_CLOUD_URL', cloudUrl);
	vi.spyOn(console, 'log').mockImplementation(() => undefined);
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		const childProfileId = await ctx.db.insert('profiles', {
			authUserId: 'child-1',
			isVerified: false,
			firstLoginCompleted: false,
			updatedAt: 0
		});
		await ctx.db.insert('childEmailVerifications', {
			childProfileId,
			email: 'child@example.com',
			requestedByProfileId: childProfileId,
			expiresAt: 1,
			createdAt: 0
		});
	});
	await t.action(internal.crons.runDailyMaintenance, args);
	return await t.run(
		async (ctx) => (await ctx.db.query('childEmailVerifications').collect()).length > 0
	);
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe('runDailyMaintenance (CL-827)', () => {
	const DEV = 'https://tame-wombat-928.convex.cloud';
	const PROD = 'https://dependable-albatross-999.convex.cloud';

	it('runs on production', async () => {
		expect(await expiredRowSurvives(PROD, {})).toBe(false);
	});

	it('does nothing on a dev, worktree or preview backend', async () => {
		expect(await expiredRowSurvives(DEV, {})).toBe(true);
	});

	it('can be run by hand on a dev backend', async () => {
		expect(await expiredRowSurvives(DEV, { runOutsideProduction: true })).toBe(false);
	});
});
