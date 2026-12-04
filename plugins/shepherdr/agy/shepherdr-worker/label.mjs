// Antigravity lifecycle hook for Shepherdr: publishes this conversation's ID
// and transcript path as Herdr Core labels on the enclosing terminal so a
// Shepherdr controller can find, read and resume it. No-op outside Herdr Core.
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const LOCAL_ADDRESS = /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/;
const TIMEOUT_MS = 5_000;

function hcBinary() {
	const configured = process.env.HC_BIN?.trim();
	if (configured) return configured;
	const candidates = [
		...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
		join(homedir(), ".local", "bin"),
	].map((directory) => join(directory, "hc"));
	for (const path of candidates) {
		try {
			accessSync(path, constants.X_OK);
			return path;
		} catch {}
	}
	return undefined;
}

function sendLabel(terminal, labels) {
	const frame = `${JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "terminal.label",
		params: { terminal, labels },
	})}\n`;
	return new Promise((resolve) => {
		let settled = false;
		let buffer = "";
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			cleanup();
			resolve();
		};
		const onData = (chunk) => {
			buffer += chunk;
			if (buffer.includes("\n")) finish();
		};
		let cleanup = () => {};
		const timer = setTimeout(finish, TIMEOUT_MS);
		timer.unref();
		const socketPath = process.env.HC_TERMINAL_SOCKET;
		if (socketPath) {
			const socket = createConnection(socketPath);
			cleanup = () => socket.destroy();
			socket.setEncoding("utf8");
			socket.on("data", onData);
			socket.on("error", finish);
			socket.on("close", finish);
			socket.on("connect", () => socket.write(frame));
			return;
		}
		const hc = hcBinary();
		if (!hc) return finish();
		const child = spawn(hc, ["connect"], { stdio: ["pipe", "pipe", "ignore"] });
		cleanup = () => child.kill();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", onData);
		child.stdin.on("error", () => {});
		child.on("error", finish);
		child.on("close", finish);
		child.stdin.write(frame);
	});
}

async function main() {
	const terminal = process.env.HC_TERMINAL_ID;
	if (!terminal || !LOCAL_ADDRESS.test(terminal)) return;
	let raw = "";
	for await (const chunk of process.stdin) raw += chunk;
	if (!raw.trim()) return;
	let payload;
	try {
		payload = JSON.parse(raw);
	} catch {
		return;
	}
	const conversationId =
		typeof payload?.conversationId === "string" && payload.conversationId.trim()
			? payload.conversationId.trim()
			: undefined;
	if (!conversationId) return;
	// A subagent's hooks carry its own conversation; the terminal's is the root.
	const root = payload.rootConversationId;
	if (typeof root === "string" && root.trim() && root.trim() !== conversationId) return;
	// The stamp tells a controller this session published the ID, not an
	// earlier one in the same terminal: labels outlive the program.
	const labels = {
		"antigravity.conversation_id": conversationId,
		"antigravity.published_ms": String(Date.now()),
	};
	if (typeof payload?.transcriptPath === "string" && payload.transcriptPath.trim())
		labels["antigravity.transcript_path"] = payload.transcriptPath.trim();
	await sendLabel(terminal, labels);
}

main()
	.catch(() => {})
	.finally(() => {
		process.stdout.write("{}\n");
	});
