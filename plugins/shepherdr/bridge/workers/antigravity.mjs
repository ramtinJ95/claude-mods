// Antigravity CLI (`agy`) workers: status arrives natively over Core's
// OSC 7501 (`app: "antigravity"`), while the bundled `agy-plugin` hook
// publishes `antigravity.conversation_id` and `antigravity.transcript_path` on
// SessionStart and PreInvocation. Tasks, slash commands and ask_question
// answers go through Core's terminal input (`terminal.send` / `terminal.keys`),
// so Antigravity workers work on both local and remote machines.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	ANTIGRAVITY_SESSION_LABEL,
	getAgent,
	request,
	terminalPeer,
} from "../core.mjs";
import { workerTrigger } from "../trigger.mjs";
import { closeExitedTerminal } from "../vendor/shepherdr-peer.mjs";
import { checkAnswers } from "./answers.mjs";
import { readAntigravitySessionView } from "./antigravity-session.mjs";
import { envelopeText } from "./envelope.mjs";

export const kind = "antigravity";
export const program = "Antigravity";
export const executable = "agy";

// How long a newly spawned worker has after its first task to publish its
// conversation ID through the bundled Antigravity hook plugin.
const SESSION_WAIT_MS = 15_000;
// Antigravity exits within moments of /exit.
const EXIT_TIMEOUT_MS = 15_000;
// Core clears the blocked status shortly after ask_question settles.
const ANSWER_TIMEOUT_MS = 15_000;
// Brief pause for TUI transitions (write-in input box, advancing between prompts).
const TUI_STEP_MS = 200;

const COMMANDS = [
	{ name: "quit", description: "Exit Antigravity and close its terminal" },
	{ name: "clear", description: "Start a new conversation" },
	{ name: "compact", description: "Compact conversation history" },
];

const MISSING_PLUGIN_HINT =
	"install the bundled Shepherdr Antigravity plugin (`agy plugin install <shepherdr-plugin-dir>/agy-plugin`) on that machine and restart Antigravity";

/** Spawn's launch arguments; `profileArgs` chose model, effort and mode. */
export function launchArgs(_label, args) {
	return args;
}

/** Labels a launch sets on the worker's terminal when resuming a known conversation. */
export function launchLabels(args) {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--conversation" || arg === "--resume" || arg === "-r") {
			const id = args[index + 1];
			return id ? { [ANTIGRAVITY_SESSION_LABEL]: id } : {};
		}
		for (const prefix of ["--conversation=", "--resume="])
			if (arg.startsWith(prefix)) {
				const id = arg.slice(prefix.length);
				return id ? { [ANTIGRAVITY_SESSION_LABEL]: id } : {};
			}
	}
	return {};
}

// Strip any prior conversation/resume flag before adding `--conversation <id>`.
const RESUME_VALUE_FLAGS = new Set(["--conversation", "--resume", "-r"]);
const RESUME_BARE_FLAGS = new Set(["--continue", "-c"]);

/** Launch arguments that reopen a spawned worker's saved conversation. */
export function resumeArgs(args, session) {
	const kept = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (RESUME_VALUE_FLAGS.has(arg)) index += 1;
		else if (
			RESUME_BARE_FLAGS.has(arg) ||
			arg.startsWith("--conversation=") ||
			arg.startsWith("--resume=")
		)
			continue;
		else kept.push(arg);
	}
	return ["--conversation", session, ...kept];
}

function sessionId(agent) {
	return agent.agent_session?.kind === "id"
		? agent.agent_session.value
		: undefined;
}

/** What names the worker's saved session: its conversation ID. */
export function savedSession(agent) {
	return sessionId(agent);
}

function appDataDir() {
	return (
		process.env.ANTIGRAVITY_APP_DATA_DIR ||
		join(homedir(), ".gemini", "antigravity-cli")
	);
}

/** Prefers `transcript_full.jsonl` beside `transcript.jsonl` so replies are never truncated. */
function fullOrCompact(path) {
	if (!path) return undefined;
	if (basename(path) === "transcript.jsonl") {
		const full = join(dirname(path), "transcript_full.jsonl");
		if (existsSync(full)) return full;
	}
	return existsSync(path) ? path : undefined;
}

const transcripts = new Map();

/** The transcript once Antigravity has written it; a brand-new idle session has none yet. */
export function sessionPath(agent) {
	const id = sessionId(agent);
	if (!id) return undefined;
	if (transcripts.has(id)) return transcripts.get(id);
	const hinted = agent.agent_session?.path;
	const logsDir = join(appDataDir(), "brain", id, ".system_generated", "logs");
	const found =
		fullOrCompact(hinted) ??
		fullOrCompact(join(logsDir, "transcript_full.jsonl")) ??
		fullOrCompact(join(logsDir, "transcript.jsonl"));
	if (found) transcripts.set(id, found);
	return found;
}

export async function view(agent) {
	return readAntigravitySessionView(sessionPath(agent));
}

/**
 * Antigravity creates its conversation on the first submitted prompt, so a
 * freshly spawned worker is ready as soon as Core sees `app: "antigravity"`
 * settle idle.
 */
export function isReady(agent) {
	return agent.agent === kind;
}

/**
 * Waits after the first task is delivered for the worker's Antigravity hook
 * plugin to publish `antigravity.conversation_id` on its Core terminal.
 */
export async function awaitSession(agent) {
	if (sessionId(agent)) return agent;
	const trigger = await workerTrigger(agent.terminal_id);
	try {
		const deadline = Date.now() + SESSION_WAIT_MS;
		for (;;) {
			const current = await getAgent(agent.terminal_id);
			if (!current.live)
				throw new Error(
					`${agent.pane_id} exited before publishing an Antigravity conversation ID`,
				);
			if (sessionId(current)) return current;
			const remaining = deadline - Date.now();
			if (remaining <= 0)
				throw new Error(
					`Antigravity published no conversation ID within ${SESSION_WAIT_MS / 1000} s of starting; ${MISSING_PLUGIN_HINT}`,
				);
			await trigger.next(remaining);
		}
	} finally {
		trigger.close();
	}
}

/** Explains an Antigravity startup screen that stalled outside a folder trust prompt. */
export function startupFailure(screen) {
	if (/\b(?:sign in|authenticate|login|oauth)\b/i.test(screen))
		return "Antigravity requires authentication before it can run as a worker; ask the user to run `agy` and sign in on that machine";
	if (/unknown flag|flag provided but not defined/i.test(screen))
		return `Antigravity rejected its launch flags:\n${screen.trim().slice(-400)}`;
}

/** Formats one prompt's answer and the exact text Antigravity will record for it. */
function planPromptAnswer(prompt, answer) {
	const selections = answer.selections ?? [];
	const other = answer.other?.trim();
	const comment = answer.comment?.trim();
	const parts = [...selections, ...(other ? [other] : [])];
	if (parts.length === 0)
		throw new Error(`${JSON.stringify(prompt.title)} needs a selection or other`);
	if (!prompt.multiple && parts.length > 1)
		throw new Error(`${JSON.stringify(prompt.title)} accepts one answer`);
	// Antigravity's ask_question TUI has predefined choices plus a Write-in box
	// (no separate comment field); any custom text or comment goes via Write-in.
	if (!other && !comment) {
		const indices = selections.map((label) =>
			prompt.choices.findIndex((choice) => choice.label === label),
		);
		return {
			mode: prompt.multiple ? "multi" : "single",
			indices,
			expected: selections.join(", "),
		};
	}
	const base = parts.join(", ");
	const writeIn = comment ? `${base} (${comment})` : base;
	return {
		mode: "write-in",
		writeIn,
		expected: writeIn,
	};
}

function planAnswers(prompts, answers) {
	checkAnswers(prompts, answers);
	return prompts.map((prompt, index) => planPromptAnswer(prompt, answers[index]));
}

/** accepted | rejected | unknown once Antigravity recorded the question's result, else undefined. */
export async function answerStatus(agent, askId, answers) {
	const result = (await view(agent)).askResults?.[askId];
	if (!result) return undefined;
	if (result.status !== "accepted") return result.status;
	let plans;
	try {
		plans = planAnswers(result.prompts, answers);
	} catch {
		return "unknown";
	}
	const recorded = result.answers;
	return result.prompts.every((prompt, index) => {
		const actual = recorded[prompt.title];
		if (actual === undefined) return false;
		if (actual === plans[index].expected) return true;
		// Multi-select choices may be recorded in option order rather than input order.
		if (prompt.multiple && plans[index].mode === "multi") {
			const expectedSet = [...plans[index].expected.split(", ")].sort().join("\0");
			const actualSet = [...actual.split(", ")].sort().join("\0");
			return expectedSet === actualSet;
		}
		return false;
	})
		? "accepted"
		: "unknown";
}

export async function commands() {
	return COMMANDS;
}

async function enterPromptAnswer(terminal, prompt, plan) {
	if (plan.mode === "single") {
		const keys = [...Array(plan.indices[0]).fill("down"), "enter"];
		await request("terminal.keys", { terminal, keys }, 15_000);
		return;
	}
	if (plan.mode === "multi") {
		const sorted = [...plan.indices].sort((a, b) => a - b);
		const keys = [];
		let cursor = 0;
		for (const target of sorted) {
			for (let step = 0; step < target - cursor; step += 1) keys.push("down");
			keys.push("space");
			cursor = target;
		}
		keys.push("enter");
		await request("terminal.keys", { terminal, keys }, 15_000);
		return;
	}
	// Open "Write-in..." (the row right after all predefined choices), then submit text.
	const openKeys = [...Array(prompt.choices.length).fill("down"), "enter"];
	await request("terminal.keys", { terminal, keys: openKeys }, 15_000);
	await sleep(TUI_STEP_MS);
	await request(
		"terminal.send",
		{ terminal, text: plan.writeIn, force: true },
		15_000,
	);
}

/**
 * Answers an open `ask_question` dialog by driving Antigravity's question TUI
 * through Core keys, then waits for the transcript to record the outcome and
 * Core to clear the blocked state.
 */
export async function answer(agent, askId, answers) {
	const current = await getAgent(agent.terminal_id);
	if (current.agent_status !== "blocked")
		throw new Error(`${agent.pane_id} is ${current.agent_status}, not waiting on a question`);
	const { ask } = await view(current);
	if (!ask) throw new Error(`${agent.pane_id} has no open question`);
	if (ask.toolCallId !== askId)
		throw new Error(`${agent.pane_id} has a different open question`);
	const plans = planAnswers(ask.prompts, answers);

	// Confirm the question dialog is actually rendered before sending keys.
	const screen = (
		await request("terminal.read", { terminal: agent.terminal_id, lines: 0 }, 15_000)
	).text;
	if (!/Question \d+\/\d+:|Write-in\.\.\./.test(screen ?? ""))
		throw new Error(
			`${agent.pane_id} does not show the ask_question dialog on screen; inspect it with read source:"visible"`,
		);

	const trigger = await workerTrigger(agent.terminal_id, sessionPath(current));
	try {
		for (const [index, prompt] of ask.prompts.entries()) {
			if (index > 0) await sleep(TUI_STEP_MS);
			await enterPromptAnswer(agent.terminal_id, prompt, plans[index]);
		}
		const deadline = Date.now() + ANSWER_TIMEOUT_MS;
		let status;
		for (;;) {
			status ??= await answerStatus(current, askId, answers);
			const latest = await getAgent(agent.terminal_id);
			const liveAsk = (await view(latest)).ask;
			const unblocked =
				latest.agent_status !== "blocked" ||
				(liveAsk && liveAsk.toolCallId !== askId);
			if (status && unblocked) return { status };
			const remaining = deadline - Date.now();
			if (remaining <= 0)
				return { status: status ?? "unknown" };
			await trigger.next(remaining);
		}
	} finally {
		trigger.close();
	}
}

/** Waits for Antigravity to leave the terminal, then closes it. */
async function closeAfterExit(agent) {
	const trigger = await workerTrigger(agent.terminal_id);
	try {
		const deadline = Date.now() + EXIT_TIMEOUT_MS;
		for (;;) {
			const current = await getAgent(agent.terminal_id);
			if (current.agent !== kind) break;
			const remaining = deadline - Date.now();
			if (remaining <= 0)
				throw new Error(
					`${agent.pane_id} received /exit but Antigravity is still running; check it with read`,
				);
			await trigger.next(remaining);
		}
	} finally {
		trigger.close();
	}
	await closeExitedTerminal(terminalPeer, agent, sessionId(agent));
}

async function command(agent, text) {
	if (!["idle", "done"].includes(agent.agent_status))
		throw new Error(
			`${agent.pane_id} is ${agent.agent_status}; send ${text.split(/\s/)[0]} once it settles`,
		);
	const quit = /^\/quit\s*$/.test(text);
	await request(
		"terminal.send",
		{ terminal: agent.terminal_id, text: quit ? "/exit" : text },
		30_000,
	);
	if (quit) await closeAfterExit(agent);
	return { delivery: "terminal", command: true, ...(quit ? { closed: true } : {}) };
}

/** @returns {Promise<{ delivery: "terminal", command?: true, closed?: true }>} */
export async function deliver(agent, message) {
	const text = message.text.trim();
	if (text.startsWith("/")) return command(agent, text);
	if (!sessionId(agent) && (agent.turn ?? 0) > 0)
		throw new Error(
			`${agent.pane_id} has published no Antigravity conversation ID; ${MISSING_PLUGIN_HINT}`,
		);
	await request(
		"terminal.send",
		{ terminal: agent.terminal_id, text: envelopeText(message) },
		30_000,
	);
	return { delivery: "terminal" };
}

/**
 * Exits an idle worker with no open question and closes its terminal.
 */
export async function closeIfIdle(agent) {
	if (!["idle", "done"].includes(agent.agent_status))
		throw new Error(`${agent.pane_id} is ${agent.agent_status}`);
	if ((await view(agent)).ask)
		throw new Error(`${agent.pane_id} has an open question`);
	await command(agent, "/quit");
}
