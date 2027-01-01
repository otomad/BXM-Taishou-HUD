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
	const classes = new Set();
	const media = () => ({ removeAttribute(name) { delete this[name]; } });
	const elements = {
		video: { ...media(), play() {}, pause() {}, load() {} },
		"track-captions": media(),
		"status-bar": { classList: {
			add: (...names) => names.forEach(name => classes.add(name)),
			remove: (...names) => names.forEach(name => classes.delete(name)),
		} },
		status: { clientHeight: 46, replaceChildren(...spans) { this.innerText = spans.map(s => s.textContent).join(""); } },
		state: { dataset: {} },
		icon: {},
		description: {},
	};
	const sockets = [];
	const timers = new Map();
	const errors = [];
	runInNewContext(script, {
		location: { protocol: "https:", host: "example.test:8443" },
		document: { getElementById: id => elements[id], createElement: () => ({}) },
		getComputedStyle: () => ({ fontSize: "32px" }),
		WebSocket: class {
			static OPEN = 1;
			readyState = 1;
			reports = [];
			constructor(url) { this.url = url; sockets.push(this); }
			send(message) { this.reports.push(JSON.parse(message)); }
		},
		setTimeout(callback, ms) { timers.set(callback, ms); return callback; },
		clearTimeout: key => timers.delete(key),
		console: { error: (...args) => errors.push(args) },
	});
	const send = data => sockets.at(-1).onmessage({ data: data ? JSON.stringify(data) : "", target: sockets.at(-1) });
	return { elements, send, classes, timers, sockets, errors };
}

test("输出页无原生控件，定位和暂停只影响当前视频，片尾名单可回退后再次显示", async () => {
	assert.doesNotMatch(html.match(/<video\b[^>]*>/)[0], /\bcontrols\b/);
	const { elements: { video }, timers, classes, send, sockets } = createPlayer();
	Object.assign(video, {
		duration: 90, currentTime: 12, paused: false, ended: false,
		pause() { this.paused = true; this.onpause?.(); },
		async play() { this.paused = false; this.onplaying?.(); },
	});
	const phrase = { text: "A", description: "BV1", voter: "甲" };
	await send({ id: 1, phrase });
	assert.deepEqual(sockets[0].reports.at(-1), {
		type: "progress", id: 1, position: 12, duration: 90, paused: false, ended: false,
	});
	const control = (action, position, id = 1) => send({ type: "transport", id, action, position });
	await control("pause");
	assert.equal(timers.size, 0);
	assert.equal(sockets[0].reports.at(-1).paused, true);
	await control("resume");
	assert.equal(timers.size, 1);
	await control("seek", 85);
	video.onseeked();
	assert.ok(classes.has("voter"));
	await control("seek", 20);
	video.onseeked();
	assert.ok(classes.has("hide"));
	video.currentTime = 85;
	video.ontimeupdate();
	assert.ok(!classes.has("hide") && classes.has("voter"));
	await send({ id: 2, phrase });
	await control("pause");
	assert.equal(video.paused, false);
	await send({ id: 3, phrase: null });
	await control("resume", undefined, 2);
	assert.equal(video.paused, true);
	assert.equal(timers.size, 0);
});

test("调音只修改当前视频音量，加载、暂停和静音期间不重播或跳转", async () => {
	const { elements: { video }, timers, send } = createPlayer();
	const phrase = { text: "A", description: "BV1", volume: 0.8 };
	let finish;
	video.play = () => new Promise(resolve => { finish = resolve; });
	const pending = send({ id: 1, phrase });
	const adjust = volume => send({ type: "transport", id: 1, action: "volume", volume });
	await adjust(0.3);
	assert.equal(video.volume, 0.3);
	finish();
	await pending;
	const [timer] = timers.keys();
	video.currentTime = 12;
	video.play = video.pause = video.load = () => assert.fail("调音不应改变播放状态");
	await adjust(0);
	assert.equal(video.volume, 0);
	video.paused = true;
	await adjust(0.5);
	await adjust("invalid");
	await send({ type: "transport", id: 2, action: "volume", volume: 1 });
	assert.equal(video.volume, 0.5);
	assert.equal(video.currentTime, 12);
	assert.equal(video.paused, true);
	assert.ok(timers.has(timer));
});

test("切歌后只显示当前作品的投票人，清屏撤销翻页计时", async () => {
	const { send, elements, timers, classes } = createPlayer();
	const { video, status } = elements;
	const voter = Array.from({ length: 80 }, (_, i) => "作者" + i).join("、");
	await send({ text: "A", description: "BV1", voter });
	await send({ text: "B", description: "BV2", voter: "乙" });
	video.duration = 60;
	video.currentTime = 40;
	video.ontimeupdate();
	assert.equal(status.innerText, "B");
	video.currentTime = 55;
	video.ontimeupdate();
	assert.equal(status.innerText, "乙");
	assert.equal(video.ontimeupdate, null);

	await send({ text: "A", description: "BV1", voter });
	video.ontimeupdate();
	assert.ok(classes.has("voter"));
	assert.equal(timers.size, 1);
	await send(null);
	assert.ok(classes.has("emergency"));
	assert.ok(classes.has("hide"));
	assert.equal(video.src, undefined);
	assert.equal(elements["track-captions"].src, undefined);
	assert.equal(timers.size, 0);
});

test("旧的 play() 晚于切歌或清屏完成，不覆盖新标题、不弹窗", async () => {
	const { send, elements, errors, timers } = createPlayer();
	let finish;
	elements.video.play = () => new Promise(resolve => { finish = resolve; });
	const first = send({ text: "A", description: "BV1", voter: "甲" });
	elements.video.play = () => {};
	await send({ text: "B", description: "BV2" });
	finish();
	await first;
	assert.equal(elements.status.innerText, "B");
	assert.equal(elements.video.ontimeupdate, null);

	let cancel;
	elements.video.play = () => new Promise((_, reject) => { cancel = reject; });
	const pending = send({ text: "C", description: "BV3" });
	await send(null);
	cancel(new DOMException("interrupted", "AbortError"));
	await pending;
	assert.equal(errors.length, 0);
	assert.equal(timers.size, 0);
});

test("输出页使用当前主机重连，退避时间有上限，成功后重置", () => {
	const { sockets, timers } = createPlayer();
	assert.equal(sockets[0].url, "wss://example.test:8443/ws?role=output");
	for (const delay of [1000, 2000, 4000, 8000, 10000, 10000]) {
		sockets.at(-1).onclose();
		const [[reconnect, ms]] = timers;
		assert.equal(ms, delay);
		timers.delete(reconnect);
		reconnect();
	}
	assert.equal(sockets.length, 7);
	sockets.at(-1).onopen();
	sockets.at(-1).onclose();
	assert.deepEqual([...timers.values()], [1000]);
});

test("输出页等待实际起播，清屏后丢弃旧播放结果，媒体错误只回报一次", async () => {
	const { elements: { video }, sockets, send } = createPlayer();
	const phrase = { text: "测试", description: "BV1" };
	const { reports } = sockets[0];
	let finish;
	video.play = () => new Promise(resolve => { finish = resolve; });
	const pending = send({ id: 1, phrase });
	assert.deepEqual(reports, []);
	await send({ id: 2, phrase: null });
	finish();
	await pending;
	assert.deepEqual(reports, [{ id: 2, status: "cleared" }]);

	video.play = () => Promise.reject(new Error("未找到文件"));
	await send({ id: 3, phrase });
	video.onerror();
	video.play = () => Promise.resolve();
	await send({ id: 4, phrase });
	video.onerror();
	assert.deepEqual(reports.slice(1), [
		{ id: 3, status: "error" }, { id: 4, status: "playing" }, { id: 4, status: "error" },
	]);
});

test("重连带上已执行的清屏编号，后续播放不丢失编号", async () => {
	const { sockets, send, timers, elements } = createPlayer();
	await send({ id: 1, phrase: null, clearId: "clear-1" });
	await send({ id: 2, phrase: { text: "新视频", description: "BV2" } });
	sockets[0].onclose();
	const [reconnect] = [...timers].find(([, ms]) => ms === 1000);
	reconnect();
	assert.equal(new URL(sockets[1].url).searchParams.get("cleared"), "clear-1");
	assert.equal(elements.video.src, "/videos/[BV2].mp4");
});

test("片尾名单保留 1080p 正常停留时间，换行较多和短视频也能在片尾前翻完", async () => {
	const names = Array.from({ length: 7 }, (_, i) => String(i).repeat(80));
	async function measure(lines, secondsLeft, rate = 1) {
		const { send, timers, elements: { video, status } } = createPlayer();
		await send({ text: "A", description: "BV1", voter: names.join("、") });
		Object.assign(video, { currentTime: 0, duration: secondsLeft, playbackRate: rate });
		status.clientHeight = 46 * lines;
		video.ontimeupdate();
		const delays = [];
		for (const name of names) {
			assert.equal(status.innerText, name);
			const [[tick, ms]] = timers;
			timers.delete(tick);
			delays.push(ms);
			video.currentTime += ms * rate / 1000;
			tick();
		}
		assert.equal(timers.size, 0);
		assert.ok((video.duration - video.currentTime) / rate >= 0.499);
		return delays;
	}
	assert.deepEqual(await measure(2, 48.9), Array(7).fill(6000));
	await measure(4, 48.9);
	await measure(2, 20);
	await measure(3, 80, 2);
});

test("长短两页合计能放下时，保留长页的完整停留时间", async () => {
	const { elements: { video, status }, send, timers } = createPlayer();
	const names = ["甲".repeat(70), "乙".repeat(60), "丙".repeat(20)];
	await send({ text: "作品", description: "BV1", voter: names.join("、") });
	Object.defineProperty(status, "clientHeight", {
		get() { return status.innerText.includes("、") ? 3 * 46 : 46; },
	});
	Object.assign(video, { currentTime: 0, duration: 13.75, playbackRate: 1 });
	video.ontimeupdate();
	const [[next, duration]] = timers;
	assert.equal(duration, 8000);
	video.currentTime += 8;
	timers.delete(next);
	next();
	assert.equal(status.innerText, names[2]);
	assert.deepEqual([...timers.values()], [4000]);
});

test("特殊字符不影响视频和字幕路径，HUD 保留原标题", async () => {
	const { elements, send } = createPlayer();
	for (const text of ["【合作】OTOMAD OVERDUBS #OTODUBS", "denpa denpa?", "100% / [BV1234567890] 🍉"]) {
		await send({ text, description: "BV19413zpE46", volume: 1, voter: "测试" });
		assert.equal(elements.video.src, "/videos/[BV19413zpE46].mp4");
		assert.equal(elements["track-captions"].src, "/videos/[BV19413zpE46].vtt");
		assert.equal(elements.status.innerText, text);
	}
});

test("榜单仅三条黑屏报幕，其余视频和字幕均使用对应的 BV 号", async () => {
	const phrases = JSON.parse(await readFile(new URL("../src/phrases.json", import.meta.url), "utf8"));
	const { elements, send, classes, timers } = createPlayer();
	const announcements = ["BV1dRuy61Esy", "BV16jobBWETv", "BV1YX3D6FED8"];
	assert.deepEqual(phrases.filter(p => p.announcementOnly).map(p => p.description), announcements);
	let plays = 0;
	elements.video.play = () => { plays++; };
	for (const phrase of phrases) {
		await send(phrase);
		if (phrase.announcementOnly) {
			assert.ok(classes.has("announcement"));
			assert.equal(elements.video.hidden, true);
			assert.equal(elements.video.src, undefined);
			assert.equal(elements["track-captions"].src, undefined);
			assert.equal(elements.video.ontimeupdate, null);
			assert.equal(elements.status.innerText, phrase.text);
			assert.equal(elements.description.textContent, phrase.description);
			const advance = () => {
				assert.equal(timers.size, 1);
				const [[next, ms]] = timers;
				assert.equal(ms, 4000);
				timers.delete(next);
				next();
			};
			advance();
			assert.ok(classes.has("voter"));
			assert.equal(elements.status.innerText, phrase.voter);
			advance();
			assert.ok(classes.has("hide"));
			assert.equal(elements.video.hidden, true);
			assert.equal(timers.size, 0);
			continue;
		}
		assert.equal(elements.video.hidden, false);
		assert.ok(classes.has("playing"));
		const base = `/videos/[${phrase.description}]`;
		assert.equal(elements.video.src, base + ".mp4");
		assert.equal(elements["track-captions"].src, base + ".vtt");
	}
	assert.equal(plays, phrases.length - announcements.length);
});

test("黑屏报幕中断加载中的视频，切歌和清屏均撤销报幕", async () => {
	const { elements, send, classes, timers, sockets } = createPlayer();
	const phrase = { text: "普通视频", description: "BV1" };
	const announcement = { text: "黑屏", description: "BV2", voter: "甲", announcementOnly: true };
	let finish;
	elements.video.play = () => new Promise(resolve => { finish = resolve; });
	const pending = send({ id: 1, phrase });
	await send({ id: 2, phrase: null, announcement, clearId: "black" });
	finish();
	await pending;
	assert.equal(elements.status.innerText, "黑屏");
	assert.deepEqual(sockets[0].reports, [{ id: 2, status: "announced" }]);
	const [oldTimer] = timers.keys();
	elements.video.play = () => {};
	await send(phrase);
	assert.equal(elements.video.hidden, false);
	assert.equal(timers.has(oldTimer), false);
	assert.equal(elements.status.innerText, phrase.text);
	await send(announcement);
	await send(null);
	assert.equal(timers.size, 0);
	assert.ok(classes.has("hide"));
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
