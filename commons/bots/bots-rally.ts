import { Fields } from "../../commons/Fields";
import { botActionNodeHelper, describeBot } from "../Bot";
import { GMRally } from "../gamemods/GMRally";
import { checkpointFields, NavLevel } from "../gamemods/rally/rallyNav";

const { all, runner } = botActionNodeHelper<GMRally, Data>();

/** GMRally only consumes `jump` and `item`; horizontal running is automatic. */
const INPUTS = {
    jump: { action: "jump", jump: {} },
    item: { action: "item", item: {} },
} satisfies Record<string, Fields>;

const PLAYER_W = 48;
const PLAYER_H = 64;
const RUN_SPEED = 420;
const RUN_ACC = 2400;
const RUN_HARD_DEC = 3000;
// Same as GMRally: momentum kept after leaving a moving platform.
const CARRY_AIR_DEC = 70;
const CARRY_GROUND_DEC = 450;
const GRAVITY = 1800;
const JUMP_VELOCITY = 820;
const WALL_JUMP_VELOCITY = 760;
const WALL_JUMP_RUN_SPEED = 520;
const WALL_SLIDE_MAX_SPEED = 220;
const WALL_GRAVITY_FACTOR = 0.25;
const WALL_JUMP_BOOST_TIME = 0.35;
const JUMP_BUFFER = 0.12;
const JUMP_COOLDOWN = 0.16;

// Receding-horizon planning: a beam search over predicted physics states
// (jump / no jump), scored by the gravity-aware distance to the next checkpoint.
const SIM_DT = 1 / 30;
const SEARCH_STEPS = 60; // 2 seconds of predicted movement
const BEAM_WIDTH = 64;
const PLAN_INTERVAL = 0.08;
const CONTACT_EPSILON = 3;
const CHECKPOINT_SCORE = 1e6;

// GMRally item IDs, kept in sync with GMRally.ts.
const ITEM_NONE = 0;
const ITEM_BANANA = 1;
const ITEM_GREEN_SHELL = 2;
const ITEM_RED_SHELL = 3;
const ITEM_BLUE_SHELL = 4;
const ITEM_MUSHROOM = 5;
const ITEM_STAR = 6;
const ITEM_BOMB = 7;

interface BotPlayerState {
    connected: boolean;
    x: number;
    y: number;
    vx: number;
    carryVx?: number;
    vy: number;
    facing: number;
    hit: boolean;
    respawn: number;
    finished: boolean;
    lapsCompleted: number;
    checkpoint: number;
    item: number;
    pendingItem: number;
    itemRollTimer: number;
    boostTimer: number;
    starTimer: number;
    wallBoost: number;
}

type BotLevel = NavLevel;

interface Rect {
    skin?: string;
    mud: number;
    trampoline: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
    /** Platform velocity (0 for static ones). */
    vx: number;
    vy: number;
}

interface SimState {
    x: number;
    y: number;
    vx: number;
    vy: number;
    /** Momentum inherited from a moving platform (GMRally Player.carryVx). */
    carryVx: number;
    facing: number;
    jumpBuffer: number;
    jumpCooldown: number;
    wallBoost: number;
    boostTimer: number;
    starTimer: number;
    checkpoint: number;
    jumpsUsed: number;
    /** Search step of the first jump press in this trajectory, -1 if none yet. */
    firstJumpStep: number;
}

/** Persistent planner state for one bot instance. */
class Data {
    lastJumpAt = -1e9;
    lastItemAt = -1e9;
    lastPlanAt = -1e9;
    /** Level time at which the current plan wants the next jump pressed. */
    scheduledJumpAt: number | null = null;
    /** Best race progress seen (checkpoint score minus distance to the next one). */
    bestProgress = -Infinity;
    lastProgressAt = 0;
    lastLap = -1;
    /** Search in progress (it may span several frames), null between plans. */
    search: Search | null = null;
}

/**
 * Planning costs about 2000 simulated steps (a few milliseconds), and every bot
 * replans every PLAN_INTERVAL: all the bots of a game share a budget of
 * SIMS_PER_SECOND simulated steps (of game time), and a search that does not
 * fit in a frame goes on during the next ones. Without it, bots that started
 * together all planned during the same frames: the game stuttered. At 60 fps a frame gets about 3300 steps (~5 ms);
 * less budget makes the bots plan too late and race clearly worse.
 */
const SIMS_PER_SECOND = 200_000;
/** Most steps a frame can bank (a server tick, longer, may use its whole share). */
const MAX_BANKED_SIMS = 3_500;
const simBudget = new WeakMap<GMRally, { time: number; sims: number }>();

/** Steps left for this frame (refilled with the game time since the previous one). */
function frameBudget(game: GMRally, now: number): { time: number; sims: number } {
    let budget = simBudget.get(game);
    if (!budget) {
        budget = { time: now, sims: MAX_BANKED_SIMS };
        simBudget.set(game, budget);
    }
    if (now !== budget.time) {
        // A new level restarts its clock: refill as after a 60 fps frame.
        const refill = (now > budget.time ? now - budget.time : 1 / 60) * SIMS_PER_SECOND;
        budget.sims = Math.min(budget.sims + refill, Math.max(MAX_BANKED_SIMS, refill));
        budget.time = now;
    }
    return budget;
}

/** A search older than this (the bot was hit, the budget was short...) is dropped. */
const MAX_SEARCH_AGE = 0.3;

/** After this long without progress, the bot mixes random jumps into its plan to get unstuck. */
const STUCK_TIME = 2.5;
const STUCK_JUMP_CHANCE = 0.3;

function asPlayer(game: GMRally, playerIdx: number): BotPlayerState | undefined {
    return game.players[playerIdx] as unknown as BotPlayerState | undefined;
}

function platformRect(platform: BotLevel["platforms"][number], time: number): Rect {
    let x = platform.x;
    let y = platform.y;
    let vx = 0, vy = 0;
    const move = platform.move;
    if (move && Number.isFinite(move.period) && move.period > 0) {
        const w = (2 * Math.PI) / move.period;
        const angle = w * time + 2 * Math.PI * move.phase;
        x += move.ax * Math.sin(angle);
        y += move.ay * Math.sin(angle);
        vx = move.ax * w * Math.cos(angle);
        vy = move.ay * w * Math.cos(angle);
    }
    return {
        skin: platform.skin,
        mud: platform.mud ?? -1,
        trampoline: platform.trampoline ?? -1,
        left: x - platform.w / 2,
        right: x + platform.w / 2,
        top: y - platform.h / 2,
        bottom: y + platform.h / 2,
        vx,
        vy,
    };
}

function isMoving(platform: BotLevel["platforms"][number]): boolean {
    const move = platform.move;
    return !!move && Number.isFinite(move.period) && move.period > 0;
}

/** Static rectangles never change: computed once per level, moving ones per call. */
const staticRects = new WeakMap<BotLevel, { rects: Rect[]; moving: number[] }>();

/** Platform rectangles at a given level time (GMRally stores centers in world space). */
function getRects(level: BotLevel, time: number): Rect[] {
    let cached = staticRects.get(level);
    if (!cached) {
        cached = {
            rects: level.platforms.map(platform => platformRect(platform, 0)),
            moving: level.platforms.flatMap((platform, i) => isMoving(platform) ? [i] : []),
        };
        staticRects.set(level, cached);
    }
    if (cached.moving.length === 0) return cached.rects;
    const rects = cached.rects.slice();
    for (const i of cached.moving) rects[i] = platformRect(level.platforms[i], time);
    return rects;
}

function horizontalOverlap(x: number, rect: Rect): boolean {
    return x + PLAYER_W / 2 > rect.left + 0.5 && x - PLAYER_W / 2 < rect.right - 0.5;
}

function overlapsAt(x: number, y: number, rect: Rect): boolean {
    return x + PLAYER_W / 2 > rect.left + 0.5 &&
        x - PLAYER_W / 2 < rect.right - 0.5 &&
        y + PLAYER_H / 2 > rect.top + 0.5 &&
        y - PLAYER_H / 2 < rect.bottom - 0.5;
}

/** The floor under the feet (a moving one first, as GMRally rides it), or null. */
function groundOf(state: SimState, rects: Rect[]): Rect | null {
    const feetY = state.y + PLAYER_H / 2;
    if (state.vy < -30) return null;
    let found: Rect | null = null;
    for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (!horizontalOverlap(state.x, rect) || Math.abs(feetY - rect.top) > 5) continue;
        if (rect.vx !== 0 || rect.vy !== 0) return rect;
        found ??= rect;
    }
    return found;
}

function wallInFront(state: SimState, rects: Rect[]): boolean {
    const forward = state.facing >= 0;
    const top = state.y - PLAYER_H / 2, bottom = state.y + PLAYER_H / 2;
    const front = forward ? state.x + PLAYER_W / 2 : state.x - PLAYER_W / 2;
    for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (!(bottom > rect.top + 0.5 && top < rect.bottom - 0.5)) continue;
        const gap = forward ? rect.left - front : front - rect.right;
        if (Math.abs(gap) <= CONTACT_EPSILON) return true;
    }
    return false;
}

function approach(current: number, target: number, maxDelta: number): number {
    return current < target
        ? Math.min(target, current + maxDelta)
        : Math.max(target, current - maxDelta);
}

function overlapsCheckpoint(state: SimState, cp: BotLevel["checkpoints"][number] | undefined): boolean {
    if (!cp) return false;
    const w = cp.w ?? 64, h = cp.h ?? 64;
    return Math.abs(state.x - (cp.x + w / 2)) * 2 < PLAYER_W + w &&
        Math.abs(state.y - (cp.y + h / 2)) * 2 < PLAYER_H + h;
}

/** Fastest horizontal speed a step can reach: wall-jump run speed, boosted. */
const MAX_RUN_SPEED = Math.max(RUN_SPEED, WALL_JUMP_RUN_SPEED) * 1.6;

/**
 * The rectangles a step from any x in [minX, maxX] can touch, in their original
 * order: every check of simulateStep only involves rectangles horizontally within
 * half a player width (plus the wall contact epsilon) of a position between x and
 * the position after the step's horizontal move. Any superset gives the same
 * result, so one list serves the whole beam of a search step.
 */
function nearbyRects(minX: number, maxX: number, speed: number, rects: Rect[]): Rect[] {
    const reach = Math.max(speed, MAX_RUN_SPEED) * SIM_DT + PLAYER_W / 2 + CONTACT_EPSILON + 1;
    const lo = minX - reach, hi = maxX + reach;
    const near: Rect[] = [];
    for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (rect.right > lo && rect.left < hi) near.push(rect);
    }
    return near;
}

/** The rectangles nearbyRects keeps for every state of a beam. */
function beamRects(beam: SimState[], rects: Rect[]): Rect[] {
    let minX = Infinity, maxX = -Infinity, speed = 0;
    for (const state of beam) {
        if (state.x < minX) minX = state.x;
        if (state.x > maxX) maxX = state.x;
        // Margin for the platform carrying the player and the momentum it gave.
        speed = Math.max(speed, Math.abs(state.vx) + Math.abs(state.carryVx) + 200);
    }
    return nearbyRects(minX, maxX, speed, rects);
}

/**
 * Approximate one authoritative Rally physics step for look-ahead planning.
 * rects: the platforms near the source (beamRects), in level order.
 */
function simulateStep(source: SimState, pressJump: boolean, rects: Rect[], level: BotLevel, step: number): SimState {
    const s: SimState = {
        x: source.x,
        y: source.y,
        vx: source.vx,
        vy: source.vy,
        carryVx: source.carryVx,
        facing: source.facing,
        jumpBuffer: source.jumpBuffer,
        jumpCooldown: source.jumpCooldown,
        wallBoost: source.wallBoost,
        boostTimer: source.boostTimer,
        starTimer: source.starTimer,
        checkpoint: source.checkpoint,
        jumpsUsed: source.jumpsUsed,
        firstJumpStep: source.firstJumpStep,
    };
    const dt = SIM_DT;

    s.jumpCooldown = Math.max(0, s.jumpCooldown - dt);
    s.jumpBuffer = Math.max(0, s.jumpBuffer - dt);
    s.wallBoost = Math.max(0, s.wallBoost - dt);
    s.boostTimer = Math.max(0, s.boostTimer - dt);
    s.starTimer = Math.max(0, s.starTimer - dt);

    // Input is an event: it refreshes Rally's short jump buffer, not a held key.
    if (pressJump && s.jumpCooldown <= 0) {
        s.jumpBuffer = JUMP_BUFFER;
        s.jumpCooldown = JUMP_COOLDOWN;
        s.jumpsUsed++;
        if (s.firstJumpStep < 0) s.firstJumpStep = step;
    }

    // Mud disables jumping and limits speed (unless boosted).
    const feet = s.y + PLAYER_H / 2;
    let mud: Rect | undefined;
    for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (rect.mud >= 0 && horizontalOverlap(s.x, rect) && feet >= rect.top - 1 && feet <= rect.bottom + 1) { mud = rect; break; }
    }
    if (mud) s.jumpBuffer = 0;

    // Rally applies gravity before its player-control hook.
    s.vy += GRAVITY * dt;
    const ground = groundOf(s, rects);
    const grounded = ground !== null;
    const carrier = ground && ground.vx !== 0 ? ground : null;
    const pushingWall = wallInFront(s, rects);

    if (pushingWall && grounded && s.vy >= 0) {
        s.facing = -s.facing; // running into a wall from the floor turns around
    } else if (pushingWall) {
        if (s.vy > 0) {
            s.vy -= GRAVITY * (1 - WALL_GRAVITY_FACTOR) * dt;
            s.vy = Math.min(s.vy, WALL_SLIDE_MAX_SPEED);
        }
        if (s.jumpBuffer > 0) {
            s.facing = -s.facing;
            s.wallBoost = WALL_JUMP_BOOST_TIME;
            s.vy = -WALL_JUMP_VELOCITY;
            s.jumpBuffer = 0;
        }
    } else if (grounded && s.jumpBuffer > 0) {
        s.vy = -JUMP_VELOCITY;
        s.jumpBuffer = 0;
    }

    let targetSpeed = s.wallBoost > 0 ? WALL_JUMP_RUN_SPEED : RUN_SPEED;
    const boosted = s.boostTimer > 0 || s.starTimer > 0;
    if (mud && !boosted) targetSpeed = Math.min(targetSpeed, mud.mud);
    if (boosted) targetSpeed *= 1.6;

    const targetVx = (s.facing < 0 ? -1 : 1) * targetSpeed;
    const reversing = s.vx !== 0 && Math.sign(s.vx) !== Math.sign(targetVx);
    s.vx = approach(s.vx, targetVx, (reversing ? RUN_HARD_DEC : RUN_ACC) * dt);

    // Axis-separated collision, as the platform engine does.
    const oldX = s.x;
    let nextX = s.x + (s.vx + s.carryVx + (carrier ? carrier.vx : 0)) * dt;
    for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (!overlapsAt(nextX, s.y, rect)) continue;
        if (rect.trampoline >= 0 && rect.skin === "horizontal-trampoline") {
            s.vx = Math.sign(s.vx || s.facing) * -rect.trampoline;
        } else if (rect.trampoline >= 0 && grounded) {
            // Running into the side of a vertical spring on the ground launches too.
            s.vy = -rect.trampoline;
        }
        if (nextX > oldX) nextX = rect.left - PLAYER_W / 2;
        else if (nextX < oldX) nextX = rect.right + PLAYER_W / 2;
        if (!(rect.trampoline >= 0 && rect.skin === "horizontal-trampoline")) s.vx = 0;
        s.carryVx = 0;
    }
    s.x = nextX;

    const oldY = s.y;
    let nextY = s.y + s.vy * dt;
    for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (!horizontalOverlap(s.x, rect)) continue;
        const oldBottom = oldY + PLAYER_H / 2;
        const nextBottom = nextY + PLAYER_H / 2;
        const oldTop = oldY - PLAYER_H / 2;
        const nextTop = nextY - PLAYER_H / 2;
        const bounce = rect.trampoline >= 0 && rect.skin !== "horizontal-trampoline";

        if (s.vy >= 0 && oldBottom <= rect.top + 6 && nextBottom >= rect.top) {
            nextY = rect.top - PLAYER_H / 2;
            s.vy = bounce ? -rect.trampoline : 0;
        } else if (s.vy < 0 && oldTop >= rect.bottom - 6 && nextTop <= rect.bottom) {
            nextY = rect.bottom + PLAYER_H / 2;
            s.vy = bounce ? -rect.trampoline : 0;
        } else if (overlapsAt(s.x, nextY, rect)) {
            nextY = s.vy >= 0 ? rect.top - PLAYER_H / 2 : rect.bottom + PLAYER_H / 2;
            s.vy = 0;
        }
    }
    s.y = nextY;

    // Leaving a moving platform keeps its speed, landing on one makes it relative.
    const after = groundOf(s, rects);
    const landed = after && (after.vx !== 0 || after.vy !== 0) ? after : null;
    const left = ground && (ground.vx !== 0 || ground.vy !== 0) ? ground : null;
    if (left !== landed) {
        if (left) {
            s.carryVx += left.vx;
            if (!landed) s.vy += left.vy;
        }
        if (landed) s.carryVx -= landed.vx;
    }
    const carryDec = (after ? CARRY_GROUND_DEC : CARRY_AIR_DEC) * dt;
    s.carryVx = Math.sign(s.carryVx) * Math.max(0, Math.abs(s.carryVx) - carryDec);

    // Checkpoints are crossed one at a time, like in GMRally.updateCheckpoint.
    if (overlapsCheckpoint(s, level.checkpoints[s.checkpoint + 1])) s.checkpoint++;
    return s;
}

function scoreState(state: SimState, initial: SimState, level: BotLevel, fields: ((x: number, y: number) => number)[]): number {
    if (state.y > level.deathY - 24) return -1e12;
    const last = level.checkpoints.length - 1;
    const next = Math.min(state.checkpoint + 1, last);
    let score = state.checkpoint * CHECKPOINT_SCORE - fields[next](state.x, state.y);
    // Mild jump economy so the bot does not hop needlessly.
    score -= state.jumpsUsed * 6;
    if (state.checkpoint > initial.checkpoint) score += 0; // already dominated by CHECKPOINT_SCORE
    return score;
}

function stateKey(state: SimState): number | string {
    // Coarse quantization prevents near-identical trajectories from filling the beam.
    const x = Math.round(state.x / 32);
    const y = Math.round(state.y / 32);
    const vy = Math.round(state.vy / 150);
    const wall = state.wallBoost > 0 ? 1 : 0;
    // Keep trajectories whose first jump happens at different near-term times apart.
    const jump = state.firstJumpStep < 0 || state.firstJumpStep > 8 ? -1 : state.firstJumpStep;
    // Packed into one exact integer (51 bits) when every field fits, which is
    // always the case in practice; a string key otherwise (never equal to a number).
    if (
        x >= -32768 && x < 32768 && y >= -32768 && y < 32768 && vy >= -64 && vy < 64 &&
        (state.facing === 1 || state.facing === -1) && state.checkpoint >= 0 && state.checkpoint < 64 &&
        Number.isInteger(state.checkpoint)
    ) {
        return (((((x + 32768) * 65536 + (y + 32768)) * 128 + (vy + 64)) * 2 + (state.facing > 0 ? 1 : 0)) * 2 + wall) * 1024
            + state.checkpoint * 16 + (jump + 1);
    }
    return [x, y, vy, state.facing, wall, state.checkpoint, jump].join(":");
}

/** A beam search in progress, kept between two frames. */
interface Search {
    /** Level time the search plans from. */
    start: number;
    level: BotLevel;
    fields: ((x: number, y: number) => number)[];
    initial: SimState;
    beam: SimState[];
    step: number;
}

function startSearch(player: BotPlayerState, data: Data, now: number, level: BotLevel): Search | null {
    const fields = checkpointFields(level);
    if (fields.length === 0) return null;
    const initial: SimState = {
        x: player.x,
        y: player.y,
        vx: player.vx,
        carryVx: player.carryVx ?? 0,
        vy: player.vy,
        facing: player.facing < 0 ? -1 : 1,
        jumpBuffer: 0,
        jumpCooldown: Math.max(0, JUMP_COOLDOWN - (now - data.lastJumpAt)),
        wallBoost: player.wallBoost ?? 0,
        boostTimer: player.boostTimer ?? 0,
        starTimer: player.starTimer ?? 0,
        checkpoint: player.checkpoint,
        jumpsUsed: 0,
        firstJumpStep: -1,
    };
    return { start: now, level, fields, initial, beam: [initial], step: 0 };
}

/** In how many seconds (after search.start) the trajectory presses jump first; null: no jump. */
function firstJumpDelay(state: SimState | null): number | null {
    return state && state.firstJumpStep >= 0 ? state.firstJumpStep * SIM_DT : null;
}

/**
 * Beam search through simulated movement states, run step by step while
 * budget.sims lasts. Returns undefined while unfinished, otherwise in how many
 * seconds (after search.start) the best trajectory presses jump first (null: no
 * jump planned); the next planning tick replans from the real authoritative state.
 */
function continueSearch(search: Search, budget: { sims: number }): number | null | undefined {
    const { level, fields, initial } = search;
    while (search.step < SEARCH_STEPS && search.beam.length) {
        if (budget.sims <= 0) return undefined;
        const step = search.step;
        const rects = beamRects(search.beam, getRects(level, search.start + (step + 1) * SIM_DT));
        const deduplicated = new Map<number | string, { state: SimState; score: number }>();
        for (const state of search.beam) {
            const actionCount = state.jumpCooldown <= 0 ? 2 : 1;
            budget.sims -= actionCount;
            for (let a = 0; a < actionCount; a++) {
                const next = simulateStep(state, a === 1, rects, level, step);
                if (!Number.isFinite(next.x) || !Number.isFinite(next.y)) continue;
                if (next.y > level.deathY) continue;
                const score = scoreState(next, initial, level, fields);
                const key = stateKey(next);
                const previous = deduplicated.get(key);
                if (!previous || score > previous.score) deduplicated.set(key, { state: next, score });
            }
        }
        const sorted = [...deduplicated.values()].sort((a, b) => b.score - a.score);
        // Reaching the next checkpoint early is the strongest signal: take the first depth that does.
        const reached = sorted.find(entry => entry.state.checkpoint > initial.checkpoint);
        if (reached) return firstJumpDelay(reached.state);
        search.beam = sorted.slice(0, BEAM_WIDTH).map(entry => entry.state);
        search.step++;
    }

    // Otherwise follow the best trajectory found within the horizon.
    let best: SimState | null = null;
    let bestScore = -Infinity;
    for (const state of search.beam) {
        const score = scoreState(state, initial, level, fields);
        if (score > bestScore) { bestScore = score; best = state; }
    }
    return firstJumpDelay(best);
}

function shouldUseItem(game: GMRally, player: BotPlayerState, playerIdx: number): boolean {
    if (
        player.item === ITEM_NONE ||
        player.pendingItem !== ITEM_NONE ||
        player.itemRollTimer > 0 ||
        player.hit ||
        player.respawn > 0 ||
        player.finished
    ) return false;

    if (player.item === ITEM_MUSHROOM || player.item === ITEM_STAR) return true;

    const opponents = game.players
        .map((candidate, index) => ({ candidate: candidate as unknown as BotPlayerState, index }))
        .filter(({ candidate, index }) =>
            index !== playerIdx && candidate.connected && !candidate.finished && candidate.respawn <= 0
        );
    if (opponents.length === 0) return false;

    if (player.item === ITEM_BLUE_SHELL) {
        const leader = game.getRaceRanking()[0];
        const leaderState = leader === undefined
            ? undefined
            : game.players[leader] as unknown as BotPlayerState | undefined;
        return leader !== undefined && leader !== playerIdx && !!leaderState && !leaderState.finished;
    }

    const forwardOpponents = opponents
        .map(({ candidate }) => ({
            candidate,
            distance: (candidate.x - player.x) * (player.facing < 0 ? -1 : 1),
        }))
        .filter(({ distance }) => distance > 0);

    switch (player.item) {
        case ITEM_RED_SHELL:
            return player.facing > 0 || forwardOpponents.some(({ distance }) => distance < 1_100);
        case ITEM_GREEN_SHELL:
            return forwardOpponents.some(({ distance }) => distance < 1_300);
        case ITEM_BANANA:
            return forwardOpponents.some(({ distance }) => distance < 520);
        case ITEM_BOMB:
            return forwardOpponents.some(({ distance }) => distance < 450);
        default:
            return false;
    }
}

const method = runner((game, data, playerIdx) => {
    const inputs: Fields[] = [];
    const player = asPlayer(game, playerIdx);
    if (!player) return [inputs, "success"];
    if (player.respawn > 0 || player.hit || player.finished) return [inputs, "success"];

    const now = game.levelTime;
    const level = game.currentLevel() as unknown as BotLevel;

    // Track progress to detect when the approximate planner keeps failing somewhere.
    const fields = checkpointFields(level);
    const next = Math.min(player.checkpoint + 1, level.checkpoints.length - 1);
    const progress = player.checkpoint * CHECKPOINT_SCORE - (fields[next]?.(player.x, player.y) ?? 0);
    if (data.lastLap !== player.lapsCompleted || now < data.lastProgressAt) {
        data.lastLap = player.lapsCompleted;
        data.bestProgress = progress;
        data.lastProgressAt = now;
    } else if (progress > data.bestProgress + 32) {
        data.bestProgress = progress;
        data.lastProgressAt = now;
    }
    const stuck = now - data.lastProgressAt > STUCK_TIME;

    // The physics search is deliberately throttled; between planning ticks the
    // authoritative game continues normally and the next plan starts from reality.
    // A search can span several frames (shared budget): drop it when stale.
    if (data.search && (stuck || now < data.search.start || now - data.search.start > MAX_SEARCH_AGE || data.search.level !== level)) {
        data.search = null;
    }
    const planDue = now - data.lastPlanAt >= PLAN_INTERVAL || now < data.lastPlanAt;
    if (planDue && !data.search) {
        data.lastPlanAt = now;
        if (stuck) {
            data.scheduledJumpAt = Math.random() < STUCK_JUMP_CHANCE ? now : null;
        } else {
            data.search = startSearch(player, data, now, level);
        }
        // Give the planner another chance after a burst of random moves.
        if (stuck && now - data.lastProgressAt > STUCK_TIME + 1.5) {
            data.lastProgressAt = now;
            data.bestProgress = progress;
        }
    }
    if (data.search) {
        const search = data.search;
        const delay = continueSearch(search, frameBudget(game, now));
        if (delay !== undefined) {
            data.search = null;
            data.scheduledJumpAt = delay === null ? null : search.start + delay;
        }
    }

    // Press at the planned instant (between two planning ticks if needed).
    if (data.scheduledJumpAt !== null && now + 1e-6 >= data.scheduledJumpAt) {
        inputs.push(INPUTS.jump);
        data.lastJumpAt = now;
        data.scheduledJumpAt = null;
    }

    // Avoid repeated item requests while the game consumes the previous one.
    if (now - data.lastItemAt >= 0.22 && shouldUseItem(game, player, playerIdx)) {
        inputs.push(INPUTS.item);
        data.lastItemAt = now;
    }

    return [inputs, "success"];
});

const root = (function () {
    return all([method]);
})();

export default describeBot([{ root, data: () => new Data() }]);
