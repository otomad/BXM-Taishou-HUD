import path from "node:path";
import { readdir } from "node:fs/promises";
import { useDirname, fileStats, isFileExist, readFile, readFileSlice } from "../utils/file.js";

const { __dirname } = useDirname(import.meta.url);
const defaultPublicDir = path.resolve(__dirname, "../public");

export default async function handleStaticPages(request, response, publicDir = defaultPublicDir) {
	if (request.method === "GET") {
		let url = request.url.split("?", 1)[0].replace(/^\//, "");
		url ||= "index";
		try {
			url = decodeURIComponent(url);
		} catch {
			response.writeHead(400);
			response.end();
			return true;
		}

		const ext = (contentType, encoding) => ({ contentType, encoding });
		const extensions = {
			ico: ext("image/x-icon"),
			html: ext("text/html", "utf-8"),
			css: ext("text/css", "utf-8"),
			mp4: ext("video/mp4"),
			vtt: ext("text/vtt", "utf-8"),
			srt: ext("text/plain", "utf-8"),
		}
		let extension = path.extname(url).replace(/^\./, "");
		if (!extension || !extensions.hasOwnProperty(extension)) {
			extension = "html";
			url += ".html";
		}

		// 只匹配文件名末尾的 [BV号].扩展名，避免把标题中的 BV 号当成视频编号。
		const suffix = url.startsWith("videos/") && url.match(/\[BV[0-9A-Za-z]+\]\.(?:mp4|vtt|srt)$/)?.[0];
		if (suffix) {
			let files;
			try {
				files = await readdir(path.join(publicDir, "videos"));
			} catch (error) {
				if (error.code === "ENOENT") return false;
				throw error;
			}
			const match = files.find(file => file.endsWith(suffix));
			if (!match) return false;
			url = path.join("videos", match);
		}

		let { contentType, encoding } = extensions[extension];
		contentType ||= "application/octet-stream";

		const isExist = await isFileExist(import.meta.url, publicDir, url);
		if (!isExist) return false;

        const stat = await fileStats(import.meta.url, publicDir, url);
        if (!stat.isFile()) return false;

        const fileSize = stat.size;
        const range = request.headers.range;

        if (range) {
            const parts = range.replace(/bytes=/, "").split("-");
            const start = parseInt(parts[0], 10);
            const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
            const chunksize = (end - start) + 1;

            response.writeHead(206, {
                "Content-Range": `bytes ${start}-${end}/${fileSize}`,
                "Accept-Ranges": "bytes",
                "Content-Length": chunksize,
                "Content-Type": contentType,
            });

            const buffer = await readFileSlice(import.meta.url, start, end, publicDir, url);
            response.end(buffer);
            return true;
        }
		else {
			response.writeHead(200, {
                "Content-Length": fileSize,
                "Content-Type": contentType,
                "Accept-Ranges": "bytes",
            });
			const buffer = await readFile(import.meta.url, encoding, publicDir, url);
			response.end(buffer);
			return true;
		}
	}
}
