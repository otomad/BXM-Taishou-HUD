import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

// 支持单段、开放结尾和后缀范围。文件的最后一个字节下标为 size - 1。
function parseRange(header, size) {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!match || !size) return null;

	const [, first, last] = match;
	if (!first) {
		const length = Number(last);
		if (!length) return null;
		return { start: Math.max(0, size - length), end: size - 1 };
	}

	const start = Number(first);
	const end = last ? Math.min(Number(last), size - 1) : size - 1;
	return start <= end ? { start, end } : null;
}

export async function serveFile(request, response, filename, contentType) {
	const file = await open(filename, "r");
	try {
		const stat = await file.stat();
		if (!stat.isFile()) return false;

		const { size } = stat;
		const headers = { "Accept-Ranges": "bytes", "Content-Type": contentType };
		const range = request.headers.range;
		let slice;
		if (range !== undefined && request.method === "GET") {
			slice = parseRange(range, size);
			if (!slice) {
				response.writeHead(416, { "Content-Range": `bytes */${size}` });
				response.end();
				return true;
			}
			headers["Content-Range"] = `bytes ${slice.start}-${slice.end}/${size}`;
		}

		headers["Content-Length"] = slice ? slice.end - slice.start + 1 : size;
		response.writeHead(slice ? 206 : 200, headers);
		if (request.method === "HEAD" || size === 0) {
			response.end();
		} else {
			// 拖动进度条会取消上一个请求，pipeline 同时停止读盘。
			await pipeline(file.createReadStream(slice), response);
		}
		return true;
	} finally {
		await file.close();
	}
}
