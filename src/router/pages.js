import path from "node:path";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { serveFile } from "../utils/file.js";

const defaultPublicDir = fileURLToPath(new URL("../public/", import.meta.url));
const contentTypes = {
	".ico": "image/x-icon",
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".mp4": "video/mp4",
	".vtt": "text/vtt",
	".srt": "text/plain; charset=utf-8",
};

export default async function handleStaticPages(request, response, publicDir = defaultPublicDir) {
	if (request.method !== "GET" && request.method !== "HEAD") return false;

	let url;
	try {
		url = decodeURIComponent(request.url.split("?", 1)[0].replace(/^\//, "")) || "index";
	} catch {
		response.writeHead(400);
		response.end();
		return true;
	}
	if (url.includes("\0") || path.isAbsolute(url) || url.split(/[\\/]/).includes("..")) return false;

	let extension = path.extname(url);
	if (!contentTypes[extension]) {
		extension = ".html";
		url += extension;
	}

	try {
		// 只匹配文件名末尾的 [BV号].扩展名，避免把标题中的 BV 号当成视频编号。
		const suffix = url.startsWith("videos/") && url.match(/\[BV[0-9A-Za-z]+\]\.(?:mp4|vtt|srt)$/)?.[0];
		if (suffix) {
			const files = await readdir(path.join(publicDir, "videos"));
			const match = files.find(file => file.endsWith(suffix));
			if (!match) return false;
			url = path.join("videos", match);
		}

		return await serveFile(request, response, path.join(publicDir, url), contentTypes[extension]);
	} catch (error) {
		if (response.destroyed || error.code === "ERR_STREAM_PREMATURE_CLOSE") return true;
		if (["ENOENT", "ENOTDIR", "EISDIR", "ENAMETOOLONG"].includes(error.code)) return false;
		throw error;
	}
}
