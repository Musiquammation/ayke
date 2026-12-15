import RAPIER from '@dimforge/rapier2d-compat';

/* -------------------------------------------------------------------------- */
/* Rally physics: a thin Rapier (2D) wrapper.                                 */
/*                                                                            */
/* The world holds:                                                           */
/*  - one parentless collider per platform (moving platforms are teleported   */
/*    onto their analytic trajectory by setTime),                             */
/*  - one sensor per item box,                                                */
/*  - nothing else: players and hazards are boxes swept through the level    */
/*    with shape casts (one axis at a time, so they slide along the walls).   */
/*                                                                            */
/* The Rapier world is NOT part of the shared state: everything it answers is */
/* a pure function of the positions given by the game and of the level time, */
/* so snapshot loads and rollbacks are always safe.                           */
/*                                                                            */
/* World units are pixels, y points down.                                     */
/* -------------------------------------------------------------------------- */

let rapierReady: Promise<void> | null = null;
let rapierLoaded = false;

/** Load Rapier's WASM module once. */
export function ensureRapier() {
	if (!rapierReady)
		rapierReady = RAPIER.init().then(() => { rapierLoaded = true; });
	return rapierReady;
}

/** True once Rapier can be used synchronously. */
export function isRapierReady() {
	return rapierLoaded;
}

/** Rapier interaction groups: 16 bits of membership, 16 bits of filter. */
function groups(membership: number, filter: number) {
	return (membership << 16) | filter;
}

const GROUP_LEVEL = 1 << 0;
const GROUP_MOVER = 1 << 1;
const GROUP_BOX = 1 << 2;

/** Gap kept between a moving box and the obstacles. */
const OFFSET = 0.2;
/** A surface closer than this to a mover counts as touched. */
const PROBE = 2;
/** Probes are slightly narrower than the mover, so a wall is never seen as a floor (and so on). */
const PROBE_INSET = 1;
const DEPENETRATION_PASSES = 4;
/** Obstacles grazed by a sweep (normal not facing the motion) are skipped this many times at most. */
const SWEEP_RETRIES = 4;

export interface PhysicsPlatform {
	x: number; // center at time 0 (or rest position of a moving platform)
	y: number;
	w: number;
	h: number;
	move?: { ax: number; ay: number; period: number; phase: number };
}

/** Size of a body moved through the level. */
export interface MoverSize {
	w: number;
	h: number;
}

/** Platforms touched by a mover, by side (platform indices). */
export interface Touching {
	floor: number[];
	ceiling: number[];
	left: number[];
	right: number[];
}

/** One obstacle met during a move. The normal points from the obstacle toward the mover. */
export interface MoveContact {
	platform: number;
	nx: number;
	ny: number;
}

export interface MoveResult {
	x: number;
	y: number;
	contacts: MoveContact[];
}

export const NO_TOUCH: Readonly<Touching> = Object.freeze({
	floor: [], ceiling: [], left: [], right: [],
}) as Readonly<Touching>;

/** Position of a platform at time t (sinusoidal motion, or fixed). */
export function platformPositionAt(def: PhysicsPlatform, t: number) {
	const m = def.move;
	if (!m) return { x: def.x, y: def.y, vx: 0, vy: 0 };
	const w = (2 * Math.PI) / m.period;
	const a = w * t + 2 * Math.PI * m.phase;
	return {
		x: def.x + m.ax * Math.sin(a),
		y: def.y + m.ay * Math.sin(a),
		vx: m.ax * w * Math.cos(a),
		vy: m.ay * w * Math.cos(a),
	};
}

interface Mover {
	readonly size: MoverSize;
	readonly shape: RAPIER.Cuboid;
	readonly floorProbe: RAPIER.Cuboid;
	readonly ceilingProbe: RAPIER.Cuboid;
	readonly sideProbe: RAPIER.Cuboid;
}

export class RallyPhysics {
	private readonly world: RAPIER.World;
	private readonly platformColliders: RAPIER.Collider[] = [];
	/** Collider handle -> platform index. */
	private readonly platformOf = new Map<number, number>();
	/** Collider handle -> item box index. */
	private readonly boxOf = new Map<number, number>();
	/** Current center of every platform (moving ones follow setTime). */
	private readonly positions: { x: number; y: number }[];
	private readonly movers = new Map<string, Mover>();
	private readonly hasMovingPlatforms: boolean;
	private time = 0;

	private readonly levelFilter = groups(GROUP_MOVER, GROUP_LEVEL);
	private readonly boxFilter = groups(GROUP_MOVER, GROUP_BOX);
	private readonly queryFlags = RAPIER.QueryFilterFlags.EXCLUDE_SENSORS;

	/** `ensureRapier()` must have been awaited before. */
	constructor(
		readonly platforms: readonly PhysicsPlatform[],
		boxes: readonly { x: number; y: number }[],
		boxSize: number,
		time: number,
	) {
		this.world = new RAPIER.World({ x: 0, y: 0 });
		this.positions = platforms.map(p => ({ x: p.x, y: p.y }));
		this.hasMovingPlatforms = platforms.some(p => !!p.move);

		platforms.forEach((p, i) => {
			const collider = this.world.createCollider(
				RAPIER.ColliderDesc.cuboid(p.w / 2, p.h / 2)
					.setTranslation(p.x, p.y)
					.setFriction(0)
					.setRestitution(0)
					.setCollisionGroups(groups(GROUP_LEVEL, 0xffff)),
			);
			this.platformColliders.push(collider);
			this.platformOf.set(collider.handle, i);
		});

		boxes.forEach((b, i) => {
			const collider = this.world.createCollider(
				RAPIER.ColliderDesc.cuboid(boxSize / 2, boxSize / 2)
					.setTranslation(b.x, b.y)
					.setSensor(true)
					.setCollisionGroups(groups(GROUP_BOX, 0xffff)),
			);
			this.boxOf.set(collider.handle, i);
		});

		this.setTime(time, true);
	}

	/** Free the WASM memory of the world. */
	dispose() {
		this.world.free();
	}

	/* ---------------------------------------------------------------------- */
	/* Platforms                                                              */
	/* ---------------------------------------------------------------------- */

	/** Put the moving platforms where they are at time t, then refresh Rapier's acceleration structures. */
	setTime(t: number, force = false) {
		if (!force && t === this.time) return;
		this.time = t;
		if (!this.hasMovingPlatforms && !force) return;
		this.platforms.forEach((def, i) => {
			if (!def.move) return;
			const s = platformPositionAt(def, t);
			this.positions[i].x = s.x;
			this.positions[i].y = s.y;
			this.platformColliders[i].setTranslation({ x: s.x, y: s.y });
		});
		// Nothing is dynamic: a step only updates the broad phase used by the queries.
		this.world.step();
	}

	getTime() {
		return this.time;
	}

	/** Current center of a platform. */
	platformPosition(index: number): { x: number; y: number } {
		return this.positions[index];
	}

	/** Current rectangle of a platform (center coordinates). */
	platformRect(index: number) {
		const p = this.positions[index];
		const def = this.platforms[index];
		return { x: p.x, y: p.y, w: def.w, h: def.h };
	}

	isMoving(index: number) {
		return !!this.platforms[index]?.move;
	}

	/* ---------------------------------------------------------------------- */
	/* Movers                                                                 */
	/* ---------------------------------------------------------------------- */

	private mover(size: MoverSize): Mover {
		const key = `${size.w}x${size.h}`;
		let mover = this.movers.get(key);
		if (!mover) {
			const hw = size.w / 2, hh = size.h / 2;
			mover = {
				size,
				shape: new RAPIER.Cuboid(hw, hh),
				floorProbe: new RAPIER.Cuboid(Math.max(0.5, hw - PROBE_INSET), PROBE / 2),
				ceilingProbe: new RAPIER.Cuboid(Math.max(0.5, hw - PROBE_INSET), PROBE / 2),
				sideProbe: new RAPIER.Cuboid(PROBE / 2, Math.max(0.5, hh - PROBE_INSET)),
			};
			this.movers.set(key, mover);
		}
		return mover;
	}

	private platformIndex(collider: RAPIER.Collider | null): number {
		return collider ? this.platformOf.get(collider.handle) ?? -1 : -1;
	}

	/**
	 * Move a body of the given size from (x, y) by (dx, dy): horizontally, then
	 * vertically, each time stopping before the first platform, so the body
	 * slides along walls, floors and ceilings. `exclude` is a platform ignored
	 * by this move (a carrier).
	 */
	move(size: MoverSize, x: number, y: number, dx: number, dy: number, exclude = -1): MoveResult {
		const mover = this.mover(size);
		const contacts: MoveContact[] = [];
		if (dx !== 0) {
			const hit = this.sweepAxis(mover, x, y, Math.sign(dx), 0, Math.abs(dx), exclude);
			x += Math.sign(dx) * hit.distance;
			if (hit.platform >= 0) contacts.push({ platform: hit.platform, nx: -Math.sign(dx), ny: 0 });
		}
		if (dy !== 0) {
			const hit = this.sweepAxis(mover, x, y, 0, Math.sign(dy), Math.abs(dy), exclude);
			y += Math.sign(dy) * hit.distance;
			if (hit.platform >= 0) contacts.push({ platform: hit.platform, nx: 0, ny: -Math.sign(dy) });
		}
		return { x, y, contacts };
	}

	/** Cast a shape along a unit axis: how far it can go, and the platform that stops it (-1: none). */
	private sweepAxis(
		mover: Mover, x: number, y: number,
		ux: number, uy: number, length: number, exclude: number,
	): { distance: number; platform: number } {
		const skipped = new Set<number>();
		if (exclude >= 0) skipped.add(exclude);
		for (let attempt = 0; attempt <= SWEEP_RETRIES; attempt++) {
			const hit = this.world.castShape(
				{ x, y }, 0, { x: ux, y: uy }, mover.shape, OFFSET, length, false,
				this.queryFlags, this.levelFilter, undefined, undefined,
				skipped.size > 0 ? (c => !skipped.has(this.platformIndex(c))) : undefined,
			);
			if (!hit) return { distance: length, platform: -1 };
			const platform = this.platformIndex(hit.collider);
			// normal1 points out of the platform. A platform we only graze (resting on a
			// floor while moving sideways, ...) does not face the motion: ignore it.
			// Same for a platform that does not overlap the body across the motion: its
			// corner is just within the contact gap of ours (it would block both axes).
			const facing = hit.normal1.x * ux + hit.normal1.y * uy;
			if (facing > -0.5 || this.crossOverlap(mover, x, y, ux, platform) <= 0) {
				skipped.add(platform);
				continue;
			}
			return { distance: Math.max(0, Math.min(length, hit.time_of_impact)), platform };
		}
		return { distance: length, platform: -1 };
	}

	/** Overlap between a body and a platform across a motion axis (vertical overlap for a horizontal move). */
	private crossOverlap(mover: Mover, x: number, y: number, ux: number, platform: number): number {
		const rect = this.platformRect(platform);
		if (ux !== 0) {
			const half = mover.size.h / 2;
			return Math.min(y + half, rect.y + rect.h / 2) - Math.max(y - half, rect.y - rect.h / 2);
		}
		const half = mover.size.w / 2;
		return Math.min(x + half, rect.x + rect.w / 2) - Math.max(x - half, rect.x - rect.w / 2);
	}

	/** Platforms touched (or nearly touched) by a body centered on (x, y), by side. */
	touching(size: MoverSize, x: number, y: number): Touching {
		const mover = this.mover(size);
		const hw = size.w / 2, hh = size.h / 2;
		return {
			floor: this.overlaps(mover.floorProbe, x, y + hh + PROBE / 2),
			ceiling: this.overlaps(mover.ceilingProbe, x, y - hh - PROBE / 2),
			left: this.overlaps(mover.sideProbe, x - hw - PROBE / 2, y),
			right: this.overlaps(mover.sideProbe, x + hw + PROBE / 2, y),
		};
	}

	/** Platforms overlapping a probe shape. Indices are sorted, so results never depend on Rapier's order. */
	private overlaps(shape: RAPIER.Shape, x: number, y: number): number[] {
		const found: number[] = [];
		this.world.intersectionsWithShape({ x, y }, 0, shape, collider => {
			const index = this.platformIndex(collider);
			if (index >= 0) found.push(index);
			return true;
		}, this.queryFlags, this.levelFilter);
		return found.sort((a, b) => a - b);
	}

	/**
	 * Push a body out of the platforms it overlaps (a moving platform ran into
	 * it, or it was teleported into the ground). Returns the corrected position.
	 */
	depenetrate(size: MoverSize, x: number, y: number): { x: number; y: number } {
		const mover = this.mover(size);
		for (let pass = 0; pass < DEPENETRATION_PASSES; pass++) {
			let deepest: RAPIER.ShapeContact | null = null;
			this.world.intersectionsWithShape({ x, y }, 0, mover.shape, collider => {
				if (this.platformIndex(collider) < 0) return true;
				const contact = collider.contactShape(mover.shape, { x, y }, 0, 0);
				if (contact && contact.distance < 0 && (!deepest || contact.distance < deepest.distance)) deepest = contact;
				return true;
			}, this.queryFlags, this.levelFilter);
			const contact = deepest as RAPIER.ShapeContact | null;
			if (!contact) break;
			// normal1 points out of the platform: push the body along it.
			const push = -contact.distance + OFFSET;
			x += contact.normal1.x * push;
			y += contact.normal1.y * push;
		}
		return { x, y };
	}

	/**
	 * Slide a body in a straight line from (x, y) toward (toX, toY) and stop
	 * before the first platform. Used to spawn projectiles without putting
	 * them inside a wall.
	 */
	sweep(size: MoverSize, x: number, y: number, toX: number, toY: number): { x: number; y: number } {
		const mover = this.mover(size);
		const dx = toX - x, dy = toY - y;
		const length = Math.hypot(dx, dy);
		if (length < 1e-6) return { x, y };
		const hit = this.world.castShape(
			{ x, y }, 0, { x: dx / length, y: dy / length }, mover.shape,
			OFFSET, length, false, this.queryFlags, this.levelFilter,
		);
		if (!hit) return { x: toX, y: toY };
		const t = Math.max(0, hit.time_of_impact);
		return { x: x + dx / length * t, y: y + dy / length * t };
	}

	/**
	 * Top of the first platform met by a vertical ray going down from (x, fromY),
	 * within `depth` pixels. Platforms the ray starts inside are ignored.
	 */
	groundBelow(x: number, fromY: number, depth: number): { top: number; platform: number } | null {
		const hit = this.world.castRay(
			new RAPIER.Ray({ x, y: fromY }, { x: 0, y: 1 }), depth, true,
			this.queryFlags, this.levelFilter, undefined, undefined,
			collider => {
				const index = this.platformIndex(collider);
				return index >= 0 && this.platformRect(index).y - this.platforms[index].h / 2 >= fromY;
			},
		);
		if (!hit) return null;
		return { top: fromY + hit.timeOfImpact, platform: this.platformIndex(hit.collider) };
	}

	/** Item boxes overlapping a body centered on (x, y). */
	boxesTouching(size: MoverSize, x: number, y: number): number[] {
		const mover = this.mover(size);
		const found: number[] = [];
		this.world.intersectionsWithShape({ x, y }, 0, mover.shape, collider => {
			const index = this.boxOf.get(collider.handle);
			if (index !== undefined) found.push(index);
			return true;
		}, undefined, this.boxFilter);
		return found.sort((a, b) => a - b);
	}
}
