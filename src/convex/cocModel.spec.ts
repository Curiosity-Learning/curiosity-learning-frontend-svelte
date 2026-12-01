import { convexTest } from 'convex-test';
import { describe, expect, it } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';
import type { Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { approximateTimezoneOffsetFromLongitude } from './cocModel';
import { listEligibleGuideProfileIds } from './reviewAssignmentModel';

const modules = import.meta.glob('./**/*.ts');

const GUIDE_PERMISSIONS = [
	'club:read',
	'club:edit',
	'club_member:read_active',
	'club_member:kick',
	'club_member:promote'
];
const LEARNER_PERMISSIONS = ['club:read', 'club_member:read_active'];

const seedRoles = async (t: ReturnType<typeof convexTest>) => {
	await t.run(async (ctx) => {
		await ctx.db.insert('clubRoles', {
			key: 'guide',
			name: 'Guide',
			permissions: GUIDE_PERMISSIONS,
			order: 10,
			createdAt: Date.now()
		});
		await ctx.db.insert('clubRoles', {
			key: 'learner',
			name: 'Learner',
			permissions: LEARNER_PERMISSIONS,
			order: 100,
			createdAt: Date.now()
		});
	});
};

const seedProfile = async (t: ReturnType<typeof convexTest>, authUserId: string) => {
	return await t.run(async (ctx) => {
		return await ctx.db.insert('profiles', {
			authUserId,
			isVerified: true,
			firstLoginCompleted: false,
			updatedAt: Date.now()
		});
	});
};

describe('approximateTimezoneOffsetFromLongitude', () => {
	it('rounds longitude / 15 to the nearest hour', () => {
		expect(approximateTimezoneOffsetFromLongitude(-9.14)).toBe(-1); // Lisbon
		expect(approximateTimezoneOffsetFromLongitude(11.58)).toBe(1); // Munich
		expect(approximateTimezoneOffsetFromLongitude(139)).toBe(9); // Tokyo
	});

	it('defaults to 0 when no longitude is available', () => {
		expect(approximateTimezoneOffsetFromLongitude(undefined)).toBe(0);
	});
});

describe('Club of Clubs auto-assignment on launch', () => {
	it('creates a new CoC group when none exists', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');

		const result = await t.withIdentity({ subject: 'guide-a' }).mutation(api.clubs.createClub, {
			name: 'Lisbon Club',
			locationLongitude: -9.14,
			locationLatitude: 38.7
		});

		const club = await t.run((ctx) => ctx.db.get(result.clubId));
		expect(club?.kind).toBe('curiosity');
		expect(club?.cocGroupId).toBeDefined();

		const cocGroup = await t.run((ctx) => ctx.db.get(club!.cocGroupId!));
		expect(cocGroup?.kind).toBe('coc');
		expect(cocGroup?.name).toContain('Club of Clubs');
		expect(cocGroup?.timezoneOffset).toBe(-1);
		expect(cocGroup?.discoverable).toBe(false);

		// The creating Guide is added as a guide member of the new CoC group.
		const membership = await t.run((ctx) =>
			ctx.db
				.query('clubMembers')
				.withIndex('by_club', (q) => q.eq('clubId', cocGroup!._id))
				.collect()
		);
		expect(membership).toHaveLength(1);

		// CoC groups get a chat room too (reuse of ensureClubRoom).
		const room = await t.run((ctx) =>
			ctx.db
				.query('rooms')
				.withIndex('by_club_id', (q) => q.eq('clubId', cocGroup!._id))
				.first()
		);
		expect(room).not.toBeNull();
	});

	it('joins an existing compatible CoC group (same-ish timezone, under capacity)', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');

		const first = await t.withIdentity({ subject: 'guide-a' }).mutation(api.clubs.createClub, {
			name: 'Lisbon Club',
			locationLongitude: -9.14
		});
		const firstClub = await t.run((ctx) => ctx.db.get(first.clubId));

		// Madrid: ~ -3.7 longitude -> offset 0, well within +/-3h of Lisbon's -1.
		const second = await t.withIdentity({ subject: 'guide-b' }).mutation(api.clubs.createClub, {
			name: 'Madrid Club',
			locationLongitude: -3.7
		});
		const secondClub = await t.run((ctx) => ctx.db.get(second.clubId));

		expect(secondClub?.cocGroupId).toBe(firstClub?.cocGroupId);

		const members = await t.run((ctx) =>
			ctx.db
				.query('clubMembers')
				.withIndex('by_club', (q) => q.eq('clubId', firstClub!.cocGroupId!))
				.collect()
		);
		expect(members).toHaveLength(2);
	});

	it('creates a new group when the only existing group is out of timezone range', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');

		const first = await t.withIdentity({ subject: 'guide-a' }).mutation(api.clubs.createClub, {
			name: 'Lisbon Club',
			locationLongitude: -9.14 // offset -1
		});
		const firstClub = await t.run((ctx) => ctx.db.get(first.clubId));

		const second = await t.withIdentity({ subject: 'guide-b' }).mutation(api.clubs.createClub, {
			name: 'Tokyo Club',
			locationLongitude: 139 // offset 9, diff 10 > 3
		});
		const secondClub = await t.run((ctx) => ctx.db.get(second.clubId));

		expect(secondClub?.cocGroupId).not.toBe(firstClub?.cocGroupId);
	});

	it('creates a new group when the only compatible group is already at capacity', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);

		let firstClubId: Id<'clubs'> | null = null;
		let firstCocGroupId: Id<'clubs'> | null = null;
		for (let i = 0; i < 10; i += 1) {
			const authUserId = `guide-cap-${i}`;
			await seedProfile(t, authUserId);
			const result = await t.withIdentity({ subject: authUserId }).mutation(api.clubs.createClub, {
				name: `Club ${i}`,
				locationLongitude: -9.14
			});
			if (i === 0) {
				firstClubId = result.clubId;
				const club = await t.run((ctx) => ctx.db.get(result.clubId));
				firstCocGroupId = club!.cocGroupId!;
			}
		}
		expect(firstClubId).toBeDefined();

		// The group formed by the first 10 clubs is now at capacity (10 member clubs).
		const memberCount = await t.run(async (ctx) => {
			const clubs = await ctx.db
				.query('clubs')
				.withIndex('by_coc_group', (q) => q.eq('cocGroupId', firstCocGroupId!))
				.collect();
			return clubs.length;
		});
		expect(memberCount).toBe(10);

		await seedProfile(t, 'guide-overflow');
		const overflow = await t
			.withIdentity({ subject: 'guide-overflow' })
			.mutation(api.clubs.createClub, {
				name: 'Overflow Club',
				locationLongitude: -9.14
			});
		const overflowClub = await t.run((ctx) => ctx.db.get(overflow.clubId));
		expect(overflowClub?.cocGroupId).not.toBe(firstCocGroupId);
	});
});

describe('Club of Clubs membership on later guide additions', () => {
	const seedClubWithCocGroup = async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'founder');

		const result = await t
			.withIdentity({ subject: 'founder' })
			.mutation(api.clubs.createClub, { name: 'Origin Club', locationLongitude: -9.14 });
		const club = await t.run((ctx) => ctx.db.get(result.clubId));

		return { t, clubId: result.clubId, cocGroupId: club!.cocGroupId! };
	};

	it('adds a member who is promoted to Guide to the CoC group', async () => {
		const { t, clubId, cocGroupId } = await seedClubWithCocGroup();

		await seedProfile(t, 'learner-user');
		const learnerCode = await t.run((ctx) => ctx.db.get(clubId)).then((c) => c!.clubCode!);
		await t.withIdentity({ subject: 'learner-user' }).mutation(api.clubs.joinClubWithCode, {
			code: learnerCode
		});

		const learnerProfile = await t.run((ctx) =>
			ctx.db
				.query('profiles')
				.withIndex('by_auth_user_id', (q) => q.eq('authUserId', 'learner-user'))
				.unique()
		);
		const learnerMembership = await t.run((ctx) =>
			ctx.db
				.query('clubMembers')
				.withIndex('by_club_and_profile', (q) =>
					q.eq('clubId', clubId).eq('profileId', learnerProfile!._id)
				)
				.collect()
		);

		await t.withIdentity({ subject: 'founder' }).mutation(api.clubs.promoteMember, {
			clubMemberId: learnerMembership[0]._id
		});

		const cocMembership = await t.run((ctx) =>
			ctx.db
				.query('clubMembers')
				.withIndex('by_club_and_profile', (q) =>
					q.eq('clubId', cocGroupId).eq('profileId', learnerProfile!._id)
				)
				.collect()
		);
		expect(cocMembership.filter((m) => !m.leftAt)).toHaveLength(1);
	});
});

describe('Club of Clubs exclusion from discovery', () => {
	it('excludes CoC groups from listPublicClubs even if somehow discoverable with a code', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		const founderProfileId = await seedProfile(t, 'founder');

		const cocGroupId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert('clubs', {
				name: 'Club of Clubs — Group 1',
				clubCode: 'COCCOD',
				discoverable: true, // deliberately misconfigured to prove the kind check holds
				kind: 'coc',
				createdByProfileId: founderProfileId,
				createdAt: now,
				updatedAt: now
			});
		});

		const publicClubs = await t.query(api.clubs.listPublicClubs, {});
		expect(publicClubs.some((club) => club.id === cocGroupId)).toBe(false);
	});
});

describe('backfillClubKind', () => {
	it('assigns kind "curiosity" only to clubs missing a kind', async () => {
		const t = convexTest(schema, modules);
		const founderProfileId = await seedProfile(t, 'founder');

		const legacyClubId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert('clubs', {
				name: 'Legacy Club',
				discoverable: false,
				createdByProfileId: founderProfileId,
				createdAt: now,
				updatedAt: now
			});
		});
		const alreadyCocGroupId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert('clubs', {
				name: 'Already CoC',
				discoverable: false,
				kind: 'coc',
				createdByProfileId: founderProfileId,
				createdAt: now,
				updatedAt: now
			});
		});

		const result = await t.mutation(internal.clubs.backfillClubKind, {});
		expect(result.updated).toBe(1);

		const legacyClub = await t.run((ctx) => ctx.db.get(legacyClubId));
		expect(legacyClub?.kind).toBe('curiosity');

		const cocClub = await t.run((ctx) => ctx.db.get(alreadyCocGroupId));
		expect(cocClub?.kind).toBe('coc');
	});
});

describe('clubs.moveClubToCocGroup (ops-only merge)', () => {
	const listMembers = (ctx: MutationCtx, clubId: Id<'clubs'>) =>
		ctx.db
			.query('clubMembers')
			.withIndex('by_club', (q) => q.eq('clubId', clubId))
			.collect();
	const activeMembers = (t: ReturnType<typeof convexTest>, clubId: Id<'clubs'>) =>
		t.run((ctx: MutationCtx) => listMembers(ctx, clubId));

	it('moves the club and its Guide into the target group and abandons the emptied source', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		const guideA = await seedProfile(t, 'guide-a');
		const guideB = await seedProfile(t, 'guide-b');

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const tokyo = await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Club', locationLongitude: 139 });

		const lisbonGroupId = (await t.run((ctx) => ctx.db.get(lisbon.clubId)))!.cocGroupId!;
		const tokyoGroupId = (await t.run((ctx) => ctx.db.get(tokyo.clubId)))!.cocGroupId!;
		expect(tokyoGroupId).not.toBe(lisbonGroupId);
		await t.run((ctx) => ctx.db.patch(guideB, { activeClubId: tokyoGroupId }));

		const result = await t.mutation(internal.clubs.moveClubToCocGroup, {
			clubId: tokyo.clubId,
			targetCocGroupId: lisbonGroupId
		});
		expect(result).toMatchObject({
			fromCocGroupId: tokyoGroupId,
			toCocGroupId: lisbonGroupId,
			guidesAddedToTarget: 1,
			guidesRemovedFromSource: 1,
			sourceAbandoned: true
		});

		const movedClub = await t.run((ctx) => ctx.db.get(tokyo.clubId));
		expect(movedClub?.cocGroupId).toBe(lisbonGroupId);

		const targetMembers = await activeMembers(t, lisbonGroupId);
		expect(
			targetMembers
				.filter((m) => !m.leftAt)
				.map((m) => m.profileId)
				.sort()
		).toEqual([guideA, guideB].sort());

		const sourceMembers = await activeMembers(t, tokyoGroupId);
		expect(sourceMembers).toHaveLength(1);
		expect(sourceMembers[0].leftAt).toBeDefined();

		const sourceGroup = await t.run((ctx) => ctx.db.get(tokyoGroupId));
		expect(sourceGroup?.abandonedAt).toBeDefined();

		const profileB = await t.run((ctx) => ctx.db.get(guideB));
		expect(profileB?.activeClubId).toBe(lisbonGroupId);

		// Idempotent: a second move into the same group is rejected, nothing duplicated.
		await expect(
			t.mutation(internal.clubs.moveClubToCocGroup, {
				clubId: tokyo.clubId,
				targetCocGroupId: lisbonGroupId
			})
		).rejects.toThrow(/already in the target/);
	});

	it('keeps the Guide in the source group when they still guide another club there', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		// guide-b founds two clubs in Tokyo: both land in the same (Tokyo) group.
		const tokyoOne = await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo One', locationLongitude: 139 });
		const tokyoTwo = await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Two', locationLongitude: 139 });

		const lisbonGroupId = (await t.run((ctx) => ctx.db.get(lisbon.clubId)))!.cocGroupId!;
		const tokyoGroupId = (await t.run((ctx) => ctx.db.get(tokyoOne.clubId)))!.cocGroupId!;
		expect((await t.run((ctx) => ctx.db.get(tokyoTwo.clubId)))!.cocGroupId).toBe(tokyoGroupId);

		const result = await t.mutation(internal.clubs.moveClubToCocGroup, {
			clubId: tokyoOne.clubId,
			targetCocGroupId: lisbonGroupId
		});
		expect(result).toMatchObject({ guidesRemovedFromSource: 0, sourceAbandoned: false });

		const sourceMembers = await activeMembers(t, tokyoGroupId);
		expect(sourceMembers.filter((m) => !m.leftAt)).toHaveLength(1);
		const sourceGroup = await t.run((ctx) => ctx.db.get(tokyoGroupId));
		expect(sourceGroup?.abandonedAt).toBeUndefined();
	});

	it('rejects moving into a CoC group that is full or not a CoC group', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const tokyo = await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Club', locationLongitude: 139 });

		await expect(
			t.mutation(internal.clubs.moveClubToCocGroup, {
				clubId: tokyo.clubId,
				targetCocGroupId: lisbon.clubId
			})
		).rejects.toThrow(/not a Club of Clubs group/);
	});

	it('refuses a full target group unless ignoreCapacity is set', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		for (let index = 0; index < 10; index += 1) {
			await seedProfile(t, `guide-${index}`);
			await t
				.withIdentity({ subject: `guide-${index}` })
				.mutation(api.clubs.createClub, { name: `Lisbon ${index}`, locationLongitude: -9.14 });
		}
		await seedProfile(t, 'guide-tokyo');
		const tokyo = await t
			.withIdentity({ subject: 'guide-tokyo' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Club', locationLongitude: 139 });
		const lisbonGroupId = await t.run(async (ctx) => {
			const club = await ctx.db
				.query('clubs')
				.filter((q) => q.eq(q.field('name'), 'Lisbon 0'))
				.first();
			return club!.cocGroupId!;
		});

		await expect(
			t.mutation(internal.clubs.moveClubToCocGroup, {
				clubId: tokyo.clubId,
				targetCocGroupId: lisbonGroupId
			})
		).rejects.toThrow(/is full/);

		const result = await t.mutation(internal.clubs.moveClubToCocGroup, {
			clubId: tokyo.clubId,
			targetCocGroupId: lisbonGroupId,
			ignoreCapacity: true
		});
		expect(result.toCocGroupId).toBe(lisbonGroupId);
		expect(result.sourceAbandoned).toBe(true);
	});
});

describe('clubs.setCocSupport (CL-826)', () => {
	const activeCocGroupIds = (t: ReturnType<typeof convexTest>, profileId: Id<'profiles'>) =>
		t.run(async (ctx: MutationCtx) => {
			const memberships = await ctx.db
				.query('clubMembers')
				.withIndex('by_profile', (q) => q.eq('profileId', profileId))
				.collect();
			const ids: Id<'clubs'>[] = [];
			for (const membership of memberships) {
				if (membership.leftAt) continue;
				const club = await ctx.db.get(membership.clubId);
				if (club?.kind === 'coc') ids.push(club._id);
			}
			return ids.sort();
		});

	const groupOf = async (t: ReturnType<typeof convexTest>, clubId: Id<'clubs'>) =>
		(await t.run((ctx) => ctx.db.get(clubId)))!.cocGroupId!;

	it('joins every open group as a Guide, then every new group, and is idempotent', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');
		await seedProfile(t, 'guide-c');
		const support = await seedProfile(t, 'support');

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const tokyo = await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Club', locationLongitude: 139 });
		const lisbonGroupId = await groupOf(t, lisbon.clubId);
		const tokyoGroupId = await groupOf(t, tokyo.clubId);

		const first = await t.mutation(internal.clubs.setCocSupport, {
			profileId: support,
			enabled: true
		});
		expect(first).toMatchObject({ enabled: true, groups: 2, joined: 2 });
		expect(await activeCocGroupIds(t, support)).toEqual([lisbonGroupId, tokyoGroupId].sort());

		const guideRoleId = await t.run(async (ctx: MutationCtx) => {
			const role = await ctx.db
				.query('clubRoles')
				.withIndex('by_key', (q) => q.eq('key', 'guide'))
				.unique();
			return role!._id;
		});
		const supportMembership = await t.run((ctx) =>
			ctx.db
				.query('clubMembers')
				.withIndex('by_club_and_profile', (q) =>
					q.eq('clubId', lisbonGroupId).eq('profileId', support)
				)
				.first()
		);
		expect(supportMembership?.roleId).toBe(guideRoleId);

		const again = await t.mutation(internal.clubs.setCocSupport, {
			profileId: support,
			enabled: true
		});
		expect(again.joined).toBe(0);

		// A club far from both existing groups gets a brand new group, which includes support.
		const seattle = await t
			.withIdentity({ subject: 'guide-c' })
			.mutation(api.clubs.createClub, { name: 'Seattle Club', locationLongitude: -122.3 });
		const seattleGroupId = await groupOf(t, seattle.clubId);
		expect([lisbonGroupId, tokyoGroupId]).not.toContain(seattleGroupId);
		expect(await activeCocGroupIds(t, support)).toEqual(
			[lisbonGroupId, tokyoGroupId, seattleGroupId].sort()
		);
	});

	it('does not keep an emptied group alive when its last club moves out', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');
		const support = await seedProfile(t, 'support');
		await t.mutation(internal.clubs.setCocSupport, { profileId: support, enabled: true });

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const tokyo = await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Club', locationLongitude: 139 });
		const lisbonGroupId = await groupOf(t, lisbon.clubId);
		const tokyoGroupId = await groupOf(t, tokyo.clubId);
		await t.run((ctx) => ctx.db.patch(support, { activeClubId: tokyoGroupId }));

		const result = await t.mutation(internal.clubs.moveClubToCocGroup, {
			clubId: tokyo.clubId,
			targetCocGroupId: lisbonGroupId
		});
		expect(result.sourceAbandoned).toBe(true);
		expect(await activeCocGroupIds(t, support)).toEqual([lisbonGroupId]);
		expect((await t.run((ctx) => ctx.db.get(support)))?.activeClubId).toBe(lisbonGroupId);
	});

	it('stays in every group when a club they guide is moved', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		await seedProfile(t, 'guide-b');
		const support = await seedProfile(t, 'support');

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		// Support founds a Tokyo club; guide-b's second Tokyo club keeps the Tokyo group in use.
		const supportClub = await t
			.withIdentity({ subject: 'support' })
			.mutation(api.clubs.createClub, { name: 'Support Tokyo', locationLongitude: 139 });
		await t
			.withIdentity({ subject: 'guide-b' })
			.mutation(api.clubs.createClub, { name: 'Tokyo Club', locationLongitude: 139 });
		await t.mutation(internal.clubs.setCocSupport, { profileId: support, enabled: true });
		const lisbonGroupId = await groupOf(t, lisbon.clubId);
		const tokyoGroupId = await groupOf(t, supportClub.clubId);

		const result = await t.mutation(internal.clubs.moveClubToCocGroup, {
			clubId: supportClub.clubId,
			targetCocGroupId: lisbonGroupId
		});
		expect(result).toMatchObject({ guidesRemovedFromSource: 0, sourceAbandoned: false });
		expect(await activeCocGroupIds(t, support)).toEqual([lisbonGroupId, tokyoGroupId].sort());

		// They're in Tokyo only as support now, so undoing support takes them out of it.
		const off = await t.mutation(internal.clubs.setCocSupport, {
			profileId: support,
			enabled: false
		});
		expect(off.left).toBe(1);
		expect(await activeCocGroupIds(t, support)).toEqual([lisbonGroupId]);
	});

	it('disabling leaves every group except ones where they guide a member club', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		const support = await seedProfile(t, 'support');

		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const supportClub = await t
			.withIdentity({ subject: 'support' })
			.mutation(api.clubs.createClub, { name: 'Support Tokyo', locationLongitude: 139 });
		const lisbonGroupId = await groupOf(t, lisbon.clubId);
		const tokyoGroupId = await groupOf(t, supportClub.clubId);

		await t.mutation(internal.clubs.setCocSupport, { profileId: support, enabled: true });
		await t.run((ctx) => ctx.db.patch(support, { activeClubId: lisbonGroupId }));

		const result = await t.mutation(internal.clubs.setCocSupport, {
			profileId: support,
			enabled: false
		});
		expect(result).toMatchObject({ enabled: false, left: 1 });
		expect(await activeCocGroupIds(t, support)).toEqual([tokyoGroupId]);
		const profile = await t.run((ctx) => ctx.db.get(support));
		expect(profile?.cocSupport).toBeUndefined();
		expect(profile?.activeClubId).toBeUndefined();

		// New groups no longer pick them up.
		await seedProfile(t, 'guide-c');
		const seattle = await t
			.withIdentity({ subject: 'guide-c' })
			.mutation(api.clubs.createClub, { name: 'Seattle Club', locationLongitude: -122.3 });
		expect(await activeCocGroupIds(t, support)).not.toContain(await groupOf(t, seattle.clubId));
	});

	it('does not make support staff application reviewers', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		const guideA = await seedProfile(t, 'guide-a');
		const support = await seedProfile(t, 'support');
		await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		await t.mutation(internal.clubs.setCocSupport, { profileId: support, enabled: true });

		const eligible = await t.run((ctx: MutationCtx) => listEligibleGuideProfileIds(ctx));
		expect(eligible).toContain(guideA);
		expect(eligible).not.toContain(support);
	});

	it('leaves memberships it did not grant alone', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		const formerGuide = await seedProfile(t, 'former-guide');
		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const lisbonGroupId = await groupOf(t, lisbon.clubId);
		const roleIds = await t.run(async (ctx: MutationCtx) => {
			const guide = await ctx.db
				.query('clubRoles')
				.withIndex('by_key', (q) => q.eq('key', 'guide'))
				.unique();
			const learner = await ctx.db
				.query('clubRoles')
				.withIndex('by_key', (q) => q.eq('key', 'learner'))
				.unique();
			return { guide: guide!._id, learner: learner!._id };
		});
		// Someone already in the group on their own (e.g. a former club Guide who stayed).
		await t.run((ctx: MutationCtx) =>
			ctx.db.insert('clubMembers', {
				clubId: lisbonGroupId,
				profileId: formerGuide,
				roleId: roleIds.guide,
				createdAt: Date.now()
			})
		);

		// Disabling a profile that was never support staff changes nothing.
		const noop = await t.mutation(internal.clubs.setCocSupport, {
			profileId: formerGuide,
			enabled: false
		});
		expect(noop.left).toBe(0);
		expect(await activeCocGroupIds(t, formerGuide)).toEqual([lisbonGroupId]);

		// On then off: the membership they already had survives.
		await t.mutation(internal.clubs.setCocSupport, { profileId: formerGuide, enabled: true });
		const off = await t.mutation(internal.clubs.setCocSupport, {
			profileId: formerGuide,
			enabled: false
		});
		expect(off.left).toBe(0);
		expect(await activeCocGroupIds(t, formerGuide)).toEqual([lisbonGroupId]);
	});

	it('promotes a Learner row it finds to Guide instead of adding a second row', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		await seedProfile(t, 'guide-a');
		const support = await seedProfile(t, 'support');
		const lisbon = await t
			.withIdentity({ subject: 'guide-a' })
			.mutation(api.clubs.createClub, { name: 'Lisbon Club', locationLongitude: -9.14 });
		const lisbonGroupId = await groupOf(t, lisbon.clubId);
		const { learner, guide } = await t.run(async (ctx: MutationCtx) => ({
			learner: (await ctx.db
				.query('clubRoles')
				.withIndex('by_key', (q) => q.eq('key', 'learner'))
				.unique())!._id,
			guide: (await ctx.db
				.query('clubRoles')
				.withIndex('by_key', (q) => q.eq('key', 'guide'))
				.unique())!._id
		}));
		await t.run((ctx: MutationCtx) =>
			ctx.db.insert('clubMembers', {
				clubId: lisbonGroupId,
				profileId: support,
				roleId: learner,
				createdAt: Date.now()
			})
		);

		await t.mutation(internal.clubs.setCocSupport, { profileId: support, enabled: true });
		const rows = await t.run((ctx: MutationCtx) =>
			ctx.db
				.query('clubMembers')
				.withIndex('by_club_and_profile', (q) =>
					q.eq('clubId', lisbonGroupId).eq('profileId', support)
				)
				.collect()
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].roleId).toBe(guide);
	});

	it('refuses child accounts', async () => {
		const t = convexTest(schema, modules);
		await seedRoles(t);
		const parent = await seedProfile(t, 'parent');
		const child = await t.run((ctx) =>
			ctx.db.insert('profiles', {
				authUserId: 'child',
				isVerified: true,
				firstLoginCompleted: false,
				parentProfileId: parent,
				updatedAt: Date.now()
			})
		);
		await expect(
			t.mutation(internal.clubs.setCocSupport, { profileId: child, enabled: true })
		).rejects.toThrow(/Child accounts/);
	});
});
