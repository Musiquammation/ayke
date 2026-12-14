import { MobileDescriptor } from "../../client/src/controllers/MobileController";
import { Fields } from "../Fields";
import { FinishGame, GameMode, MultiplayerClientEntry } from "../GameMode";
import { getProtocol } from "../protocolLoader";
import { IKeyboardController, IMobileController, IMouseController } from "../util/controllerInterfaces";
import { decodeFullMessage } from "../util/decodeFullMessage";
import { GameRandomGenerator } from "../util/GameRandomGenerator";
import { ImageLoader, ImageLoaderFolder } from "../util/ImageLoader";
import { platformEngine } from "../util/platformEngine";
import * as gfx from "./rally/rallyGraphics";

const protocols = getProtocol('rally', 'multiplayer');

interface PlayerInput {
	data: Uint8Array;
	pseudo: string | null;
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

// Screen / world
const WIDTH = 2400;
const HEIGHT = 1350;
const GRAVITY = 1800;
const GRID_SIZE = 64; // World geometry and terrain tiles use this grid.
/** Rows of ground the camera may show below the lowest ground surface. */
const CAMERA_GROUND_DEPTH = 8;
const PLAYER_W = 48;
const PLAYER_H = 64;

// ImageLoader palette used to distinguish opponents from the local player.
const ENEMY_PLAYER_COLOR_ID = 1;
const ENEMY_PLAYER_COLOR_RULES = [
	{ prev: '#7f90aa', next: '#d94b4b' }, // light blue-grey -> bright red
	{ prev: '#585974', next: '#8f2438' }, // dark blue-grey -> deep red
];

// Running
const RUN_SPEED = 420;
const RUN_ACC = 2400;
const RUN_SOFT_DEC = 1200;
const RUN_HARD_DEC = 3000;

// Jumping
const JUMP_VELOCITY = 820;
const JUMP_BUFFER = 0.12; // a jump press stays valid for this long (seconds)

// Walls
const WALL_GRAVITY_FACTOR = 0.25;   // fraction of GRAVITY felt while sliding on a wall
const WALL_SLIDE_MAX_SPEED = 220;   // terminal fall speed while sliding
const WALLJUMP_VELOCITY = 520;      // horizontal target speed right after a wall jump
const WALLJUMP_Y = 760;             // vertical impulse of a wall jump
const WALLJUMP_BOOST_TIME = 0.35;   // how long WALLJUMP_VELOCITY replaces RUN_SPEED

// Items are selected by the authoritative simulation when an item box is
// collected, and are handed to the player after ITEM_ROLL_TIME.
const BOX_RESPAWN = 6;
const BOX_SIZE = 56;
const ITEM_ROLL_TIME = 1.0;
const BOOST_TIME = 2;
const BOOST_MULT = 1.6;
const STAR_TIME = 5;
const BANANA_SPEED = 840;
const BANANA_JUMP = -360;
const SHELL_SPEED = 820;
// Red shells always travel in their launch direction. Target distance only
// changes their speed; these bounds guarantee they never stop or reverse.
const VX_MIN = SHELL_SPEED * 0.72;
const VX_MAX = SHELL_SPEED * 1.55;
const RED_SHELL_ACCEL = 2400;
const SHELL_JUMP_VELOCITY = 560;
// Red shell guidance: it locks onto the nearest opponent ahead (never its thrower),
// always outruns that target, jumps up to reach it and hops over gaps and bananas.
const RED_SHELL_CATCHUP = 400;    // speed kept above the target's own forward speed
const RED_SHELL_MAX_JUMP = 1180;  // strongest jump impulse (~390 px of rise)
const RED_SHELL_AIR_STEER = 2600; // vertical acceleration toward a close target while airborne
const RED_SHELL_AIR_RANGE = 320;  // horizontal range in which the airborne homing kicks in
const RED_SHELL_HIT_MARGIN = 14;  // extra reach (px) against its locked target only
const RED_SHELL_UTURN_RANGE = 420; // a target that jumped over the shell is chased back once within this range
const RED_SHELL_HOP = 520;        // small hop over a banana lying ahead
const RED_SHELL_LOOKAHEAD = 0.22; // seconds of travel scanned for gaps and bananas
const BLUE_SHELL_SPEED = SHELL_SPEED * 1.08;
const BLUE_SHELL_VERTICAL_ACCEL = 8000; // Accelerate strongly toward the desired vertical velocity.
const BLUE_SHELL_VY_MAX = 1500; // Same limit as the fall speed of ground hazards.
const HAZARD_SIZE = 30;
const HIT_KNOCKBACK = 560;
const HIT_JUMP = 640;
/** A hit always ends after this long, even without a proper landing (wedged on a corner, ...). */
const HIT_MAX_TIME = 2.5;
const TRAMPOLINE_TOP_TOLERANCE = 12;

const SHELL_FRAME_SIZE = 16;
const SHELL_FRAME_COUNT = 5; // red & green shells; the blue shell has no animation
const SHELL_FRAME_DELAY = 0.09;

// Shells and bombs spawn this far in front of the player so they never touch the thrower.
const SPAWN_FRONT_OFFSET = (PLAYER_W + HAZARD_SIZE) / 2 + 8;
const EXPLOSION_DURATION = 0.42;
const EXPLOSION_RADIUS = 220; // everyone inside this radius is hit
const BOMB_SPEED = 600;
const BOMB_JUMP = -900;
const BLUE_SHELL_JUMP = -900;

// Match flow: one predefined map, three laps, a 30-second grace period, and a ten-minute hard limit.
const RESPAWN_TIME = 1;
const LAP_COUNT = 3;
const LEVEL_TIME_LIMIT = 600;
const FINISH_GRACE_TIME = 30;
const RANK_POINTS = [4, 3, 2, 1]; // points for 1st, 2nd, ... on each lap

const PHASE_RACING = 0;
const PHASE_DONE = 2;

const ITEM_NONE = 0;
const ITEM_BANANA = 1;
const ITEM_GREEN_SHELL = 2;
const ITEM_RED_SHELL = 3;
const ITEM_BLUE_SHELL = 4;
const ITEM_MUSHROOM = 5;
const ITEM_STAR = 6;
const ITEM_BOMB = 7;

/* -------------------------------------------------------------------------- */
/* Levels (predefined, never sent over the network)                           */
/* -------------------------------------------------------------------------- */

/** Sinusoidal movement of a platform. Position depends only on levelTime (t). */
interface MoveDef {
	ax: number;     // x amplitude
	ay: number;     // y amplitude
	period: number; // seconds
	phase: number;  // 0..1
}

type PlatformSkin = 'grass' | 'platform' | 'box' | 'vertical-trampoline' | 'horizontal-trampoline' | 'mud';

interface PlatformDef {
	skin?: PlatformSkin;
	trampoline?: number; // -1 disables it; otherwise the absolute launch speed.
	mud?: number; // -1 disables it; otherwise the maximum running speed.
	x: number; // center
	y: number; // center
	w: number;
	h: number;
	move?: MoveDef;
}

interface CheckpointDef {
	x: number;
	y: number;
	w?: number;
	h?: number;
	/** A sub-checkpoint is only enabled after this main checkpoint has been passed. */
	afterCheckpoint?: number;
	/** Respawn point after a death, relative to (x, y). Defaults to the checkpoint's bottom center. */
	spawn?: { dx: number; dy: number };
}

interface LevelDef {
	name: string;
	spawnX: number;
	spawnY: number;
	finishX: number;
	deathY: number;
	/** Lowest world y the bottom edge of the camera view may reach (computed). */
	cameraBottom?: number;
	platforms: PlatformDef[];
	items: { x: number; y: number }[];
	checkpoints: CheckpointDef[];
	subCheckpoints: CheckpointDef[];
}

/** Maps are static and known to all peers; their geometry is never sent in snapshots. */
const LEVELS = (function(){
	const LEVELS: LevelDef[] = [
		{
			name: "Default",
			spawnX: 0,
			spawnY: 0,
			finishX: 57*GRID_SIZE,
			deathY: 1024,
			platforms: [
				{ x: -3, y: 4, w: 3, h: 26, skin: 'grass' }, // start wall: nobody falls off the start
				{ x: 0, y: 14, w: 57, h: 16, skin: 'grass' },
				{ x: 5, y: 2, w: 1, h: 10, skin: 'box' },
				{ x: 8, y: 5, w: 1, h: 9, skin: 'box' },
				{ x: 11, y: -5, w: 1, h: 16, skin: 'box' },
				{ x: 18, y: 8, w: 1, h: 6, skin: 'box' },
				{ x: 11, y: 10, w: 5, h: 1, skin: 'box' },
				{ x: 18, y: -3, w: 1, h: 7, skin: 'box' },
				{ x: 21, y: -3, w: 1, h: 14, skin: 'box' },
				{ x: 21, y: -2, w: 10, h: 1, skin: 'box' },
				{ x: 19, y: 13, w: 10, h: 1, skin: 'mud', mud: 80 }, // 40 px/s took 16s to cross
				{ x: 33, y: -10, w: 1, h: 22, skin: 'box' },
				{ x: 35, y: -5, w: 1, h: 15, skin: 'box' },
				{ x: 46, y: 5, w: 1, h: 9, skin: 'box' },
				{ x: 36, y: -5, w: 12, h: 1, skin: 'box' },
				// { x: 6, y: 10, w: 2, h: 2, skin: 'box' },
			],
			items: [
				{x: 2, y: 13},
				{x: 4, y: 13},
				{x: 6, y: 13},
				{x: 7, y: 12},
				{x: 9, y: 13},
				{x: 10, y: 12},
				{x: 12, y: 9},
				{x: 14, y: 9},
				{x: 16, y: 9},
				{x: 19, y: 12},
				{x: 21, y: 12},
				{x: 23, y: 12},
				{x: 25, y: 12},
				{x: 27, y: 12},
				{x: 29, y: 12},
				{x: 30, y: 12},
				{x: 32, y: 12},
				{x: 34, y: 12},
				{x: 36, y: 12},
				{x: 38, y: 12},
				{x: 40, y: 12},
				{x: 42, y: 12},
				{x: 44, y: 12},
				{x: 47, y: 13},
				{x: 49, y: 13},
				{x: 51, y: 13},
				{x: 53, y: 13},
				{x: 55, y: 13},
				// More boxes: items show up more often.
				{x: 24, y: -3}, {x: 28, y: -3}, {x: 39, y: -6}, {x: 43, y: -6}, {x: 3, y: 13}, {x: 5, y: 13}, {x: 15, y: 9}, {x: 13, y: 9},
			],
			checkpoints: [
				{x: 0, y: 10, w: 1, h: 4},
				{x: 6, y: 10, w: 2, h: 2},
				{x: 8, y: -6, w: 1, h: 11},
				{x: 9, y: 9, w: 2, h: 2},
				{x: 16, y: 10, w: 2, h: 1},
				{x: 18, y: 4, w: 1, h: 4},
				{x: 32, y: 13, w: 3, h: 1},
				{x: 56.5, y: -5, w: 1, h: 19},
			],
			subCheckpoints: [],
		},

		{
			name: "Chamois",
			spawnX: 0,
			spawnY: 0,
			finishX: 168*GRID_SIZE,
			deathY: 1024,
			platforms: [
				{ x: -3, y: 6, w: 3, h: 32, skin: 'grass' }, // start wall: nobody falls off the start
				{ x: 0, y: 16, w: 55, h: 22, skin: 'grass' },
				{ x: 1, y: 15, w: 1, h: 1, skin: 'box' },
				{ x: 10, y: 13, w: 3, h: 1, skin: 'box' },
				{ x: 17, y: 11, w: 10, h: 1, skin: 'box' },
				{ x: 26, y: 10, w: 1, h: 1, skin: 'box' },
				{ x: 26, y: 11, w: 1, h: 1, skin: 'box' },
				{ x: 30, y: 9, w: 1, h: 7, skin: 'box' },
				{ x: 36, y: 13, w: 2, h: 1, skin: 'box' },
				{ x: 38, y: 11, w: 5, h: 1, skin: 'box' },
				{ x: 45, y: 15, w: 2, h: 1, skin: 'box' },
				{ x: 49, y: 6, w: 1, h: 8, skin: 'box' },
				// Slow mud shortcut, then a spring straight up to the summit checkpoint.
				{ x: 43, y: 9, w: 3 , h: 1, skin: 'mud', mud: 110 },
				{ x: 46, y: 10, w: 2, h: 1, skin: 'vertical-trampoline', trampoline: 1150 },
				// Summit ledge, wide enough to land on and to take a run-up before the big pit.
				{ x: 54, y: 7, w: 3, h: 31, skin: 'grass' },
				{ x: 63, y: 16, w: 37, h: 22, skin: 'grass' }, // the pit after the summit is 6 tiles wide (was 8)
				{ x: 72, y: 14, w: 2, h: 1, skin: 'box' },
				{ x: 66, y: 0, w: 1, h: 14, skin: 'box' },
				{ x: 78, y: 13, w: 2, h: 1, skin: 'box' },
				{ x: 82, y: 11, w: 3, h: 1, skin: 'box' },
				{ x: 85, y: 9, w: 3, h: 1, skin: 'box' },
				{ x: 94, y: 12, w: 2, h: 3, skin: 'box' },
				{ x: 99, y: 10, w: 7, h: 1, skin: 'mud', mud: 140 },
				{ x: 108, y: 13, w: 3, h: 1, skin: 'box'},
				{ x: 114, y: 12, w: 6, h: 1, skin: 'box'},
				{ x: 114, y: 11, w: 1, h: 1, skin: 'box'},
				{ x: 119, y: 11, w: 1, h: 1, skin: 'box'},
				{ x: 124, y: 12, w: 3, h: 1, skin: 'box'},
				{ x: 131, y: 12, w: 3, h: 1, skin: 'box'},
				{ x: 138, y: 12, w: 3, h: 1, skin: 'box'}, // last box before the drop: a little wider
				// Safety road under the floating boxes: slow mud, but no fall into the void.
				{ x: 100, y: 16, w: 43, h: 1, skin: 'mud', mud: 170 },
				{ x: 100, y: 17, w: 43, h: 21, skin: 'grass' },
				{ x: 143, y: 22, w: 25, h: 16, skin: 'grass'},
			],
			items: [
				{x: 9, y: 15},
				{x: 11, y: 15},
				{x: 13, y: 15},
				{x: 14, y: 15},

				{x: 17, y: 10},
				{x: 19, y: 10},
				{x: 18, y: 7},
				{x: 21, y: 10},
				{x: 23, y: 10},
				{x: 26, y: 15},
				{x: 26, y: 14},

				{x: 31, y: 15},
				{x: 31, y: 14},
				{x: 31, y: 13},
				{x: 31, y: 12},

				{x: 39, y: 15},
				{x: 41, y: 15},
				{x: 43, y: 15},


				{x: 47, y: 11},
				{x: 48, y: 15},
				{x: 52, y: 15},
				{x: 53, y: 14},
				{x: 53, y: 15},
				{x: 53, y: 12},
				{x: 53, y: 9},
				{x: 54, y: 6},

				...Array.from({ length: 11 }, (_, i) => ({
					x: 67 + 2 * i,
					y: 15
				})),

				{x: 78, y: 12},
				{x: 80, y: 10},
				{x: 82, y: 9},
				{x: 84, y: 7},
				{x: 86, y: 6},
				{x: 93, y: 8},
				{x: 94, y: 9},
				{x: 102, y: 9},
				{x: 103, y: 9},
				{x: 104, y: 9},
				{x: 105, y: 9},
				{x: 106, y: 9},
				{x: 109, y: 12},

				{x: 115, y: 11},
				{x: 116, y: 11},
				{x: 117, y: 11},
				{x: 118, y: 11},

				{x: 124, y: 11},
				{x: 125, y: 11},
				{x: 127, y: 9},
				{x: 129, y: 9},

				{x: 131, y: 11},
				{x: 132, y: 11},
				{x: 134, y: 9},
				{x: 136, y: 9},

				{x: 138, y: 11},
				{x: 139, y: 11},
				// More boxes: items show up more often.
				{x: 3, y: 15}, {x: 5, y: 15}, {x: 7, y: 15}, {x: 36, y: 12}, {x: 37, y: 12}, {x: 45, y: 14}, {x: 46, y: 14}, {x: 56, y: 6}, {x: 94, y: 11}, {x: 95, y: 11}, {x: 110, y: 12}, {x: 145, y: 21}, {x: 148, y: 21}, {x: 151, y: 21}, {x: 154, y: 21}, {x: 157, y: 21}, {x: 160, y: 21},
			],
			checkpoints: [
				{ x: 0, y: 12, w: 1, h: 4 },
				{ x: 30, y: 0, w: 1, h: 9  },
				// Respawn on the summit ledge, not above the pit behind it.
				{ x: 46, y: 5, w: 11, h: 2, spawn: { dx: 8.5, dy: 1.5 } },
				{ x: 66, y: 14, w: 1, h: 2  },
				{ x: 99, y: 2, w: 1, h: 14, spawn: { dx: 0.5, dy: 7.5 } },
				// Respawn on the left end of the box: room for a run-up before the next gap.
				{ x: 108, y: 9, w: 3, h: 7, spawn: { dx: 0.5, dy: 3.5 } },
				// The floating boxes: a death no longer sends the player all the way back.
				// Tall columns, so they cannot be jumped over.
				{ x: 124, y: -2, w: 3, h: 18, spawn: { dx: 0.5, dy: 13.5 } },
				{ x: 138, y: -2, w: 3, h: 18, spawn: { dx: 0.5, dy: 13.5 } },
				{ x: 167.5, y: 3, w: 1, h: 19 },
			],
			subCheckpoints: [],
		},

		{
			// Springs everywhere: a bouncy pit, a launch to the high road over a mud lane,
			// and a chain of springs across a canyon.
			name: "Spring Valley",
			spawnX: 0,
			spawnY: 0,
			finishX: 121*GRID_SIZE,
			deathY: 1024,
			platforms: [
				{ x: -3, y: 4, w: 3, h: 26, skin: 'grass' }, // start wall: nobody falls off the start
				{ x: 0, y: 14, w: 30, h: 16, skin: 'grass' },
				{ x: 7, y: 13, w: 1, h: 1, skin: 'box' },
				{ x: 12, y: 12, w: 2, h: 2, skin: 'box' },
				{ x: 18, y: 11, w: 4, h: 1, skin: 'platform' },
				{ x: 24, y: 13, w: 1, h: 1, skin: 'box' },
				// First pit: jump it, or fall on the spring and bounce across.
				{ x: 31, y: 16, w: 3, h: 1, skin: 'vertical-trampoline', trampoline: 1000 },
				{ x: 35, y: 14, w: 35, h: 16, skin: 'grass' },
				// Spring to the high road; jump over it to take the mud lane instead.
				{ x: 41, y: 13, w: 2, h: 1, skin: 'vertical-trampoline', trampoline: 1250 },
				{ x: 44, y: 8, w: 7, h: 1, skin: 'platform' },
				{ x: 54, y: 8, w: 7, h: 1, skin: 'platform' },
				{ x: 43, y: 13, w: 16, h: 1, skin: 'mud', mud: 140 },
				{ x: 64, y: 12, w: 2, h: 2, skin: 'box' },
				// Spring chain over the canyon.
				{ x: 72, y: 16, w: 6, h: 1, skin: 'vertical-trampoline', trampoline: 1000 },
				{ x: 80, y: 16, w: 5, h: 1, skin: 'vertical-trampoline', trampoline: 1000 },
				{ x: 86, y: 14, w: 35, h: 16, skin: 'grass' },
				{ x: 92, y: 13, w: 1, h: 1, skin: 'box' },
				{ x: 95, y: 11, w: 11, h: 1, skin: 'box' },
				{ x: 110, y: 12, w: 2, h: 2, skin: 'box' },
			],
			items: [
				{x: 4, y: 13},
				{x: 9, y: 13},
				{x: 10, y: 11},
				{x: 19, y: 10},
				{x: 20, y: 10},
				{x: 27, y: 13},
				{x: 32, y: 12},
				{x: 38, y: 13},
				{x: 46, y: 7},
				{x: 48, y: 7},
				{x: 52, y: 5},
				{x: 56, y: 7},
				{x: 58, y: 7},
				{x: 48, y: 12},
				{x: 52, y: 12},
				{x: 56, y: 12},
				{x: 67, y: 13},
				{x: 76, y: 11},
				{x: 84, y: 11},
				{x: 90, y: 13},
				{x: 97, y: 10},
				{x: 100, y: 10},
				{x: 103, y: 10},
				{x: 98, y: 13},
				{x: 102, y: 13},
				{x: 115, y: 13},
				// More boxes: items show up more often.
				{x: 2, y: 13}, {x: 6, y: 13}, {x: 12, y: 11}, {x: 13, y: 11}, {x: 22, y: 13}, {x: 24, y: 12}, {x: 29, y: 13}, {x: 36, y: 13}, {x: 40, y: 13}, {x: 50, y: 7}, {x: 60, y: 13}, {x: 62, y: 13}, {x: 64, y: 11}, {x: 65, y: 11}, {x: 68, y: 13}, {x: 87, y: 13}, {x: 92, y: 12}, {x: 105, y: 10}, {x: 107, y: 13}, {x: 110, y: 11}, {x: 111, y: 11}, {x: 113, y: 13}, {x: 118, y: 13},
			],
			checkpoints: [
				{ x: 0, y: 10, w: 1, h: 4 },
				{ x: 37, y: 10, w: 1, h: 4 },
				{ x: 62, y: 3, w: 1, h: 11 },
				{ x: 89, y: 10, w: 1, h: 4 },
				{ x: 120.5, y: 0, w: 1, h: 14 },
			],
			subCheckpoints: [],
		},

		{
			// Ride the moving platforms over the chasm, wall-jump up the tower,
			// then hop the floating boxes above the mud.
			name: "Sky Lift",
			spawnX: 0,
			spawnY: 0,
			finishX: 110*GRID_SIZE,
			deathY: 1024,
			platforms: [
				{ x: -3, y: 4, w: 3, h: 26, skin: 'grass' }, // start wall: nobody falls off the start
				{ x: 0, y: 14, w: 20, h: 16, skin: 'grass' },
				{ x: 8, y: 13, w: 1, h: 1, skin: 'box' },
				{ x: 13, y: 12, w: 3, h: 1, skin: 'platform' },
				// Chasm crossed on moving platforms (amplitudes are in world pixels).
				{ x: 21, y: 15, w: 5, h: 1, skin: 'platform', move: { ax: GRID_SIZE, ay: 0, period: 4, phase: 0 } },
				{ x: 29, y: 14, w: 5, h: 1, skin: 'platform', move: { ax: GRID_SIZE, ay: 0, period: 4, phase: 0 } },
				{ x: 37, y: 13, w: 4, h: 1, skin: 'platform', move: { ax: 0, ay: GRID_SIZE, period: 3, phase: 0 } },
				{ x: 44, y: 13, w: 5, h: 1, skin: 'platform', move: { ax: GRID_SIZE, ay: 0, period: 4, phase: 0.25 } },
				{ x: 52, y: 13, w: 58, h: 17, skin: 'grass' },
				{ x: 58, y: 11, w: 1, h: 2, skin: 'box' },
				// Wall-jump tower: in under the left wall, up between both walls, out onto the ledge.
				{ x: 66, y: 3, w: 1, h: 8, skin: 'box' },
				{ x: 70, y: 5, w: 1, h: 8, skin: 'box' },
				{ x: 71, y: 5, w: 13, h: 1, skin: 'box' },
				// Floating boxes above a mud pit.
				{ x: 87, y: 6, w: 2, h: 1, skin: 'box' },
				{ x: 92, y: 6, w: 2, h: 1, skin: 'box' },
				{ x: 97, y: 7, w: 2, h: 1, skin: 'box' },
				{ x: 83, y: 12, w: 17, h: 1, skin: 'mud', mud: 110 },
			],
			items: [
				{x: 5, y: 13},
				{x: 11, y: 13},
				{x: 14, y: 11},
				{x: 23, y: 12},
				{x: 31, y: 11},
				{x: 39, y: 10},
				{x: 46, y: 10},
				{x: 55, y: 12},
				{x: 61, y: 12},
				{x: 63, y: 12},
				{x: 68, y: 9},
				{x: 68, y: 5},
				{x: 73, y: 4},
				{x: 76, y: 4},
				{x: 79, y: 4},
				{x: 82, y: 4},
				{x: 88, y: 5},
				{x: 93, y: 5},
				{x: 98, y: 6},
				{x: 87, y: 11},
				{x: 91, y: 11},
				{x: 95, y: 11},
				{x: 104, y: 12},
				// More boxes: items show up more often.
				{x: 2, y: 13}, {x: 8, y: 12}, {x: 15, y: 11}, {x: 17, y: 13}, {x: 18, y: 13}, {x: 53, y: 12}, {x: 57, y: 12}, {x: 58, y: 10}, {x: 65, y: 12}, {x: 74, y: 12}, {x: 78, y: 12}, {x: 81, y: 12}, {x: 101, y: 12}, {x: 107, y: 12},
			],
			checkpoints: [
				{ x: 0, y: 10, w: 1, h: 4 },
				{ x: 53, y: 9, w: 1, h: 4 },
				{ x: 76, y: 1, w: 1, h: 4 },
				{ x: 102, y: 9, w: 1, h: 4 },
				{ x: 109.5, y: -2, w: 1, h: 15 },
			],
			subCheckpoints: [],
		},

		{
			// A canyon that steps down: a mud pool with a box to hop over it, two pits,
			// a high road, and a spring up the final cliff.
			name: "Muddy Canyon",
			spawnX: 0,
			spawnY: 0,
			finishX: 125*GRID_SIZE,
			deathY: 1024,
			platforms: [
				{ x: -3, y: -2, w: 3, h: 34, skin: 'grass' }, // start wall: nobody falls off the start
				{ x: 0, y: 8, w: 25, h: 24, skin: 'grass' },
				{ x: 10, y: 7, w: 1, h: 1, skin: 'box' },
				{ x: 16, y: 6, w: 2, h: 2, skin: 'box' },
				// Mud pool set into the ground.
				{ x: 25, y: 11, w: 5, h: 21, skin: 'grass' },
				{ x: 30, y: 11, w: 7, h: 1, skin: 'mud', mud: 90 },
				{ x: 30, y: 12, w: 7, h: 20, skin: 'grass' },
				{ x: 37, y: 11, w: 13, h: 21, skin: 'grass' },
				{ x: 28, y: 10, w: 1, h: 1, skin: 'box' },
				{ x: 32, y: 8, w: 2, h: 1, skin: 'box' },
				{ x: 44, y: 10, w: 1, h: 1, skin: 'box' },
				// First pit, then a high road over the lower lane.
				{ x: 54, y: 13, w: 26, h: 19, skin: 'grass' },
				{ x: 58, y: 11, w: 1, h: 2, skin: 'box' },
				{ x: 60, y: 9, w: 12, h: 1, skin: 'box' },
				{ x: 75, y: 12, w: 1, h: 1, skin: 'box' },
				// Second pit, then the spring up the final cliff.
				{ x: 85, y: 15, w: 15, h: 17, skin: 'grass' },
				{ x: 91, y: 14, w: 1, h: 1, skin: 'box' },
				{ x: 98, y: 14, w: 2, h: 1, skin: 'vertical-trampoline', trampoline: 1450 },
				{ x: 100, y: 7, w: 25, h: 25, skin: 'grass' },
				{ x: 108, y: 5, w: 2, h: 2, skin: 'box' },
				{ x: 115, y: 6, w: 1, h: 1, skin: 'box' },
			],
			items: [
				{x: 5, y: 7},
				{x: 13, y: 7},
				{x: 14, y: 6},
				{x: 20, y: 7},
				{x: 27, y: 10},
				{x: 32, y: 6},
				{x: 33, y: 6},
				{x: 31, y: 10},
				{x: 35, y: 10},
				{x: 41, y: 10},
				{x: 47, y: 10},
				{x: 52, y: 9},
				{x: 62, y: 8},
				{x: 65, y: 8},
				{x: 68, y: 8},
				{x: 63, y: 12},
				{x: 67, y: 12},
				{x: 71, y: 12},
				{x: 82, y: 11},
				{x: 88, y: 14},
				{x: 94, y: 14},
				{x: 96, y: 14},
				{x: 104, y: 6},
				{x: 112, y: 6},
				{x: 119, y: 6},
				// More boxes: items show up more often.
				{x: 2, y: 7}, {x: 8, y: 7}, {x: 10, y: 6}, {x: 16, y: 5}, {x: 17, y: 5}, {x: 23, y: 7}, {x: 26, y: 10}, {x: 29, y: 10}, {x: 38, y: 10}, {x: 44, y: 9}, {x: 49, y: 10}, {x: 56, y: 12}, {x: 58, y: 10}, {x: 70, y: 8}, {x: 75, y: 11}, {x: 77, y: 12}, {x: 79, y: 12}, {x: 86, y: 14}, {x: 91, y: 13}, {x: 92, y: 14}, {x: 102, y: 6}, {x: 108, y: 4}, {x: 109, y: 4}, {x: 115, y: 5}, {x: 117, y: 6}, {x: 122, y: 6},
			],
			checkpoints: [
				{ x: 0, y: 4, w: 1, h: 4 },
				{ x: 40, y: 7, w: 1, h: 4 },
				{ x: 55, y: 9, w: 1, h: 4 },
				{ x: 87, y: 11, w: 1, h: 4 },
				{ x: 124.5, y: -5, w: 1, h: 12 },
			],
			subCheckpoints: [],
		}

	];


	// Work levels
	for (const level of LEVELS) {
		// Platform definitions use grid-space top-left coordinates; checkpoints do too.
		// Convert to world-space coordinates, keeping checkpoint x/y as the top-left.
		for (const p of level.platforms) {
			p.x *= GRID_SIZE;
			p.y *= GRID_SIZE;
			p.w *= GRID_SIZE;
			p.h *= GRID_SIZE;
			p.x += p.w / 2;
			p.y += p.h / 2;
		}

		for (const cp of [...level.checkpoints, ...level.subCheckpoints]) {
			cp.x *= GRID_SIZE;
			cp.y *= GRID_SIZE;
			cp.w = (cp.w ?? 1) * GRID_SIZE;
			cp.h = (cp.h ?? 1) * GRID_SIZE;
			if (cp.spawn) cp.spawn = { dx: cp.spawn.dx * GRID_SIZE, dy: cp.spawn.dy * GRID_SIZE };
		}

		for (const i of level.items) {
			i.x = GRID_SIZE * (i.x + .5);
			i.y = GRID_SIZE * (i.y + .5);
		}

		// The camera never shows more than CAMERA_GROUND_DEPTH rows below the lowest
		// ground surface (ground platforms are deep enough to fill that area).
		const lowestGroundTop = Math.max(...level.platforms
			.filter(p => (p.skin ?? 'grass') === 'grass')
			.map(p => p.y - p.h / 2));
		level.cameraBottom = lowestGroundTop + CAMERA_GROUND_DEPTH * GRID_SIZE;
		// deathY is in world pixels: a player dies once fully out of the camera's reach.
		level.deathY = Math.max(level.deathY, level.cameraBottom + PLAYER_H);
	}

	return LEVELS;
})();

/** All game rectangles use center coordinates: (x, y) is the center. */
function overlapsCenter(
	a: { x: number; y: number; w: number; h: number },
	b: { x: number; y: number; w: number; h: number }
): boolean {
	return Math.abs(a.x - b.x) * 2 < a.w + b.w &&
		Math.abs(a.y - b.y) * 2 < a.h + b.h;
}

/** Player position (center) used when starting or wrapping onto checkpoint 0. */
function firstCheckpointPosition(level: LevelDef): { x: number; y: number } {
	const checkpoint = level.checkpoints[0];
	if (!checkpoint) return { x: level.spawnX, y: level.spawnY };
	return {
		x: checkpoint.x + (checkpoint.w ?? GRID_SIZE) / 2,
		y: checkpoint.y + (checkpoint.h ?? GRID_SIZE) / 2,
	};
}

/** Player position (center) used when respawning on a checkpoint after a death. */
function checkpointRespawnPosition(checkpoint: CheckpointDef): { x: number; y: number } {
	if (checkpoint.spawn) return { x: checkpoint.x + checkpoint.spawn.dx, y: checkpoint.y + checkpoint.spawn.dy };
	// Standing on the floor the checkpoint usually rests on, centered horizontally.
	return {
		x: checkpoint.x + (checkpoint.w ?? GRID_SIZE) / 2,
		y: checkpoint.y + (checkpoint.h ?? GRID_SIZE) - PLAYER_H / 2,
	};
}

/** Distance from a point to the nearest of a rectangle's four faces. */
function distanceToCheckpointFace(
	x: number,
	y: number,
	checkpoint: CheckpointDef
): number {
	const left = checkpoint.x;
	const right = checkpoint.x + (checkpoint.w ?? GRID_SIZE);
	const top = checkpoint.y;
	const bottom = checkpoint.y + (checkpoint.h ?? GRID_SIZE);
	const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
	const distances = [
		Math.hypot(x - left, y - clamp(y, top, bottom)),
		Math.hypot(x - right, y - clamp(y, top, bottom)),
		Math.hypot(x - clamp(x, left, right), y - top),
		Math.hypot(x - clamp(x, left, right), y - bottom),
	];
	return Math.min(...distances);
}

/** Position and velocity of a platform at time t (velocity = derivative). */
function samplePlatform(def: PlatformDef, t: number) {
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

/* -------------------------------------------------------------------------- */
/* Engine typing                                                              */
/* -------------------------------------------------------------------------- */

/** Engine-level storage; `skins` is only filled on the client (used by animators). */
interface RallyStorage {
	
}

interface RallyEngineData extends platformEngine.EngineData {
	Game: GMRally;
	Storage: RallyStorage;
}

type RallyEngine = platformEngine.IBlockEngine<RallyEngineData>;

/* -------------------------------------------------------------------------- */
/* Animator                                                                   */
/* -------------------------------------------------------------------------- */


enum RallyAnimatorState {
	IDLE,
	WALKING,
	RUNNING,
	JUMPING,
	FALLING,
	WALL_SLIDE,
	WALL_JUMP,
	WALL_HANG,
	STUNNED = 4,
}
class RallyAnimator extends platformEngine.Animator {
	static readonly ANIMATION_LINES = {
		[RallyAnimatorState.IDLE]: { delay: 0.2, count: 6 },
		[RallyAnimatorState.RUNNING]: { delay: 0.1, count: 8 },
		[RallyAnimatorState.JUMPING]: { delay: 0.2, count: 4 },
		[RallyAnimatorState.FALLING]: { delay: 0.2, count: 4 },
		[RallyAnimatorState.WALL_SLIDE]: { delay: 0.2, count: 4 },
		[RallyAnimatorState.WALL_JUMP]: { delay: 0.2, count: 5 },
		// [RallyAnimatorState.STUNNED]: { delay: 0.2, count: 1 },
	};

	constructor(texture: string) {
		super(32, 48, texture, null, RallyAnimator.ANIMATION_LINES, 100);
	}

	/** Picks the animation state from the block's physical state. */
	update(
		block: platformEngine.Block<any, any>,
		walker: platformEngine.Walker,
		direction: platformEngine.Direction,
		current: number
	): platformEngine.StateReturn {
		const b = block as PlayerBlock;
		const S = RallyAnimatorState;
		const to = (s: number): platformEngine.StateReturn =>
			current === s ? { type: 'loop' } : { type: 'switch', state: s };

		if (b.stunned) return to(S.STUNNED);
		const grounded = walker.onFloor();
		if (!grounded && b.wallJumping && b.velocity.y < 0) return to(S.WALL_JUMP);
		const onWall =
			(walker.onLeft() && direction.dir < 0) ||
			(walker.onRight() && direction.dir > 0);

		// Follow the same wall-state transitions as the shared Bot animator.
		if (onWall && !grounded) {
			if (current === S.WALL_SLIDE) return { type: 'loop' };
			return to(S.WALL_SLIDE);
		}
		if (current === S.WALL_SLIDE && b.velocity.y < 0) return to(S.WALL_JUMP);
		if (current === S.WALL_JUMP && b.velocity.y < 0) return { type: 'loop' };
		if (!grounded) {
			if (b.velocity.y < -35) return to(S.JUMPING);
			return to(S.FALLING);
		}
		return Math.abs(b.velocity.x) > 20 ? to(S.RUNNING) : to(S.IDLE);
	}

	getVisualZoom(): number {
		return 1.3;
	}
}

class Walker extends platformEngine.Walker {
	
}

/* -------------------------------------------------------------------------- */
/* Blocks                                                                     */
/* -------------------------------------------------------------------------- */

type EntityKind = 'item-box' | 'banana' | 'shell' | 'bomb' | 'explosion';

/**
 * Non-solid game entity. The engine still runs detectCollision for these blocks,
 * even though applyCollision disables physical response. Authoritative contacts
 * are handled by GMRally; hazard subclasses own their replicated state.
 */
class Entity extends platformEngine.Block<ClientData, RallyEngineData> {
	active = true;

	constructor(
		readonly kind: EntityKind,
		readonly entityId: number,
		readonly sourceIndex: number,
		readonly entitySize: number
	) {
		super();
	}

	getSize() {
		const size = this.active ? this.entitySize : 0;
		return { width: size, height: size };
	}

	applyCollision(
		_id: number,
		_clientData: ClientData | null,
		_other: platformEngine.BlockEntry<RallyEngineData>
	): boolean {
		return false;
	}

	override detectCollision(
		_id: platformEngine.BlockId,
		other: platformEngine.BlockEntry<RallyEngineData>,
		_entrySide: platformEngine.Side,
		engine: platformEngine.IBlockEngine<RallyEngineData>,
		_clientData: ClientData | null
	): void {
		if (!this.active) return;
		if (this.kind === 'banana' && other.category === 'platform') {
			engine.game.landBanana(this.entityId);
			return;
		}
		// Explosions are visual/effect entities and must not generate contacts.
		if (this.kind === 'explosion' || !(other.block instanceof PlayerBlock)) return;
		engine.game.handleEntityContact(this, other.block.index);
	}
}

/**
 * Engine block of a player. It holds the live physical state (position, velocity);
 * Player copies it back every frame so everything can be saved.
 */
class PlayerBlock extends platformEngine.Block<ClientData, RallyEngineData> {
	readonly velocity = { x: 0, y: 0 };
	readonly direction = { dir: 0, acc: RUN_ACC, softDec: RUN_SOFT_DEC, hardDec: RUN_HARD_DEC };
	readonly walker = new Walker();
	readonly effects = new platformEngine.VelocityEffectHandler();

	// Display-only flags consumed by the shared animator
	wallSliding = false;
	wallJumping = false;
	stunned = false;
	/** True while the player's feet overlap mud; jumping is disabled on mud. */
	mudContact = false;
	mudVmax = -1;

	constructor(readonly index: number) {
		super();
	}

	/** An inactive player (waiting to respawn) is off the map: zero size, no contacts. */
	active = true;

	getSize() {
		const on = this.active;
		return { width: on ? PLAYER_W : 0, height: on ? PLAYER_H : 0 };
	}
	getWalker() { return this.walker; }
	getDirection() { return this.direction; }
	getVelocity() { return this.velocity; }
	getVelocityEffects() { return this.effects; }

	createAnimator() {
		return new RallyAnimator('player');
	}

	/** Players never collide with each other: it is a race, not a brawl. */
	applyCollision(
		_id: number,
		_clientData: ClientData | null,
		other: platformEngine.BlockEntry<RallyEngineData>
	): boolean {
		return other.category !== 'player' && !(other.block instanceof Entity);
	}

	override detectCollision(
		_id: platformEngine.BlockId,
		_other: platformEngine.BlockEntry<RallyEngineData>,
		_entrySide: platformEngine.Side,
		_engine: platformEngine.IBlockEngine<RallyEngineData>,
		_clientData: ClientData | null
	): void {}

	processBeforeEngine(_id: number, dt: number, engine: RallyEngine) {
		const player = engine.game.players[this.index];
		if (player.respawn <= 0) this.velocity.y += dt * GRAVITY;
		engine.game.beforePlayerStep(this.index, this, dt);
	}

	processAfterEngine(_id: number, dt: number, engine: RallyEngine) {
		engine.game.afterPlayerStep(this.index, this, dt);
	}
}

/**
 * Static or moving platform. A moving platform follows a pure function of
 * levelTime, so its position never needs to be saved.
 */
class PlatformBlock extends platformEngine.Block<ClientData, RallyEngineData> {
	private forced: platformEngine.Velocity | null = null;
	readonly trampoline: number;
	readonly mud: number;

	constructor(readonly def: PlatformDef) {
		super();
		this.x = def.x;
		this.y = def.y;
		this.trampoline = def.trampoline ?? -1;
		this.mud = def.mud ?? -1;
	}

	// The engine calls this on contact, so launch impulses are applied immediately.
	override detectCollision(
		_id: platformEngine.BlockId,
		other: platformEngine.BlockEntry<RallyEngineData>,
		_entrySide: platformEngine.Side,
		_engine: platformEngine.IBlockEngine<RallyEngineData>,
		_clientData: ClientData | null
	): void {
		if (this.trampoline < 0) return;
		const horizontal = this.def.skin === 'horizontal-trampoline';
		if (other.block instanceof PlayerBlock) {
			if (horizontal) other.block.velocity.x = Math.sign(other.block.velocity.x || other.block.direction.dir || 1) * this.trampoline;
			else {
				// The top face always launches; a side launches only a player running
				// into it on the ground. An airborne player touching the side (e.g.
				// wedged under a ceiling next to the spring) would otherwise be glued
				// there, relaunched into the ceiling every frame.
				const top = this.y - this.def.h / 2;
				const fromTop = other.block.y + PLAYER_H / 2 <= top + TRAMPOLINE_TOP_TOLERANCE;
				if (!fromTop && !other.block.walker.onFloor()) return;
				other.block.velocity.y = -this.trampoline;
			}
			// A spring is a landing: it ends a hit, otherwise a stunned player
			// (no control, no horizontal speed) would bounce on it forever.
			_engine.game.endHit(other.block.index);
		} else if (other.block instanceof Entity) {
			const entity = other.block as Entity & { vx?: number; vy?: number };
			if (typeof entity.vx === 'number' && typeof entity.vy === 'number') {
				if (horizontal) entity.vx = Math.sign(entity.vx || 1) * this.trampoline;
				else entity.vy = -this.trampoline;
			}
		}
	}

	getSize() { return { width: this.def.w, height: this.def.h }; }
	getForcedVelocity() { return this.forced; }

	/** Gives the engine the exact velocity so it can carry the players standing on it. */
	processBeforeEngine(_id: number, _dt: number, engine: RallyEngine) {
		if (!this.def.move) return;
		const s = samplePlatform(this.def, engine.game.levelTime);
		this.forced = { x: s.vx, y: s.vy };
	}

	/** Re-snaps the position onto the analytic trajectory to avoid any drift. */
	processAfterEngine(_id: number, _dt: number, engine: RallyEngine) {
		if (!this.def.move) return;
		const s = samplePlatform(this.def, engine.game.levelTime);
		this.x = s.x;
		this.y = s.y;
	}
}

/* -------------------------------------------------------------------------- */
/* Player (everything here is shared via save / load)                         */
/* -------------------------------------------------------------------------- */

class Player {
	connected = true;

	// Mirror of the authoritative physical state.
	x = 0;
	y = 0;
	vx = 0;
	vy = 0;

	facing = 1;
	jumpBuffer = 0;
	wallBoost = 0;
	boostTimer = 0;
	slowTimer = 0; // kept for backward-compatible snapshots; no longer used by items
	starTimer = 0;
	item = ITEM_NONE;
	pendingItem = ITEM_NONE;
	itemRollTimer = 0;
	itemQueued = false;
	respawn = 0;
	checkpoint = -1;
	subCheckpoint = -1;
	hit = false;
	hitTimer = 0;
	lapsCompleted = 0;
	finished = false;
	finishRank = -1;
	finalRanking = -1;
	points = 0;
	lapFinishCounts: number[] = Array.from({ length: LAP_COUNT }, () => -1);

	/** Full match reset. Cumulative points are intentionally retained. */
	resetForLevel(x: number, y: number) {
		this.x = x;
		this.y = y;
		this.vx = 0;
		this.vy = 0;
		this.facing = 1;
		this.jumpBuffer = 0;
		this.wallBoost = 0;
		this.boostTimer = 0;
		this.slowTimer = 0;
		this.starTimer = 0;
		this.item = ITEM_NONE;
		this.pendingItem = ITEM_NONE;
		this.itemRollTimer = 0;
		this.itemQueued = false;
		this.respawn = 0;
		this.checkpoint = 0;
		this.subCheckpoint = -1;
		this.hit = false;
		this.lapsCompleted = 0;
		this.finished = false;
		this.finishRank = -1;
		this.finalRanking = -1;
		this.lapFinishCounts = Array.from({ length: LAP_COUNT }, () => -1);
	}

	/** Reset lap-local state while retaining cumulative score and lap count. */
	resetAtSpawn(x: number, y: number) {
		this.x = x;
		this.y = y;
		this.vx = 0;
		this.vy = 0;
		this.facing = 1;
		this.jumpBuffer = 0;
		this.wallBoost = 0;
		this.boostTimer = 0;
		this.slowTimer = 0;
		this.starTimer = 0;
		// Preserve held items across a completed lap. An unfinished roulette is
		// preserved too; it continues after the player returns to the start.
		this.itemQueued = false;
		// A lap wrap is not a death respawn: keep the player visible and active.
		this.respawn = 0;
		this.checkpoint = -1;
		this.subCheckpoint = -1;
		this.hit = false;
		this.finished = false;
		this.finishRank = -1;
		this.finalRanking = -1;
	}

	private tickTimers(dt: number) {
		this.jumpBuffer = Math.max(0, this.jumpBuffer - dt);
		this.wallBoost = Math.max(0, this.wallBoost - dt);
		this.boostTimer = Math.max(0, this.boostTimer - dt);
		this.slowTimer = Math.max(0, this.slowTimer - dt);
		this.starTimer = Math.max(0, this.starTimer - dt);
		this.hitTimer = Math.max(0, this.hitTimer - dt);
	}

	/** All controls are ignored during a hit, including buffered inputs. */
	control(block: PlayerBlock, dt: number) {
		this.tickTimers(dt);
		block.wallSliding = false;
		block.wallJumping = this.wallBoost > 0;
		// Off the map while waiting to respawn.
		block.active = this.respawn <= 0;
		block.stunned = this.hit;

		if (this.respawn > 0 || this.hit) {
			block.direction.dir = 0;
			this.jumpBuffer = 0;
			this.itemQueued = false;
			if (this.respawn > 0) this.freeze(block);
			return;
		}

		// Finished players still use the normal movement and terrain response; only runInput is blocked.
		if (this.finished) {
			this.jumpBuffer = 0;
			this.itemQueued = false;
		}

		// Mud disables both ground jumps and wall jumps. Clear the buffered input
		// too, so a jump pressed while on mud cannot fire after leaving it.
		if (block.mudContact) this.jumpBuffer = 0;

		const onFloor = block.walker.onFloor();
		const pushingWall =
			(this.facing > 0 && block.walker.onRight()) ||
			(this.facing < 0 && block.walker.onLeft());

		// Running into a wall on the floor turns around, unless a spring has just
		// launched the player (moving up): it keeps running over the spring.
		if (pushingWall && onFloor && block.velocity.y >= 0) {
			this.facing = -this.facing;
		} else if (pushingWall) {
			this.slideOnWall(block, dt);
		} else if (onFloor && this.jumpBuffer > 0) {
			block.velocity.y = -JUMP_VELOCITY;
			this.jumpBuffer = 0;
		}

		this.applyDirection(block);
	}

	private freeze(block: PlayerBlock) {
		block.velocity.x = 0;
		block.velocity.y = 0;
		block.direction.dir = 0;
		this.jumpBuffer = 0;
		this.itemQueued = false;
	}

	private slideOnWall(block: PlayerBlock, dt: number) {
		block.wallSliding = true;
		if (block.velocity.y > 0) {
			block.velocity.y -= GRAVITY * (1 - WALL_GRAVITY_FACTOR) * dt;
			block.velocity.y = Math.min(block.velocity.y, WALL_SLIDE_MAX_SPEED);
		}
		if (this.jumpBuffer > 0) {
			this.facing = -this.facing;
			this.wallBoost = WALLJUMP_BOOST_TIME;
			block.velocity.y = -WALLJUMP_Y;
			this.jumpBuffer = 0;
			block.wallSliding = false;
			block.wallJumping = true;
		}
	}

	private applyDirection(block: PlayerBlock) {
		let speed = this.wallBoost > 0 ? WALLJUMP_VELOCITY : RUN_SPEED;
		if (block.mudVmax >= 0 && this.boostTimer <= 0 && this.starTimer <= 0) speed = Math.min(speed, block.mudVmax);
		if (this.boostTimer > 0 || this.starTimer > 0) speed *= BOOST_MULT;
		block.direction.dir = this.facing * speed;
	}

	save() {
		return {
			x: this.x, y: this.y, vx: this.vx, vy: this.vy,
			connected: this.connected, facing: this.facing,
			jumpBuffer: this.jumpBuffer, wallBoost: this.wallBoost,
			boostTimer: this.boostTimer, slowTimer: this.slowTimer, starTimer: this.starTimer,
			item: this.item, pendingItem: this.pendingItem, itemRollTimer: this.itemRollTimer,
			itemQueued: this.itemQueued, respawn: this.respawn,
			checkpoint: this.checkpoint, subCheckpoint: this.subCheckpoint, hit: this.hit,
			hitTimer: this.hitTimer, lapsCompleted: this.lapsCompleted, finished: this.finished,
			finishRank: this.finishRank, finalRanking: this.finalRanking, points: this.points,
			lapFinishCounts: this.lapFinishCounts,
		};
	}

	load(obj: Fields) {
		this.x = obj.x; this.y = obj.y; this.vx = obj.vx; this.vy = obj.vy;
		this.connected = obj.connected;
		this.facing = obj.facing === 0 ? 1 : obj.facing;
		this.jumpBuffer = obj.jumpBuffer ?? 0; this.wallBoost = obj.wallBoost ?? 0;
		this.boostTimer = obj.boostTimer ?? 0; this.slowTimer = obj.slowTimer ?? 0;
		this.starTimer = obj.starTimer ?? 0;
		this.item = obj.item ?? ITEM_NONE; this.pendingItem = obj.pendingItem ?? ITEM_NONE;
		this.itemRollTimer = obj.itemRollTimer ?? 0; this.itemQueued = obj.itemQueued ?? false;
		this.respawn = obj.respawn ?? 0; this.checkpoint = obj.checkpoint ?? -1;
		this.subCheckpoint = obj.subCheckpoint ?? -1; this.hit = obj.hit ?? false;
		this.hitTimer = obj.hitTimer ?? 0;
		this.lapsCompleted = obj.lapsCompleted ?? 0; this.finished = obj.finished ?? false;
		this.finishRank = obj.finishRank ?? -1;
		this.finalRanking = obj.finalRanking ?? -1;
		this.points = obj.points ?? 0;
		this.lapFinishCounts = [...(obj.lapFinishCounts ?? Array.from({ length: LAP_COUNT }, () => -1))];
	}
}

/* -------------------------------------------------------------------------- */
/* Client-only data                                                           */
/* -------------------------------------------------------------------------- */

class Camera {
	x = 0;
	y = 0;
	static readonly SCALE = 0.8;
	private static readonly LOOK_AHEAD = 250;
	private static readonly SMOOTH = 8;
	/** Highest camera-center y, so the view's bottom edge never goes past the level's cameraBottom. */
	maxY = Number.POSITIVE_INFINITY;

	setBottomLimit(worldBottom: number | undefined) {
		this.maxY = worldBottom === undefined
			? Number.POSITIVE_INFINITY
			: worldBottom - HEIGHT / 2 / Camera.SCALE;
	}

	/** Smoothly follows the player, looking ahead in the running direction. */
	update(px: number, py: number, facing: number, dt: number) {
		const k = Math.min(1, Camera.SMOOTH * dt);
		this.x += (px + facing * Camera.LOOK_AHEAD - this.x) * k;
		this.y += (Math.min(py, this.maxY) - this.y) * k;
		this.y = Math.min(this.y, this.maxY);
	}

	/** Instantly moves the camera (level start / respawn). */
	teleport(px: number, py: number) {
		this.x = px;
		this.y = Math.min(py, this.maxY);
	}

	getCoords() { return { x: this.x, y: this.y }; }
}

function ordinalSuffix(rank: number) {
	if (rank % 100 >= 11 && rank % 100 <= 13) return "th";
	switch (rank % 10) {
		case 1: return "st";
		case 2: return "nd";
		case 3: return "rd";
		default: return "th";
	}
}

class ClientData {
	firstFrame = true;
	readonly html: HTMLDivElement;
	readonly camera = new Camera();
	readonly backdrop = new gfx.RallyBackdrop();
	readonly fx = new gfx.ParticleSystem();
	private lastLevel = -1;
	private lastRespawn = 0;
	private lastX = Number.NaN;
	private lastY = Number.NaN;
	private wasRollingItem = false;
	private revealUntil = 0;
	private revealItem = ITEM_NONE;
	private lastGameTime = Number.NaN;
	private frameDelta = 1 / 60;
	/** Wall-clock style time that keeps running for purely cosmetic animations. */
	visualTime = 0;
	private readonly shellAnimations: Record<number, { step: number; delay: number }> = {};
	private readonly shellTrails = new Map<number, { x: number; y: number }[]>();
	private readonly lastBoostTimers: number[] = [];
	private readonly lastStarTimers: number[] = [];
	private readonly boostParticleTimers: number[] = [];
	private readonly playerFx: Array<{
		vy: number; grounded: boolean; hit: boolean; respawn: number;
		laps: number; finished: boolean; dustTimer: number; sparkleTimer: number;
	}> = [];
	private readonly seenExplosions = new Set<number>();
	private lastBoxCooldowns: number[] = [];
	private shake = 0;
	private lastRank = -1;
	private rankPulse = 0;
	private lapPulse = 0;
	private banner: { text: string; sub: string | null; start: number; duration: number; colors: [string, string] } | null = null;

	/** One entry per player; null for anonymous players. */
	constructor(readonly names: (string | null)[] = []) {
		this.html = document.createElement("div");
		this.html.classList.add("game-rally-root");
		this.html.style.pointerEvents = "none";
		this.html.style.position = "absolute";
		this.html.style.inset = "0";
		this.html.style.width = "100%";
		this.html.style.height = "100%";
		// The whole HUD (lap counter included) is drawn on the canvas.
	}

	/** Camera shake offset in world units. */
	getShake(): { x: number; y: number } {
		if (this.shake <= 0.01) return { x: 0, y: 0 };
		const t = this.visualTime * 60;
		return {
			x: Math.sin(t * 1.7) * this.shake * 18,
			y: Math.cos(t * 2.3) * this.shake * 14,
		};
	}

	/** Shell positions over the last frames, for motion trails. */
	getShellTrail(entityId: number) {
		return this.shellTrails.get(entityId) ?? [];
	}

	drawHud(ctx: CanvasRenderingContext2D, game: GMRally, playerIdx: number) {
		const player = game.players[playerIdx];
		const finished = player.finalRanking !== -1 || player.finished;
		gfx.drawLapPanel(ctx, Math.min(player.lapsCompleted + 1, LAP_COUNT), LAP_COUNT, finished, game.levelTime, this.lapPulse);
		gfx.drawProgressBar(ctx, WIDTH, LAP_COUNT, game.players.map((p, i) => ({
			progress: game.getRaceProgress(i),
			local: i === playerIdx,
			finished: p.finished || p.finalRanking !== -1,
		})).filter((_, i) => game.players[i].connected || i === playerIdx), this.visualTime);
		if (this.banner) {
			const age = this.visualTime - this.banner.start;
			gfx.drawBanner(ctx, WIDTH, HEIGHT, this.banner.text, this.banner.sub, age, this.banner.duration, this.banner.colors);
			if (age > this.banner.duration) this.banner = null;
		}
	}

	private showBanner(text: string, sub: string | null, colors: [string, string], duration = 1.7) {
		this.banner = { text, sub, start: this.visualTime, duration, colors };
	}

	/**
	 * Temporary standings, top-right: shown as soon as a first player has
	 * finished the race, and filled in as the others cross the line.
	 */
	drawFinishStandings(ctx: CanvasRenderingContext2D, game: GMRally, playerIdx: number) {
		const finishers = game.players
			.map((p, index) => ({ index, rank: p.finalRanking >= 0 ? p.finalRanking : p.finishRank, finished: p.finished || p.finalRanking >= 0 }))
			.filter(f => f.finished && f.rank >= 0)
			.sort((a, b) => a.rank - b.rank);
		if (finishers.length === 0) return;

		const rowHeight = 46;
		const padding = 14;
		const width = 420;
		const x = WIDTH - 24 - width;
		const y = 200; // Below the item roulette box.

		gfx.drawPanel(ctx, x, y, width, padding * 2 + rowHeight * finishers.length + 44);
		ctx.save();
		ctx.font = "900 24px 'Arial Black', Arial, sans-serif";
		ctx.fillStyle = "#9fc3ff";
		ctx.textAlign = "left";
		ctx.textBaseline = "middle";
		ctx.fillText("FINISHED", x + 18, y + padding + 14);
		ctx.restore();

		ctx.save();
		ctx.translate(0, 40);
		ctx.font = "bold 32px Arial, sans-serif";
		ctx.textBaseline = "middle";
		ctx.lineJoin = "round";
		ctx.lineWidth = 5;
		ctx.strokeStyle = "#000";

		finishers.forEach((f, row) => {
			const position = f.rank + 1;
			const name = this.names[f.index] ?? "Anonymous";
			const label = `${position}${ordinalSuffix(position)} : `;
			const rowY = y + padding + rowHeight * (row + 0.5);

			ctx.textAlign = "left";
			ctx.fillStyle = position === 1 ? "#FFD700" : position === 2 ? "#ECEFF1" : position === 3 ? "#FFAB40" : "#80DEEA";
			ctx.strokeText(label, x + 18, rowY);
			ctx.fillText(label, x + 18, rowY);

			const labelWidth = ctx.measureText(label).width;
			const maxNameWidth = width - 36 - labelWidth;
			let shown = name;
			while (shown.length > 1 && ctx.measureText(shown).width > maxNameWidth) {
				shown = shown.slice(0, -1);
			}
			if (shown !== name) shown = shown.slice(0, -1) + "…";

			ctx.fillStyle = f.index === playerIdx ? "#FFF59D" : "#FFFFFF";
			ctx.strokeText(shown, x + 18 + labelWidth, rowY);
			ctx.fillText(shown, x + 18 + labelWidth, rowY);
		});

		ctx.restore();
	}

	drawRacePosition(ctx: CanvasRenderingContext2D, game: GMRally, playerIdx: number) {
		const ranking = game.getRaceRanking();
		const rank = ranking.indexOf(playerIdx) + 1;

		// Early exit if the player is not ranked
		if (rank <= 0) return;

		// Determine ordinal suffix (1st, 2nd, 3rd, 4th, etc.)
		const suffix = ordinalSuffix(rank);

		ctx.save();

		// 1. Font setups (Enlarged size)
		const numberFont = "900 120px 'Arial Black', Impact, sans-serif";
		const suffixFont = "900 50px 'Arial Black', Impact, sans-serif";

		ctx.textBaseline = "bottom";

		// 2. Measure text dimensions to avoid overlap and align properly from right margin
		ctx.font = numberFont;
		const numberWidth = ctx.measureText(`${rank}`).width;

		ctx.font = suffixFont;
		const suffixWidth = ctx.measureText(suffix).width;

		const gap = 6; // Spacing between number and suffix
		const totalWidth = numberWidth + gap + suffixWidth;

		// Canvas layout calculations
		const marginX = 36;
		const marginY = 28;

		const startX = WIDTH - marginX - totalWidth;
		const numberY = HEIGHT - marginY;
		const suffixY = numberY - 35; // Lift suffix up relative to the main baseline

		// Pop when the position changes, scaled around the bottom-right anchor.
		const pop = this.rankPulseAmount;
		if (pop > 0) {
			const s = 1 + Math.sin(pop * Math.PI) * 0.22;
			ctx.translate(WIDTH - marginX, numberY);
			ctx.scale(s, s);
			ctx.translate(-(WIDTH - marginX), -numberY);
		}

		// 3. Dynamic color gradient based on rank position
		const gradient = ctx.createLinearGradient(startX, numberY - 110, startX, numberY);

		if (rank === 1) {
			// Gold gradient for 1st place
			gradient.addColorStop(0, "#FFF59D");
			gradient.addColorStop(0.5, "#FFD700");
			gradient.addColorStop(1, "#FF8F00");
		} else if (rank === 2) {
			// Silver/Chrome gradient for 2nd place
			gradient.addColorStop(0, "#FFFFFF");
			gradient.addColorStop(0.5, "#ECEFF1");
			gradient.addColorStop(1, "#78909C");
		} else if (rank === 3) {
			// Bronze gradient for 3rd place
			gradient.addColorStop(0, "#FFCC80");
			gradient.addColorStop(0.5, "#E65100");
			gradient.addColorStop(1, "#BF360C");
		} else {
			// Neon Cyan/Blue gradient for remaining ranks
			gradient.addColorStop(0, "#80DEEA");
			gradient.addColorStop(0.5, "#00B0FF");
			gradient.addColorStop(1, "#1565C0");
		}

		// 4. Drop shadow settings for contrast against gameplay background
		ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
		ctx.shadowBlur = 16;
		ctx.shadowOffsetX = 5;
		ctx.shadowOffsetY = 7;

		// 5. Stroke configuration
		ctx.strokeStyle = "#000000";
		ctx.lineJoin = "round";
		ctx.miterLimit = 2;

		// Switch alignment to left so text flows naturally from startX without overlapping
		ctx.textAlign = "left";

		// --- DRAW RANK NUMBER (LARGE) ---
		ctx.font = numberFont;
		ctx.lineWidth = 14;
		ctx.strokeText(`${rank}`, startX, numberY);
		ctx.fillStyle = gradient;
		ctx.fillText(`${rank}`, startX, numberY);

		// --- DRAW SUFFIX (SMALL & OFFSET) ---
		const suffixX = startX + numberWidth + gap;
		ctx.font = suffixFont;
		ctx.lineWidth = 8;
		ctx.strokeText(suffix, suffixX, suffixY);
		ctx.fillText(suffix, suffixX, suffixY);

		ctx.restore();
	}

	drawItemRoulette(
		ctx: CanvasRenderingContext2D,
		game: GMRally,
		playerIdx: number,
		imageLoader: ImageLoaderFolder
	) {
		const player = game.players[playerIdx];
		if (player.finalRanking !== -1 || player.finished) {
			this.wasRollingItem = false;
			this.revealItem = ITEM_NONE;
			return;
		}
		const rolling = player.itemRollTimer > 0 && player.pendingItem !== ITEM_NONE;
		const heldItem = rolling ? ITEM_NONE : player.item;

		if (this.wasRollingItem && !rolling) {
			this.revealItem = player.item;
			this.revealUntil = game.levelTime + 0.42;
		}
		if (rolling) this.revealItem = ITEM_NONE;
		this.wasRollingItem = rolling;

		if (!rolling && heldItem === ITEM_NONE && game.levelTime >= this.revealUntil) {
			this.revealItem = ITEM_NONE;
		}
		const item = heldItem !== ITEM_NONE ? heldItem : this.revealItem;
		if (!rolling && item === ITEM_NONE) return;

		// Draw after the world transform has been restored: this HUD is camera-free.
		const x = WIDTH - 180;
		const y = 22;
		const size = 156;
		const inset = 8;
		const innerX = x + inset;
		const innerY = y + inset;
		const innerSize = size - inset * 2;

		ctx.save();
		ctx.shadowColor = '#0009';
		ctx.shadowBlur = 18;
		ctx.shadowOffsetY = 7;
		const frame = ctx.createLinearGradient(x, y, x + size, y + size);
		frame.addColorStop(0, '#f8ffff');
		frame.addColorStop(0.38, '#9fb9d5');
		frame.addColorStop(1, '#455d82');
		ctx.fillStyle = frame;
		ctx.beginPath();
		ctx.roundRect(x, y, size, size, 18);
		ctx.fill();
		ctx.shadowColor = 'transparent';
		ctx.lineWidth = 2;
		ctx.strokeStyle = '#253a5a';
		ctx.stroke();

		ctx.save();
		ctx.beginPath();
		ctx.roundRect(innerX, innerY, innerSize, innerSize, 10);
		ctx.clip();
		const background = ctx.createRadialGradient(
			innerX + innerSize * 0.45, innerY + innerSize * 0.22, 2,
			innerX + innerSize * 0.5, innerY + innerSize * 0.56, innerSize
		);
		background.addColorStop(0, '#426fa4');
		background.addColorStop(1, '#193158');
		ctx.fillStyle = background;
		ctx.fillRect(innerX, innerY, innerSize, innerSize);
		ctx.shadowColor = 'transparent';

		if (rolling) {
			const progress = Math.max(0, Math.min(1, 1 - player.itemRollTimer / ITEM_ROLL_TIME));
			const eased = 1 - Math.pow(1 - progress, 4.2);
			const winnerIndex = 48 + (player.pendingItem * 3 % 6);
			const reelPosition = eased * winnerIndex;
			const cell = 68;
			const center = innerY + innerSize / 2;

			ctx.fillStyle = '#8fcaff20';
			ctx.fillRect(innerX + 2, center - cell / 2, innerSize - 4, cell);
			ctx.strokeStyle = '#e5f4ffb5';
			ctx.lineWidth = 2;
			ctx.beginPath();
			ctx.moveTo(innerX + 6, center - cell / 2);
			ctx.lineTo(innerX + innerSize - 6, center - cell / 2);
			ctx.moveTo(innerX + 6, center + cell / 2);
			ctx.lineTo(innerX + innerSize - 6, center + cell / 2);
			ctx.stroke();

			const rouletteItems = [ITEM_BANANA, ITEM_GREEN_SHELL, ITEM_RED_SHELL, ITEM_BLUE_SHELL, ITEM_MUSHROOM, ITEM_STAR, ITEM_BOMB];
			const first = Math.floor(reelPosition);
			for (let offset = -2; offset <= 2; offset++) {
				const index = first + offset;
				const reelItem = index === winnerIndex
					? player.pendingItem
					: rouletteItems[((index * 7 + Math.floor(index / 3) * 5) % rouletteItems.length + rouletteItems.length) % rouletteItems.length];
				const itemY = center + (index - reelPosition) * cell;
				if (itemY < innerY - cell || itemY > innerY + innerSize + cell) continue;
				const distance = Math.abs(itemY - center) / cell;
				const scale = 1 - Math.min(0.25, distance * 0.14);
				drawItemTexture(ctx, imageLoader, reelItem, innerX + innerSize / 2, itemY, 52 * scale, 0, game.levelTime * 3 + index * 0.2);
			}
		} else {
			let scale = 1;
			let rotation = 0;
			if (game.levelTime < this.revealUntil) {
				const t = Math.max(0, Math.min(1, 1 - (this.revealUntil - game.levelTime) / 0.42));
				if (t < 0.72) {
					const q = t / 0.72;
					scale = 0.52 + 0.63 * (1 - Math.pow(1 - q, 2));
					rotation = -0.28 * (1 - q);
				} else {
					const q = (t - 0.72) / 0.28;
					scale = 1.15 - 0.15 * q;
					rotation = 0.05 * (1 - q);
				}
			} else {
				scale = 1 + Math.sin(game.levelTime * 4) * 0.025;
			}
			drawItemTexture(ctx, imageLoader, item, innerX + innerSize / 2, innerY + innerSize / 2, 92 * scale, rotation, game.levelTime * 2);
		}

		ctx.restore();
		// Subtle gloss, drawn on the main canvas rather than a separate DOM canvas.
		const gloss = ctx.createLinearGradient(x, y, x + size, y + size);
		gloss.addColorStop(0, '#ffffff30');
		gloss.addColorStop(0.38, '#ffffff00');
		gloss.addColorStop(0.72, '#ffffff00');
		gloss.addColorStop(1, '#ffffff12');
		ctx.fillStyle = gloss;
		ctx.beginPath();
		ctx.roundRect(x + inset, y + inset, innerSize, innerSize, 10);
		ctx.fill();
		ctx.restore();
	}

	/** Update the camera, shell animations, event-driven effects and particles. */
	update(game: GMRally, playerIdx: number) {
		const player = game.players[playerIdx];

		this.frameDelta = Number.isFinite(this.lastGameTime)
			? Math.max(0, Math.min(0.1, game.levelTime - this.lastGameTime))
			: 1 / 60;
		// A rewind (snapshot load) must not produce a negative or huge delta.
		if (game.levelTime < this.lastGameTime) this.frameDelta = 0;
		this.lastGameTime = game.levelTime;
		this.visualTime += this.frameDelta > 0 ? this.frameDelta : 1 / 60;
		const dt = this.frameDelta;

		// Advance each projectile's animation independently and discard stale entries.
		const liveShellIds = new Set<number>();
		for (const shell of game.getShellsForAnimation()) {
			liveShellIds.add(shell.entityId);
			const count = getShellFrameCount(shell.itemKind);
			const animation = this.shellAnimations[shell.entityId] ?? { step: 0, delay: SHELL_FRAME_DELAY };
			animation.delay -= this.frameDelta;
			while (animation.delay <= 0) {
				animation.step = (animation.step + 1) % count;
				animation.delay += SHELL_FRAME_DELAY;
			}
			this.shellAnimations[shell.entityId] = animation;

			const trail = this.shellTrails.get(shell.entityId) ?? [];
			const last = trail[trail.length - 1];
			if (!last || Math.hypot(last.x - shell.x, last.y - shell.y) > 4) {
				// A jump bigger than a few frames of travel is a snapshot correction: restart the trail.
				if (last && Math.hypot(last.x - shell.x, last.y - shell.y) > 200) trail.length = 0;
				trail.push({ x: shell.x, y: shell.y });
				if (trail.length > 10) trail.shift();
			}
			this.shellTrails.set(shell.entityId, trail);
		}
		for (const id of Object.keys(this.shellAnimations)) {
			if (!liveShellIds.has(Number(id))) delete this.shellAnimations[Number(id)];
		}
		for (const id of this.shellTrails.keys()) {
			if (!liveShellIds.has(id)) this.shellTrails.delete(id);
		}

		// Emit a continuous, timed trail while a mushroom boost is active.
		game.players.forEach((current, i) => {
			const previousBoost = this.lastBoostTimers[i] ?? 0;
			const previousStar = this.lastStarTimers[i] ?? 0;
			const starWasActivated = current.starTimer > previousStar + 0.05;
			const boostStarted = current.boostTimer > previousBoost + 0.05 && !starWasActivated;
			if (boostStarted) {
				this.boostParticleTimers[i] = 0;
				this.fx.ring(current.x, current.y, 70, '#ffb300', 0.35);
			}
			if (starWasActivated) {
				this.fx.burst(current.x, current.y, 18, 520, ['#fff59d', '#ffd54f', '#ffffff', '#80deea', '#f48fb1'], 'star');
				this.fx.ring(current.x, current.y, 90, '#fff59d', 0.4);
			}
			if (current.boostTimer > 0 && current.starTimer <= 0 && current.respawn <= 0) {
				this.boostParticleTimers[i] = (this.boostParticleTimers[i] ?? 0) - this.frameDelta;
				while (this.boostParticleTimers[i] <= 0) {
					this.spawnBoostTrailParticles(current.x, current.y, current.facing);
					this.boostParticleTimers[i] += 0.045;
				}
			} else {
				this.boostParticleTimers[i] = 0;
			}
			this.lastBoostTimers[i] = current.boostTimer;
			this.lastStarTimers[i] = current.starTimer;
		});

		if (dt > 0) this.detectPlayerEvents(game, playerIdx, dt);
		if (dt > 0) this.detectWorldEvents(game, playerIdx);
		this.fx.update(dt);

		// Cosmetic decay.
		this.shake = Math.max(0, this.shake - dt * 2.4);
		this.rankPulse = Math.max(0, this.rankPulse - dt * 3);
		this.lapPulse = Math.max(0, this.lapPulse - dt * 2);
		const rank = game.getRaceRanking().indexOf(playerIdx) + 1;
		if (this.lastRank > 0 && rank > 0 && rank !== this.lastRank) this.rankPulse = 1;
		this.lastRank = rank;

		this.camera.setBottomLimit(game.currentLevel().cameraBottom);

		// Snap at match start and when a respawn finishes.
		if (this.lastLevel !== game.levelIndex ||
			(this.lastRespawn > 0 && player.respawn <= 0) ||
			(Number.isFinite(this.lastX) && Math.abs(player.x - this.lastX) > 500) ||
			(Number.isFinite(this.lastY) && Math.abs(player.y - this.lastY) > 500)) {
			this.camera.teleport(player.x, player.y);
		}
		this.lastLevel = game.levelIndex;
		this.lastRespawn = player.respawn;
		this.lastX = player.x;
		this.lastY = player.y;
		this.camera.update(player.x, player.y, player.facing, this.frameDelta || 1 / 60);
	}

	/** Dust, landings, hits, respawns and lap announcements, inferred from state changes. */
	private detectPlayerEvents(game: GMRally, playerIdx: number, dt: number) {
		game.players.forEach((p, i) => {
			const surface = game.getPlayerSurface(i);
			const prev = this.playerFx[i] ?? {
				vy: p.vy, grounded: surface.grounded, hit: p.hit, respawn: p.respawn,
				laps: p.lapsCompleted, finished: p.finished, dustTimer: 0, sparkleTimer: 0,
			};
			const feetY = p.y + PLAYER_H / 2;
			const dustColor = surface.mud ? '#7a4f2e' : '#efe2c4';
			const visible = p.respawn <= 0;

			if (visible) {
				// Landing puff, scaled by the impact speed.
				if (surface.grounded && !prev.grounded && prev.vy > 380) {
					const strength = Math.min(1, (prev.vy - 380) / 900);
					this.fx.dust(p.x, feetY, 5 + Math.round(strength * 9), PLAYER_W, dustColor);
				}
				// Take-off puff.
				if (prev.grounded && !surface.grounded && p.vy < -500) {
					this.fx.dust(p.x, feetY, 5, PLAYER_W * 0.6, dustColor);
				}
				// Running dust.
				prev.dustTimer -= dt;
				if (surface.grounded && Math.abs(p.vx) > 180 && prev.dustTimer <= 0) {
					this.fx.dust(p.x - Math.sign(p.vx) * PLAYER_W * 0.3, feetY, surface.mud ? 2 : 1, 10, dustColor, -Math.sign(p.vx));
					prev.dustTimer = surface.mud ? 0.05 : 0.09;
				}
				// Wall slide scraping.
				if (surface.wallSliding && prev.dustTimer <= 0) {
					this.fx.dust(p.x + p.facing * PLAYER_W / 2, p.y + PLAYER_H * 0.3, 1, 6, '#d9d2c0');
					prev.dustTimer = 0.06;
				}
				// Star sparkles.
				prev.sparkleTimer -= dt;
				if (p.starTimer > 0 && prev.sparkleTimer <= 0) {
					this.fx.add({
						kind: 'star', x: p.x + (Math.random() - 0.5) * 60, y: p.y + (Math.random() - 0.5) * 80,
						vx: (Math.random() - 0.5) * 60, vy: -60 - Math.random() * 60,
						life: 0.5, size: 6 + Math.random() * 5,
						color: `hsl(${Math.floor(Math.random() * 360)}, 100%, 75%)`, spin: 6,
					});
					prev.sparkleTimer = 0.04;
				}
				// Got hit.
				if (p.hit && !prev.hit) {
					this.fx.burst(p.x, p.y, 16, 620, ['#ffffff', '#ffe082', '#ff8a65']);
					this.fx.ring(p.x, p.y, 80, '#ffffff', 0.3);
					if (i === playerIdx) this.shake = Math.max(this.shake, 0.7);
				}
			}

			// Respawn sparkle.
			if (prev.respawn > 0 && p.respawn <= 0) {
				this.fx.burst(p.x, p.y, 20, 420, ['#b3e5fc', '#ffffff', '#81d4fa'], 'star');
				this.fx.ring(p.x, p.y, 90, '#e1f5fe', 0.5);
			}

			// Local announcements.
			if (i === playerIdx) {
				const finishedNow = p.finished || p.finalRanking !== -1;
				if (finishedNow && !prev.finished) {
					const rank = (p.finalRanking >= 0 ? p.finalRanking : p.finishRank) + 1;
					this.showBanner('FINISH!', rank > 0 ? `${rank}${ordinalSuffix(rank)} place` : null, ['#fff59d', '#ff9800'], 2.6);
					this.fx.burst(p.x, p.y - 40, 40, 900, ['#ff5252', '#ffd740', '#69f0ae', '#40c4ff', '#e040fb', '#ffffff'], 'star');
				} else if (!finishedNow && p.lapsCompleted > prev.laps && p.lapsCompleted < LAP_COUNT) {
					const lap = p.lapsCompleted + 1;
					if (lap === LAP_COUNT) this.showBanner('FINAL LAP!', null, ['#ffecb3', '#ff6f00']);
					else this.showBanner(`LAP ${lap}`, null, ['#ffffff', '#64b5f6']);
					this.lapPulse = 1;
				}
				prev.finished = finishedNow;
			} else {
				prev.finished = p.finished;
			}

			prev.vy = p.vy;
			prev.grounded = surface.grounded;
			prev.hit = p.hit;
			prev.respawn = p.respawn;
			prev.laps = p.lapsCompleted;
			this.playerFx[i] = prev;
		});
	}

	/** Explosions and item box pickups. */
	private detectWorldEvents(game: GMRally, playerIdx: number) {
		const local = game.players[playerIdx];
		const live = new Set<number>();
		for (const e of game.getExplosionsForFx()) {
			live.add(e.id);
			if (this.seenExplosions.has(e.id)) continue;
			this.seenExplosions.add(e.id);
			const blue = e.itemKind === ITEM_BLUE_SHELL;
			const colors = blue ? ['#b3f5ff', '#40c4ff', '#ffffff'] : ['#fff59d', '#ffb74d', '#ff7043', '#ffffff'];
			this.fx.burst(e.x, e.y, 46, 1300, colors);
			this.fx.smoke(e.x, e.y, 14, e.radius);
			this.fx.ring(e.x, e.y, e.radius * 1.1, blue ? '#b3f5ff' : '#fff3c4', 0.5);
			const distance = Math.hypot(local.x - e.x, local.y - e.y);
			this.shake = Math.max(this.shake, Math.max(0.25, 1.2 - distance / 1400));
		}
		for (const id of this.seenExplosions) if (!live.has(id)) this.seenExplosions.delete(id);

		const items = game.currentLevel().items;
		game.boxCooldowns.forEach((cooldown, i) => {
			const before = this.lastBoxCooldowns[i] ?? 0;
			const box = items[i];
			if (box && cooldown > 0 && before <= 0) {
				this.fx.burst(box.x, box.y, 14, 520, ['#80deea', '#fff59d', '#f48fb1', '#ffffff'], 'star');
				this.fx.ring(box.x, box.y, 60, '#e0f7fa', 0.35);
			}
		});
		this.lastBoxCooldowns = [...game.boxCooldowns];
	}

	/** Return the currently selected animation frame for one projectile. */
	getShellFrame(entityId: number): number {
		return this.shellAnimations[entityId]?.step ?? 0;
	}

	/** Emit bright streaks behind the player at regular intervals during a mushroom boost. */
	private spawnBoostTrailParticles(x: number, y: number, facing: number) {
		const colors = ["#fff176", "#ffb300", "#ff6d00", "#ffffff", "#ff3d00"];
		for (let i = 0; i < 5; i++) {
			const life = 0.22 + Math.random() * 0.2;
			this.fx.add({
				kind: 'streak',
				x: x - facing * (PLAYER_W * 0.35 + Math.random() * 14),
				y: y + (Math.random() - 0.5) * PLAYER_H * 0.8,
				vx: -facing * (180 + Math.random() * 260) + (Math.random() - 0.5) * 90,
				vy: (Math.random() - 0.5) * 150,
				life, size: 4 + Math.random() * 6,
				color: colors[Math.floor(Math.random() * colors.length)],
				gravity: GRAVITY * 0.22,
			});
		}
	}

	/** Particles in world space, before the camera transform is restored. */
	drawParticles(ctx: CanvasRenderingContext2D) {
		this.fx.draw(ctx);
	}

	get rankPulseAmount() { return this.rankPulse; }
}

class TutorialData {
	/** Keep the tutorial overlay empty; the lap counter is the only DOM HUD text. */
	frame(_dt: number, _clock: number) {
		return "";
	}
}


/** Keep level selection in the protobuf schema; never inspect encoded wire bytes manually. */
function normalizeLevelIndex(index: number): number {
	if (!Number.isFinite(index) || LEVELS.length === 0) return 0;
	return ((Math.trunc(index) % LEVELS.length) + LEVELS.length) % LEVELS.length;
}

function readMapVote(data: Uint8Array): number {
	const { StartData } = protocols.get();
	try {
		const decoded = decodeFullMessage(StartData.decode(data));
		const choice = Number(decoded.choice ?? -1);
		return Number.isInteger(choice) ? choice : -1;
	} catch {
		return -1;
	}
}

function generateClientDom(unlockedSkins: string[]) {
	return {
		mapChoice: -1,
		maps: LEVELS.map(level => level.name),
		unlockedSkins,

		produce() {
			const { StartData } = protocols.get();
			const choice = (
				(
					Number.isInteger(this.mapChoice) &&
					this.mapChoice >= 0 &&
					this.mapChoice < LEVELS.length
				) 
				? this.mapChoice
				: -1
			);
			return StartData.encode({
				choice
			}).finish();
		},

		hasSkin(skin: string) {
			return this.unlockedSkins.includes(skin);
		},

		getSkinIconPath
	};
}

function getSkinTexturePath(id: string) {
	return `/assets/games/rally/skins/${id}/grid.png`;
}

function getSkinIconPath(id: string) {
	return window.IMG_ROOT_PATH + `/assets/games/rally/skins/${id}/icon.png`;
}

/* -------------------------------------------------------------------------- */
/* Game mode                                                                  */
/* -------------------------------------------------------------------------- */

class Banana extends Entity {
	vx = 0;
	vy = 0;
	owner = -1;
	arming = 0;
	grounded = false;

	constructor(entityId: number) {
		super('banana', entityId, -1, HAZARD_SIZE);
	}

	load(data: any): void {
		this.x = data.x ?? 0;
		this.y = data.y ?? 0;
		const thrown = data.thrown ?? null;
		this.vx = thrown?.vx ?? 0;
		this.vy = thrown?.vy ?? 0;
		this.owner = thrown?.owner ?? -1;
		this.grounded = !thrown;
		this.arming = 0;
		this.active = true;
	}

	save() {
		return {
			id: this.entityId, x: this.x, y: this.y,
			...(!this.grounded ? { thrown: { owner: this.owner, vx: this.vx, vy: this.vy } } : {}),
		};
	}
}

abstract class Shell extends Entity {
	vx = 0;
	vy = 0;
	/** Blue shells use this flag while taking the long route to wrap around to x=0. */
	wrapToStart = false;
	/** Prevents a second wrap if the target is still left of the shell after it respawns. */
	wrappedToStart = false;
	/** Thrower index (-1 = none). Red shells never target nor hit their thrower. */
	owner = -1;
	/** Player index a red shell is locked onto (-1 = none yet). */
	target = -1;
	/** Red shell wedged in mid-air: it stops climbing walls until it lands. */
	dropping = false;
	/** Red shell already used its single U-turn. */
	turned = false;
	abstract readonly itemKind: number;

	constructor(entityId: number) {
		super('shell', entityId, -1, HAZARD_SIZE);
	}

	load(data: any): void {
		this.x = data.x ?? 0;
		this.y = data.y ?? 0;
		const state = data.red ?? data.blue ?? data.green ?? {};
		this.vx = state.vx ?? 0;
		this.vy = state.vy ?? 0;
		this.wrapToStart = state.wrapToStart ?? false;
		this.wrappedToStart = state.wrappedToStart ?? false;
		// Red shells store player indices as index + 1 so 0 (the proto default) means none.
		this.owner = (state.owner ?? 0) - 1;
		this.target = (state.target ?? 0) - 1;
		this.dropping = state.dropping ?? false;
		this.turned = state.turned ?? false;
		this.active = true;
	}

	save() {
		const state = {
			vx: this.vx, vy: this.vy,
			...(this.itemKind === ITEM_BLUE_SHELL ? { wrapToStart: this.wrapToStart, wrappedToStart: this.wrappedToStart } : {}),
			...(this.itemKind === ITEM_RED_SHELL ? { owner: this.owner + 1, target: this.target + 1, dropping: this.dropping, turned: this.turned } : {}),
		};
		return {
			id: this.entityId, x: this.x, y: this.y,
			...(this.itemKind === ITEM_RED_SHELL ? { red: state }
				: this.itemKind === ITEM_BLUE_SHELL ? { blue: state }
				: { green: state }),
		};
	}
}

class RedShell extends Shell { readonly itemKind = ITEM_RED_SHELL; }
class GreenShell extends Shell { readonly itemKind = ITEM_GREEN_SHELL; }
/** No collision with the terrain: it flies through everything and only reacts to its target. */
class BlueShell extends Shell { readonly itemKind = ITEM_BLUE_SHELL; }

/** Thrown bomb. Not a shell: it has its own snapshot message. Explodes on landing or on any player. */
class Bomb extends Entity {
	vx = 0;
	vy = 0;
	owner = -1;

	constructor(entityId: number) {
		super('bomb', entityId, -1, HAZARD_SIZE);
	}

	load(data: any): void {
		this.x = data.x ?? 0;
		this.y = data.y ?? 0;
		this.vx = data.vx ?? 0;
		this.vy = data.vy ?? 0;
		this.owner = data.owner ?? -1;
		this.active = true;
	}

	save() {
		return { id: this.entityId, x: this.x, y: this.y, vx: this.vx, vy: this.vy, owner: this.owner };
	}
}

/** Short-lived replicated blast. Damage (everyone in `radius`) is applied once when it is created. */
class Explosion extends Entity {
	remaining = EXPLOSION_DURATION;
	readonly radius = EXPLOSION_RADIUS;
	itemKind = ITEM_BOMB;

	constructor(entityId: number, itemKind = ITEM_BOMB) {
		super('explosion', entityId, -1, EXPLOSION_RADIUS * 2);
		this.itemKind = itemKind;
	}

	load(data: any): void {
		this.x = data.x ?? 0;
		this.y = data.y ?? 0;
		this.remaining = Math.max(0, data.remaining ?? EXPLOSION_DURATION);
		this.itemKind = data.itemKind === ITEM_BLUE_SHELL ? ITEM_BLUE_SHELL : ITEM_BOMB;
		this.active = this.remaining > 0;
	}

	save() {
		return { id: this.entityId, x: this.x, y: this.y, remaining: this.remaining, itemKind: this.itemKind };
	}
}

type Hazard = Banana | Shell | Bomb | Explosion;

function isHazard(block: unknown): block is Hazard {
	return block instanceof Banana || block instanceof Shell || block instanceof Bomb || block instanceof Explosion;
}

/**
 * Names of items. The HUD icon is `item-<name>` (items/ folder, no animation);
 * the world sprite is `<name>` (entities/ folder).
 */
const ITEM_NAMES: Record<number, string> = {
	[ITEM_BANANA]: 'banana',
	[ITEM_GREEN_SHELL]: 'green-shell',
	[ITEM_RED_SHELL]: 'red-shell',
	[ITEM_BLUE_SHELL]: 'blue-shell',
	[ITEM_MUSHROOM]: 'mushroom',
	[ITEM_STAR]: 'star',
	[ITEM_BOMB]: 'bomb',
};

/** Red and green shells have 5 frames; the blue shell is a single image. */
function getShellFrameCount(itemKind: number): number {
	return itemKind === ITEM_BLUE_SHELL ? 1 : SHELL_FRAME_COUNT;
}

function drawAnimatedShellTexture(
	ctx: CanvasRenderingContext2D,
	imageLoader: ImageLoaderFolder,
	itemKind: number,
	cx: number,
	cy: number,
	size: number,
	frame: number,
) {
	const texture = imageLoader.get(ITEM_NAMES[itemKind]);
	if (!texture || size <= 0) return;
	const dx = cx - size / 2;
	const dy = cy - size / 2;
	if (itemKind === ITEM_BLUE_SHELL) {
		ctx.drawImage(texture, dx, dy, size, size);
		return;
	}
	const image = texture as HTMLImageElement;
	const width = image.naturalWidth || (texture as HTMLCanvasElement).width || SHELL_FRAME_SIZE;
	const available = Math.max(1, Math.floor(width / SHELL_FRAME_SIZE));
	const count = Math.min(SHELL_FRAME_COUNT, available);
	const sourceFrame = ((frame % count) + count) % count;
	ctx.drawImage(
		texture,
		sourceFrame * SHELL_FRAME_SIZE, 0, SHELL_FRAME_SIZE, SHELL_FRAME_SIZE,
		dx, dy, size, size,
	);
}

/** Draw the item-box sprite sheet one frame at a time, matching the shell animation cadence. */
function drawAnimatedItemBoxTexture(
	ctx: CanvasRenderingContext2D,
	imageLoader: ImageLoaderFolder,
	cx: number,
	cy: number,
	size: number,
	frame: number,
	rotation = 0,
) {
	const texture = imageLoader.get('item-box');
	if (!texture || size <= 0) return;
	const image = texture as HTMLImageElement;
	const width = image.naturalWidth || (texture as HTMLCanvasElement).width || 0;
	const height = image.naturalHeight || (texture as HTMLCanvasElement).height || 0;
	if (width <= 0 || height <= 0) return;

	// Item-box frames are assumed to be square and laid out horizontally, like shell frames.
	const frameSize = height;
	const frameCount = Math.max(1, Math.floor(width / frameSize));
	const sourceFrame = frame % frameCount;
	const pulse = 0.9 + (Math.sin(frame * 0.35) + 1) * 0.05;
	const drawSize = size * pulse;

	ctx.save();
	ctx.translate(cx, cy);
	ctx.rotate(rotation);
	ctx.globalAlpha *= 0.95;
	ctx.drawImage(
		texture,
		sourceFrame * frameSize, 0, frameSize, height,
		-drawSize / 2, -drawSize / 2, drawSize, drawSize,
	);
	ctx.restore();
}

/** Draws a single, non-animated image; optionally a procedural bomb if the texture is missing. */
function drawSprite(
	ctx: CanvasRenderingContext2D,
	imageLoader: ImageLoaderFolder,
	key: string,
	cx: number,
	cy: number,
	size: number,
	rotation: number,
	phase: number,
	bombFallback: boolean
) {
	if (size <= 0) return;
	const texture = imageLoader.get(key);
	if (gfx.isMissingTexture(texture)) {
		// The image loader returns a tiny placeholder for missing files.
		if (bombFallback) gfx.drawBomb(ctx, cx, cy + Math.sin(phase) * size * 0.018, size, rotation, phase);
		return;
	}

	ctx.save();
	ctx.translate(cx, cy + Math.sin(phase) * size * 0.018);
	ctx.rotate(rotation);
	ctx.shadowColor = '#0009';
	ctx.shadowBlur = 7;
	ctx.shadowOffsetY = 4;
	ctx.drawImage(texture, -size / 2, -size / 2, size, size);
	ctx.restore();
}

/** HUD icon of an item (items/ folder, prefix `item-`, no animation). */
function drawItemTexture(
	ctx: CanvasRenderingContext2D,
	imageLoader: ImageLoaderFolder,
	item: number,
	cx: number,
	cy: number,
	size: number,
	rotation = 0,
	phase = 0
) {
	const name = ITEM_NAMES[item];
	if (!name) return;
	drawSprite(ctx, imageLoader, `item-${name}`, cx, cy, size, rotation, phase, item === ITEM_BOMB);
}

/** World sprite of a non-animated entity (entities/ folder, no prefix). */
function drawEntitySprite(
	ctx: CanvasRenderingContext2D,
	imageLoader: ImageLoaderFolder,
	name: string,
	cx: number,
	cy: number,
	size: number,
	rotation = 0,
	phase = 0
) {
	drawSprite(ctx, imageLoader, name, cx, cy, size, rotation, phase, name === 'bomb');
}

export class GMRally extends GameMode {
	static readonly types = { Player };
	static readonly DATA = { GRAVITY, WIDTH, HEIGHT, RUN_SPEED, JUMP_VELOCITY };

	readonly players: Player[];

	// Shared, authoritative match state.
	levelIndex = 0;
	levelTime = 0;
	phase = PHASE_RACING;
	/** Shared sky clock: drives cloud positions (and sun dimming) identically on every client. */
	cloudStep = Math.random() * gfx.CLOUD_CYCLE;
	intermission = 0; // Absolute levelTime deadline for the 30-second post-finish grace period; zero means inactive.
	finishCount = 0;
	boxCooldowns: number[] = [];
	nextEntityId = 1;
	/** Leader lap from which the next non-leader opening an item box gets a blue shell. */
	blueShellPunishmentLap = 1;
	/** Replicated PRNG state for item rolls, so client prediction draws the same item as the server. */
	itemSeed = 0;

	// The world is local and deterministic. Only dynamic game state is replicated.
	// Every peer runs the full simulation: multiplayer clients predict from the last
	// server snapshot and are corrected by the next one.
	private engine: RallyEngine | null = null;
	private readonly storage: RallyStorage = { skins: [] };
	private readonly isClient: boolean;
	private worldBuilt = false;
	private playerIds: number[] = [];
	private worldIds: number[] = [];
	private itemBoxEntityIds: platformEngine.BlockId[] = [];
	private enemyColorRuleRegistered = false;

	private constructor(total: number, isClient: boolean, initialLevelIndex = 0) {
		super();
		this.levelIndex = normalizeLevelIndex(initialLevelIndex);
		this.boxCooldowns = this.currentLevel().items.map(() => 0);
		this.itemSeed = Math.floor(Math.random() * 0x100000000) >>> 0;
		this.isClient = isClient;
		this.players = Array.from({ length: total }, () => new Player());

		platformEngine.createPlatformerEngine<RallyEngineData>(
			this.isClient,
			this.storage,
			this,
			{ x: 0, y: GRAVITY }
		).then(engine => {
			this.engine = engine;
			this.buildWorldOnce();
		});
	}

	/* ---------------------------- Creation ---------------------------- */

	static async createServ(
		players: PlayerInput[],
		total: number,
		hasSkin: (gamemode: string, skinId: string, user: string) => Promise<boolean>
	) {
		const { StartDataClient } = protocols.get();
		const chosenVote = players.length > 0
			? readMapVote(players[Math.floor(Math.random() * players.length)].data)
			: -1;
		const initialLevelIndex = chosenVote >= 0 && chosenVote < LEVELS.length
			? chosenVote
			: Math.floor(Math.random() * LEVELS.length);
		const game = new GMRally(total, false, initialLevelIndex);

		const level = game.currentLevel();
		const start = firstCheckpointPosition(level);
		for (const p of game.players) {
			p.resetForLevel(start.x, start.y);
		}
		game.boxCooldowns = level.items.map(() => 0);
		game.syncBlocksFromPlayers(); // handles the case where the engine finished loading first

		const data = StartDataClient.encode({
			selectedLevel: game.levelIndex + 1,
		}).finish();
		return { game, data };
	}

	static createClient(
		{ data, origin }: MultiplayerClientEntry,
		total: number,
		_playerIdx: number,
		_playLocally: boolean,
		names: (string | null)[]
	) {
		const { StartDataClient } = protocols.get();
		let initialLevelIndex = 0;
		if (origin === 'server') {
			const decoded = decodeFullMessage(StartDataClient.decode(data));
			const selectedLevel = Number(decoded.selectedLevel ?? 0);
			if (Number.isInteger(selectedLevel) && selectedLevel > 0) initialLevelIndex = selectedLevel - 1;
		} else {
			const localVote = readMapVote(data);
			initialLevelIndex = localVote >= 0 && localVote < LEVELS.length
				? localVote
				: Math.floor(Math.random() * LEVELS.length);
		}
		// Multiplayer clients receive itemSeed with the first server snapshot.
		const game = new GMRally(total, true, initialLevelIndex);
		const clientData = new ClientData(names);


		const level = game.currentLevel();
		const start = firstCheckpointPosition(level);
		game.players.forEach(p => p.resetForLevel(start.x, start.y));
		game.boxCooldowns = level.items.map(() => 0);
		game.syncBlocksFromPlayers();
		return { game, data: clientData, html: clientData.html, skins: {} };
	}


	static readonly generateClientDom = generateClientDom;

	static readonly TEXTURES = {
		"player": "/assets/games/rally/player.png",
		'platform': "/assets/games/rally/platform.png",
		'block-grass-floor': "/assets/games/rally/blocks/grass/floor.png",
		'block-grass-grass': "/assets/games/rally/blocks/grass/grass.png",
		'block-platform-full': "/assets/games/rally/blocks/platform/full.png",
		'block-platform-left': "/assets/games/rally/blocks/platform/left.png",
		'block-platform-right': "/assets/games/rally/blocks/platform/right.png",
		'block-box': "/assets/games/rally/blocks/box.png",
		'block-trampoline': "/assets/games/rally/blocks/trampoline.png",
		'block-mud': "/assets/games/rally/blocks/mud.png",
		'finish': "/assets/games/rally/blocks/finish.png",
		'background': "/assets/games/rally/background.png",

		// entities/: world sprites, no prefix. red & green shells: 16x16, 5 frames; blue shell: no animation.
		'item-box': "/assets/games/rally/entities/item-box.png",
		'banana': "/assets/games/rally/entities/banana.png",
		'green-shell': "/assets/games/rally/entities/green-shell.png",
		'red-shell': "/assets/games/rally/entities/red-shell.png",
		'blue-shell': "/assets/games/rally/entities/blue-shell.png",
		'bomb': "/assets/games/rally/entities/bomb.png",

		// items/: HUD icons, prefixed with "item-", no animation.
		'item-banana': "/assets/games/rally/items/banana.png",
		'item-green-shell': "/assets/games/rally/items/green-shell.png",
		'item-red-shell': "/assets/games/rally/items/red-shell.png",
		'item-blue-shell': "/assets/games/rally/items/blue-shell.png",
		'item-mushroom': "/assets/games/rally/items/mushroom.png",
		'item-star': "/assets/games/rally/items/star.png",
		'item-bomb': "/assets/games/rally/items/bomb.png",
	};

	/* ---------------------------- Engine / world ---------------------------- */

	override init(): void {}

	override getBotIds(count: number): number[] {
		return Array.from({ length: count }, () => 0);
	}

	currentLevel(): LevelDef { return LEVELS[normalizeLevelIndex(this.levelIndex)]; }

	/** Build the deterministic map and player bodies exactly once per game instance. */
	private buildWorldOnce() {
		const engine = this.engine;
		if (!engine || this.worldBuilt) return;

		for (const def of this.currentLevel().platforms) {
			const block = new PlatformBlock(def);
			const sampled = samplePlatform(def, this.levelTime);
			block.x = sampled.x;
			block.y = sampled.y;
			this.worldIds.push(engine.addBlock(block, 'platform'));
		}
		for (const [i, p] of this.players.entries()) {
			const block = new PlayerBlock(i);
			block.x = p.x;
			block.y = p.y;
			block.velocity.x = p.vx;
			block.velocity.y = p.vy;
			this.playerIds.push(engine.addBlock(block, 'player'));
		}
		this.worldBuilt = true;
		this.syncBlocksFromPlayers();
		this.syncEntityBlocks();
	}

	/** Restore a snapshot into existing bodies; never remove/recreate the map. */
	private syncBlocksFromPlayers() {
		if (!this.engine || !this.worldBuilt) return;
		for (const [i, p] of this.players.entries()) {
			const block = this.engine.getBlock(this.playerIds[i]) as PlayerBlock | null;
			if (!block) continue;
			block.x = p.x;
			block.y = p.y;
			block.velocity.x = p.vx;
			block.velocity.y = p.vy;
			block.direction.dir = (p.hit || p.respawn > 0) ? 0 : p.facing * RUN_SPEED;
			block.stunned = p.hit;
			block.active = p.respawn <= 0;
		}
	}

	private getPlayerBlock(index: number): PlayerBlock | null {
		if (!this.engine || !this.worldBuilt) return null;
		return this.engine.getBlock(this.playerIds[index]) as PlayerBlock | null;
	}

private getEntitiesOf<T extends Entity>(type: abstract new (...args: any[]) => T): T[] {
		if (!this.engine) return [];
		return [...this.engine.getBlocks()].map(entry => entry.block).filter((block): block is T => block instanceof type);
	}

	private getBananas(): Banana[] { return this.getEntitiesOf(Banana); }
	private getShells(): Shell[] { return this.getEntitiesOf(Shell); }
	private getBombs(): Bomb[] { return this.getEntitiesOf(Bomb); }
	private getExplosions(): Explosion[] { return this.getEntitiesOf(Explosion); }

	/** Exposes live shell IDs to the client-side animation tracker. */
	getShellsForAnimation(): Shell[] {
		return this.getShells();
	}

	/** Live explosions, for client-side effects (debris, camera shake). */
	getExplosionsForFx(): { id: number; x: number; y: number; radius: number; itemKind: number }[] {
		return this.getExplosions().map(e => ({ id: e.entityId, x: e.x, y: e.y, radius: e.radius, itemKind: e.itemKind }));
	}

	/** Contact state of a player's body, for client-side effects only. */
	getPlayerSurface(playerIdx: number): { grounded: boolean; mud: boolean; wallSliding: boolean } {
		const block = this.engine?.getBlock(this.playerIds[playerIdx]) as PlayerBlock | null | undefined;
		if (!block || !block.active) return { grounded: false, mud: false, wallSliding: false };
		return { grounded: block.walker.onFloor(), mud: block.mudContact, wallSliding: block.wallSliding };
	}

	/** Whole-race progress in [0, 1]: completed laps plus the position along the current lap. */
	getRaceProgress(playerIdx: number): number {
		const p = this.players[playerIdx];
		if (p.finished || p.finalRanking !== -1) return 1;
		const level = this.currentLevel();
		const startX = firstCheckpointPosition(level).x;
		const span = Math.max(1, level.finishX - startX);
		const lap = Math.max(0, Math.min(1, (p.x - startX) / span));
		return Math.max(0, Math.min(1, (p.lapsCompleted + lap) / LAP_COUNT));
	}

	/** Top of the highest platform under (x, y), or null. Used for contact shadows. */
	private floorBelow(x: number, y: number, maxDistance: number): number | null {
		if (!this.engine) return null;
		let best: number | null = null;
		for (const entry of this.engine.getBlocks()) {
			if (!(entry.block instanceof PlatformBlock)) continue;
			const b = entry.block;
			const halfW = b.def.w / 2;
			if (x < b.x - halfW || x > b.x + halfW) continue;
			const top = b.y - b.def.h / 2;
			if (top < y - 2 || top - y > maxDistance) continue;
			if (best === null || top < best) best = top;
		}
		return best;
	}

	private getHazard(entityId: number): Hazard | null {
		if (!this.engine) return null;
		for (const entry of this.engine.getBlocks()) {
			if (isHazard(entry.block) && entry.block.entityId === entityId) return entry.block;
		}
		return null;
	}

	private addHazard(hazard: Hazard): void {
		if (this.engine) this.engine.addBlock(hazard, 'entity');
	}

	private removeHazard(entityId: number): void {
		if (!this.engine) return;
		for (const entry of this.engine.getBlocks()) {
			if (isHazard(entry.block) && entry.block.entityId === entityId) {
				this.engine.removeBlock(entry.id);
				return;
			}
		}
	}

	/* ---------------------------- Player hooks ---------------------------- */

	beforePlayerStep(idx: number, block: PlayerBlock, dt: number) {
		const p = this.players[idx];
		if (p.pendingItem !== ITEM_NONE) {
			p.itemRollTimer = Math.max(0, p.itemRollTimer - dt);
			if (p.itemRollTimer <= 0) {
				p.item = p.pendingItem;
				p.pendingItem = ITEM_NONE;
			}
		}

		if (p.itemQueued) {
			p.itemQueued = false;
			if (p.respawn <= 0 && !p.finished && !p.hit && p.itemRollTimer <= 0) {
				this.useItem(idx, block);
			}
		}
		// Detect mud contact independently from its speed penalty: boosts may cancel
		// the slowdown, but must not re-enable jumping while the player is on mud.
		block.mudContact = false;
		block.mudVmax = -1;
		if (this.engine) {
			for (const entry of this.engine.getBlocks()) {
				if (!(entry.block instanceof PlatformBlock) || entry.block.mud < 0) continue;
				const size = entry.block.getSize();
				const touchingMud = overlapsCenter(
					{ x: block.x, y: block.y + PLAYER_H / 2, w: PLAYER_W, h: 2 },
					{ x: entry.block.x, y: entry.block.y, w: size.width, h: size.height }
				);
				if (!touchingMud) continue;
				block.mudContact = true;
				if (p.boostTimer <= 0 && p.starTimer <= 0) {
					block.mudVmax = block.mudVmax < 0 ? entry.block.mud : Math.min(block.mudVmax, entry.block.mud);
				}
			}
		}
		p.control(block, dt);
	}

afterPlayerStep(idx: number, block: PlayerBlock, dt: number) {
		const p = this.players[idx];

		// Waiting to respawn: the player is off the map (inactive block), parked on the
		// respawn point. When the timer ends, the next frame simply puts it back on the map.
		if (p.respawn > 0) {
			block.x = p.x;
			block.y = p.y;
			block.velocity.x = 0;
			block.velocity.y = 0;
			p.vx = 0;
			p.vy = 0;
			p.respawn = Math.max(0, p.respawn - dt);
			return;
		}

		p.x = block.x;
		p.y = block.y;
		p.vx = block.velocity.x;
		p.vy = block.velocity.y;

		// A hit ends on contact with the floor (landing discards all momentum),
		// or after HIT_MAX_TIME when the player never lands cleanly.
		if (p.hit && p.hitTimer <= 0) p.hit = false;
		if (p.hit && block.walker.onFloor() && block.velocity.y >= 0) {
			p.hit = false;
			block.velocity.x = 0;
			block.velocity.y = 0;
			block.direction.dir = 0;
			p.vx = 0;
			p.vy = 0;
		}

		const level = this.currentLevel();
		if (p.y > level.deathY) { this.killPlayer(idx, p, block); return; }
		// Finished players still respawn if they fall, but can no longer score another lap.
		if (p.finished) return;
		if (this.updateCheckpoint(p, level)) this.completeLap(p, block);
	}

	/**
	 * Falling in the void: the player is taken off the map (inactive) and parked on the
	 * respawn point; after RESPAWN_TIME seconds it is put back on the map right there.
	 */
	private killPlayer(_idx: number, p: Player, block: PlayerBlock) {
		const level = this.currentLevel();
		const checkpoint = p.subCheckpoint >= 0
			? level.subCheckpoints[p.subCheckpoint]
			: p.checkpoint >= 0 ? level.checkpoints[p.checkpoint] : undefined;
		const point = checkpoint ? checkpointRespawnPosition(checkpoint) : { x: level.spawnX, y: level.spawnY };
		block.x = point.x;
		block.y = point.y;
		block.velocity.x = 0;
		block.velocity.y = 0;
		block.direction.dir = 0;
		block.active = false;
		p.x = point.x;
		p.y = point.y;
		p.vx = 0;
		p.vy = 0;
		p.facing = 1;
		p.wallBoost = 0;
		p.hit = false;
		p.jumpBuffer = 0;
		p.respawn = RESPAWN_TIME;
		p.itemQueued = false;
		p.boostTimer = 0;
		p.starTimer = 0;
	}

	/** Advance one checkpoint at a time in either direction; entering the last checkpoint completes a lap. */
	private updateCheckpoint(p: Player, level: LevelDef): boolean {
		const checkpoints = level.checkpoints;
		if (checkpoints.length === 0) return false;
		const playerRect = { x: p.x, y: p.y, w: PLAYER_W, h: PLAYER_H };
		const overlapsCheckpoint = (index: number) => {
			const cp = checkpoints[index];
			const w = cp.w ?? GRID_SIZE;
			const h = cp.h ?? GRID_SIZE;
			return overlapsCenter(playerRect, {
				x: cp.x + w / 2, y: cp.y + h / 2, w, h,
			});
		};

		// Going backwards is always allowed: crossing the preceding checkpoint
		// lowers progress instead of leaving the player locked at the furthest one.
		if (p.checkpoint > 0 && overlapsCheckpoint(p.checkpoint - 1)) {
			p.checkpoint--;
			// A sub-checkpoint is no longer valid if its prerequisite is now ahead.
			if (p.subCheckpoint >= 0) {
				const prerequisite = level.subCheckpoints[p.subCheckpoint]?.afterCheckpoint ?? -1;
				if (p.checkpoint < prerequisite) p.subCheckpoint = -1;
			}
		} else {
			const nextCheckpoint = p.checkpoint + 1;
			if (nextCheckpoint < checkpoints.length && overlapsCheckpoint(nextCheckpoint)) {
				p.checkpoint = nextCheckpoint;
				// Entering the last checkpoint completes the lap immediately.
				if (nextCheckpoint === checkpoints.length - 1) {
					p.subCheckpoint = -1;
					return true;
				}
			}
		}

		const nextSubCheckpoint = p.subCheckpoint + 1;
		if (nextSubCheckpoint < level.subCheckpoints.length) {
			const cp = level.subCheckpoints[nextSubCheckpoint];
			const prerequisite = cp.afterCheckpoint ?? -1;
			const w = cp.w ?? GRID_SIZE;
			const h = cp.h ?? GRID_SIZE;
			if (p.checkpoint >= prerequisite && overlapsCenter(playerRect, {
				x: cp.x + w / 2, y: cp.y + h / 2, w, h,
			})) p.subCheckpoint = nextSubCheckpoint;
		}
		return false;
	}

	/** Count a lap when the player enters the last checkpoint and return them to the first. */
	private completeLap(p: Player, block: PlayerBlock) {
		const lapIndex = Math.min(p.lapsCompleted, LAP_COUNT - 1);
		const rank = this.players.reduce(
			(count, player) => count + (player.lapFinishCounts[lapIndex] >= 0 ? 1 : 0),
			0
		);
		p.lapFinishCounts[lapIndex] = rank;
		p.lapsCompleted++;
		p.finishRank = rank;
		p.points += RANK_POINTS[rank] ?? 0;
		this.finishCount++;

		// A completed lap sends the player back to the first checkpoint.
		// Checkpoint coordinates are top-left; player/block coordinates are centers.
		const start = firstCheckpointPosition(this.currentLevel());
		p.x = block.x = start.x;
		p.y = block.y = start.y;
		p.vx = block.velocity.x = 0;
		p.vy = block.velocity.y = 0;
		block.direction.dir = 0;
		p.facing = 1;
		p.checkpoint = 0;
		p.subCheckpoint = -1;
		if (p.lapsCompleted >= LAP_COUNT) {
			p.finished = true;
			p.respawn = 0;
			p.finishRank = rank;
			p.finalRanking = rank;
		}
	}


	/** Item-box collection is triggered by Entity.detectCollision inside the engine. */
	handleEntityContact(entity: Entity, playerIndex: number): void {
		if (!entity.active) return;
		const player = this.players[playerIndex];
		if (!player || player.finished || player.respawn > 0) return;

		if (entity.kind === 'item-box') {
			const boxIndex = entity.sourceIndex;
			if (boxIndex < 0 || boxIndex >= this.boxCooldowns.length || this.boxCooldowns[boxIndex] > 0) return;
			if (player.item !== ITEM_NONE || player.pendingItem !== ITEM_NONE || player.itemRollTimer > 0) return;
			const leaderIndex = this.findRaceLeader();
			const leaderLap = leaderIndex >= 0 ? this.players[leaderIndex].lapsCompleted : -1;
			if (leaderIndex !== playerIndex && leaderLap >= this.blueShellPunishmentLap && !this.isBlueShellInPlay()) {
				// Only the first non-leader to open an item box gets the shell for this leader lap.
				this.blueShellPunishmentLap = leaderLap + 1;
				player.pendingItem = ITEM_BLUE_SHELL;
			} else {
				player.pendingItem = this.rollItem(playerIndex);
			}
			player.itemRollTimer = ITEM_ROLL_TIME;
			this.boxCooldowns[boxIndex] = BOX_RESPAWN;
			entity.active = false;
			return;
		}
		if (entity.kind === 'explosion') return;

		const hazard = this.getHazard(entity.entityId);
		if (hazard instanceof Banana) {
			// A thrown banana cannot hit its thrower while still flying.
			if (!hazard.grounded && playerIndex === hazard.owner) return;
			this.hitPlayer(playerIndex);
			this.removeHazard(hazard.entityId);
		} else if (hazard instanceof Bomb) {
			if (playerIndex === hazard.owner) return;
			this.explodeBomb(hazard);
		} else if (hazard instanceof BlueShell) {
			// The blue shell only reacts to its target (the race leader) and explodes at once.
			if (playerIndex !== this.blueShellTarget()) return;
			this.explodeAt(hazard.x, hazard.y, ITEM_BLUE_SHELL);
			this.removeHazard(hazard.entityId);
		} else if (hazard instanceof Shell) {
			// A red shell homes on opponents only and passes through its thrower.
			if (hazard instanceof RedShell && playerIndex === hazard.owner) return;
			this.hitPlayer(playerIndex);
			this.removeHazard(hazard.entityId);
		}
	}

	/** Keep query-only Entity blocks aligned with snapshot-backed state. */
	private syncEntityBlocks() {
		const engine = this.engine;
		if (!engine || !this.worldBuilt) return;

		const level = this.currentLevel();
		for (const [i, def] of level.items.entries()) {
			let id = this.itemBoxEntityIds[i];
			let box = id === undefined ? null : engine.getBlock(id) as Entity | null;
			if (!(box instanceof Entity)) {
				box = new Entity('item-box', -(i + 1), i, BOX_SIZE);
				id = engine.addBlock(box, 'entity');
				this.itemBoxEntityIds[i] = id;
			}
			box.x = def.x;
			box.y = def.y;
			box.active = (this.boxCooldowns[i] ?? 0) <= 0;
		}

		// Hazard blocks are the source of truth; update existing blocks in place.
		for (const hazard of [...this.getBananas(), ...this.getShells(), ...this.getBombs(), ...this.getExplosions()]) hazard.active = true;
	}

	/** True when a blue shell is held, being rolled, or already flying: only one may exist at a time. */
	private isBlueShellInPlay(): boolean {
		if (this.players.some(p => p.item === ITEM_BLUE_SHELL || p.pendingItem === ITEM_BLUE_SHELL)) return true;
		return this.getShells().some(s => s instanceof BlueShell);
	}

	/** RNG is consumed only by the authority; the selected item is immediately shared. */
	private rollItem(playerIndex: number) {
		const rank = this.getRaceRanking().findIndex(i => i === playerIndex);
		const t = rank / Math.max(1, this.players.length - 1);

		// Relative item weights for each race position, from 1st to 6th.
		const itemWeights: [number, number[]][] = [
			[ITEM_BANANA,      [70, 10, 5, 3, 0, 0]],
			[ITEM_GREEN_SHELL, [23, 45, 10, 2, 0, 0]],
			[ITEM_RED_SHELL,   [0, 25, 33, 35, 5, 0]],
			[ITEM_MUSHROOM,    [5, 10, 20, 40, 55, 40]],
			[ITEM_STAR,        [0, 0, 2, 10, 25, 50]],
			[ITEM_BOMB,        [2, 10, 30, 5, 5, 0]],
			[ITEM_BLUE_SHELL,  [0, 0, 0, 5, 10, 0]],
		];

		// Interpolate six equally spaced samples using monotone cubic Hermite interpolation.
		const interpolate = (values: number[], x: number): number => {
			const n = values.length;
			const h = 1 / (n - 1);
			const slopes = values.slice(1).map((v, i) => (v - values[i]) / h);
			const tangents = new Array<number>(n);

			// Compute shape-preserving endpoint tangents.
			tangents[0] = slopes[0];
			tangents[n - 1] = slopes[n - 2];

			for (let i = 1; i < n - 1; i++) {
				const prev = slopes[i - 1];
				const next = slopes[i];

				// Zero tangent at extrema to prevent artificial overshoots.
				if (prev * next <= 0) {
					tangents[i] = 0;
				} else {
					tangents[i] = 2 * prev * next / (prev + next);
				}
			}

			// Locate the interval containing x.
			const segment = Math.min(n - 2, Math.floor(x / h));
			const u = (x - segment * h) / h;
			const u2 = u * u;
			const u3 = u2 * u;

			const y0 = values[segment];
			const y1 = values[segment + 1];
			const m0 = tangents[segment] * h;
			const m1 = tangents[segment + 1] * h;

			// Cubic Hermite basis functions.
			return Math.max(0,
				(2 * u3 - 3 * u2 + 1) * y0
				+ (u3 - 2 * u2 + u) * m0
				+ (-2 * u3 + 3 * u2) * y1
				+ (u3 - u2) * m1
			);
		};

		// Evaluate and normalize the relative weights (no second blue shell while one is in play).
		const blueInPlay = this.isBlueShellInPlay();
		const weights = itemWeights.filter(([item]) => !blueInPlay || item !== ITEM_BLUE_SHELL).map(([item, values]) => [
			item,
			interpolate(values, t),
		] as [number, number]);

		const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
		const r = this.nextItemRandom() * total;

		let cumulative = 0;

		for (const [item, weight] of weights) {
			cumulative += weight;
			if (r < cumulative) return item;
		}

		return ITEM_MUSHROOM;
	}

	/** Mulberry32 step over the replicated seed: identical on the server and on predicting clients. */
	private nextItemRandom(): number {
		this.itemSeed = (this.itemSeed + 0x6D2B79F5) >>> 0;
		let t = this.itemSeed;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
	}

	private useItem(idx: number, _block: PlayerBlock) {
		const p = this.players[idx];
		const held = p.item;
		if (held === ITEM_NONE) return;

		switch (held) {
			case ITEM_BANANA:
				const banana = new Banana(this.nextEntityId++);
				banana.x = p.x + p.facing * (PLAYER_W * 0.8);
				banana.y = p.y;
				banana.vx = p.vx + p.facing * BANANA_SPEED;
				banana.vy = p.vy + BANANA_JUMP;
				banana.owner = idx;
				this.addHazard(banana);
				break;
			case ITEM_GREEN_SHELL:
			case ITEM_RED_SHELL:
			case ITEM_BLUE_SHELL:
				this.spawnShell(held, p, idx);
				break;
			case ITEM_BOMB:
				this.spawnBomb(p, idx);
				break;
			case ITEM_MUSHROOM:
				p.boostTimer = BOOST_TIME;
				break;
			case ITEM_STAR:
				p.starTimer = STAR_TIME;
				p.boostTimer = BOOST_TIME;
				break;
		}
		p.item = ITEM_NONE;
		p.pendingItem = ITEM_NONE;
		p.itemRollTimer = 0;
	}

/** Throw a bomb from in front of the player; it detonates on landing or on any player. */
	private spawnBomb(player: Player, owner: number) {
		const bomb = new Bomb(this.nextEntityId++);
		bomb.x = player.x + player.facing * SPAWN_FRONT_OFFSET;
		bomb.y = player.y;
		bomb.vx = player.vx + player.facing * BOMB_SPEED;
		bomb.vy = player.vy + BOMB_JUMP;
		bomb.owner = owner;
		this.addHazard(bomb);
	}

	/** Shells spawn in front of the player so they do not touch the thrower. */
	private spawnShell(kind: number, player: Player, owner: number) {
		const direction = player.facing < 0 ? -1 : 1;
		const shell: Shell = kind === ITEM_RED_SHELL ? new RedShell(this.nextEntityId++)
			: kind === ITEM_BLUE_SHELL ? new BlueShell(this.nextEntityId++)
			: new GreenShell(this.nextEntityId++);
		shell.x = player.x + direction * SPAWN_FRONT_OFFSET;
		shell.y = player.y;
		shell.vx = (kind === ITEM_BLUE_SHELL ? BLUE_SHELL_SPEED : SHELL_SPEED) * direction;
		shell.vy = kind === ITEM_BLUE_SHELL ? player.vy - BLUE_SHELL_JUMP : 0;
		shell.owner = owner;
		this.addHazard(shell);
	}

	getRaceRanking(_includeFinished = true, includeDisconnected = false): number[] {
		const level = this.currentLevel();

		const progress = (p: Player) => p.checkpoint * 2 + (p.subCheckpoint >= 0 ? 1 : 0);
		
		const distanceToNext = (p: Player) => {
			if (level.checkpoints.length === 0) return Number.POSITIVE_INFINITY;
			const nextIndex = (p.checkpoint + 1) % level.checkpoints.length;
			return distanceToCheckpointFace(p.x, p.y, level.checkpoints[nextIndex]);
		};

		return this.players
			.map((p, i) => i)
			// Finished players remain in the ranking so their displayed position is always valid.
			.filter(i => includeDisconnected || this.players[i].connected)
			.sort((a, b) => {
				const pa = this.players[a], pb = this.players[b];
				const aFinished = pa.finalRanking >= 0 || pa.finished;
				const bFinished = pb.finalRanking >= 0 || pb.finished;
				if (aFinished !== bFinished) return aFinished ? -1 : 1;
				if (aFinished && bFinished) {
					const aRank = pa.finalRanking >= 0 ? pa.finalRanking : pa.finishRank;
					const bRank = pb.finalRanking >= 0 ? pb.finalRanking : pb.finishRank;
					return aRank - bRank || a - b;
				}
				return (
					pb.lapsCompleted - pa.lapsCompleted ||
					progress(pb) - progress(pa) ||
					distanceToNext(pa) - distanceToNext(pb) ||
					a - b
				);
			});
	}

	private findRaceLeader(): number {
		return this.getRaceRanking()[0] ?? -1;
	}

	/** The blue shell hunts the best-ranked player still racing (finished players are safe). */
	private blueShellTarget(): number {
		return this.getRaceRanking().find(i => !this.players[i].finished && this.players[i].connected) ?? -1;
	}

	/** Called by Entity.detectCollision when a banana touches a platform. */
	landBanana(id: number) {
		const banana = this.getHazard(id);
		if (!(banana instanceof Banana) || banana.grounded) return;
		banana.grounded = true;
		banana.owner = -1;
		banana.vx = 0;
		banana.vy = 0;
		banana.arming = 0;
	}

/** Detonate a bomb: it is replaced by an Explosion. */
	private explodeBomb(bomb: Bomb) {
		this.explodeAt(bomb.x, bomb.y, ITEM_BOMB, bomb.owner);
		this.removeHazard(bomb.entityId);
	}

	/** Spawn an Explosion; it damages every player (thrower included) whose body is within its radius. */
	private explodeAt(x: number, y: number, itemKind = ITEM_BOMB, excludedPlayer = -1) {
		const explosion = new Explosion(this.nextEntityId++, itemKind);
		explosion.x = x;
		explosion.y = y;
		this.addHazard(explosion);
		for (const [i, player] of this.players.entries()) {
			if (i === excludedPlayer || player.finished || player.respawn > 0) continue;
			const dx = Math.max(0, Math.abs(player.x - x) - PLAYER_W / 2);
			const dy = Math.max(0, Math.abs(player.y - y) - PLAYER_H / 2);
			if (Math.hypot(dx, dy) <= explosion.radius) {
				const strongLaunch = itemKind === ITEM_BLUE_SHELL || itemKind === ITEM_BOMB;
				this.hitPlayer(i, strongLaunch ? 1050 : HIT_JUMP);
			}
		}
	}

	private hitPlayer(targetIndex: number, upwardImpulse = HIT_JUMP): boolean {
		const target = this.players[targetIndex];
		// Star power grants temporary damage immunity.
		if (!target || target.finished || target.hit || target.starTimer > 0) return false;
		const block = this.getPlayerBlock(targetIndex);
		if (!block) return false;
		target.hit = true;
		target.hitTimer = HIT_MAX_TIME;
		target.jumpBuffer = 0;
		target.itemQueued = false;
		// The impulse is opposite the player's running direction.
		block.velocity.x = -target.facing * HIT_KNOCKBACK;
		block.velocity.y = -upwardImpulse;
		block.direction.dir = 0;
		block.stunned = true;
		target.vx = block.velocity.x;
		target.vy = block.velocity.y;
		return true;
	}

	/** Called by springs: the player gets control back, keeping the launch impulse. */
	endHit(playerIndex: number) {
		const p = this.players[playerIndex];
		if (!p || !p.hit) return;
		p.hit = false;
		p.hitTimer = 0;
		const block = this.getPlayerBlock(playerIndex);
		if (block) block.stunned = false;
	}

	private getPlatformRects(): Array<{ x: number; y: number; w: number; h: number }> {
		if (!this.engine) return [];
		const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
		for (const entry of this.engine.getBlocks()) {
			if (entry.category !== 'platform') continue;
			const size = entry.block.getSize();
			rects.push({ x: entry.block.x, y: entry.block.y, w: size.width, h: size.height });
		}
		return rects;
	}

	private hazardIsSupported(
		hazard: { x: number; y: number },
		size: number,
		platforms: Array<{ x: number; y: number; w: number; h: number }>
	): boolean {
		const bottom = hazard.y + size / 2;
		return platforms.some(platform =>
			Math.abs(bottom - (platform.y - platform.h / 2)) <= 2.5 &&
			Math.abs(hazard.x - platform.x) * 2 < platform.w + size * 0.82
		);
	}

	/** Axis-separated platform collision for falling items and rolling shells. */
	private moveProjectile(
		hazard: { x: number; y: number; vx: number; vy: number },
		dt: number,
		platforms: Array<{ x: number; y: number; w: number; h: number }>,
		bounceAtWall: boolean,
		canNeverReverse: boolean,
		slideDownWalls = false
	): { hitWall: boolean; hitCeiling: boolean } {
		let hitWall = false;
		let hitCeiling = false;
		hazard.vy = Math.min(hazard.vy + GRAVITY * dt, 1250);

		// Horizontal motion and side impacts.
		hazard.x += hazard.vx * dt;
		for (const platform of platforms) {
			if (!overlapsCenter(
				{ x: hazard.x, y: hazard.y, w: HAZARD_SIZE, h: HAZARD_SIZE }, platform
			)) continue;
			if (hazard.vx > 0) hazard.x = platform.x - platform.w / 2 - HAZARD_SIZE / 2;
			else if (hazard.vx < 0) hazard.x = platform.x + platform.w / 2 + HAZARD_SIZE / 2;
			hitWall = true;
			if (canNeverReverse && slideDownWalls) {
				// Heading for something lower: let gravity slide it down the wall instead of climbing.
			} else if (canNeverReverse) {
				// The red shell keeps its launch heading and jumps high enough to
				// clear the obstacle rather than reversing at a wall.
				const obstacleTop = platform.y - platform.h / 2;
				const requiredRise = Math.max(0, hazard.y - (obstacleTop - HAZARD_SIZE / 2) + 28);
				const wallJump = Math.sqrt(2 * GRAVITY * requiredRise);
				hazard.vy = Math.min(hazard.vy, -Math.max(SHELL_JUMP_VELOCITY, wallJump));
			} else if (bounceAtWall) {
				hazard.vx = -hazard.vx * 0.88;
			} else {
				hazard.vx = 0;
			}
		}

		// Vertical motion and floor/ceiling impacts.
		hazard.y += hazard.vy * dt;
		for (const platform of platforms) {
			if (!overlapsCenter(
				{ x: hazard.x, y: hazard.y, w: HAZARD_SIZE, h: HAZARD_SIZE }, platform
			)) continue;
			if (hazard.vy >= 0) {
				hazard.y = platform.y - platform.h / 2 - HAZARD_SIZE / 2;
				hazard.vy = 0;
			} else {
				hazard.y = platform.y + platform.h / 2 + HAZARD_SIZE / 2;
				hazard.vy = 80;
				hitCeiling = true;
			}
		}
		return { hitWall, hitCeiling };
	}

	/** Top of the highest platform under (x, fromY - 4) within `depth` pixels, or null. */
	private groundTopAt(
		x: number,
		fromY: number,
		depth: number,
		platforms: Array<{ x: number; y: number; w: number; h: number }>
	): number | null {
		let best: number | null = null;
		for (const platform of platforms) {
			if (Math.abs(x - platform.x) * 2 > platform.w) continue;
			const top = platform.y - platform.h / 2;
			if (top < fromY - 4 || top > fromY + depth) continue;
			if (best === null || top < best) best = top;
		}
		return best;
	}

	/** Distance the shell still has to travel to reach `player`, following the lap wrap when going right. */
	private redShellForwardDistance(shell: Shell, player: Player, direction: number): number {
		const level = this.currentLevel();
		let dx = (player.x - shell.x) * direction;
		if (dx < -PLAYER_W / 2) {
			// Rightward shells wrap from the finish back to the start; leftward ones never come back.
			if (direction < 0) return Number.POSITIVE_INFINITY;
			dx += Math.max(1, level.finishX - level.spawnX);
		}
		return Math.max(0, dx);
	}

	/**
	 * Red shell guidance. The heading never reverses: the shell locks onto the nearest
	 * opponent ahead, keeps that lock until the target is gone or overtaken, outpaces it,
	 * and uses jumps to climb toward it, cross gaps and clear bananas.
	 * Returns true when an airborne shell should slide down walls rather than climb them.
	 */
	private steerRedShell(
		shell: Shell,
		dt: number,
		platforms: Array<{ x: number; y: number; w: number; h: number }>
	): boolean {
		let direction = shell.vx < 0 ? -1 : 1;
		const isValid = (index: number) => {
			const player = this.players[index];
			return !!player && index !== shell.owner && player.connected && !player.finished && player.respawn <= 0;
		};

		// A target that jumped over the shell is not safe yet: the shell turns back once
		// to chase it, as long as it is still close behind.
		if (!shell.turned && shell.target >= 0 && isValid(shell.target)) {
			const behind = (shell.x - this.players[shell.target].x) * direction;
			if (behind > PLAYER_W && behind < RED_SHELL_UTURN_RANGE) {
				shell.turned = true;
				direction = -direction as -1 | 1;
				shell.vx = direction * Math.max(VX_MIN, Math.abs(shell.vx) * 0.85);
			}
		}

		// Keep the current lock unless the target vanished or the shell already passed it.
		const locked = shell.target >= 0 && isValid(shell.target)
			&& (this.players[shell.target].x - shell.x) * direction >= -PLAYER_W
			? shell.target : -1;
		if (locked < 0) {
			let best = -1;
			let bestDistance = Number.POSITIVE_INFINITY;
			for (let i = 0; i < this.players.length; i++) {
				if (!isValid(i)) continue;
				const distance = this.redShellForwardDistance(shell, this.players[i], direction);
				if (distance < bestDistance) {
					best = i;
					bestDistance = distance;
				}
			}
			shell.target = best;
		}

		const target = shell.target >= 0 ? this.players[shell.target] : undefined;
		const speed = Math.abs(shell.vx);
		let desiredSpeed = SHELL_SPEED;
		const forwardDx = target ? this.redShellForwardDistance(shell, target, direction) : Number.POSITIVE_INFINITY;
		if (target && Number.isFinite(forwardDx)) {
			// Far targets: rush. Near targets: always stay faster than they run away.
			desiredSpeed = VX_MIN + Math.max(0, forwardDx - 90) * 0.45;
			if (forwardDx < 900) desiredSpeed = Math.max(desiredSpeed, target.vx * direction + RED_SHELL_CATCHUP);
		}
		desiredSpeed = Math.max(VX_MIN, Math.min(VX_MAX, desiredSpeed));
		const nextSpeed = speed < desiredSpeed
			? Math.min(desiredSpeed, speed + RED_SHELL_ACCEL * dt)
			: Math.max(desiredSpeed, speed - RED_SHELL_ACCEL * dt);
		shell.vx = direction * nextSpeed;

		// Jumps are only possible from the ground. In the air, a shell only climbs walls
		// toward a target above it; otherwise it slides down, may find a way under the
		// wall, and climbs from the ground when it really has to.
		const bottom = shell.y + HAZARD_SIZE / 2;
		const hasTarget = !!target && Number.isFinite(forwardDx);
		const targetFeet = target ? target.y + PLAYER_H / 2 : 0;
		const targetIsAbove = hasTarget && targetFeet < bottom - GRID_SIZE / 2;
		const targetIsBelow = hasTarget && targetFeet > bottom + GRID_SIZE;
		if (!this.hazardIsSupported(shell, HAZARD_SIZE, platforms)) {
			// Airborne and close: bend the trajectory toward the target, so jumping over
			// or dropping under the shell at the last moment no longer works reliably.
			if (target && hasTarget && forwardDx < RED_SHELL_AIR_RANGE) {
				const time = Math.max(0.05, forwardDx / Math.max(1, nextSpeed));
				const predictedY = target.y + target.vy * time;
				const desiredVy = (predictedY - shell.y) / time;
				const maxDelta = RED_SHELL_AIR_STEER * dt;
				shell.vy += Math.max(-maxDelta, Math.min(maxDelta, desiredVy - shell.vy));
			}
			return shell.dropping || !targetIsAbove;
		}
		shell.dropping = false;
		const front = shell.x + direction * HAZARD_SIZE / 2;
		const lookahead = nextSpeed * RED_SHELL_LOOKAHEAD;

		// 1. Climb toward a target standing or jumping above: time the jump so the apex
		//    lands on the target, predicting where it will be by then.
		if (target && Number.isFinite(forwardDx)) {
			// Ballistic intercept: when the shell will reach the target soon, aim the jump
			// at where the target will be (its own jump arc included) at that moment.
			const closing = Math.max(1, nextSpeed - target.vx * direction);
			const meetTime = forwardDx / closing;
			if (meetTime > 0.08 && meetTime < 0.55) {
				const airborne = Math.abs(target.vy) > 1;
				const predictedY = airborne ? target.y + target.vy * meetTime + GRAVITY * meetTime * meetTime / 2 : target.y;
				const needed = (shell.y - predictedY + GRAVITY * meetTime * meetTime / 2) / meetTime;
				if (shell.y - predictedY > PLAYER_H * 0.5 && needed <= RED_SHELL_MAX_JUMP) {
					shell.vy = -needed;
					return false;
				}
			}
			const apexTime = Math.min(RED_SHELL_MAX_JUMP / GRAVITY, 0.6);
			const predictedY = target.y + target.vy * apexTime * 0.5;
			const rise = shell.y - predictedY;
			if (rise > PLAYER_H * 0.75) {
				const jump = Math.sqrt(2 * GRAVITY * (rise + 12));
				if (jump <= RED_SHELL_MAX_JUMP) {
					const time = jump / GRAVITY;
					const closing = Math.max(1, nextSpeed - target.vx * direction);
					if (forwardDx <= closing * time + PLAYER_W) {
						shell.vy = -jump;
						return false;
					}
				}
			}
		}

		// 2. Hop over a banana lying on the path (bananas break shells).
		for (const banana of this.getBananas()) {
			if (!banana.active || !banana.grounded || Math.abs(banana.y - shell.y) > HAZARD_SIZE) continue;
			const ahead = (banana.x - shell.x) * direction;
			if (ahead > HAZARD_SIZE * 0.5 && ahead < HAZARD_SIZE + lookahead) {
				shell.vy = -RED_SHELL_HOP;
				return false;
			}
		}

		// 3. Jump over a gap to a ledge at about the same height.
		const probe = front + direction * lookahead;
		if (this.groundTopAt(probe, bottom, GRID_SIZE * 3, platforms) !== null) return false;
		// Dropping is fine (and wanted) when the target is lower: no gap jump then.
		if (targetIsBelow) return false;
		const step = GRID_SIZE / 4;
		for (let distance = lookahead + step; distance <= GRID_SIZE * 10; distance += step) {
			const landing = this.groundTopAt(front + direction * distance, bottom - GRID_SIZE * 3, GRID_SIZE * 6, platforms);
			if (landing === null) continue;
			// Ballistic jump that covers the gap and lands at the found height.
			const flightTime = (distance + HAZARD_SIZE) / Math.max(1, nextSpeed);
			const drop = landing - bottom;
			const jump = (GRAVITY * flightTime * flightTime / 2 - drop) / flightTime;
			shell.vy = -Math.max(SHELL_JUMP_VELOCITY * 0.6, Math.min(RED_SHELL_MAX_JUMP, jump));
			return false;
		}
		return false;
	}

	/** Update authoritative hazards, projectile guidance, and explosion lifetimes. */
	private updateHazards(dt: number) {
		const level = this.currentLevel();
		const platforms = this.getPlatformRects();

		for (const banana of this.getBananas()) {
			banana.arming = Math.max(0, banana.arming - dt);
			if (!banana.grounded) {
				this.moveProjectile(banana, dt, platforms, true, false);
				if (this.hazardIsSupported(banana, HAZARD_SIZE, platforms)) this.landBanana(banana.entityId);
				if (banana.x > level.finishX) banana.x = level.spawnX;
				// Thrown into the void: gone for good (it would otherwise fall forever
				// and stay in every snapshot).
				if (banana.y > level.deathY) { this.removeHazard(banana.entityId); continue; }
			} else {
				banana.vx = 0;
				banana.vy = 0;
			}
		}

		for (const explosion of this.getExplosions()) {
			explosion.remaining -= dt;
			if (explosion.remaining <= 0) this.removeHazard(explosion.entityId);
		}

		// Bombs explode only after landing; side-wall contacts use the shared projectile bounce.
		for (const bomb of this.getBombs()) {
			this.moveProjectile(bomb, dt, platforms, true, false);
			if (bomb.y > level.deathY) { this.removeHazard(bomb.entityId); continue; }
			if (this.hazardIsSupported(bomb, HAZARD_SIZE, platforms)) this.explodeBomb(bomb);
		}

		const liveShells: Shell[] = [];
		for (const shell of this.getShells()) {
			// Blue shell: no terrain collision at all (no moveGroundHazard).
			if (shell.itemKind === ITEM_BLUE_SHELL) {
				const leaderIndex = this.blueShellTarget();
				const target = leaderIndex >= 0 ? this.players[leaderIndex] : undefined;
				// Nobody left racing: the shell has nothing to hunt (it would otherwise fly
				// forever and block every later blue shell).
				if (!target) {
					this.removeHazard(shell.entityId);
					continue;
				}
				{
					// Home in on the active race leader. Acceleration smooths changes;
					// vertical speed is capped below, before moving the shell.
					const desiredVy = (target.y - shell.y) * 2.2;
					const maxDelta = BLUE_SHELL_VERTICAL_ACCEL * dt;
					shell.vy += Math.max(-maxDelta, Math.min(maxDelta, desiredVy - shell.vy));
					// If the leader is behind the shell, take the long route to the finish,
					// wrap to x=0, then resume homing from the start of the level.
					if (!shell.wrapToStart && !shell.wrappedToStart && target.x < shell.x) shell.wrapToStart = true;
					shell.vx = shell.wrapToStart
						? BLUE_SHELL_SPEED
						: Math.sign(target.x - shell.x || 1) * BLUE_SHELL_SPEED;
				}
				shell.x += shell.vx * dt;
				if (shell.wrapToStart && shell.x > level.finishX) {
					shell.x = level.spawnX;
					shell.wrapToStart = false;
					shell.wrappedToStart = true;
				}
				shell.vy = Math.max(-BLUE_SHELL_VY_MAX, Math.min(BLUE_SHELL_VY_MAX, shell.vy));
				shell.y += shell.vy * dt;
			} else {
				const slideDownWalls = shell.itemKind === ITEM_RED_SHELL && this.steerRedShell(shell, dt, platforms);

				const contact = this.moveProjectile(shell, dt, platforms, shell.itemKind === ITEM_GREEN_SHELL, shell.itemKind === ITEM_RED_SHELL, slideDownWalls);
				if (shell.itemKind === ITEM_RED_SHELL && contact.hitWall && contact.hitCeiling) {
					// Wedged between a wall and a ceiling. On the ground it can neither climb
					// nor turn back, so it breaks; in the air it drops to look for a way below.
					if (this.hazardIsSupported(shell, HAZARD_SIZE, platforms)) {
						this.removeHazard(shell.entityId);
						continue;
					}
					shell.dropping = true;
				}
				if (shell.itemKind === ITEM_RED_SHELL) {
					const sign = shell.vx < 0 ? -1 : 1;
					shell.vx = sign * Math.max(VX_MIN, Math.min(VX_MAX, Math.abs(shell.vx)));
					// Slightly longer reach against its locked target: grazes count as hits.
					const target = shell.target >= 0 ? this.players[shell.target] : undefined;
					if (target && shell.target !== shell.owner && target.connected && !target.finished && target.respawn <= 0
						&& Math.abs(target.x - shell.x) * 2 < PLAYER_W + HAZARD_SIZE + RED_SHELL_HIT_MARGIN * 2
						&& Math.abs(target.y - shell.y) * 2 < PLAYER_H + HAZARD_SIZE + RED_SHELL_HIT_MARGIN * 2) {
						this.hitPlayer(shell.target);
						this.removeHazard(shell.entityId);
						continue;
					}
				}
			}

			if (shell.itemKind !== ITEM_BLUE_SHELL && shell.x > level.finishX) shell.x = level.spawnX;
			// Shells that fell off the map are gone for good.
			if (shell.itemKind !== ITEM_BLUE_SHELL && shell.y > level.deathY) {
				this.removeHazard(shell.entityId);
				continue;
			}
			liveShells.push(shell);
		}

		// Hazards interact with each other:
		// bananas break red/green shells, while bombs bounce shells away without
		// detonating. Blue shells keep their special behavior and are excluded.
		const bananas = this.getBananas().filter(banana => banana.active);
		const bombs = this.getBombs().filter(bomb => bomb.active);
		const brokenShells = new Set<number>();
		const brokenBananas = new Set<number>();
		for (const shell of liveShells) {
			const shellRect = { x: shell.x, y: shell.y, w: HAZARD_SIZE, h: HAZARD_SIZE };
			for (const banana of bananas) {
				if (!banana.active || brokenBananas.has(banana.entityId) || !overlapsCenter(shellRect, { x: banana.x, y: banana.y, w: HAZARD_SIZE, h: HAZARD_SIZE })) continue;
				brokenShells.add(shell.entityId);
				brokenBananas.add(banana.entityId);
				break;
			}
			if (brokenShells.has(shell.entityId)) continue;
			for (const bomb of bombs) {
				if (!bomb.active || !overlapsCenter(shellRect, { x: bomb.x, y: bomb.y, w: HAZARD_SIZE, h: HAZARD_SIZE })) continue;
				// Reverse horizontal travel and give the shell a small vertical kick.
				// Separate it slightly from the bomb to avoid repeated flips next frame.
				shell.vx = -shell.vx;
				shell.vy = Math.min(shell.vy, -SHELL_JUMP_VELOCITY * 0.35);
				shell.x += Math.sign(shell.vx || 1) * (HAZARD_SIZE / 2 + 1);
				break;
			}
		}
		for (let i = 0; i < liveShells.length; i++) {
			for (let j = i + 1; j < liveShells.length; j++) {
				if (overlapsCenter(
					{ x: liveShells[i].x, y: liveShells[i].y, w: HAZARD_SIZE, h: HAZARD_SIZE },
					{ x: liveShells[j].x, y: liveShells[j].y, w: HAZARD_SIZE, h: HAZARD_SIZE }
				)) {
					if (liveShells[i].itemKind !== ITEM_BLUE_SHELL) brokenShells.add(liveShells[i].entityId);
					if (liveShells[j].itemKind !== ITEM_BLUE_SHELL) brokenShells.add(liveShells[j].entityId);
				}
			}
		}
		for (const id of brokenShells) this.removeHazard(id);
		for (const id of brokenBananas) this.removeHazard(id);
	}

	/* ---------------------------- Main loop ---------------------------- */

	override run(dt: number, produceFinish: boolean, _rng: GameRandomGenerator | null): FinishGame | null {
		if (!this.engine) return null;
		if (this.phase === PHASE_RACING) this.runRacing(dt);

		if (produceFinish && this.phase === PHASE_DONE) return this.produceFinish();
		return null;
	}

	private runRacing(dt: number) {
		this.levelTime += dt;
		this.cloudStep = (this.cloudStep + dt) % gfx.CLOUD_CYCLE;
		this.boxCooldowns = this.boxCooldowns.map(c => Math.max(0, c - dt));
		this.syncEntityBlocks();
		this.engine!.update(dt);
		this.updateHazards(dt);
		this.syncEntityBlocks();

		// `intermission` stores the absolute race-clock deadline after the first finish.
		// Zero means nobody has finished yet; no countdown is displayed in the HUD.
		if (this.intermission <= 0 && this.players.some(p => p.finished)) {
			this.intermission = this.levelTime + FINISH_GRACE_TIME;
		}
		const graceExpired = this.intermission > 0 && this.levelTime >= this.intermission;
		const everyoneDone = this.players.every(p => p.finished || !p.connected);
		if (this.levelTime >= LEVEL_TIME_LIMIT || graceExpired || everyoneDone) this.phase = PHASE_DONE;
	}

	/* ---------------------------- Inputs ---------------------------- */

	/** Only modifies player state; the actual use happens in the next frame. */
	override runInput(playerIdx: number, input: Fields): void {
		const player = this.players[playerIdx];
		if (!player || player.finalRanking !== -1 || player.finished) return;
		switch (input.action) {
			case 'jump':
				player.jumpBuffer = JUMP_BUFFER;
				break;
			case 'item':
				player.itemQueued = true;
				break;
		}
	}

	override collectInputs(
		keyboard: IKeyboardController,
		_mouse: IMouseController,
		mobile: IMobileController | null,
		_data: any
	) {
		const inputs: Fields[] = [];

		const jump = keyboard.first('jump') ||
			(mobile !== null && mobile.first('jump'));

		const item = keyboard.first('right') ||
			(mobile !== null && mobile.first('item'));

		if (jump) inputs.push({ action: 'jump', jump: {} });
		if (item) inputs.push({ action: 'item', item: {} });
		return inputs;
	}

	/* ---------------------------- Drawing ---------------------------- */

	override draw(
		ctx: CanvasRenderingContext2D,
		playerIdx: number,
		_data: any,
		_imageLoader: ImageLoader
	) {
		ctx.imageSmoothingEnabled = false;
		const imageLoader = _imageLoader.getFolder('rally');
		const data = _data as ClientData;

		if (data.firstFrame) {
			data.firstFrame = false;
		}

		data.update(this, playerIdx);

		const level = this.currentLevel();
		const cam = data.camera.getCoords();
		const groundRef = firstCheckpointPosition(level).y;
		data.backdrop.draw(ctx, WIDTH, HEIGHT, this.levelIndex, cam.x, cam.y, groundRef, this.cloudStep);

		const shake = data.getShake();
		ctx.save();
		ctx.translate(WIDTH / 2 + shake.x, HEIGHT / 2 + shake.y);
		ctx.scale(Camera.SCALE, Camera.SCALE);
		ctx.translate(-cam.x, -cam.y);

		const halfViewW = WIDTH / 2 / Camera.SCALE + 64;
		const halfViewH = HEIGHT / 2 / Camera.SCALE + 64;
		const view = { left: cam.x - halfViewW, right: cam.x + halfViewW, top: cam.y - halfViewH, bottom: cam.y + halfViewH };

		data.backdrop.drawAbyss(ctx, this.levelIndex, view.left, view.right, level.deathY);
		this.drawLevel(ctx, imageLoader, data, view);
		this.drawDebugCheckpoints(ctx, playerIdx);
		this.drawPlayers(ctx, imageLoader, playerIdx, data);
		data.drawParticles(ctx);

		ctx.restore();

		// Speed lines while the local player is boosted.
		const local = this.players[playerIdx];
		const boost = local.respawn <= 0 ? Math.max(Math.min(1, local.boostTimer * 2), local.starTimer > 0 ? 0.7 : 0) : 0;
		gfx.drawSpeedLines(ctx, WIDTH, HEIGHT, boost, local.facing, data.visualTime);
		data.backdrop.drawCloudShade(ctx, WIDTH, HEIGHT, gfx.sunOcclusion(this.levelIndex, this.cloudStep));
		data.backdrop.drawVignette(ctx, WIDTH, HEIGHT);

		data.drawHud(ctx, this, playerIdx);
		data.drawItemRoulette(ctx, this, playerIdx, imageLoader);
		data.drawRacePosition(ctx, this, playerIdx);
		data.drawFinishStandings(ctx, this, playerIdx);
	}

	private drawDebugCheckpoints(ctx: CanvasRenderingContext2D, playerIdx: number) {
		if (!window.DEBUG)
			return;

		const checkpoints = this.currentLevel().checkpoints;
		const player = this.players[playerIdx];
		const currentIndex = player?.checkpoint ?? -1;
		const nextIndex = checkpoints.length > 0 ? (currentIndex + 1) % checkpoints.length : -1;

		checkpoints.forEach((checkpoint, index) => {
			const isCurrent = index === currentIndex;
			const isNext = index === nextIndex;
			ctx.save();
			ctx.strokeStyle = isCurrent ? "#00e676" : isNext ? "#ffeb3b" : "#f44336";
			ctx.fillStyle = isCurrent ? "#00e67630" : isNext ? "#ffeb3b30" : "transparent";
			ctx.lineWidth = isCurrent || isNext ? 5 : 2;
			const w = checkpoint.w ?? GRID_SIZE;
			const h = checkpoint.h ?? GRID_SIZE;
			ctx.fillRect(checkpoint.x, checkpoint.y, w, h);
			ctx.strokeRect(checkpoint.x, checkpoint.y, w, h);
			ctx.restore();
		});

		// Respawn points: a cross where a player reappears after a death.
		for (const checkpoint of [...checkpoints, ...this.currentLevel().subCheckpoints]) {
			if (!checkpoint.spawn) continue;
			const { x, y } = checkpointRespawnPosition(checkpoint);
			ctx.save();
			ctx.strokeStyle = "#2196f3";
			ctx.lineWidth = 4;
			ctx.beginPath();
			ctx.moveTo(x - 12, y - 12);
			ctx.lineTo(x + 12, y + 12);
			ctx.moveTo(x + 12, y - 12);
			ctx.lineTo(x - 12, y + 12);
			ctx.stroke();
			ctx.restore();
		}
	}

	private groundShadeCache: { level: number; map: gfx.GroundShadeMap | null } | null = null;

	/** Shade map of the current level's static ground, built once per level. */
	private getGroundShadeMap(): gfx.GroundShadeMap | null {
		if (this.groundShadeCache?.level === this.levelIndex) return this.groundShadeCache.map;
		const ground = this.currentLevel().platforms
			.filter(p => !p.move && ((p.skin ?? 'grass') === 'grass' || p.skin === 'mud'))
			.map(p => ({ left: p.x - p.w / 2, top: p.y - p.h / 2, width: p.w, height: p.h }));
		const map = ground.length > 0 ? new gfx.GroundShadeMap(ground, GRID_SIZE) : null;
		this.groundShadeCache = { level: this.levelIndex, map };
		return map;
	}

	/** Platforms, item boxes and finish line. */
	private drawLevel(
		ctx: CanvasRenderingContext2D,
		imageLoader: ImageLoaderFolder,
		data: ClientData,
		view: { left: number; right: number; top: number; bottom: number }
	) {
		const level = this.currentLevel();
		const engine = this.engine;
		const time = data.visualTime;

		// Finish pole: it stands on the ground, its foot is the bottom of the last checkpoint.
		{
			const flagHeight = 1200;
			const lastCheckpoint = level.checkpoints[level.checkpoints.length - 1];
			const groundY = lastCheckpoint ? lastCheckpoint.y + (lastCheckpoint.h ?? GRID_SIZE) : 900;
			if (level.finishX > view.left - 400 && level.finishX < view.right + 400) {
				gfx.drawFinishLine(ctx, level.finishX, groundY, flagHeight, time);
			}
		}

		const platforms: PlatformBlock[] = [];
		if (engine) {
			for (const entry of engine.getBlocks()) {
				if (!(entry.block instanceof PlatformBlock)) continue;
				const b = entry.block;
				const { width, height } = b.getSize();
				const left = b.x - width / 2;
				const top = b.y - height / 2;
				if (left > view.right || left + width < view.left || top > view.bottom || top + height < view.top) continue;
				platforms.push(b);
			}
		}
		const rectOf = (b: PlatformBlock): gfx.Rect => {
			const { width, height } = b.getSize();
			return { left: b.x - width / 2, top: b.y - height / 2, width, height };
		};

		// Static ground (grass and mud) shares one shade map, so neighboring blocks blend.
		const shadeMap = this.getGroundShadeMap();
		const isGroundAt = (x: number, y: number) => shadeMap ? shadeMap.isGround(x, y) : false;

		// Draw terrain as GRID_SIZE tiles, preserving each skin's edge rules.
		for (const block of platforms) {
			const r = rectOf(block);
			const { left, top, width, height } = r;
			const skin = block.def.skin ?? 'grass';
			if (skin === 'vertical-trampoline' || skin === 'horizontal-trampoline') {
				const texture = imageLoader.get('block-trampoline');
				if (gfx.isMissingTexture(texture)) {
					gfx.drawTrampoline(ctx, r, skin === 'horizontal-trampoline', time);
					continue;
				}
			}
			const columns = Math.ceil(width / GRID_SIZE);
			const rows = Math.ceil(height / GRID_SIZE);
			for (let row = 0; row < rows; row++) {
				for (let column = 0; column < columns; column++) {
					const x = left + column * GRID_SIZE;
					const y = top + row * GRID_SIZE;
					if (x > view.right || x + GRID_SIZE < view.left) continue;
					if (y > view.bottom || y + GRID_SIZE < view.top) continue;
					const tileW = Math.min(GRID_SIZE, width - column * GRID_SIZE);
					const tileH = Math.min(GRID_SIZE, height - row * GRID_SIZE);
					let key: string;
					// The grassy top row only where the ground is open to the sky (not under mud).
					if (skin === 'grass') key = row === 0 && !isGroundAt(x + tileW / 2, y - GRID_SIZE / 2) ? 'block-grass-floor' : 'block-grass-grass';
					else if (skin === 'platform') key = row === rows - 1 && column === 0 ? 'block-platform-left' : row === rows - 1 && column === columns - 1 ? 'block-platform-right' : 'block-platform-full';
					else if (skin === 'vertical-trampoline' || skin === 'horizontal-trampoline') key = 'block-trampoline';
					else if (skin === 'mud') key = 'block-mud';
					else key = 'block-box';
					const texture = imageLoader.get(key);
					// Overlap tiles by one pixel to hide seams when the canvas is scaled.
					if (texture) {
						if (skin === 'horizontal-trampoline') {
							ctx.save(); ctx.translate(x + tileW / 2, y + tileH / 2); ctx.scale(-1, 1);
							ctx.drawImage(texture, -tileW / 2, -tileH / 2, tileW + 0.5, tileH + 0.5); ctx.restore();
						} else ctx.drawImage(texture, x, y, tileW + 0.5, tileH + 0.5);
					} else { ctx.fillStyle = '#556'; ctx.fillRect(x, y, tileW, tileH); }
				}
			}
			if (skin === 'grass' && shadeMap && !block.def.move) shadeMap.draw(ctx, r);
			else gfx.drawPlatformShading(ctx, r, GRID_SIZE, skin);
			if (skin === 'mud') gfx.drawMudDecor(ctx, r, time, Math.round(block.def.x));
		}

		// Grass blades and flowers on top of grass surfaces.
		for (const b of platforms) {
			if ((b.def.skin ?? 'grass') !== 'grass') continue;
			const r = rectOf(b);
			gfx.drawGrassDecor(ctx, r, time, view.left, view.right, x => !isGroundAt(x, r.top - 4));
		}

		// Cycle through the item-box sprite-sheet frames, using the same timing approach as red shells.
		for (const [i, b] of level.items.entries()) {
			if (this.boxCooldowns[i] > 0) continue;
			if (b.x < view.left - 80 || b.x > view.right + 80 || b.y < view.top - 80 || b.y > view.bottom + 80) continue;
			const phase = this.levelTime * 2.8 + i * 1.17;
			const bob = Math.sin(phase) * 2.5;
			const rotation = Math.sin(phase * 0.72) * 0.06;
			const frame = Math.floor((this.levelTime + i * 0.07) / SHELL_FRAME_DELAY);
			gfx.drawItemBoxHalo(ctx, b.x, b.y + bob, BOX_SIZE, phase + i);
			drawAnimatedItemBoxTexture(ctx, imageLoader, b.x, b.y + bob, BOX_SIZE, frame, rotation);
		}

		// Hazards: world sprites come from the entities folder.
		for (const banana of this.getBananas()) {
			const tilt = Math.max(-0.45, Math.min(0.45, banana.vy * 0.00045));
			drawEntitySprite(ctx, imageLoader, 'banana', banana.x, banana.y, 42, tilt, this.levelTime * 2.2);
		}
		for (const bomb of this.getBombs()) {
			const texture = imageLoader.get('bomb');
			if (gfx.isMissingTexture(texture)) gfx.drawBomb(ctx, bomb.x, bomb.y, 46, Math.sin(time * 6) * 0.15, time);
			else drawEntitySprite(ctx, imageLoader, 'bomb', bomb.x, bomb.y, 42, 0, this.levelTime * 2.5);
		}
		for (const shell of this.getShells()) {
			const trail = data.getShellTrail(shell.entityId);
			const color = shell.itemKind === ITEM_RED_SHELL ? '255, 82, 82' : shell.itemKind === ITEM_BLUE_SHELL ? '64, 196, 255' : '105, 240, 174';
			ctx.save();
			ctx.globalCompositeOperation = 'lighter';
			trail.forEach((point, index) => {
				const t = (index + 1) / (trail.length + 1);
				ctx.fillStyle = `rgba(${color}, ${0.35 * t})`;
				ctx.beginPath();
				ctx.arc(point.x, point.y, 6 + 12 * t, 0, Math.PI * 2);
				ctx.fill();
			});
			if (shell.itemKind === ITEM_BLUE_SHELL) {
				const glow = ctx.createRadialGradient(shell.x, shell.y, 4, shell.x, shell.y, 60);
				glow.addColorStop(0, 'rgba(120, 220, 255, 0.7)');
				glow.addColorStop(1, 'rgba(40, 140, 255, 0)');
				ctx.fillStyle = glow;
				ctx.fillRect(shell.x - 60, shell.y - 60, 120, 120);
			}
			ctx.restore();
			drawAnimatedShellTexture(ctx, imageLoader, shell.itemKind, shell.x, shell.y, 40, data.getShellFrame(shell.entityId));
		}

		// Render item-specific blasts with a hot core, an expanding shockwave, and jagged flame.
		for (const explosion of this.getExplosions()) {
			const progress = Math.max(0, Math.min(1, 1 - explosion.remaining / EXPLOSION_DURATION));
			const easeOut = 1 - Math.pow(1 - progress, 2.2);
			const radius = explosion.radius * (0.2 + 0.8 * easeOut);
			const blue = explosion.itemKind === ITEM_BLUE_SHELL;
			const outer = blue ? "#168bff" : "#ff351f";
			const middle = blue ? "#58f4ff" : "#ff9a18";
			const core = blue ? "#f2ffff" : "#fff6b0";
			const alpha = Math.max(0, 1 - progress);
			ctx.save();
			ctx.globalAlpha = alpha;
			ctx.globalCompositeOperation = "lighter";

			// Soft bloom keeps the blast visible without hiding the level.
			const glow = ctx.createRadialGradient(explosion.x, explosion.y, radius * 0.04, explosion.x, explosion.y, radius);
			glow.addColorStop(0, core);
			glow.addColorStop(0.22, middle);
			glow.addColorStop(0.62, outer);
			glow.addColorStop(1, `${outer}00`);
			ctx.fillStyle = glow;
			ctx.beginPath();
			ctx.arc(explosion.x, explosion.y, radius, 0, Math.PI * 2);
			ctx.fill();

			// Draw an irregular flame silhouette for a more explosive shape.
			const spikes = 28;
			ctx.beginPath();
			for (let i = 0; i < spikes * 2; i++) {
				const angle = (i / (spikes * 2)) * Math.PI * 2 + progress * 0.7;
				const r = radius * (i % 2 === 0 ? 0.88 : 0.58) * (0.92 + 0.08 * Math.sin(i * 2.7));
				const px = explosion.x + Math.cos(angle) * r;
				const py = explosion.y + Math.sin(angle) * r;
				if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
			}
			ctx.closePath();
			ctx.fillStyle = middle;
			ctx.fill();

			// The bright inner core contracts as the shockwave expands.
			ctx.globalAlpha = alpha * 0.95;
			ctx.fillStyle = core;
			ctx.beginPath();
			ctx.arc(explosion.x, explosion.y, radius * (0.12 + 0.12 * (1 - progress)), 0, Math.PI * 2);
			ctx.fill();

			// A crisp ring makes the expanding impact readable at a glance.
			ctx.globalAlpha = alpha * 0.8;
			ctx.strokeStyle = blue ? "#b9fbff" : "#fff0a0";
			ctx.lineWidth = Math.max(3, radius * 0.035);
			ctx.beginPath();
			ctx.arc(explosion.x, explosion.y, radius * (0.72 + progress * 0.2), 0, Math.PI * 2);
			ctx.stroke();
			ctx.restore();
		}
	}

	/** Draw all player sprites with shadows, auras and name tags. */
	private drawPlayers(ctx: CanvasRenderingContext2D, imageLoader: ImageLoaderFolder, localPlayerIdx: number, data: ClientData) {
		const engine = this.engine;
		if (!engine) return;
		const time = data.visualTime;

		// Register once: ImageLoader also applies this rule to textures loaded later.
		if (!this.enemyColorRuleRegistered) {
			imageLoader.setColorRule('player', ENEMY_PLAYER_COLOR_ID, ENEMY_PLAYER_COLOR_RULES);
			this.enemyColorRuleRegistered = true;
		}

		// The animator asks ImageLoaderFolder for its texture by name. Route only
		// the player texture through the enemy palette; every other asset stays raw.
		const enemyImageLoader: ImageLoaderFolder = {
			get: (name, colorId) => imageLoader.get(
				name,
				name === 'player' ? ENEMY_PLAYER_COLOR_ID : colorId
			),
			setColorRule: (name, id, rules) => imageLoader.setColorRule(name, id, rules),
		};

		// Local player last, so it is always drawn on top of opponents.
		const order = this.players.map((_, i) => i).filter(i => i !== localPlayerIdx);
		order.push(localPlayerIdx);

		for (const i of order) {
			const p = this.players[i];
			const id = this.playerIds[i];
			if (p.respawn > 0) continue; // off the map while waiting to respawn
			const block = engine.getBlock(id);
			if (!block) continue;
			const feetY = block.y + PLAYER_H / 2;

			const floor = this.floorBelow(block.x, feetY, 420);
			if (floor !== null) gfx.drawGroundShadow(ctx, block.x, floor, floor - feetY, PLAYER_W * 1.3);

			if (p.starTimer > 0) gfx.drawStarAura(ctx, block.x, block.y, time);
			else if (p.boostTimer > 0) gfx.drawBoostGlow(ctx, block.x, block.y, p.facing, time);

			// Star power applies a cycling rainbow hue to the entire player sprite.
			ctx.save();
			if (p.starTimer > 0) {
				ctx.filter = `hue-rotate(${Math.floor((this.levelTime * 240) % 360)}deg) saturate(2)`;
			} else if (p.hit && Math.floor(time * 20) % 2 === 0) {
				ctx.globalAlpha = 0.55;
			}
			engine.getAnimator(id)?.draw(
				block,
				ctx,
				i === localPlayerIdx ? imageLoader : enemyImageLoader
			);
			ctx.restore();

			const headY = feetY - PLAYER_H * 1.3;
			if (p.hit) gfx.drawDizzyStars(ctx, block.x, headY, time);
			const name = data.names[i] ?? `Player ${i + 1}`;
			gfx.drawNameTag(ctx, block.x, headY - (p.hit ? 22 : 0), name, i === localPlayerIdx, time);
		}
	}

	/* ---------------------------- Misc ---------------------------- */

	override onDisconnection(id: number): void {
		this.players[id].connected = false;
	}

	override getSize() {
		return { width: WIDTH, height: HEIGHT };
	}

	/** No mouse in this game: coordinates are returned untouched. */
	override evalMouseCoords(x: number, y: number, _playerIdx: number, _clientData: any) {
		return { x, y };
	}

	override getMobileDesc(): MobileDescriptor {
		return {
			joysticks: {},
			buttons: {
				jump: { x: 70, xp: 'left', y: 70, yp: 'bottom', size: 70, color: "#44aaff" },
				item: { x: 70, xp: 'right', y: 70, yp: 'bottom', size: 70, color: "#ffaa00" },			}
		};
	}

	override createTutorial() {
		return new TutorialData();
	}

	/* ---------------------------- Save / load ---------------------------- */

	/** Copies the live block state into Player so the snapshot is complete. */
	private syncPlayersFromBlocks() {
		if (!this.engine || !this.worldBuilt) return;
		for (const [i, p] of this.players.entries()) {
			const block = this.engine.getBlock(this.playerIds[i]) as PlayerBlock | null;
			if (!block) continue;
			p.x = block.x; p.y = block.y;
			p.vx = block.velocity.x; p.vy = block.velocity.y;
		}
	}

	override save(): Uint8Array {
		const { State } = protocols.get();
		this.syncPlayersFromBlocks();
		const object: Fields = {
			players: this.players.map(p => p.save()),
			levelIndex: this.levelIndex,
			levelTime: this.levelTime,
			phase: this.phase,
			intermission: this.intermission,
			finishCount: this.finishCount,
			boxCooldowns: this.boxCooldowns,
			bananas: this.getBananas().map(banana => banana.save()),
			shells: this.getShells().map(shell => shell.save()),
			bombs: this.getBombs().map(bomb => bomb.save()),
			explosions: this.getExplosions().map(explosion => explosion.save()),
			nextEntityId: this.nextEntityId,
			blueShellPunishmentLap: this.blueShellPunishmentLap,
			itemSeed: this.itemSeed,
			cloudStep: this.cloudStep,
		};
		return State.encode(object).finish();
	}

	override load(data: Uint8Array) {
		const { State } = protocols.get();
		const obj = State.decode(data);

		for (let i = 0; i < obj.players.length; i++) {
			this.players[i].load(obj.players[i]);
		}
		this.levelIndex = normalizeLevelIndex(obj.levelIndex ?? this.levelIndex);
		this.levelTime = obj.levelTime ?? 0;
		this.phase = obj.phase ?? PHASE_RACING;
		this.intermission = obj.intermission ?? 0;
		this.cloudStep = obj.cloudStep ?? 0;
		this.finishCount = obj.finishCount ?? 0;
		this.boxCooldowns = [...(obj.boxCooldowns ?? this.currentLevel().items.map(() => 0))];

		// Reconcile entities by stable ID: reuse a block when its class matches, otherwise recreate it.
		const existing = new Map<number, Hazard>();
		if (this.engine) {
			for (const entry of this.engine.getBlocks()) {
				if (isHazard(entry.block)) existing.set(entry.block.entityId, entry.block);
			}
		}
		const incoming = new Map<number, { create: () => Hazard; matches: (b: Hazard) => boolean; state: any }>();
		for (const state of obj.bananas ?? []) {
			incoming.set(state.id, { create: () => new Banana(state.id), matches: b => b instanceof Banana, state });
		}
		for (const state of obj.shells ?? []) {
			const kind = state.red ? ITEM_RED_SHELL : state.blue ? ITEM_BLUE_SHELL : ITEM_GREEN_SHELL;
			incoming.set(state.id, {
				create: () => kind === ITEM_RED_SHELL ? new RedShell(state.id)
					: kind === ITEM_BLUE_SHELL ? new BlueShell(state.id) : new GreenShell(state.id),
				matches: b => b instanceof Shell && b.itemKind === kind,
				state,
			});
		}
		for (const state of obj.bombs ?? []) {
			incoming.set(state.id, { create: () => new Bomb(state.id), matches: b => b instanceof Bomb, state });
		}
		for (const state of obj.explosions ?? []) {
			incoming.set(state.id, { create: () => new Explosion(state.id, state.itemKind), matches: b => b instanceof Explosion, state });
		}

		for (const id of existing.keys()) {
			if (!incoming.has(id)) this.removeHazard(id);
		}
		for (const [id, entry] of incoming) {
			let block = existing.get(id);
			if (!block || !entry.matches(block)) {
				if (block) this.removeHazard(id);
				block = entry.create();
				this.addHazard(block);
			}
			block.load(entry.state);
		}

		this.nextEntityId = obj.nextEntityId ?? 1;
		this.blueShellPunishmentLap = obj.blueShellPunishmentLap ?? 1;
		this.itemSeed = (obj.itemSeed ?? this.itemSeed) >>> 0;

		// Keep local block IDs and static platforms intact; restore bodies and boxes.
		this.syncBlocksFromPlayers();
		this.syncEntityBlocks();
	}

	/* ---------------------------- Results ---------------------------- */

	/** Build final standings from the authoritative individual race ranking. */
	private produceFinish(): FinishGame {
		const ranking = this.getRaceRanking(true, true);
		const playerEqualities: number[] = [];
		const sameRaceStanding = (aIndex: number, bIndex: number): boolean => {
			const a = this.players[aIndex];
			const b = this.players[bIndex];
			if (a.finalRanking !== -1 || b.finalRanking !== -1 || a.finished || b.finished) {
				return (a.finalRanking !== -1 || a.finished) && (b.finalRanking !== -1 || b.finished) &&
					(a.finalRanking !== -1 ? a.finalRanking : a.finishRank) === (b.finalRanking !== -1 ? b.finalRanking : b.finishRank);
			}
			const progress = (player: Player) => player.checkpoint * 2 + (player.subCheckpoint >= 0 ? 1 : 0);
			const distance = (player: Player) => {
				const checkpoints = this.currentLevel().checkpoints;
				if (checkpoints.length === 0) return Number.POSITIVE_INFINITY;
				const nextIndex = (player.checkpoint + 1) % checkpoints.length;
				return distanceToCheckpointFace(player.x, player.y, checkpoints[nextIndex]);
			};
			return a.lapsCompleted === b.lapsCompleted && progress(a) === progress(b) &&
				Math.abs(distance(a) - distance(b)) < 1e-3;
		};
		for (let i = 0; i + 1 < ranking.length; i++) {
			if (sameRaceStanding(ranking[i], ranking[i + 1])) playerEqualities.push(i);
		}
		return { results: [ranking], teamEqualities: [], playerEqualities };
	}
}
