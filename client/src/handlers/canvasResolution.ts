/**
 * Backing-store resolution of the shared #play-canvas.
 *
 * The canvas fills the window in CSS pixels; its internal resolution follows
 * devicePixelRatio for crisp rendering, optionally capped by the running game
 * mode (GameMode.getPixelRatioLimit) to cut fill cost on weak devices.
 */

const canvas = document.getElementById("play-canvas") as HTMLCanvasElement;

let pixelRatioLimit = Infinity;
let appliedKey = "";

/** Effective pixel ratio used for the canvas backing store. */
export function getCanvasPixelRatio(): number {
	return Math.min(window.devicePixelRatio || 1, pixelRatioLimit);
}

function resizeCanvas() {
	const ratio = getCanvasPixelRatio();
	const width = window.innerWidth;
	const height = window.innerHeight;
	const key = `${width}x${height}@${ratio}`;
	if (key === appliedKey) return;
	appliedKey = key;

	// Set CSS display size
	canvas.style.width = `${width}px`;
	canvas.style.height = `${height}px`;

	// Set internal resolution based on the (capped) pixel ratio
	canvas.width = Math.round(width * ratio);
	canvas.height = Math.round(height * ratio);

	// Make drawing coordinates use CSS pixels seamlessly
	canvas.getContext("2d")!.setTransform(ratio, 0, 0, ratio, 0, 0);
}

/** Caps the pixel ratio (Infinity: native). Resizes only when the value changes. */
export function setCanvasPixelRatioLimit(limit: number) {
	if (!(limit > 0)) limit = Infinity;
	if (limit === pixelRatioLimit) return;
	pixelRatioLimit = limit;
	resizeCanvas();
}

resizeCanvas();
window.addEventListener("resize", resizeCanvas);
