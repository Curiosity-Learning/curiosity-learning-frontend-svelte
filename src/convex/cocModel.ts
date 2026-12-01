import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { getClubRoleByKey, getMembershipByProfileId } from './permissions';
import { ensureClubRoom } from './chatModel';

// Club of Clubs (CoC) assignment (CL-707, PRD 6.10 + 5.3).
//
// A CoC group is itself a `clubs` row (kind: 'coc') so it gets chat/sessions/projects/
// attendance "for free" by just being a club. A Curiosity Club (kind: 'curiosity') points at
// its assigned CoC group via `cocGroupId`; the assignment is made once, at launch, and is
// permanent for v1 (a Guide can still leave the CoC through the normal leave-club path —
// that's an accepted v1 gap, see clubs.ts leaveClub).
//
// v1 matching is timezone-only. PRD 6.10.2 also calls for "diversity of origin" — that's out
// of scope here (CL-736 will do richer group modeling) and deliberately not implemented.

const COC_GROUP_CAPACITY = 10;
const COC_TIMEZONE_TOLERANCE_HOURS = 3;
const HOURS_PER_TIMEZONE_SLICE = 15;

// Approximate UTC offset (in whole hours) from longitude: each 15 degrees of longitude is
// roughly one timezone hour. Clubs without coordinates (no location set, or an application
// that skipped it) get offset 0 rather than blocking assignment.
export const approximateTimezoneOffsetFromLongitude = (longitude: number | undefined): number => {
	if (longitude === undefined) {
		return 0;
	}
	return Math.round(longitude / HOURS_PER_TIMEZONE_SLICE);
};

const countMemberClubs = async (ctx: MutationCtx, cocGroupId: Id<'clubs'>) => {
	const memberClubs = await ctx.db
		.query('clubs')
		.withIndex('by_coc_group', (q) => q.eq('cocGroupId', cocGroupId))
		.collect();
	return memberClubs.length;
};

// CL-826: Club of Clubs support staff (profiles.cocSupport). They are Guide members of every
// open Club of Clubs, so they never decide whether a group is still in use (see
// moveClubToCocGroup) and are never moved between groups along with a club.
const listCocSupportProfileIds = async (ctx: MutationCtx) => {
	const supportProfiles = await ctx.db
		.query('profiles')
		.withIndex('by_coc_support', (q) => q.eq('cocSupport', true))
		.collect();
	return supportProfiles.map((profile) => profile._id);
};

const listOpenCocGroups = async (ctx: MutationCtx) => {
	const cocGroups = await ctx.db
		.query('clubs')
		.withIndex('by_kind', (q) => q.eq('kind', 'coc'))
		.collect();
	return cocGroups.filter((group) => !group.abandonedAt);
};

const requireGuideRole = async (ctx: MutationCtx) => {
	const guideRole = await getClubRoleByKey(ctx, 'guide');
	if (!guideRole) {
		throw new Error('Default role guide is not configured');
	}
	return guideRole;
};

const findCompatibleCocGroup = async (
	ctx: MutationCtx,
	timezoneOffset: number
): Promise<Doc<'clubs'> | null> => {
	const cocClubs = await ctx.db
		.query('clubs')
		.withIndex('by_kind', (q) => q.eq('kind', 'coc'))
		.collect();

	const timezoneCompatible = cocClubs.filter((cocClub) => {
		if (cocClub.abandonedAt) return false;
		if (cocClub.timezoneOffset === undefined) return false;
		return Math.abs(cocClub.timezoneOffset - timezoneOffset) <= COC_TIMEZONE_TOLERANCE_HOURS;
	});

	// Capacity counts are independent per candidate — batch them instead of counting (and
	// early-exiting) one at a time. The original selection order/first-match semantics are
	// preserved by scanning `timezoneCompatible` afterward in the same order.
	const memberCounts = await Promise.all(
		timezoneCompatible.map((cocClub) => countMemberClubs(ctx, cocClub._id))
	);

	for (let index = 0; index < timezoneCompatible.length; index += 1) {
		if (memberCounts[index] < COC_GROUP_CAPACITY) {
			return timezoneCompatible[index];
		}
	}

	return null;
};

const nextCocGroupNumber = async (ctx: MutationCtx) => {
	const cocClubs = await ctx.db
		.query('clubs')
		.withIndex('by_kind', (q) => q.eq('kind', 'coc'))
		.collect();
	return cocClubs.length + 1;
};

const createCocGroup = async (
	ctx: MutationCtx,
	timezoneOffset: number,
	createdByProfileId: Id<'profiles'>
) => {
	const now = Date.now();
	const groupNumber = await nextCocGroupNumber(ctx);
	const cocGroupId = await ctx.db.insert('clubs', {
		name: `Club of Clubs — Group ${groupNumber}`,
		description:
			'A peer support group for Guides: chat, share sessions/projects, and support each other in running your Curiosity Clubs.',
		// CoC groups are never on the public map/club page and never join-by-code discoverable
		// (PRD 6.10): they're an internal Guide support structure, not something learners find.
		discoverable: false,
		kind: 'coc',
		timezoneOffset,
		createdByProfileId,
		createdAt: now,
		updatedAt: now
	});
	await ensureClubRoom(ctx, cocGroupId);
	const created = await ctx.db.get(cocGroupId);
	if (!created) {
		throw new Error('Failed to create Club of Clubs group');
	}

	const supportProfileIds = await listCocSupportProfileIds(ctx);
	if (supportProfileIds.length) {
		const guideRole = await requireGuideRole(ctx);
		for (const profileId of supportProfileIds) {
			await addGuideToCocGroup(ctx, cocGroupId, profileId, guideRole._id, now, {
				grantedByCocSupport: true
			});
		}
	}
	return created;
};

// Adds every active Guide of `club` as a guide-role member of `cocGroup`, if not already a
// member. Used both at launch (assignClubToCocGroup) and idempotently is safe to call again.
const addClubGuidesToCocGroup = async (
	ctx: MutationCtx,
	club: Doc<'clubs'>,
	cocGroup: Doc<'clubs'>
) => {
	const guideRole = await getClubRoleByKey(ctx, 'guide');
	if (!guideRole) {
		throw new Error('Default role guide is not configured');
	}

	const members = await ctx.db
		.query('clubMembers')
		.withIndex('by_club', (q) => q.eq('clubId', club._id))
		.collect();
	const activeGuideMemberships = members.filter(
		(member) => !member.leftAt && member.roleId === guideRole._id
	);

	if (!activeGuideMemberships.length) {
		return;
	}

	await ensureClubRoom(ctx, cocGroup._id);
	const now = Date.now();

	for (const membership of activeGuideMemberships) {
		await addGuideToCocGroup(ctx, cocGroup._id, membership.profileId, guideRole._id, now);
	}
};

// Adds a single profile as a guide-role member of a CoC group, if not already an active member.
// Shared by launch-time assignment and the later promote-to-guide path.
export const addGuideToCocGroup = async (
	ctx: MutationCtx,
	cocGroupId: Id<'clubs'>,
	profileId: Id<'profiles'>,
	guideRoleId: Id<'clubRoles'>,
	now: number = Date.now(),
	options: { grantedByCocSupport?: boolean } = {}
) => {
	const existingMembership = await getMembershipByProfileId(ctx, cocGroupId, profileId);
	if (existingMembership) {
		// A support-only row becomes an ordinary one once they're here as a club's Guide.
		if (existingMembership.grantedByCocSupport && !options.grantedByCocSupport) {
			await ctx.db.patch(existingMembership._id, { grantedByCocSupport: undefined });
		}
		return false;
	}

	const profile = await ctx.db.get(profileId);
	await ensureClubRoom(ctx, cocGroupId);
	await ctx.db.insert('clubMembers', {
		clubId: cocGroupId,
		profileId,
		roleId: guideRoleId,
		firstName: profile?.firstName,
		lastName: profile?.lastName,
		username: profile?.username,
		coverPhotoUrl: profile?.coverPhotoUrl,
		...(options.grantedByCocSupport ? { grantedByCocSupport: true } : {}),
		createdAt: now
	});
	return true;
};

// Called once, at club launch (createClub / createClubFromApplication). Finds a compatible CoC
// group (same-ish timezone, under capacity) or creates a new one, links the new club to it via
// `cocGroupId`, and adds all of the new club's Guides (normally just the creator at this point)
// as guide members of the CoC group.
export const assignClubToCocGroup = async (
	ctx: MutationCtx,
	club: Doc<'clubs'>,
	createdByProfileId: Id<'profiles'>
) => {
	const timezoneOffset = approximateTimezoneOffsetFromLongitude(club.locationLongitude);

	let cocGroup = await findCompatibleCocGroup(ctx, timezoneOffset);
	if (!cocGroup) {
		cocGroup = await createCocGroup(ctx, timezoneOffset, createdByProfileId);
	}

	await ctx.db.patch(club._id, { cocGroupId: cocGroup._id, updatedAt: Date.now() });
	const patchedClub = await ctx.db.get(club._id);
	if (!patchedClub) {
		throw new Error('Club not found after CoC assignment');
	}

	await addClubGuidesToCocGroup(ctx, patchedClub, cocGroup);

	return cocGroup;
};

// Called when someone becomes a Guide of an already-launched curiosity club (promoteMember — the
// only path to Guide besides club creation itself; guide invite codes were removed, see CL-714
// follow-up). If the club has a CoC group assigned, adds them as a guide member of it too (no-op
// if they're already a member).
export const addNewGuideToClubsCocGroup = async (
	ctx: MutationCtx,
	club: Doc<'clubs'>,
	profileId: Id<'profiles'>
) => {
	if (!club.cocGroupId) {
		return;
	}
	const cocGroup = await ctx.db.get(club.cocGroupId);
	if (!cocGroup || cocGroup.abandonedAt) {
		return;
	}

	const guideRole = await getClubRoleByKey(ctx, 'guide');
	if (!guideRole) {
		throw new Error('Default role guide is not configured');
	}

	await addGuideToCocGroup(ctx, cocGroup._id, profileId, guideRole._id);
};

// Ops-only: moves an already-launched Curiosity Club into a different CoC group (e.g. to merge a
// singleton group into a fuller one when timezone-only matching left a Guide alone). Not exposed
// to any UI; run via `npx convex run clubs:moveClubToCocGroup` (see clubs.ts).
//
// - The club's active Guides join the target group (idempotent, same helper as launch).
// - Their membership in the source group is closed (leftAt) unless they still guide another club
//   that remains in the source group. `activeClubId` pointing at the source group is repointed
//   at the target so nobody is left "in" a group they no longer belong to.
// - If the source group is left with no member clubs and no active members, it is marked
//   abandoned (same semantics as an abandoned club: hidden from matching, history kept).
export const moveClubToCocGroup = async (
	ctx: MutationCtx,
	clubId: Id<'clubs'>,
	targetCocGroupId: Id<'clubs'>,
	options: { ignoreCapacity?: boolean } = {}
) => {
	const club = await ctx.db.get(clubId);
	if (!club || club.kind === 'coc') {
		throw new Error('Club not found or is not a Curiosity Club');
	}
	const target = await ctx.db.get(targetCocGroupId);
	if (!target || target.kind !== 'coc') {
		throw new Error('Target is not a Club of Clubs group');
	}
	if (target.abandonedAt) {
		throw new Error('Target Club of Clubs group is abandoned');
	}
	const sourceGroupId = club.cocGroupId;
	if (sourceGroupId === target._id) {
		throw new Error('Club is already in the target Club of Clubs group');
	}
	// The cap is for auto-assignment; an operator may knowingly overfill a group.
	if (!options.ignoreCapacity && (await countMemberClubs(ctx, target._id)) >= COC_GROUP_CAPACITY) {
		throw new Error('Target Club of Clubs group is full');
	}

	const guideRole = await getClubRoleByKey(ctx, 'guide');
	if (!guideRole) {
		throw new Error('Default role guide is not configured');
	}

	const now = Date.now();
	await ctx.db.patch(club._id, { cocGroupId: target._id, updatedAt: now });
	const movedClub = await ctx.db.get(club._id);
	if (!movedClub) {
		throw new Error('Club not found after CoC reassignment');
	}
	await addClubGuidesToCocGroup(ctx, movedClub, target);

	const clubMembers = await ctx.db
		.query('clubMembers')
		.withIndex('by_club', (q) => q.eq('clubId', club._id))
		.collect();
	const guideProfileIds = clubMembers
		.filter((member) => !member.leftAt && member.roleId === guideRole._id)
		.map((member) => member.profileId);
	const supportProfileIds = new Set<Id<'profiles'>>(await listCocSupportProfileIds(ctx));

	let guidesRemovedFromSource = 0;
	let sourceAbandoned = false;

	if (sourceGroupId) {
		const remainingSourceClubs = await ctx.db
			.query('clubs')
			.withIndex('by_coc_group', (q) => q.eq('cocGroupId', sourceGroupId))
			.collect();

		for (const profileId of guideProfileIds) {
			const stillGuidesSourceClub = (
				await Promise.all(
					remainingSourceClubs.map(async (remaining) => {
						const membership = await getMembershipByProfileId(ctx, remaining._id, profileId);
						return membership?.roleId === guideRole._id;
					})
				)
			).some(Boolean);
			if (stillGuidesSourceClub) {
				continue;
			}

			const sourceMembership = await getMembershipByProfileId(ctx, sourceGroupId, profileId);
			// Support staff stay in every group; from now on they're here only as support.
			if (supportProfileIds.has(profileId)) {
				if (sourceMembership && !sourceMembership.grantedByCocSupport) {
					await ctx.db.patch(sourceMembership._id, { grantedByCocSupport: true });
				}
				continue;
			}
			if (sourceMembership) {
				await ctx.db.patch(sourceMembership._id, { leftAt: now });
				guidesRemovedFromSource += 1;
			}
			const profile = await ctx.db.get(profileId);
			if (profile?.activeClubId === sourceGroupId) {
				await ctx.db.patch(profile._id, { activeClubId: target._id, updatedAt: now });
			}
		}

		if (remainingSourceClubs.length === 0) {
			const sourceMembers = await ctx.db
				.query('clubMembers')
				.withIndex('by_club', (q) => q.eq('clubId', sourceGroupId))
				.collect();
			const activeSourceMembers = sourceMembers.filter((member) => !member.leftAt);
			const hasActiveMembers = activeSourceMembers.some(
				(member) => !supportProfileIds.has(member.profileId)
			);
			if (!hasActiveMembers) {
				await ctx.db.patch(sourceGroupId, {
					abandonedAt: now,
					discoverable: false,
					updatedAt: now
				});
				sourceAbandoned = true;
				// Only support staff are left: close their memberships too, so an abandoned group
				// doesn't linger in their club list.
				for (const member of activeSourceMembers) {
					await ctx.db.patch(member._id, { leftAt: now });
					const profile = await ctx.db.get(member.profileId);
					if (profile?.activeClubId === sourceGroupId) {
						const inTarget = await getMembershipByProfileId(ctx, target._id, profile._id);
						await ctx.db.patch(profile._id, {
							activeClubId: inTarget ? target._id : undefined,
							updatedAt: now
						});
					}
				}
			}
		}
	}

	return {
		clubId: club._id,
		clubName: club.name,
		fromCocGroupId: sourceGroupId ?? null,
		toCocGroupId: target._id,
		guidesAddedToTarget: guideProfileIds.length,
		guidesRemovedFromSource,
		sourceAbandoned
	};
};

// CL-826, ops-only: makes `profileId` Club of Clubs support staff (or stops it). Run via
// `npx convex run clubs:setCocSupport '{"profileId": "...", "enabled": true}'`.
//
// - enabled: sets profiles.cocSupport and adds them as a Guide to every open Club of Clubs they
//   aren't already in (rows marked grantedByCocSupport). A Learner row they already hold in a
//   group is promoted to Guide. New groups pick them up in createCocGroup. Safe to run again.
// - disabled: clears the flag and closes only the rows support created, keeping any group where
//   they also guide a member club. A no-op for a profile that isn't support staff, so it can
//   never take away membership someone holds for another reason.
export const setCocSupport = async (
	ctx: MutationCtx,
	profileId: Id<'profiles'>,
	enabled: boolean
) => {
	const profile = await ctx.db.get(profileId);
	if (!profile) {
		throw new Error('Profile not found');
	}
	if (profile.parentProfileId) {
		throw new Error('Child accounts cannot be Club of Clubs support');
	}

	const now = Date.now();
	const guideRole = await requireGuideRole(ctx);
	const cocGroups = await listOpenCocGroups(ctx);

	if (enabled) {
		await ctx.db.patch(profileId, { cocSupport: true, updatedAt: now });
		let joined = 0;
		for (const group of cocGroups) {
			const existing = await getMembershipByProfileId(ctx, group._id, profileId);
			if (existing) {
				if (existing.roleId !== guideRole._id) {
					// The Guide role comes from support, so undoing support closes this row.
					await ctx.db.patch(existing._id, { roleId: guideRole._id, grantedByCocSupport: true });
				}
				continue;
			}
			await addGuideToCocGroup(ctx, group._id, profileId, guideRole._id, now, {
				grantedByCocSupport: true
			});
			joined += 1;
		}
		return { enabled: true, groups: cocGroups.length, joined, left: 0 };
	}

	if (!profile.cocSupport) {
		return { enabled: false, groups: cocGroups.length, joined: 0, left: 0 };
	}
	await ctx.db.patch(profileId, { cocSupport: undefined, updatedAt: now });
	let left = 0;
	let activeClubCleared = false;
	for (const group of cocGroups) {
		const membership = await getMembershipByProfileId(ctx, group._id, profileId);
		if (!membership?.grantedByCocSupport) {
			continue;
		}
		const memberClubs = await ctx.db
			.query('clubs')
			.withIndex('by_coc_group', (q) => q.eq('cocGroupId', group._id))
			.collect();
		const guidesMemberClub = (
			await Promise.all(
				memberClubs.map(async (club) => {
					const clubMembership = await getMembershipByProfileId(ctx, club._id, profileId);
					return clubMembership?.roleId === guideRole._id;
				})
			)
		).some(Boolean);
		if (guidesMemberClub) {
			// They'd be here as a normal Guide anyway: keep the row, as an ordinary membership.
			await ctx.db.patch(membership._id, { grantedByCocSupport: undefined });
			continue;
		}
		await ctx.db.patch(membership._id, { leftAt: now });
		left += 1;
		if (profile.activeClubId === group._id) {
			activeClubCleared = true;
		}
	}
	if (activeClubCleared) {
		await ctx.db.patch(profileId, { activeClubId: undefined, updatedAt: now });
	}
	return { enabled: false, groups: cocGroups.length, joined: 0, left };
};
