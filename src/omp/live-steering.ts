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
	const hasSteeringMessages = (options as { hasSteeringMessages?: () => unknown }).hasSteeringMessages;
	const peekQueued = (): boolean => {
		if (typeof hasSteeringMessages !== "function") return true;
		try {
			const state = hasSteeringMessages();
			if (typeof state === "boolean") return state;
			if (typeof state === "object" && state !== null && "queued" in state) {
				return Boolean((state as { queued?: unknown }).queued);
			}
			return true;
		} catch {
			return false;
		}
	};
	const watchAc = new AbortController();
	const onRequestAbort = (): void => watchAc.abort();
	requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
	let watching = false;
	const watch = (): void => {
		if (watching || watchAc.signal.aborted || requestSignal?.aborted) return;
		watching = true;
		void Promise.resolve((liveSteering as OmpLiveSteering).wait(watchAc.signal))
			.then(() => {
				watching = false;
				if (watchAc.signal.aborted || requestSignal?.aborted) return;
				if (!peekQueued()) {
					watch();
					return;
				}
				const armed = driver.steerInterrupt?.({
					expectedTurnId: turnId,
					hasPending: () => {
						if (watchAc.signal.aborted || requestSignal?.aborted) return false;
						const queued = peekQueued();
						if (!queued) watch();
						return queued;
					},
				});
				if (armed) log?.("steer-armed", { turnId, source: "omp-live-steering" }, "info");
			})
			.catch(() => {
				watching = false;
			});
	};
	watch();
	return () => {
		watchAc.abort();
		requestSignal?.removeEventListener("abort", onRequestAbort);
	};
}
