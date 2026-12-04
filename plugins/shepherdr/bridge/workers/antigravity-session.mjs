// Antigravity transcript reader. Scans back from EOF over transcript_full.jsonl
// (or transcript.jsonl) for the latest user input, assistant reply, open
// ask_question call and recorded ask_question answers, in the SessionView shape
// the Pi and Claude readers return.
//
// Antigravity writes each step in chronological order with a monotonic
// `step_index`. A PLANNER_RESPONSE with `tool_calls` at step S has each tool
// call's result recorded as a GENERIC step at S + 1 + index; an ask_question
// call with no corresponding GENERIC step yet is open.
import { cachedView, scanBackward } from "../vendor/shepherdr-session.mjs";

const USER_REQUEST = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const ANSWER_LINE = /^A(\d+):\s*(.*)$/;
const SKIPPED_MARKER = /\b(?:skipped|cancell?ed)\b/i;

function userInputText(content) {
	if (typeof content !== "string") return undefined;
	const matched = USER_REQUEST.exec(content);
	const text = (matched ? matched[1] : content).trim();
	return text || undefined;
}

export function askPrompts(args) {
	const questions = Array.isArray(args?.questions) ? args.questions : [];
	return questions
		.filter((item) => typeof item?.question === "string")
		.map((item) => ({
			title: item.question,
			multiple: item.is_multi_select === true,
			choices: (Array.isArray(item.options) ? item.options : [])
				.filter((option) => typeof option === "string")
				.map((label) => ({ label })),
		}));
}

/**
 * Parses `A1: ...`, `A2: ...` answers from an ask_question GENERIC step.
 * Lines before the first `A<n>:` header are timestamps (`Created At:` / `Completed At:`).
 */
function parseAnswerMap(content, prompts) {
	if (typeof content !== "string") return undefined;
	const byNumber = new Map();
	let active;
	for (const line of content.split(/\r?\n/)) {
		const match = ANSWER_LINE.exec(line);
		if (match) {
			active = Number(match[1]);
			byNumber.set(active, match[2]);
		} else if (active !== undefined) {
			byNumber.set(active, `${byNumber.get(active)}\n${line}`);
		}
	}
	if (byNumber.size === 0) return undefined;
	const answers = {};
	for (const [index, prompt] of prompts.entries()) {
		const value = byNumber.get(index + 1);
		if (value !== undefined) answers[prompt.title] = value.trim();
	}
	return Object.keys(answers).length ? answers : undefined;
}

function askResult(step, prompts) {
	if (step.status === "ERROR") return { status: "rejected" };
	const answers = parseAnswerMap(step.content, prompts);
	if (answers) return { status: "accepted", answers, prompts };
	if (typeof step.content === "string" && SKIPPED_MARKER.test(step.content))
		return { status: "rejected" };
	return { status: "unknown" };
}

async function sessionView(path, size) {
	let input;
	let assistant;
	let ask;
	let replyOpen = true;
	let replyText = "";
	let replyId;
	let replyError = false;
	let assistantAfterInput;
	// Whether no later step was read yet: the scan runs newest first.
	let newest = true;
	const stepResults = new Map();
	const askResults = new Map();

	const result = () => ({
		...(assistant ? { assistant } : {}),
		...(ask ? { ask } : {}),
		...(askResults.size > 0
			? { askResults: Object.fromEntries(askResults) }
			: {}),
		...(input ? { input } : {}),
		...(assistantAfterInput !== undefined ? { assistantAfterInput } : {}),
	});

	const closeReply = () => {
		if (!replyOpen) return;
		replyOpen = false;
		if (replyId && (replyText || replyError))
			assistant = {
				id: replyId,
				text: replyText,
				...(replyError ? { stopReason: "error" } : {}),
			};
	};

	const inspect = (line) => {
		if (line.length === 0) return false;
		let entry;
		try {
			entry = JSON.parse(line.toString("utf8"));
		} catch {
			return false;
		}
		if (typeof entry.step_index !== "number") return false;
		const last = newest;
		newest = false;

		if (entry.type === "GENERIC") {
			stepResults.set(entry.step_index, entry);
			if (replyId) closeReply();
			return false;
		}

		// Antigravity retries a failed model call, so an error is the turn's
		// outcome only as the transcript's last step.
		if (entry.type === "ERROR_MESSAGE") {
			if (replyId) closeReply();
			else if (last && typeof entry.error === "string" && entry.error) {
				replyId = String(entry.step_index);
				replyText = entry.error;
				replyError = true;
				closeReply();
			}
			return false;
		}

		if (entry.type === "USER_INPUT") {
			const text = userInputText(entry.content);
			if (text && !input) {
				if (replyId) closeReply();
				input = { id: String(entry.step_index), text };
				assistantAfterInput = Boolean(assistant);
			}
			return Boolean(input && !replyOpen);
		}

		if (entry.type === "PLANNER_RESPONSE") {
			const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
			if (toolCalls.length > 0) {
				for (const [index, call] of toolCalls.entries()) {
					if (call?.name !== "ask_question") continue;
					const prompts = askPrompts(call.args);
					if (prompts.length === 0) continue;
					const askId =
						index === 0
							? `ask-${entry.step_index}`
							: `ask-${entry.step_index}-${index}`;
					const settled = stepResults.get(entry.step_index + 1 + index);
					if (settled) {
						if (!askResults.has(askId))
							askResults.set(askId, askResult(settled, prompts));
					} else if (!ask && !input && !assistant) {
						ask = { toolCallId: askId, prompts };
					}
				}
				if (replyId) closeReply();
				return false;
			}
			if (replyOpen) {
				const isError =
					entry.status === "ERROR" ||
					(typeof entry.error === "string" && entry.error.length > 0);
				const text =
					typeof entry.content === "string" && entry.content
						? entry.content
						: isError && typeof entry.error === "string"
							? entry.error
							: "";
				if (text || isError) {
					replyId ??= String(entry.step_index);
					replyText = replyText ? `${text}\n${replyText}` : text;
					if (isError) replyError = true;
				}
			}
		}

		return Boolean(input && !replyOpen);
	};

	await scanBackward(path, size, inspect);
	closeReply();
	return result();
}

export const readAntigravitySessionView = cachedView(sessionView);
