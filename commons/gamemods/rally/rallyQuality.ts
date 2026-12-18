/**
 * Graphics quality for Rally (client only).
 *
 * The level is measured once, at the start of each game: the first frames are
 * drawn in high quality and, after a short warm-up, frames are counted for
 * MEASURE_MS. Their average duration is the real cost of a high-quality frame
 * on this device (drawing, physics and bots, at the real canvas resolution).
 * The other levels are estimated from it with their relative costs, and the
 * highest level expected to reach TARGET_FPS is kept for the rest of the game.
 * Nothing is stored.
 *
 * Levels: 0 minimal (no scenery at all), 1 low, 2 medium, 3 high.
 */

export type QualityLevel = 0 | 1 | 2 | 3;

export interface DetailSettings {
	/** Cap on devicePixelRatio for the canvas backing store. */
	pixelRatio: number;
	/** Sky gradient, sun, clouds and parallax mountains; false draws a flat sky. */
	scenery: boolean;
	sunGlow: boolean;
	/** Haze gradients between parallax layers. */
	haze: boolean;
	vignette: boolean;
	/** Farthest mountain range. */
	farMountains: boolean;
	/** Spacing between grass blades in world units; 0 hides them. */
	grassStep: number;
	flowers: boolean;
	/** Bubbles and sheen on mud. */
	mudDecor: boolean;
	/** Ambient occlusion on deep ground. */
	groundShade: boolean;
	/** Radial glows: item box halos, finish line, star aura, boost glow. */
	glows: boolean;
	/** Blurred drop shadows under HUD panels and banners. */
	hudShadows: boolean;
	/** Fraction of particles kept (0..1). */
	particles: number;
	speedLines: number;
}

export const DETAIL_LEVELS: Record<QualityLevel, DetailSettings> = {
	0: {
		pixelRatio: 0.75, scenery: false, sunGlow: false, haze: false, vignette: false, farMountains: false,
		grassStep: 0, flowers: false, mudDecor: false, groundShade: false, glows: false,
		hudShadows: false, particles: 0.15, speedLines: 0,
	},
	1: {
		pixelRatio: 1, scenery: true, sunGlow: false, haze: false, vignette: false, farMountains: false,
		grassStep: 0, flowers: false, mudDecor: false, groundShade: false, glows: false,
		hudShadows: false, particles: 0.3, speedLines: 8,
	},
	2: {
		pixelRatio: 1.5, scenery: true, sunGlow: true, haze: false, vignette: true, farMountains: true,
		grassStep: 14, flowers: true, mudDecor: true, groundShade: true, glows: true,
		hudShadows: false, particles: 0.6, speedLines: 14,
	},
	3: {
		pixelRatio: 2, scenery: true, sunGlow: true, haze: true, vignette: true, farMountains: true,
		grassStep: 9, flowers: true, mudDecor: true, groundShade: true, glows: true,
		hudShadows: true, particles: 1, speedLines: 26,
	},
};

const LABELS: Record<QualityLevel, string> = { 0: 'XQ', 1: 'LQ', 2: 'MQ', 3: 'HQ' };

/* ------------------------------ Measure ------------------------------ */

/** Frames ignored at the start: texture uploads, canvas allocation, JIT. */
const WARMUP_MS = 300;
/** Frames counted after the warm-up. */
const MEASURE_MS = 1000;
/** A longer gap is a pause (hidden tab, app switch): the measure restarts. */
const PAUSE_MS = 500;
/** The level chosen is the highest one expected to run at least this fast. */
const TARGET_FPS = 35;
/**
 * Relative cost of a frame at each level (drawing, 8 players with bots and
 * physics), measured at a fixed resolution: 24.5 ms in high quality, 21.7 ms
 * medium, 12.3 ms low, 6.1 ms minimal. Lower levels also lower the canvas
 * resolution, so on devices limited by pixel fill they gain even more.
 */
const FRAME_COST: Record<QualityLevel, number> = { 3: 24.5, 2: 21.7, 1: 12.3, 0: 6.1 };

/** Estimated frame time of `level`, from the measured high-quality frame time. */
export function estimateFrameMs(level: QualityLevel, highFrameMs: number): number {
	return highFrameMs * FRAME_COST[level] / FRAME_COST[3];
}

/** Highest level reaching TARGET_FPS; the minimal level when none does. */
export function levelForFrameMs(highFrameMs: number): QualityLevel {
	const budget = 1000 / TARGET_FPS;
	for (const level of [3, 2, 1] as QualityLevel[]) {
		if (estimateFrameMs(level, highFrameMs) <= budget) return level;
	}
	return 0;
}

export class RallyQuality {
	/** High quality while measuring, then the chosen level. */
	level: QualityLevel = 3;
	/** Average high-quality frame time, once measured. */
	measuredMs: number | null = null;
	private phase: 'warmup' | 'measure' = 'warmup';
	private start: number | null = null;
	private last: number | null = null;
	/** Frame intervals counted since the measure started. */
	private frames = 0;

	get settings(): DetailSettings {
		return DETAIL_LEVELS[this.level];
	}

	/** Level and measured FPS in high quality, shown after the FPS counter: "MQ·28". */
	get label(): string {
		if (this.measuredMs === null) return '…';
		return `${LABELS[this.level]}·${Math.round(1000 / this.measuredMs)}`;
	}

	/** Call once per drawn frame (race only) with performance.now(). */
	sample(now: number) {
		if (this.measuredMs !== null) return;
		const last = this.last;
		this.last = now;
		if (this.start === null || (last !== null && now - last > PAUSE_MS)) {
			this.start = now;
			this.phase = 'warmup';
			this.frames = 0;
			return;
		}
		if (this.phase === 'warmup') {
			if (now - this.start >= WARMUP_MS) {
				this.phase = 'measure';
				this.start = now;
				this.frames = 0;
			}
			return;
		}
		this.frames++;
		if (now - this.start < MEASURE_MS) return;
		this.measuredMs = (now - this.start) / this.frames;
		this.level = levelForFrameMs(this.measuredMs);
	}
}
