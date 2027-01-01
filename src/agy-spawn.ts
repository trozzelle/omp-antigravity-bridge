// Shared spawn hygiene for one-shot agy subprocesses (issue #51, @atztao):
// a child that keeps pi's controlling terminal lets agy's embedded
// termenv/lipgloss write OSC background and DA queries to it, and the
// terminal's reply races pi's own tty reader — leftover bytes leak into
// pi's stdin. detached (setsid on POSIX) drops the controlling terminal;
// group kills then reach agy's own subprocesses, not pi's group.

import { spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";

/** Take the child out of pi's process group on POSIX so it has no
 *  controlling tty. win32 stays attached: no detached-group contract there
 *  (driver.ts group ops are POSIX-only) and conhost avoidance is windowsHide. */
export const agySpawnDetached = process.platform !== "win32";

/** Kill the child's whole process group on POSIX (agy subprocesses can
 *  outlive the leader); falls back to child.kill() without a pid or on
 *  win32. A dead group answers ESRCH and an undefined pid throws on the
 *  unary form — both swallow here, callers are mid-cleanup. */
export function killAgyTree(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		/* already gone */
	}
}

// Realm-wide so multiple module copies share one tracker and listener identity.
const LIVE_AGY_KEY = Symbol.for("pi-antigravity-bridge.live-agy");
const LIVE_AGY_HOOK_KEY = Symbol.for("pi-antigravity-bridge.live-agy-hook");
const liveStore = globalThis as Record<symbol, unknown>;
const liveAgy = (liveStore[LIVE_AGY_KEY] as Set<ChildProcess> | undefined) ?? new Set<ChildProcess>();
liveStore[LIVE_AGY_KEY] = liveAgy;

/** Absolute path to Windows' taskkill.exe under SystemRoot/WINDIR so exit
 *  cleanup never resolves a workspace-planted executable from cwd. */
export function resolveWindowsTaskkillPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const root = (env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? env.windir)?.trim();
	if (!root || !/^[A-Za-z]:[\\/]/.test(root)) return undefined;
	return path.win32.join(root, "System32", "taskkill.exe");
}

/** Kill one tracked agy child on exit: on Windows try trusted absolute
 *  taskkill.exe first and fall back to killAgyTree whenever taskkill is
 *  unavailable, fails to spawn (res.error), or exits non-zero. */
export function killTrackedAgyChild(
	child: ChildProcess,
	opts: {
		platform?: NodeJS.Platform;
		env?: NodeJS.ProcessEnv;
		runTaskkill?: (exe: string, args: string[]) => { error?: Error; status: number | null };
		fallbackKill?: (child: ChildProcess) => void;
	} = {},
): void {
	const platform = opts.platform ?? process.platform;
	const fallback = opts.fallbackKill ?? killAgyTree;
	if (platform === "win32" && child.pid) {
		const taskkill = resolveWindowsTaskkillPath(opts.env);
		if (taskkill) {
			try {
				const run =
					opts.runTaskkill ??
					((exe, args) => spawnSync(exe, args, { windowsHide: true }));
				const res = run(taskkill, ["/pid", String(child.pid), "/T", "/F"]);
				if (!res.error && res.status === 0) return;
			} catch {
				/* fall through to child.kill */
			}
		}
	}
	fallback(child);
}

const killAllLiveAgy = (liveStore[LIVE_AGY_HOOK_KEY] as (() => void) | undefined) ?? (() => {
	for (const child of liveAgy) {
		killTrackedAgyChild(child);
	}
});
liveStore[LIVE_AGY_HOOK_KEY] = killAllLiveAgy;

/** Track a detached agy child so process exit kills its process group.
 *  Exit-only on purpose: proper-lockfile loads signal-exit on SIGINT/SIGTERM/SIGHUP,
 *  and adding a signal listener makes signal-exit skip its own re-raise. */
export function trackAgy(child: ChildProcess): void {
	if (!child.pid) return;
	if (liveAgy.size === 0) process.on("exit", killAllLiveAgy);
	liveAgy.add(child);
	const release = () => {
		liveAgy.delete(child);
		if (liveAgy.size === 0) process.off("exit", killAllLiveAgy);
	};
	child.once("close", release);
}
