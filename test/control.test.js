import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = await readFile(new URL("../src/public/control.html", import.meta.url), "utf8");
const [, script] = html.match(/<script type="module">([\s\S]*?)<\/script>/);

async function createControl(phrase = { text: "A", description: "BV1" }) {
	const button = () => ({ addEventListener(event, handler) { this[event] = handler; } });
	const elements = {
		"send-btn": button(), "clear-btn": button(), time: {},
		volume: { value: "0" },
		feedback: { classList: { toggle() {} } },
		phrases: { selectedOptions: [{}], value: "0", append(option) { this.label = option.textContent; } },
	};
	const sockets = [];
	const sent = [];
	const timers = new Map();
	await runInNewContext(`(async () => { ${script} })()`, {
		document: { getElementById: id => elements[id], createElement: () => ({}) },
		location: { protocol: "http:", host: "localhost:2333" },
		fetch: async url => {
			assert.equal(url, "/api/phrases");
			return { ok: true, json: async () => [phrase] };
		},
		WebSocket: class {
			static OPEN = 1;
			readyState = 1;
			constructor(url) { this.url = url; sockets.push(this); }
			send(message) { sent.push(JSON.parse(message)); }
		},
		setInterval() {},
		setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
		clearTimeout(fn) { timers.delete(fn); },
	});
	return {
		sockets, sent,
		label: elements.phrases.label,
		play: elements["send-btn"].click,
		clear: elements["clear-btn"].click,
		feedback: () => elements.feedback.textContent,
		receive: result => sockets.at(-1).onmessage({ data: JSON.stringify(result) }),
		fire(ms) {
			const [fn] = [...timers].find(([, delay]) => delay === ms);
			timers.delete(fn);
			fn();
		},
	};
}

test("控制页标明黑屏报幕，保留标记并单独显示报幕确认", async () => {
	const ui = await createControl({ text: "A", description: "BV1", announcementOnly: true });
	assert.match(ui.label, /【黑屏报幕】/);
	ui.receive({ ready: true });
	ui.play();
	assert.equal(ui.sent[0].phrase.announcementOnly, true);
	ui.receive({ requestId: 1, total: 1, confirmed: 1, failed: 0, disconnected: 0 });
	assert.equal(ui.feedback(), "已开始报幕（1/1）");
});

test("播放与清屏共用有序连接，晚到的播放回执不覆盖清屏，重连不重发", async () => {
	const ui = await createControl();
	assert.equal(ui.sockets[0].url, "ws://localhost:2333/ws?role=control");
	ui.receive({ ready: true });
	ui.play();
	ui.clear();
	assert.deepEqual(ui.sent, [
		{ requestId: 1, phrase: { text: "A", description: "BV1", volume: 0 } },
		{ requestId: 2, phrase: null },
	]);
	ui.receive({ requestId: 2, total: 1, confirmed: 1, failed: 0, disconnected: 0 });
	ui.receive({ requestId: 1, total: 1, confirmed: 0, failed: 1, disconnected: 0 });
	assert.equal(ui.feedback(), "已清屏（1/1）");
	ui.sockets[0].onclose();
	ui.play();
	assert.match(ui.feedback(), /未发送/);
	ui.fire(1000);
	ui.receive({ ready: true });
	assert.equal(ui.sent.length, 2);
});

test("控制页区分未送达、等待、部分失败和超时，接受迟到的有效回执", async () => {
	const ui = await createControl();
	ui.receive({ ready: true });
	ui.play();
	ui.receive({ requestId: 1, total: 0, confirmed: 0, failed: 0, disconnected: 0 });
	assert.match(ui.feedback(), /播放未送达/);
	ui.play();
	const status = { requestId: 2, total: 2, confirmed: 0, failed: 1, disconnected: 0 };
	ui.receive(status);
	assert.match(ui.feedback(), /1 个失败，1 个等待确认/);
	ui.fire(8000);
	assert.match(ui.feedback(), /1 个失败，1 个确认超时/);
	ui.receive({ ...status, confirmed: 1 });
	assert.equal(ui.feedback(), "播放确认 1/2，1 个失败");
});

test("没有在线输出页时保留清屏提示，重连后重新等待清屏确认", async () => {
	const ui = await createControl();
	ui.receive({ ready: true });
	ui.clear();
	const result = { requestId: 1, total: 0, confirmed: 0, failed: 0, disconnected: 0 };
	ui.receive(result);
	assert.match(ui.feedback(), /重连后将自动清屏/);
	ui.receive({ ...result, total: 1 });
	ui.fire(8000);
	assert.match(ui.feedback(), /确认超时/);
	ui.receive({ ...result, total: 1, confirmed: 1 });
	assert.equal(ui.feedback(), "已清屏（1/1）");
});
