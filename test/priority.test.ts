import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ext, { LEVELS, ENTRY_TYPE, levelToNumber, levelFromEntries, levelFromSessionFile } from "../index.ts";

// ---- helpers -----------------------------------------------------------------

function entry(level: unknown, customType: string = ENTRY_TYPE) {
	return { type: "custom", customType, data: { level } };
}

function makePi() {
	const commands: Record<string, { handler: (args: unknown, ctx: unknown) => Promise<void> }> = {};
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		registerCommand: (name: string, opts: { handler: (args: unknown, ctx: unknown) => Promise<void> }) => {
			commands[name] = opts;
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers[event] = handler;
		},
		appendEntry: (type: string, data: unknown) => {
			appended.push({ type, data });
		},
	};
	return { pi: pi as Parameters<typeof ext>[0], commands, handlers, appended };
}

function makeCtx(entries: unknown[], parentSession?: string, notifications: Array<[string, string]> = []): any {
	return {
		sessionManager: {
			getBranch: () => entries,
			getHeader: () => (parentSession ? { parentSession } : null),
		},
		ui: {
			notify: (msg: string, level: string) => {
				notifications.push([msg, level]);
			},
		},
		cwd: "/tmp",
	};
}

function withTempParent(lines: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-priority-"));
	const file = join(dir, "parent.jsonl");
	writeFileSync(file, lines.map((l) => JSON.stringify(JSON.parse(l)) ).join("\n") + "\n", "utf8");
	return file;
}

// ---- pure logic ----------------------------------------------------------------

test("levelToNumber maps named levels and rejects invalid", () => {
	assert.equal(levelToNumber("urgent"), -100);
	assert.equal(levelToNumber("high"), -10);
	assert.equal(levelToNumber("normal"), 0);
	assert.equal(levelToNumber("low"), 10);
	assert.equal(levelToNumber("backburner"), 100);
	assert.equal(levelToNumber("bogus"), undefined);
	assert.equal(levelToNumber(undefined), undefined);
	assert.equal(levelToNumber(""), undefined);
});

test("levelFromEntries takes the latest valid level, ignores others", () => {
	const entries = [
		entry("low"),
		entry("urgent", "some-other-extension"), // different customType - ignored
		entry("backburner"),
		entry("not-a-level"), // invalid level - ignored
		entry(42), // non-string level - ignored
	];
	assert.equal(levelFromEntries(entries), "backburner");
	assert.equal(levelFromEntries([]), undefined);
	assert.equal(levelFromEntries([entry("high")]), "high");
});

test("levelFromSessionFile parses a raw session JSONL and finds the latest", () => {
	const file = withTempParent([
		JSON.stringify({ type: "session", version: 3, id: "abc" }),
		JSON.stringify({ type: "message", message: { role: "user" } }),
		JSON.stringify(entry("normal")),
		JSON.stringify(entry("urgent")),
	]);
	try {
		assert.equal(levelFromSessionFile(file), "urgent");
	} finally {
		rmSync(file, { force: true });
	}
});

test("levelFromSessionFile tolerates missing or malformed files", () => {
	assert.equal(levelFromSessionFile("/nonexistent/path/session.jsonl"), undefined);
	const dir = mkdtempSync(join(tmpdir(), "pi-priority-"));
	const file = join(dir, "bad.jsonl");
	writeFileSync(file, "not json\n{broken\n" + JSON.stringify(entry("high")) + "\n", "utf8");
	try {
		assert.equal(levelFromSessionFile(file), "high");
	} finally {
		rmSync(file, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- before_provider_request hook ------------------------------------------------

test("hook injects priority only when a non-default level is set", () => {
	const { pi, handlers } = makePi();
	ext(pi);
	const hook = handlers["before_provider_request"];

	const urgent = hook({ payload: { model: "m" } }, makeCtx([entry("urgent")]));
	assert.deepEqual(urgent, { model: "m", priority: -100 });

	const normal = hook({ payload: { model: "m" } }, makeCtx([entry("normal")]));
	assert.equal(normal, undefined, "normal (0) is the default - not injected");

	const unset = hook({ payload: { model: "m" } }, makeCtx([]));
	assert.equal(unset, undefined, "no priority set - not injected");
});

test("hook leaves the rest of the payload untouched and does not mutate it", () => {
	const { pi, handlers } = makePi();
	ext(pi);
	const hook = handlers["before_provider_request"];

	const payload = { model: "m", messages: [{ role: "user", content: "x" }], temperature: 0.7, nested: { a: [1, 2] } };
	const snapshot = JSON.parse(JSON.stringify(payload));
	const result = hook({ payload }, makeCtx([entry("high")])) as Record<string, unknown>;

	assert.deepEqual(result, { ...snapshot, priority: -10 });
	assert.deepEqual(payload, snapshot, "original payload must not be mutated");
	assert.notStrictEqual(result, payload, "a new object is returned");
});

test("subagent with no own priority inherits the parent session's", () => {
	const { pi, handlers } = makePi();
	ext(pi);
	const hook = handlers["before_provider_request"];

	const parent = withTempParent([
		JSON.stringify({ type: "session", version: 3, id: "p" }),
		JSON.stringify(entry("urgent")),
	]);
	try {
		const result = hook({ payload: { model: "m" } }, makeCtx([], parent));
		assert.deepEqual(result, { model: "m", priority: -100 });
	} finally {
		rmSync(parent, { force: true });
	}
});

test("a subagent's own priority overrides the inherited parent priority", () => {
	const { pi, handlers } = makePi();
	ext(pi);
	const hook = handlers["before_provider_request"];

	const parent = withTempParent([JSON.stringify(entry("urgent"))]);
	try {
		const result = hook({ payload: { model: "m" } }, makeCtx([entry("backburner")], parent));
		assert.deepEqual(result, { model: "m", priority: 100 }, "child's own level wins over parent's");
	} finally {
		rmSync(parent, { force: true });
	}
});

test("missing parent session file degrades to no injection", () => {
	const { pi, handlers } = makePi();
	ext(pi);
	const hook = handlers["before_provider_request"];
	const result = hook({ payload: { model: "m" } }, makeCtx([], "/no/such/parent.jsonl"));
	assert.equal(result, undefined);
});

// ---- /priority command -----------------------------------------------------------

test("/priority appends the level on a valid argument", async () => {
	const { pi, commands, appended } = makePi();
	ext(pi);
	const cmd = commands["priority"];
	assert.ok(cmd, "priority command registered");

	await cmd.handler(" high ", makeCtx([]));
	assert.deepEqual(appended, [{ type: ENTRY_TYPE, data: { level: "high" } }]);
});

test("/priority rejects an invalid argument without appending", async () => {
	const { pi, commands, appended } = makePi();
	ext(pi);
	const cmd = commands["priority"];

	const notifications: Array<[string, string]> = [];
	await cmd.handler("bogus", makeCtx([], undefined, notifications));
	assert.equal(appended.length, 0, "nothing appended for an invalid level");
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0][1], "error");
});

test("/priority with no argument views the current priority without changing it", async () => {
	const { pi, commands, appended } = makePi();
	ext(pi);
	const cmd = commands["priority"];

	const notifications: Array<[string, string]> = [];
	await cmd.handler("", makeCtx([entry("high")], undefined, notifications));
	assert.equal(appended.length, 0, "viewing must not append an entry");
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0][1], "info");
	assert.match(notifications[0][0], /high/);
	assert.match(notifications[0][0], /-10/);
});

test("/priority with no argument and nothing set reports normal", async () => {
	const { pi, commands, appended } = makePi();
	ext(pi);
	const cmd = commands["priority"];

	const notifications: Array<[string, string]> = [];
	await cmd.handler(undefined, makeCtx([], undefined, notifications));
	assert.equal(appended.length, 0, "viewing must not append an entry");
	assert.equal(notifications.length, 1);
	assert.match(notifications[0][0], /normal/);
});

test("/priority with no argument inherits the parent session's level for a subagent", async () => {
	const { pi, commands, appended } = makePi();
	ext(pi);
	const cmd = commands["priority"];

	const parent = withTempParent([JSON.stringify(entry("urgent"))]);
	try {
		const notifications: Array<[string, string]> = [];
		await cmd.handler(undefined, makeCtx([], parent, notifications));
		assert.equal(appended.length, 0, "viewing must not append an entry");
		assert.equal(notifications.length, 1);
		assert.match(notifications[0][0], /urgent/);
	} finally {
		rmSync(parent, { force: true });
	}
});

// ---- anti-memory gate --------------------------------------------------------------

test("source contains no console logging and no body/priority logging", () => {
	const src = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "index.ts"), "utf8");
	assert.ok(!/console\s*\.\s*(log|error|warn|info|debug|trace)/.test(src), "no console.* calls");
	assert.ok(!/process\.stdout|process\.stderr/.test(src), "no direct stdout/stderr writes");
});