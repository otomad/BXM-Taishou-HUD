import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import handleNotFound from "./router/not-found.js";
import handleStaticPages from "./router/pages.js";
import handleGetPhrases from "./router/phrases.js";
import { createPlaybackChannel } from "./router/send.js";

export function createHudServer() {
	const server = createServer(async (request, response) => {
		try {
			response.setHeader("Content-Type", "application/json");
			if (handleSendMessage(request, response)) return;
			if (await handleGetPhrases(request, response)) return;
			if (await handleStaticPages(request, response)) return;
			handleNotFound(response);
		} catch (error) {
			if (response.destroyed) return;
			console.error("处理请求失败", error);
			if (response.headersSent) {
				response.destroy();
				return;
			}
			response.writeHead(500);
			response.end(JSON.stringify({ status: "error" }));
		}
	});
	const socket = new WebSocketServer({ server, path: "/ws" });
	const handleSendMessage = createPlaybackChannel(socket);
	return { server, socket };
}
