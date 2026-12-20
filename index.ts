/**
 * pi-priority - per-session request priority for pi.
 *
 * Injects a top-level `priority` integer into the provider request body
 * (vLLM-compatible: lower value = higher priority, default 0). The priority is
 * per-session, persisted with pi.appendEntry so it survives restarts and never
 * reaches the model's context, and it can change mid-session.
 *
 * Subagents run in their own session, so they do not inherit the parent's
 * priority through the session branch. Instead a subagent with no priority of
 * its own reads the spawning session's latest priority from the parent session
 * file referenced by its session header (`parentSession`).
 *
 * This extension has no coupling to any specific backend or coordinator, and
 * it never logs the priority or the request body.
 */

import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Named levels -> wire numbers. Lower = more urgent (vLLM-compatible). */
export const LEVELS: Record<string, number> = {
	urgent: -100,
	high: -10,
	normal: 0,
	low: 10,
	backburner: 100,
};

/** customType used for the persisted session entries. */
export const ENTRY_TYPE = "pool-priority";

/** Wire number for a level name, or undefined when the name is not valid. */
export function levelToNumber(level: string | undefined): number | undefined {
	if (level === undefined || !(level in LEVELS)) return undefined;
	return LEVELS[level];
}

interface LooseEntry {
	type?: string;
	customType?: string;
	data?: { level?: unknown };
}

/**
 * Latest valid priority level recorded in a list of session entries.
 * Later entries win (a new entry supersedes the old one).
 */
export function levelFromEntries(entries: readonly unknown[]): string | undefined {
	let level: string | undefined;
	for (const raw of entries) {
		const entry = raw as LooseEntry | null;
		if (
			entry !== null &&
			entry.type === "custom" &&
			entry.customType === ENTRY_TYPE &&
			typeof entry.data?.level === "string" &&
			entry.data.level in LEVELS
		) {
			level = entry.data.level;
		}
	}
	return level;
}

/**
 * Latest valid priority level recorded in a raw session JSONL file.
 * Used to inherit the spawning session's priority for a subagent. Returns
 * undefined when the file is missing, unreadable, or carries no priority.
 */
export function levelFromSessionFile(path: string): string | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const entries: unknown[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// skip malformed lines
		}
	}
	return levelFromEntries(entries);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("priority", {
		description: "Set this session's request priority (urgent, high, normal, low, backburner)",
		getArgumentCompletions: (prefix: string) => {
			const items = Object.keys(LEVELS).map((value) => ({ value, label: value }));
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const level = (args ?? "").trim().toLowerCase();
			if (!(level in LEVELS)) {
				ctx.ui.notify(
					`Unknown priority "${level || "(none)"}". Use one of: ${Object.keys(LEVELS).join(", ")}`,
					"error",
				);
				return;
			}
			pi.appendEntry(ENTRY_TYPE, { level });
			ctx.ui.notify(`Session priority: ${level}`, "info");
		},
	});

	pi.on("before_provider_request", (event, ctx) => {
		// The session's own priority wins; a subagent with none of its own
		// inherits the spawning session's latest priority.
		let level = levelFromEntries(ctx.sessionManager.getBranch());
		if (level === undefined) {
			const parentSession = ctx.sessionManager.getHeader()?.parentSession;
			if (parentSession) level = levelFromSessionFile(parentSession);
		}
		const priority = levelToNumber(level);
		// No priority set, or the default (normal = 0): leave the payload alone.
		if (priority === undefined || priority === 0) return undefined;
		return { ...(event.payload as Record<string, unknown>), priority };
	});
}