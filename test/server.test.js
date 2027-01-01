import assert from "node:assert/strict";
import { on, once } from "node:events";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createHudServer } from "../src/app.js";
import handleStaticPages from "../src/router/pages.js";

async function listen(t, server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	return `127.0.0.1:${server.address().port}`;
}

test("分段读取支持结尾和后缀，非法范围返回 416，取消请求后仍可播放", async t => {
	const dir = await mkdtemp(join(tmpdir(), "hud-range-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const server = createServer((req, res) => handleStaticPages(req, res, dir));
	const host = await listen(t, server);
	const file = join(dir, "test.mp4");
	await writeFile(file, "abcde");
	const url = `http://${host}/test.mp4`;
	const getRange = range => fetch(url, { headers: { Range: "bytes=" + range } });
	for (const [range, expected, body] of [
		["0-0", "0-0", "a"], ["2-", "2-4", "cde"], ["0-8", "0-4", "abcde"],
		["-2", "3-4", "de"], ["-10", "0-4", "abcde"],
	]) {
		const response = await getRange(range);
		assert.equal(response.status, 206);
		assert.equal(response.headers.get("content-range"), `bytes ${expected}/5`);
		assert.equal(response.headers.get("content-length"), String(body.length));
		assert.equal(await response.text(), body);
	}
	for (const range of ["5-", "4-2", "-0", "-", "a-b", "1-2,3-4"]) {
		const response = await getRange(range);
		assert.equal(response.status, 416);
		assert.equal(response.headers.get("content-range"), "bytes */5");
		assert.equal(await response.text(), "");
	}
	const head = await fetch(url, { method: "HEAD" });
	assert.equal(head.headers.get("content-length"), "5");
	assert.equal(await head.text(), "");
	await truncate(file, 0);
	assert.equal((await getRange("0-")).status, 416);
	assert.equal(await (await fetch(url)).text(), "");

	await truncate(file, 16 * 1024 * 1024);
	for (const response of [await fetch(url), await getRange("1-")]) {
		await response.body.cancel();
	}
	assert.equal(await (await getRange("0-2")).text(), "\0\0\0");
});

test("发送和清屏报告在线输出页数量，多个输出页收到相同指令", { timeout: 5000 }, async t => {
	const { server, socket } = createHudServer();
	const host = await listen(t, server);
	const send = async msg => {
		const response = await fetch(`http://${host}/api/send?${new URLSearchParams({msg})}`);
		return (await response.json()).clientCount;
	};
	assert.equal(await send(""), 0);
	const clients = [new WebSocket(`ws://${host}/ws`), new WebSocket(`ws://${host}/ws`)];
	t.after(() => {
		for (const client of clients) client.terminate();
		socket.close();
	});
	await Promise.all(clients.map(client => once(client, "open")));
	const phrases = await (await fetch(`http://${host}/api/phrases`)).json();
	for (const msg of [JSON.stringify(phrases[0]), ""]) {
		const received = Promise.all(clients.map(client => once(client, "message")));
		assert.equal(await send(msg), 2);
		for (const [data] of await received) assert.equal(data.toString(), msg);
	}
});

async function playbackClients(t) {
	const { server, socket } = createHudServer();
	const host = await listen(t, server);
	function connect(role) {
		const client = new WebSocket(`ws://${host}/ws?role=${role}`);
		const messages = on(client, "message");
		t.after(() => client.terminate());
		return {
			client,
			send: data => client.send(JSON.stringify(data)),
			next: async () => JSON.parse((await messages.next()).value[0].toString()),
		};
	}
	t.after(() => socket.close());
	return { host, connect };
}

test("同一控制页按点击顺序播放并清屏，忽略过期回执，区分失败和掉线", { timeout: 5000 }, async t => {
	const { connect } = await playbackClients(t);
	const control = connect("control");
	const phrase = { text: "作品", description: "BV1" };
	assert.deepEqual(await control.next(), { ready: true });
	control.send({ requestId: 1, phrase });
	assert.equal((await control.next()).total, 0);

	const a = connect("output");
	const b = connect("output");
	await Promise.all([once(a.client, "open"), once(b.client, "open")]);
	control.send({ requestId: 2, phrase });
	control.send({ requestId: 3, phrase: null });
	const play = await a.next();
	const clear = await a.next();
	assert.deepEqual(play.phrase, phrase);
	assert.equal(clear.phrase, null);
	assert.deepEqual(await b.next(), play);
	assert.deepEqual(await b.next(), clear);
	assert.equal((await control.next()).requestId, 2);
	assert.equal((await control.next()).confirmed, 0);
	a.send({ id: play.id, status: "playing" });
	a.send({ id: clear.id, status: "cleared" });
	a.send({ id: clear.id, status: "cleared" });
	assert.equal((await control.next()).confirmed, 1);
	b.send({ id: clear.id, status: "cleared" });
	assert.deepEqual(await control.next(), {
		requestId: 3, total: 2, confirmed: 2, failed: 0, disconnected: 0,
	});

	control.send({ requestId: 4, phrase });
	const { id } = await a.next();
	assert.equal((await b.next()).id, id);
	assert.equal((await control.next()).requestId, 4);
	a.send({ id, status: "playing" });
	assert.equal((await control.next()).confirmed, 1);
	b.send({ id, status: "error" });
	assert.deepEqual(await control.next(), {
		requestId: 4, total: 2, confirmed: 1, failed: 1, disconnected: 0,
	});
	a.client.close();
	assert.deepEqual(await control.next(), {
		requestId: 4, total: 2, confirmed: 0, failed: 1, disconnected: 1,
	});
});

test("时间轴跟随一个输出页，控制所有已起播输出，刷新可接管，切歌后忽略旧操作", { timeout: 5000 }, async t => {
	const { connect } = await playbackClients(t);
	const control = connect("control");
	await control.next();
	const a = connect("output"), b = connect("output");
	await Promise.all([once(a.client, "open"), once(b.client, "open")]);
	const phrase = { text: "A", description: "BV1" };
	control.send({ requestId: 1, phrase });
	const { id } = await a.next();
	await b.next();
	await control.next();
	const progress = { type: "progress", id, position: 12, duration: 90, paused: false, ended: false };
	a.send(progress);
	a.send({ id, status: "playing" });
	assert.equal((await control.next()).confirmed, 1);
	a.send(progress);
	assert.deepEqual(await control.next(), { ...progress, title: "A" });
	b.send({ id, status: "playing" });
	assert.equal((await control.next()).confirmed, 2);
	b.send({ ...progress, position: 10 });
	const refreshed = connect("control");
	await refreshed.next();
	assert.equal((await refreshed.next()).position, 12);
	const seek = { type: "transport", id, action: "seek", position: 40 };
	refreshed.send({ ...seek, position: -1 });
	refreshed.send(seek);
	assert.deepEqual(await a.next(), seek);
	assert.deepEqual(await b.next(), seek);
	a.client.close();
	assert.equal((await refreshed.next()).position, 10);
	refreshed.send({ requestId: 1, phrase: { ...phrase, text: "B" } });
	assert.deepEqual(await refreshed.next(), { type: "progress", id: null });
	const next = await b.next();
	assert.notEqual(next.id, id);
	await refreshed.next();
	b.send({ id: next.id, status: "playing" });
	await refreshed.next();
	b.send(progress);
	b.send({ ...progress, id: next.id });
	assert.equal((await refreshed.next()).title, "B");
	refreshed.send(seek);
	refreshed.send({ ...seek, id: next.id, action: "pause" });
	assert.equal((await b.next()).action, "pause");
});

test("调音同步到正在播放和缓冲的输出页，控制台刷新保留静音，忽略过期与越界指令", { timeout: 5000 }, async t => {
	const { connect } = await playbackClients(t);
	const control = connect("control");
	await control.next();
	const a = connect("output"), b = connect("output");
	await Promise.all([once(a.client, "open"), once(b.client, "open")]);
	const phrase = { text: "A", description: "BV1", volume: 0.8 };
	control.send({ requestId: 1, phrase });
	const { id } = await a.next();
	await b.next();
	await control.next();
	const change = { type: "transport", action: "volume" };
	control.send({ ...change, requestId: 1, volume: 0.35 });
	for (const out of [a, b]) assert.deepEqual(await out.next(), { ...change, id, volume: 0.35 });
	a.send({ id, status: "playing" });
	await control.next();
	const second = connect("control");
	assert.equal((await second.next()).volume, 0.35);
	for (const volume of [null, "0", -1, 2]) control.send({ ...change, id, volume });
	control.send({ ...change, id, volume: 0 });
	for (const out of [a, b]) assert.deepEqual(await out.next(), { ...change, id, volume: 0 });
	assert.deepEqual(await second.next(), { type: "volume", volume: 0 });
	assert.equal((await connect("control").next()).volume, 0);
	control.send({ requestId: 2, phrase });
	const next = await a.next();
	control.send({ ...change, id, volume: 0.2 });
	control.send({ ...change, requestId: 1, volume: 0.4 });
	control.send({ ...change, id: next.id, volume: 1 });
	assert.deepEqual(await a.next(), { ...change, id: next.id, volume: 1 });
});

test("黑屏报幕只接受报幕回执，旧版和重连输出页只清屏", { timeout: 5000 }, async t => {
	const { connect, host } = await playbackClients(t);
	const control = connect("control");
	await control.next();
	const output = connect("output");
	const legacy = new WebSocket(`ws://${host}/ws`);
	t.after(() => legacy.terminate());
	await Promise.all([once(output.client, "open"), once(legacy, "open")]);
	const phrase = { text: "报幕", description: "BV2", announcementOnly: true };
	const legacyMessage = once(legacy, "message");
	control.send({ requestId: 1, phrase });
	const command = await output.next();
	assert.equal(command.phrase, null);
	assert.deepEqual(command.announcement, phrase);
	assert.equal((await legacyMessage)[0].toString(), "");
	assert.equal((await control.next()).confirmed, 0);
	output.send({ id: command.id, status: "cleared" });
	output.send({ id: command.id, status: "playing" });
	output.send({ id: command.id, status: "announced" });
	assert.equal((await control.next()).confirmed, 1);
	const late = connect("output");
	assert.deepEqual(await late.next(), { id: command.id, phrase: null, clearId: command.clearId });
	await fetch(`http://${host}/api/send?${new URLSearchParams({ msg: JSON.stringify(phrase) })}`);
	const viaGet = await output.next();
	assert.equal(viaGet.phrase, null);
	assert.deepEqual(viaGet.announcement, phrase);
});

test("离线期间的清屏在重连后执行一次，不补播错过的视频", { timeout: 5000 }, async t => {
	const { connect, host } = await playbackClients(t);
	const control = connect("control");
	await control.next();
	control.send({ requestId: 1, phrase: null });
	assert.equal((await control.next()).total, 0);

	const first = connect("output");
	const clear = await first.next();
	assert.equal(clear.phrase, null);
	assert.ok(clear.clearId);
	assert.equal((await control.next()).total, 1);
	first.send({ id: clear.id, status: "cleared" });
	assert.equal((await control.next()).confirmed, 1);
	first.client.close();
	await control.next();

	const phrase = { text: "作品", description: "BV1" };
	control.send({ requestId: 2, phrase });
	assert.equal((await control.next()).total, 0);
	const second = connect("output&cleared=" + clear.clearId);
	await once(second.client, "open");
	control.send({ requestId: 3, phrase: { ...phrase, text: "新作品" } });
	assert.equal((await second.next()).phrase.text, "新作品");
	await control.next();
	second.client.close();
	await control.next();

	// 即使清屏后又发送了播放，离线的输出页也只补清屏，不能从头重播。
	control.send({ requestId: 4, phrase: null });
	control.send({ requestId: 5, phrase });
	await control.next();
	await control.next();
	const third = connect("output&cleared=" + clear.clearId);
	const latest = await third.next();
	assert.equal(latest.phrase, null);
	assert.notEqual(latest.clearId, clear.clearId);
	const response = await fetch(`http://${host}/api/send?msg`);
	assert.equal((await response.json()).clientCount, 1);
	const legacyClear = await third.next();
	assert.equal(legacyClear.phrase, null);
	assert.notEqual(legacyClear.clearId, latest.clearId);
	const fourth = connect("output&cleared=" + latest.clearId);
	assert.deepEqual(await fourth.next(), legacyClear);
});
