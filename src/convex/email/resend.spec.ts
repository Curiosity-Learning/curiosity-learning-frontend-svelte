import { convexTest } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportConvexError } from '../monitoring';
import { recordEmailDelivery } from '../notifications';
import schema from '../schema';
import { devEmailDailyLimit, isNonProductionBackend } from './devGuards';
import { sendEmail } from './resend';

vi.mock('../monitoring', () => ({ reportConvexError: vi.fn(async () => undefined) }));

const modules = import.meta.glob('../**/*.ts');

const DEV_URL = 'https://tame-wombat-928.convex.cloud';
const PROD_URL = 'https://dependable-albatross-999.convex.cloud';

const newTestConvex = () => {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	return t;
};
type TestConvex = ReturnType<typeof newTestConvex>;

const send = (t: TestConvex, to = 'parent@example.com') =>
	t.action((ctx) =>
		sendEmail({ ctx, to, type: 'notification', subject: 'Hi', html: '<p>hi</p>', text: 'hi' })
	);

const stubResend = () => {
	vi.stubEnv('RESEND_API_KEY', 're_test');
	const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'msg-1' })));
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
};

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe('sendEmail', () => {
	// Review edge case 16: a child's synthetic auth address is not an inbox.
	it('refuses synthetic child addresses without calling Resend, failing like any send', async () => {
		const fetchMock = stubResend();
		await expect(send(newTestConvex(), 'Kiddo@Children.Curiosity.Local')).rejects.toThrow(
			/synthetic child address/
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('sends anything else to Resend', async () => {
		const fetchMock = stubResend();
		await expect(send(newTestConvex())).resolves.toEqual({ providerMessageId: 'msg-1' });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe('daily email cap on dev backends (CL-827)', () => {
	it('sends real emails up to 30 a day, then refuses without a monitoring alert', async () => {
		vi.stubEnv('CONVEX_CLOUD_URL', DEV_URL);
		const fetchMock = stubResend();
		const t = newTestConvex();
		for (let i = 0; i < 30; i++) await send(t);
		await expect(send(t)).rejects.toThrow(/^DEV_EMAIL_LIMIT: .*30 emails/);
		expect(fetchMock).toHaveBeenCalledTimes(30);
		expect(reportConvexError).not.toHaveBeenCalled();
	});

	it('starts again at midnight UTC', async () => {
		vi.stubEnv('CONVEX_CLOUD_URL', DEV_URL);
		vi.stubEnv('DEV_EMAIL_DAILY_LIMIT', '1');
		stubResend();
		// After the real clock: convex-test never runs a transaction before the previous one.
		vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2100, 0, 1, 23, 59) });
		const t = newTestConvex();
		await send(t);
		await expect(send(t)).rejects.toThrow(/DEV_EMAIL_LIMIT/);
		vi.setSystemTime(Date.UTC(2100, 0, 2, 0, 1));
		await expect(send(t)).resolves.toEqual({ providerMessageId: 'msg-1' });
	});

	it('applies a raised limit at once', async () => {
		vi.stubEnv('CONVEX_CLOUD_URL', DEV_URL);
		vi.stubEnv('DEV_EMAIL_DAILY_LIMIT', '1');
		stubResend();
		const t = newTestConvex();
		await send(t);
		await expect(send(t)).rejects.toThrow(/DEV_EMAIL_LIMIT/);
		vi.stubEnv('DEV_EMAIL_DAILY_LIMIT', '2');
		await expect(send(t)).resolves.toEqual({ providerMessageId: 'msg-1' });
	});

	it('never caps production', async () => {
		vi.stubEnv('CONVEX_CLOUD_URL', PROD_URL);
		vi.stubEnv('DEV_EMAIL_DAILY_LIMIT', '0');
		const fetchMock = stubResend();
		const t = newTestConvex();
		for (let i = 0; i < 35; i++) await send(t);
		expect(fetchMock).toHaveBeenCalledTimes(35);
	});

	it('logs a capped email as skipped with its reason', async () => {
		vi.stubEnv('CONVEX_CLOUD_URL', DEV_URL);
		vi.stubEnv('DEV_EMAIL_DAILY_LIMIT', '0');
		stubResend();
		const t = newTestConvex();
		const error = await send(t).then(
			() => '',
			(e: Error) => e.message
		);
		const row = await t.run(async (ctx) => {
			const recipientProfileId = await ctx.db.insert('profiles', {
				authUserId: 'user-1',
				isVerified: false,
				firstLoginCompleted: false,
				updatedAt: 0
			});
			await recordEmailDelivery(ctx, {
				recipientProfileId,
				kind: 'feedback_due',
				subject: 'Hi',
				result: { status: 'failed', to: 'parent@example.com', error }
			});
			return await ctx.db.query('emailDeliveries').unique();
		});
		expect(row).toMatchObject({ status: 'skipped', skipReason: 'dev_email_limit', error });
	});
});

describe('dev guard settings', () => {
	it.each([
		[DEV_URL, true],
		['https://tame-wombat-928.eu-west-1.convex.cloud', true],
		['http://127.0.0.1:3210', true],
		[PROD_URL, false],
		// Unknown addresses count as production, so real users' emails are never held back.
		['https://api.curiositylearning.org', false],
		['not a url', false],
		[undefined, false]
	])('%s is non-production: %s', (url, expected) => {
		vi.stubEnv('CONVEX_CLOUD_URL', undefined);
		expect(isNonProductionBackend(url)).toBe(expected);
	});

	it.each([
		[undefined, 30],
		['', 30],
		['lots', 30],
		['-5', 30],
		['0', 0],
		['100', 100]
	])('DEV_EMAIL_DAILY_LIMIT=%s means %s', (raw, expected) => {
		vi.stubEnv('DEV_EMAIL_DAILY_LIMIT', undefined);
		expect(devEmailDailyLimit(raw)).toBe(expected);
	});
});
