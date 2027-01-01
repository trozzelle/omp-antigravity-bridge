import { afterEach, describe, expect, it } from "vitest";
import type { TurnDriver } from "../../src/driver-types.ts";
import { __setHostForTests } from "../../src/omp/host.ts";
import { watchOmpLiveSteering } from "../../src/omp/live-steering.ts";

afterEach(() => {
	__setHostForTests(undefined);
});

function fakeDriver(armResult = true) {
	const calls: Array<{ expectedTurnId?: string; hasPending?: () => boolean }> = [];
	const driver = {
		steerInterrupt: (opts?: { expectedTurnId?: string; hasPending?: () => boolean }) => {
			calls.push(opts ?? {});
			return armResult;
		},
	} as unknown as TurnDriver;
	return { driver, calls };
}

describe("watchOmpLiveSteering", () => {
	it("arms driver.steerInterrupt when OMP liveSteering.wait resolves and cleans up on stop", async () => {
		__setHostForTests("omp");
		const { driver, calls } = fakeDriver(true);
		const logs: Array<{ event: string; data: unknown }> = [];
		let triggerSteer!: () => void;
		let observedSignal: AbortSignal | undefined;
		const liveSteering = {
			wait(signal: AbortSignal) {
				observedSignal = signal;
				return new Promise<void>((resolve) => {
					triggerSteer = resolve;
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
			},
		};
		const stop = watchOmpLiveSteering(driver, "turn-1", { liveSteering }, (event, data) => {
			logs.push({ event, data });
		});
		expect(calls).toEqual([]);
		expect(observedSignal?.aborted).toBe(false);

		triggerSteer();
		await Promise.resolve();
		await Promise.resolve();

		expect(calls).toHaveLength(1);
		expect(calls[0]!.expectedTurnId).toBe("turn-1");
		expect(calls[0]!.hasPending?.()).toBe(true);
		expect(logs).toEqual([{ event: "steer-armed", data: { turnId: "turn-1", source: "omp-live-steering" } }]);

		stop();
		expect(observedSignal?.aborted).toBe(true);
		expect(calls[0]!.hasPending?.()).toBe(false);
	});

	it("does not arm when stopped before steering arrives (follow-up or normal settle)", async () => {
		__setHostForTests("omp");
		const { driver, calls } = fakeDriver(true);
		const liveSteering = {
			wait(signal: AbortSignal) {
				return new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
			},
		};
		const stop = watchOmpLiveSteering(driver, "turn-2", { liveSteering });
		stop();
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toEqual([]);
	});

	it("does not arm when the request signal aborts", async () => {
		__setHostForTests("omp");
		const { driver, calls } = fakeDriver(true);
		const reqAc = new AbortController();
		const liveSteering = {
			wait(signal: AbortSignal) {
				return new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
			},
		};
		const stop = watchOmpLiveSteering(driver, "turn-3", { liveSteering, signal: reqAc.signal });
		reqAc.abort();
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toEqual([]);
		stop();
	});

	it("checks options.hasSteeringMessages().queued at the boundary so withdrawn steers do not cancel, and re-watches for later steers", async () => {
		__setHostForTests("omp");
		const { driver, calls } = fakeDriver(true);
		let queued = false;
		const waiters: Array<() => void> = [];
		const liveSteering = {
			wait(signal: AbortSignal) {
				if (queued || signal.aborted) return Promise.resolve();
				return new Promise<void>((resolve) => {
					waiters.push(resolve);
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
			},
		};
		const enqueue = () => {
			queued = true;
			while (waiters.length > 0) waiters.shift()!();
		};
		const stop = watchOmpLiveSteering(driver, "turn-withdraw", {
			liveSteering,
			hasSteeringMessages: () => ({ queued }),
		});

		// Queue steer 1, then withdraw it before the native-tool boundary.
		enqueue();
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toHaveLength(1);
		queued = false;
		expect(calls[0]!.hasPending?.()).toBe(false);

		// A later steer in the same turn re-arms cleanly.
		enqueue();
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toHaveLength(2);
		expect(calls[1]!.hasPending?.()).toBe(true);
		stop();
	});

	it("is a no-op under Pi host", async () => {
		__setHostForTests("pi");
		const { driver, calls } = fakeDriver(true);
		let waited = false;
		const liveSteering = {
			wait() {
				waited = true;
				return Promise.resolve();
			},
		};
		const stop = watchOmpLiveSteering(driver, "turn-4", { liveSteering });
		await Promise.resolve();
		expect(waited).toBe(false);
		expect(calls).toEqual([]);
		stop();
	});
});
