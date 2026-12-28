import { DAY, RateLimiter } from '@convex-dev/rate-limiter';
import { components } from '../_generated/api';

// Dev, worktree and preview backends send real emails with copies of the same test data, so one
// unattended job emails the same people once per backend. CL-827: the nightly job only runs on
// production (crons.ts), and every other backend has a daily email cap (here).

const PRODUCTION_DEPLOYMENT = 'dependable-albatross-999';
const DEFAULT_DEV_EMAIL_DAILY_LIMIT = 30;
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

/**
 * True for every backend except production. Reads the deployment's own address, which Convex always
 * sets, not a variable of ours that could be missing from a new backend. An address we do not
 * recognise (a custom domain, which only production could have) counts as production, so a mistake
 * here can never silence real users' emails.
 */
export const isNonProductionBackend = (cloudUrl = process.env.CONVEX_CLOUD_URL): boolean => {
	if (!cloudUrl) return false;
	let hostname: string;
	try {
		hostname = new URL(cloudUrl).hostname;
	} catch {
		return false;
	}
	if (LOCAL_HOSTNAMES.has(hostname)) return true;
	return hostname.endsWith('.convex.cloud') && hostname.split('.')[0] !== PRODUCTION_DEPLOYMENT;
};

/** DEV_EMAIL_DAILY_LIMIT on the backend overrides the default; anything but a whole number is ignored. */
export const devEmailDailyLimit = (raw = process.env.DEV_EMAIL_DAILY_LIMIT): number => {
	const value = raw?.trim();
	return value && /^\d+$/.test(value) ? Number(value) : DEFAULT_DEV_EMAIL_DAILY_LIMIT;
};

export const DEV_EMAIL_LIMIT_SKIP_REASON = 'dev_email_limit';
const DEV_EMAIL_LIMIT_PREFIX = 'DEV_EMAIL_LIMIT';

export class DevEmailLimitError extends Error {
	constructor(limit: number) {
		super(
			`${DEV_EMAIL_LIMIT_PREFIX}: not sent, this dev backend already sent its ${limit} emails for today (UTC). ` +
				'Raise it with: npx convex env set DEV_EMAIL_DAILY_LIMIT <number>'
		);
		this.name = 'DevEmailLimitError';
	}
}

/** Callers pass send failures around as text, so the delivery log recognises this one by prefix. */
export const isDevEmailLimitMessage = (message: string | undefined) =>
	Boolean(message?.startsWith(`${DEV_EMAIL_LIMIT_PREFIX}:`));

type RateLimiterCtx = Parameters<RateLimiter['limit']>[0];

/** Any Convex ctx. Sending needs `runMutation`; it is optional because Better Auth's ctx may be a query's. */
export type EmailCtx = { auth: unknown } & Partial<Pick<RateLimiterCtx, 'runMutation'>>;

const limiter = new RateLimiter(components.rateLimiter);

/** Counts one email against this backend's daily cap; throws once it is used up. No-op on production. */
export const consumeDevEmailAllowance = async (ctx: EmailCtx): Promise<void> => {
	if (!isNonProductionBackend()) return;
	if (!ctx.runMutation) {
		throw new Error('Emails must be sent from an action.');
	}
	const limit = devEmailDailyLimit();
	if (limit === 0) throw new DevEmailLimitError(limit);
	const status = await limiter.limit(ctx as unknown as RateLimiterCtx, 'devEmailDaily', {
		// Keyed by the limit, so raising it takes effect at once instead of at the next window.
		key: `limit:${limit}`,
		config: { kind: 'fixed window', rate: limit, period: DAY, start: 0 }
	});
	if (!status.ok) throw new DevEmailLimitError(limit);
};
