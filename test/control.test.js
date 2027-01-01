import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = await readFile(new URL("../src/public/control.html", import.meta.url), "utf8");
const [, script] = html.match(/<script type="module">([\s\S]*?)<\/script>/);

async function createControl(phrase = { text: "A", description: "BV1" }) {
	const element = () => ({
		value: "", children: [], classList: { toggle() {}, add() {}, remove() {} },
		style: { setProperty() {} },
		addEventListener(event, handler) { this[event] = handler; },
		setAttribute(key, value) { this[key] = value; },
		removeAttribute(key) { delete this[key]; },
		append(child) { this.children.push(child); },
		focus() {}, scrollIntoView() {},
	});
	const elements = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, element()]));
	elements.filter.value = "all";
	elements.volume.value = "0";
	elements.volume.max = "100";
	const sockets = [];
	const sent = [];
	const timers = new Map();
	await runInNewContext(`(async () => { ${script} })()`, {
		document: { getElementById: id => elements[id], createElement: element },
		location: { protocol: "http:", host: "localhost:2333" },
		fetch: async url => {
			assert.equal(url, "/api/phrases");
			return { ok: true, json: async () => [phrase].flat() };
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
		sockets, sent, elements,
		play() { elements.phrases.children[0].click(); elements["send-btn"].click(); },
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

test("筛选、方向键和待发送作品不会改变当前输出，隐藏选中项后不能误发", async () => {
	const ui = await createControl([
		{ text: "作品一", description: "BV1" },
		{ text: "作品二", description: "BV2", announcementOnly: true },
		{ text: "作品三", description: "BV3" },
	]);
	const { phrases, filter, search, next, previous, selected, volume } = ui.elements;
	ui.receive({ ready: true });
	ui.receive({ type: "progress", id: 1, title: "作品三", position: 5, duration: 30, paused: false });
	assert.equal(ui.elements["send-btn"].disabled, true);
	next.click();
	phrases.keydown({ key: "ArrowDown", preventDefault() {} });
	assert.equal(selected.textContent, "作品二");
	assert.equal(volume.disabled, false);
	volume.value = "37";
	volume.input();
	assert.deepEqual(ui.sent.pop(), { type: "transport", id: 1, action: "volume", volume: 0.37 });
	assert.equal(ui.elements.percent.textContent, "37%");
	filter.value = "video";
	filter.change();
	assert.equal(ui.elements.count.textContent, 2);
	assert.ok(ui.elements["send-btn"].disabled);
	next.click();
	next.click();
	assert.equal(selected.textContent, "作品三");
	previous.click();
	assert.equal(selected.textContent, "作品一");
	search.value = "bv3";
	search.input();
	assert.equal(ui.elements.count.textContent, 1);
	search.value = "不存在";
	search.input();
	assert.equal(ui.elements.empty.hidden, false);
	assert.equal(ui.elements["now-playing"].textContent, "作品三");
	assert.equal(ui.sent.length, 0);
});

test("音量拖动立即生效，起播前可调节，其他控制页同步后下一条沿用", async () => {
	const ui = await createControl();
	const { volume, percent } = ui.elements;
	ui.receive({ ready: true, volume: 0.45 });
	assert.equal(volume.value, "45");
	volume.value = "55";
	volume.input();
	assert.equal(ui.sent.length, 0);
	ui.play();
	assert.equal(ui.sent[0].phrase.volume, 0.55);
	volume.value = "0";
	volume.input();
	assert.deepEqual(ui.sent[1], { type: "transport", requestId: 1, action: "volume", volume: 0 });
	ui.receive({ type: "progress", id: 7, title: "A", position: 12, duration: 90, paused: true });
	volume.value = "100";
	volume.input();
	assert.deepEqual(ui.sent[2], { type: "transport", id: 7, action: "volume", volume: 1 });
	ui.receive({ type: "volume", volume: 0.29 });
	assert.equal(percent.textContent, "29%");
	assert.equal(ui.sent.length, 3);
	ui.play();
	assert.equal(ui.sent[3].phrase.volume, 0.29);
});

test("时间轴显示实际进度，拖动预览不被刷新覆盖，松手后只定位一次", async () => {
	const ui = await createControl();
	const { seek, elapsed, duration, "toggle-play": toggle } = ui.elements;
	ui.receive({ ready: true });
	const info = { type: "progress", id: 3, title: "A", position: 12, duration: 3650, paused: false, ended: false };
	ui.receive(info);
	assert.equal(elapsed.textContent, "0:12");
	assert.equal(duration.textContent, "1:00:50");
	seek.value = "70";
	seek.input();
	ui.receive({ ...info, position: 13 });
	assert.equal(elapsed.textContent, "1:10");
	assert.equal(ui.sent.length, 0);
	seek.change();
	toggle.click();
	ui.receive({ ...info, paused: true });
	assert.equal(toggle.textContent, "继续");
	toggle.click();
	assert.deepEqual(ui.sent, [
		{ type: "transport", id: 3, action: "seek", position: 70 },
		{ type: "transport", id: 3, action: "pause" },
		{ type: "transport", id: 3, action: "resume" },
	]);
	seek.input();
	ui.receive({ ...info, id: 4 });
	seek.change();
	assert.equal(ui.sent.length, 3);
	ui.receive({ type: "progress", id: null });
	assert.ok(seek.disabled && toggle.disabled);
	assert.equal(elapsed.textContent, "0:00");
});

test("控制页标明黑屏报幕，保留标记并单独显示报幕确认", async () => {
	const ui = await createControl({ text: "A", description: "BV1", announcementOnly: true });
	assert.match(ui.elements.phrases.children[0].title, /黑屏报幕/);
	ui.receive({ ready: true });
	ui.play();
	assert.equal(ui.sent[0].phrase.announcementOnly, true);
	ui.receive({ requestId: 1, total: 1, confirmed: 1, failed: 0, disconnected: 0 });
	assert.equal(ui.feedback(), "已开始报幕（1/1）");
	assert.equal(ui.elements.state.textContent, "黑屏报幕");
	assert.equal(ui.elements["now-playing"].textContent, "A");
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
