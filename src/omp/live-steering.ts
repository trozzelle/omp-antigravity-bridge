// OMP mid-turn ACP steering via AgentLoop's LiveSteeringChannel (issue #95).
// OMP 19.9.1 omits streamingBehavior on pi.on("input") events and counts
// follow-ups and display cards in ctx.hasPendingMessages(), so Pi's input hook
// stays inert under OMP. Instead, OMP passes options.liveSteering, whose
// wait(signal) resolves only when steering is queued (never on follow-ups) and
// never consumes the queue. Watching wait(signal) arms AcpDriver's
// steerInterrupt at a safe tool boundary while keeping Pi's hook untouched.
import type { TurnDriver } from "../driver-types.ts";
import { isOmpHost } from "./host.ts";

export interface OmpLiveSteering {
	wait(signal: AbortSignal): Promise<void>;
}

export function watchOmpLiveSteering(
	driver: TurnDriver,
	turnId: string,
	options: unknown,
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void,
): () => void {
	if (!isOmpHost() || typeof driver.steerInterrupt !== "function") return () => {};
	if (typeof options !== "object" || options === null) return () => {};
	const liveSteering = (options as { liveSteering?: unknown }).liveSteering;
	if (
		typeof liveSteering !== "object" ||
		liveSteering === null ||
		typeof (liveSteering as OmpLiveSteering).wait !== "function"
	) {
		return () => {};
	}
	const requestSignal = (options as { signal?: AbortSignal }).signal;
	if (requestSignal?.aborted) return () => {};
	const watchAc = new AbortController();
	const onRequestAbort = (): void => watchAc.abort();
	requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
	void Promise.resolve((liveSteering as OmpLiveSteering).wait(watchAc.signal))
		.then(() => {
			if (watchAc.signal.aborted || requestSignal?.aborted) return;
			const armed = driver.steerInterrupt?.({
				expectedTurnId: turnId,
				hasPending: () => !watchAc.signal.aborted && !requestSignal?.aborted,
			});
			if (armed) log?.("steer-armed", { turnId, source: "omp-live-steering" }, "info");
		})
		.catch(() => {});
	return () => {
		watchAc.abort();
		requestSignal?.removeEventListener("abort", onRequestAbort);
	};
}
