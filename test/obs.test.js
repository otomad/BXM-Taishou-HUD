import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import handleStaticPages from "../src/router/pages.js";

const html = await readFile(new URL("../src/public/obs.html", import.meta.url), "utf8");
const [, script] = html.match(/<script type="module">([\s\S]*?)<\/script>/);

// Exercise the actual OBS message handler without a browser or video files.
function createPlayer() {
	const elements = {
		video: { play() {}, addEventListener() {} },
		"track-captions": {},
		"status-bar": { classList: { add() {}, remove() {} } },
		status: { clientHeight: 46 },
		state: { dataset: {} },
		icon: {},
		description: {},
	};
	let socket;
	runInNewContext(script, {
		document: { getElementById: id => elements[id] },
		getComputedStyle: () => ({ fontSize: "32px" }),
		WebSocket: class { constructor() { socket = this; } },
		setTimeout: resolve => resolve(),
		clearTimeout() {},
	});
	return { elements, send: data => socket.onmessage({ data: JSON.stringify(data) }) };
}

test("特殊字符不影响视频和字幕路径，HUD 保留原标题", async () => {
	const { elements, send } = createPlayer();
	for (const text of ["【合作】OTOMAD OVERDUBS #OTODUBS", "denpa denpa?", "100% / [BV1234567890] 🍉"]) {
		await send({ text, description: "BV19413zpE46", volume: 1, voter: "测试" });
		assert.equal(elements.video.src, "/videos/[BV19413zpE46].mp4");
		assert.equal(elements["track-captions"].src, "/videos/[BV19413zpE46].vtt");
		assert.equal(elements.status.innerText, text);
	}
});

test("榜单中的每个视频和字幕均使用对应的 BV 号", async () => {
	const phrases = JSON.parse(await readFile(new URL("../src/phrases.json", import.meta.url), "utf8"));
	const { elements, send } = createPlayer();
	for (const phrase of phrases) {
		await send(phrase);
		const base = `/videos/[${phrase.description}]`;
		assert.equal(elements.video.src, base + ".mp4");
		assert.equal(elements["track-captions"].src, base + ".vtt");
	}
});

test("从 OBS 请求到本地文件，按末尾的 BV 号匹配，兼容普通注释", async t => {
	const root = await mkdtemp(join(tmpdir(), "hud-media-"));
	const server = createServer(async (req, res) => {
		if (!await handleStaticPages(req, res, root)) {
			res.writeHead(404);
			res.end();
		}
	});
	t.after(async () => {
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const get = (url, headers) => fetch(`http://127.0.0.1:${server.address().port}${url}`, { headers });
	const { elements, send } = createPlayer();
	await send({ text: "#OTODUBS?", description: "BV19413zpE46", volume: 1 });
	assert.equal((await get(elements.video.src)).status, 404);

	const videos = join(root, "videos");
	await mkdir(videos);
	await writeFile(join(videos, "引用 [BV19413zpE46] 的视频 [BV1jsMy6VExG].mp4"), "other");
	assert.equal((await get(elements.video.src)).status, 404);
	await writeFile(join(videos, "本地标题 [BV19413zpE46].mp4"), "video");
	await writeFile(join(videos, "本地标题 [BV19413zpE46].vtt"), "WEBVTT");
	const video = await get(elements.video.src, { Range: "bytes=1-3" });
	assert.equal(video.status, 206);
	assert.equal(await video.text(), "ide");
	const captions = await get(elements["track-captions"].src + "?v=1");
	assert.equal(captions.headers.get("content-type"), "text/vtt");
	assert.equal(await captions.text(), "WEBVTT");

	await send({ text: "100% #1", description: "备用", volume: 1 });
	await writeFile(join(videos, "100% #1 [备用].mp4"), "legacy");
	assert.equal(await (await get(elements.video.src)).text(), "legacy");
	assert.equal((await get("/videos/%.mp4")).status, 400);
});
