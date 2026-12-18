/**
 * Frame counters shown in the bottom-right corner (#game-ping).
 *
 * Without debug, only the frame rate (and the ping in multiplayer) is shown:
 *   30FPS
 *   10.1ms
 *
 * With debug (dev server + window.DEBUG), the full counters are shown.
 *
 * Tells a frame-rate problem from a network one:
 *  - fps / worst: frames per second and the longest gap between two frames;
 *  - frame: time spent computing and drawing one frame;
 *  - recv: time spent handling one server packet (state load + replay).
 */
export class DebugStats {
	private frames = 0;
	private worstGap = 0;
	private frameCost = 0;
	private recvCount = 0;
	private recvCost = 0;
	private recvWorst = 0;
	private prevFrame: number | null = null;
	private lastReport = performance.now();
	private text = "";
	private fps = 0;
	readonly debug = DebugStats.enabled();

	/** Only with window.DEBUG and the Vite dev server, never in a built client. */
	static enabled(): boolean {
		const env = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env;
		return !!env?.DEV && !!(window as Window & { DEBUG?: boolean }).DEBUG;
	}

	/** Call at the start of a frame; returns the start time for frameEnd. */
	frameStart(): number {
		const now = performance.now();
		if (this.prevFrame !== null) this.worstGap = Math.max(this.worstGap, now - this.prevFrame);
		this.prevFrame = now;
		this.frames++;
		return now;
	}

	frameEnd(start: number) {
		if (!this.debug) return;
		this.frameCost += performance.now() - start;
	}

	recv(cost: number) {
		this.recvCount++;
		this.recvCost += cost;
		this.recvWorst = Math.max(this.recvWorst, cost);
	}

	/** Compact text: "30FPS" then the ping ("10.1ms") when given. */
	compact(pingMs: number | null, label: string | null = null): string {
		const now = performance.now();
		const elapsed = now - this.lastReport;
		if (elapsed >= 1000) {
			this.fps = this.frames * 1000 / elapsed;
			this.frames = 0;
			this.lastReport = now;
		}
		const fps = label ? `${this.fps.toFixed(0)}FPS ${label}` : `${this.fps.toFixed(0)}FPS`;
		return pingMs === null ? fps : `${fps}\n${pingMs.toFixed(1)}ms`;
	}

	/** Compact text without debug, full counters with it. */
	display(pingMs: number | null, label: string | null = null): string {
		if (!this.debug) return this.compact(pingMs, label);
		const report = this.report(pingMs !== null);
		const full = label ? `${label}\n${report}` : report;
		return pingMs === null ? full : `ping ${pingMs.toFixed(1)}ms\n${full}`;
	}

	/** Text refreshed once per second (multi-line). */
	report(withNetwork: boolean): string {
		const now = performance.now();
		const elapsed = now - this.lastReport;
		if (elapsed < 1000) return this.text;

		const frames = Math.max(1, this.frames);
		const lines = [
			`${(this.frames * 1000 / elapsed).toFixed(0)} fps · worst ${this.worstGap.toFixed(0)}ms · frame ${(this.frameCost / frames).toFixed(1)}ms`,
		];
		if (withNetwork) {
			const recvs = Math.max(1, this.recvCount);
			lines.push(`${(this.recvCount * 1000 / elapsed).toFixed(0)} packets/s · recv ${(this.recvCost / recvs).toFixed(1)}ms (max ${this.recvWorst.toFixed(1)})`);
		}
		this.text = lines.join("\n");

		this.frames = 0;
		this.worstGap = 0;
		this.frameCost = 0;
		this.recvCount = 0;
		this.recvCost = 0;
		this.recvWorst = 0;
		this.lastReport = now;
		return this.text;
	}
}
