import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

function send(client, data) {
	if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(data));
}

// 播放指令不补发。清屏独立保留，断线期间即使切了歌，也要停止旧画面。
export function createPlaybackChannel(socket) {
	const outputs = new Map();
	const controllers = new Set();
	let nextId = 0;
	let current;
	let lastClear;

	function makeCommand(phrase) {
		const id = ++nextId;
		if (phrase !== null && phrase.announcementOnly !== true) return { id, phrase };
		// 旧输出页只识别 phrase，收到黑屏报幕也会先清屏。重连时仅补清屏。
		lastClear = { id, phrase: null, clearId: randomUUID() };
		return phrase === null ? lastClear : { ...lastClear, announcement: phrase };
	}

	function report() {
		const { controller, requestId, total, states, disconnected } = current;
		let confirmed = 0, failed = 0;
		for (const state of states.values()) {
			if (state === "error") failed++;
			if (state === current.expected) confirmed++;
		}
		if (controller) send(controller, { requestId, total, confirmed, failed, disconnected });
	}

	function broadcastProgress(progress) {
		for (const client of controllers) send(client, progress ?? { type: "progress", id: null });
	}

	// 多个输出页只显示一个时间轴。主输出退出时切到下一个已经起播的输出页。
	function updateProgress(client, message) {
		const { positions } = current;
		const previous = positions.keys().next().value;
		if (message) {
			const { position, duration, paused, ended } = message;
			if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) ||
				position < 0 || typeof paused !== "boolean" || typeof ended !== "boolean") return;
			positions.set(client, {
				type: "progress", id: current.id, title: current.title,
				position: Math.min(position, duration), duration, paused, ended,
			});
		} else if (!positions.delete(client)) return;
		if (!previous || previous === client) broadcastProgress(positions.values().next().value);
	}

	function syncVolume(source) {
		// 只通知其他控制台，避免回传的旧音量把正在拖动的滑块拉回去。
		for (const client of controllers) {
			if (client !== source) send(client, { type: "volume", volume: current.volume });
		}
	}

	function transport(controller, { id, requestId, action, position, volume }) {
		if (!current || current.expected !== "playing") return;
		if (action === "volume") {
			const ownRequest = id === undefined && current.controller === controller && current.requestId === requestId;
			if (id !== current.id && !ownRequest) return;
			if (!Number.isFinite(volume) || volume < 0 || volume > 1) return;
			let delivered = false;
			for (const [client, state] of current.states) {
				if (!outputs.get(client) || (state !== "playing" && state !== "pending")) continue;
				send(client, { type: "transport", id: current.id, action, volume });
				delivered = true;
			}
			if (delivered) {
				current.volume = volume;
				syncVolume(controller);
			}
			return;
		}
		if (current.id !== id || !current.positions.size) return;
		if (!["pause", "resume", "seek"].includes(action)) return;
		if (action === "seek" && (!Number.isFinite(position) || position < 0)) return;
		for (const [client, state] of current.states) {
			if (state === "playing") send(client, { type: "transport", id, action, position });
		}
	}

	function supersede(controller) {
		if (current?.positions.size) broadcastProgress(null);
		if (current?.controller && current.controller !== controller)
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
			else client.send(command.phrase === null ? "" : JSON.stringify(phrase));
		}
		const expected = phrase === null ? "cleared" : command.announcement ? "announced" : "playing";
		current = {
			id: command.id, controller, requestId, expected, states, total: states.size, disconnected: 0,
			title: phrase?.text, positions: new Map(),
		};
		if (states.size && expected === "playing" && Number.isFinite(phrase.volume)) {
			current.volume = Math.min(1, Math.max(0, phrase.volume));
			syncVolume(controller);
		}
		report();
		if (!states.size && expected !== "cleared") current = null;
	}

	socket.on("connection", (client, request) => {
		const params = new URL(request.url, "http://localhost").searchParams;
		const role = params.get("role");
		client.on("error", error => console.error("WebSocket 连接异常", error.message));
		if (role === "control") {
			controllers.add(client);
			send(client, { ready: true, volume: current?.states.size ? current.volume : undefined });
			const progress = current?.positions.values().next().value;
			if (progress) send(client, progress);
		} else outputs.set(client, role === "output");
		if (role === "output" && lastClear) {
			const cleared = params.get("cleared") === lastClear.clearId;
			if (current?.id === lastClear.id && current.expected === "cleared") {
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
				if (message.type === "transport") transport(client, message);
				else dispatch(client, message);
				return;
			}
			if (!current || current.id !== message.id || !current.states.has(client)) return;
			if (message.type === "progress") {
				if (current.states.get(client) === "playing") updateProgress(client, message);
				return;
			}
			if (message.status !== current.expected && message.status !== "error") return;
			const previous = current.states.get(client);
			if (previous !== "pending" && !(previous === "playing" && message.status === "error")) return;
			current.states.set(client, message.status);
			if (message.status === "error") updateProgress(client, null);
			report();
		});

		client.on("close", () => {
			outputs.delete(client);
			controllers.delete(client);
			if (current?.controller === client) current.controller = null;
			if (current?.states.delete(client)) {
				updateProgress(client, null);
				// 清屏按当前在线页统计，避免同一页反复重连被重复计数。
				if (current.expected === "cleared") current.total--;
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
		let command = msg === "" ? makeCommand(null) : null;
		if (msg) {
			try {
				const phrase = JSON.parse(msg);
				if (phrase?.announcementOnly === true) command = makeCommand(phrase);
			} catch {
				// 旧接口也允许透传非 JSON 消息。
			}
		}
		let clientCount = 0;
		for (const [client, supportsReports] of outputs) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (command && supportsReports) send(client, command);
			else client.send(command ? "" : msg);
			clientCount++;
		}
		response.setHeader("Cache-Control", "no-store");
		response.end(JSON.stringify({ status: "ok", clientCount }));
		return true;
	};
}
