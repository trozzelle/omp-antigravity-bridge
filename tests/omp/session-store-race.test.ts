// SessionStore.persist: a set() or delete() that lands while an earlier write
// is in flight must reach disk (src/sessions.ts).
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test, vi } from "vitest";
import { SessionStore } from "../../src/sessions.js";

const dirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpStorePath(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sessions-race-"));
	dirs.push(dir);
	return path.join(dir, "sessions.json");
}

/** Runs `during` inside the first temp-file write, i.e. after persist read
 *  the disk and built its merge but before the rename lands. */
function duringFirstWrite(during: () => void): void {
	const writeFile = fs.promises.writeFile.bind(fs.promises);
	let fired = false;
	vi.spyOn(fs.promises, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.promises.writeFile>) => {
		if (!fired) {
			fired = true;
			during();
		}
		return writeFile(...args);
	});
}

test("a set() landing while the previous write is in flight reaches disk", async () => {
	const p = tmpStorePath();
	const store = new SessionStore(p);
	duringFirstWrite(() => store.set("sid:a", { conversationId: "conv-new", lastStepIdx: -1, lastMessageCount: 7 }));
	store.set("sid:a", { conversationId: "conv-old", lastStepIdx: -1, lastMessageCount: 1 });
	await store.flush();
	assert.equal(JSON.parse(fs.readFileSync(p, "utf8"))["sid:a"]?.conversationId, "conv-new");
	assert.equal(new SessionStore(p).get("sid:a")?.lastMessageCount, 7);
});

test("a delete() landing while the previous write is in flight reaches disk", async () => {
	const p = tmpStorePath();
	const store = new SessionStore(p);
	duringFirstWrite(() => store.delete("sid:a"));
	store.set("sid:a", { conversationId: "conv-a", lastStepIdx: -1, lastMessageCount: 1 });
	await store.flush();
	assert.equal(JSON.parse(fs.readFileSync(p, "utf8"))["sid:a"], undefined);
});

test("a failed write re-marks its keys so the next persist retries them", async () => {
	const p = tmpStorePath();
	const store = new SessionStore(p);
	const writeFile = fs.promises.writeFile.bind(fs.promises);
	let failures = 1;
	vi.spyOn(fs.promises, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.promises.writeFile>) => {
		if (failures-- > 0) throw new Error("disk full");
		return writeFile(...args);
	});
	store.set("sid:a", { conversationId: "conv-a", lastStepIdx: -1, lastMessageCount: 1 });
	await store.flush();
	assert.equal(fs.existsSync(p), false);
	store.set("sid:b", { conversationId: "conv-b", lastStepIdx: -1, lastMessageCount: 1 });
	await store.flush();
	const disk = JSON.parse(fs.readFileSync(p, "utf8"));
	assert.equal(disk["sid:a"]?.conversationId, "conv-a");
	assert.equal(disk["sid:b"]?.conversationId, "conv-b");
});
