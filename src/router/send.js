import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

function send(client, data) {
	if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(data));
}

// 播放指令不补发。清屏独立保留，断线期间即使切了歌，也要停止旧画面。
export function createPlaybackChannel(socket) {
	const outputs = new Map();
	let nextId = 0;
	let current;
	let lastClear;

	function makeCommand(phrase) {
		const id = ++nextId;
		if (phrase !== null) return { id, phrase };
		lastClear = { id, phrase: null, clearId: randomUUID() };
		return lastClear;
	}

	function report() {
		const { controller, requestId, total, states, disconnected } = current;
		let confirmed = 0, failed = 0;
		for (const state of states.values()) {
			if (state === "error") failed++;
			if (state === "playing" || state === "cleared") confirmed++;
		}
		send(controller, { requestId, total, confirmed, failed, disconnected });
	}

	function supersede(controller) {
		if (current && current.controller !== controller)
			send(current.controller, { requestId: current.requestId, superseded: true });
		current = null;
	}

	function dispatch(controller, { requestId, phrase }) {
		if (!Number.isSafeInteger(requestId)) return;
		if (phrase !== null && (typeof phrase?.text !== "string" || typeof phrase.description !== "string")) return;

		supersede(controller);
		const command = makeCommand(phrase);
		const states = new Map();
		for (const [client, supportsReports] of outputs) {
			if (client.readyState !== WebSocket.OPEN) continue;
			states.set(client, "pending");
			if (supportsReports) send(client, command);
			else client.send(phrase === null ? "" : JSON.stringify(phrase));
		}
		current = { id: command.id, controller, requestId, clear: phrase === null, states, total: states.size, disconnected: 0 };
		report();
		if (!states.size && !current.clear) current = null;
	}

	socket.on("connection", (client, request) => {
		const params = new URL(request.url, "http://localhost").searchParams;
		const role = params.get("role");
		client.on("error", error => console.error("WebSocket 连接异常", error.message));
		if (role === "control") send(client, { ready: true });
		else outputs.set(client, role === "output");
		if (role === "output" && lastClear) {
			const cleared = params.get("cleared") === lastClear.clearId;
			if (current?.id === lastClear.id) {
				current.states.set(client, cleared ? "cleared" : "pending");
				current.total++;
				report();
			}
			if (!cleared) send(client, lastClear);
		}

		client.on("message", raw => {
			let message;
			try {
				message = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (!message) return;
			if (role === "control") {
				dispatch(client, message);
				return;
			}
			if (!current || current.id !== message.id || !current.states.has(client)) return;
			const expected = current.clear ? "cleared" : "playing";
			if (message.status !== expected && message.status !== "error") return;
			const previous = current.states.get(client);
			if (previous !== "pending" && !(previous === "playing" && message.status === "error")) return;
			current.states.set(client, message.status);
			report();
		});

		client.on("close", () => {
			outputs.delete(client);
			if (current?.controller === client) current = null;
			if (current?.states.delete(client)) {
				// 清屏按当前在线页统计，避免同一页反复重连被重复计数。
				if (current.clear) current.total--;
				else current.disconnected++;
				report();
			}
		});
	});

	// 兼容旧版 GET 接口。旧客户端没有回执，只返回发送数量。
	return function handleSendMessage(request, response) {
		if (request.method !== "GET" || request.url.split("?", 1)[0] !== "/api/send") return false;

		const url = new URL(request.url, "http://localhost");
		const msg = url.searchParams.get("msg") ?? "";
		supersede();
		const clear = msg === "" ? makeCommand(null) : null;
		let clientCount = 0;
		for (const [client, supportsReports] of outputs) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (clear && supportsReports) send(client, clear);
			else client.send(msg);
			clientCount++;
		}
		response.setHeader("Cache-Control", "no-store");
		response.end(JSON.stringify({ status: "ok", clientCount }));
		return true;
	};
}
