/**
 * Node smoke test for dsh-task-sounds client half.
 * Stubs the module loader / react / window and drives the watcher + settings
 * logic with synthetic ConversationSnapshot states to verify:
 *   1. both slot registrations (header utilities + settings.section);
 *   2. seeding on first snapshot never chimes;
 *   3. a fresh completed turn plays the "done" chime once;
 *   4. a new pending question plays the "question" chime once;
 *   5. old (history) turns and repeated waits never re-chime;
 *   6. the mute toggle stops playback and persists;
 *   7. the settings volume slider scales gain and persists;
 *   8. preview buttons force-play even while muted.
 */
import { readFileSync } from "node:fs";

/* --- emulated React with per-component hook bags ------------------------ */
let effects = [];
let bag = null; // current hook bag { refs, states, refCursor, stateCursor }
const makeBag = () => ({ refs: [], states: [], refCursor: 0, stateCursor: 0 });
const toggleBag = makeBag();
const sectionBag = makeBag();
const freshSessionBag = makeBag();
const played = []; // frequencies actually scheduled
const gains = []; // attack gains actually scheduled (>0.001)

const ReactStub = {
	useEffect: (fn) => effects.push(fn),
	useRef: (init) => {
		if (bag.refs[bag.refCursor] === undefined) bag.refs[bag.refCursor] = { current: init };
		const r = bag.refs[bag.refCursor];
		bag.refCursor += 1;
		return r;
	},
	useState: (init) => {
		if (bag.states[bag.stateCursor] === undefined) bag.states[bag.stateCursor] = init;
		const value = bag.states[bag.stateCursor];
		const ownBag = bag;
		const ownCursor = bag.stateCursor;
		const set = (v) => { ownBag.states[ownCursor] = v; };
		bag.stateCursor += 1;
		return [value, set];
	},
	useCallback: (fn) => fn,
	createElement: (type, props, ...children) => ({ type, props, children: children.length === 1 ? children[0] : children }),
};

const storage = new Map();
globalThis.window = {
	localStorage: {
		getItem: (k) => (storage.has(k) ? storage.get(k) : null),
		setItem: (k, v) => storage.set(k, String(v)),
	},
	addEventListener() {},
	removeEventListener() {},
	AudioContext: class {
		constructor() {
			this.state = "running";
			this.currentTime = 0;
			this.destination = {};
		}
		resume() {
			this.state = "running";
			return Promise.resolve();
		}
		createOscillator() {
			return {
				type: "",
				frequency: { setValueAtTime: (f) => played.push(f) },
				connect: () => ({ connect() {} }),
				start() {},
				stop() {},
			};
		}
		createGain() {
			return {
				gain: {
					setValueAtTime() {},
					exponentialRampToValueAtTime: (v) => { if (v > 0.001) gains.push(Number(v.toFixed(4))); },
				},
				connect: () => ({ connect() {} }),
			};
		}
	},
};

let loaded = null;
window.__ModuleLoader__ = { load: (h) => { loaded = h; } };

eval(readFileSync(new URL("../client/client.js", import.meta.url), "utf8"));

if (!loaded || loaded.id !== "dsh-task-sounds") {
	console.error("FAIL: bundle did not register id dsh-task-sounds");
	process.exit(1);
}

const requireStub = (spec) => {
	if (spec === "react") return ReactStub;
	throw new Error(`unexpected require: ${spec}`);
};

const plugin = loaded.factory(requireStub);
if (plugin.name !== "dsh-task-sounds" || !Array.isArray(plugin.inject) || typeof plugin.apply !== "function") {
	console.error("FAIL: plugin shape wrong", plugin);
	process.exit(1);
}
console.log("ok: plugin object shape");

/* --- apply() with stubbed services -------------------------------------- */
const registrations = [];
const slotsStub = {
	inject(name, cb) {
		const reg = cb();
		registrations.push({ name, ...reg });
	},
	register(options, component) {
		return { options, component };
	},
};
const localeStub = {
	register: () => () => {},
	bind: () => (key) => key,
};
const ctxStub = {
	slots: slotsStub,
	locale: localeStub,
	get: (n) => (n === "slots" ? slotsStub : n === "locale" ? localeStub : undefined),
	effect: (fn) => { fn(); return () => {}; },
};
plugin.apply(ctxStub);

const headerReg = registrations.find((r) => r.name === "conversation.session.header.utilities");
const sectionReg = registrations.find((r) => r.name === "settings.section");
if (!headerReg || !sectionReg) {
	console.error("FAIL: expected header-utilities AND settings.section registrations", registrations.map((r) => r.name));
	process.exit(1);
}
console.log("ok: registered header utility + settings section (orders", headerReg.options.order, "/", sectionReg.options.order, ")");

const SoundToggle = headerReg.component;
const TaskSoundsSection = sectionReg.component;
/* Advancing clock so the plugin's real Date.now() calls see time pass
 * (otherwise the 1.2s done-chime cooldown after a question never expires). */
const realDateNow = Date.now.bind(Date);
let clock = realDateNow();
Date.now = () => clock;
const at = (msAgo) => clock - msAgo;

/* --- render helpers ------------------------------------------------------ */
let snapshot = { turnEnds: new Map(), turnTimings: new Map(), pending: [] };
const props = { sessionId: "s1", useSession: (sel) => sel(snapshot) };

/** Render one component against a hook bag; returns the element. */
function render(component, componentProps, hooksBag) {
	effects = [];
	bag = hooksBag;
	bag.refCursor = 0;
	bag.stateCursor = 0;
	const el = component(componentProps);
	bag = null;
	return el;
}
/** Re-render the header toggle and run its effect (same instance persists via toggleBag). */
function tick() {
	clock += 4000;
	render(SoundToggle, props, toggleBag);
	effects.forEach((fn) => fn());
}
const resetPlayed = () => played.splice(0);
const resetGains = () => gains.splice(0);
const expect = (label, actual, wanted) => {
	const a = JSON.stringify(actual);
	const w = JSON.stringify(wanted);
	if (a !== w) {
		console.error(`FAIL: ${label} — got ${a}, wanted ${w}`);
		process.exit(1);
	}
	console.log(`ok: ${label}`);
};
function findNode(node, predicate) {
	if (!node || typeof node !== "object") return null;
	if (predicate(node)) return node;
	if (Array.isArray(node)) {
		for (const child of node) {
			const r = findNode(child, predicate);
			if (r) return r;
		}
		return null;
	}
	if (node.children !== undefined) return findNode(node.children, predicate);
	return null;
}

// 1. seed — history must not chime
snapshot = {
	turnEnds: new Map([[1, 10], [2, 20]]),
	turnTimings: new Map([
		[1, { startTime: at(600000), endTime: at(590000) }],
		[2, { startTime: at(5000), endTime: at(4000) }],
	]),
	pending: [{ sessionId: "s1", kind: "question", key: "q:1" }],
};
tick();
expect("seed never chimes", played, []);

// 2. new fresh turn -> done at full volume
snapshot = {
	...snapshot,
	turnEnds: new Map([[1, 10], [2, 20], [3, 30]]),
	turnTimings: new Map([
		[1, { startTime: at(600000), endTime: at(590000) }],
		[2, { startTime: at(5000), endTime: at(4000) }],
		[3, { startTime: at(3000), endTime: at(1000) }],
	]),
};
resetPlayed();
resetGains();
tick();
expect("fresh turn plays done (E5,B5)", played, [659.25, 987.77]);
expect("done gain at volume 100%", gains, [0.35, 0.35]);

// 3. same snapshot again -> nothing new
resetPlayed();
resetGains();
tick();
expect("repeat snapshot silent", played, []);

// 4. new pending question -> question chime
resetPlayed();
resetGains();
snapshot = {
	...snapshot,
	pending: [
		{ sessionId: "s1", kind: "question", key: "q:1" },
		{ sessionId: "s1", kind: "approval", key: "a:2" },
	],
};
tick();
expect("new pending interaction plays question (A5,D5)", played, [880, 587.33]);
expect("question gain at volume 100%", gains, [0.38, 0.38]);

// 5. same waits again -> silent
resetPlayed();
tick();
expect("repeat waits silent", played, []);

// 6. old turn paged in -> silent
resetPlayed();
snapshot = {
	...snapshot,
	turnEnds: new Map([[1, 10], [2, 20], [3, 30], [0, 5]]),
	turnTimings: new Map([
		[0, { startTime: at(3600000), endTime: at(3590000) }],
		[1, { startTime: at(600000), endTime: at(590000) }],
		[2, { startTime: at(5000), endTime: at(4000) }],
		[3, { startTime: at(3000), endTime: at(1000) }],
	]),
};
tick();
expect("old paged-in turn silent", played, []);

// 7. settings section: volume slider scales gain and persists
const sectionEl = render(TaskSoundsSection, { t: (k) => k }, sectionBag);
const range = findNode(sectionEl, (n) => n.type === "input" && n.props && n.props.type === "range");
const muteBox = findNode(sectionEl, (n) => n.type === "input" && n.props && n.props.type === "checkbox");
if (!range || !muteBox) {
	console.error("FAIL: settings section missing range/checkbox inputs");
	process.exit(1);
}
console.log("ok: settings section renders intro + volume + mute + previews");
range.props.onChange({ target: { value: "50" } });
const persisted = JSON.parse(storage.get("dsh-task-sounds.settings") || "{}");
if (persisted.volume !== 0.5) {
	console.error("FAIL: volume not persisted", persisted);
	process.exit(1);
}
console.log("ok: volume 50% persisted to localStorage");

// a new fresh turn now plays at half volume
resetPlayed();
resetGains();
snapshot = {
	...snapshot,
	turnEnds: new Map([[1, 10], [2, 20], [3, 30], [0, 5], [4, 40]]),
	turnTimings: new Map([
		[0, { startTime: at(3600000), endTime: at(3590000) }],
		[1, { startTime: at(600000), endTime: at(590000) }],
		[2, { startTime: at(5000), endTime: at(4000) }],
		[3, { startTime: at(3000), endTime: at(1000) }],
		[4, { startTime: at(800), endTime: at(500) }],
	]),
};
tick();
expect("done at volume 50% plays half gain", gains, [0.175, 0.175]);

// 8. mute via settings checkbox stops playback, but preview force-plays
muteBox.props.onChange();
const persistedMuted = JSON.parse(storage.get("dsh-task-sounds.settings") || "{}");
if (persistedMuted.muted !== true) {
	console.error("FAIL: mute via settings not persisted", persistedMuted);
	process.exit(1);
}
console.log("ok: settings mute persisted");
resetPlayed();
resetGains();
snapshot = {
	...snapshot,
	turnEnds: new Map([[1, 10], [2, 20], [3, 30], [0, 5], [4, 40], [5, 50]]),
	turnTimings: new Map([
		[0, { startTime: at(3600000), endTime: at(3590000) }],
		[1, { startTime: at(600000), endTime: at(590000) }],
		[2, { startTime: at(5000), endTime: at(4000) }],
		[3, { startTime: at(3000), endTime: at(1000) }],
		[4, { startTime: at(800), endTime: at(500) }],
		[5, { startTime: at(300), endTime: at(100) }],
	]),
};
tick();
expect("muted -> silent", gains, []);

// preview buttons still play (force) while muted, at current volume
const previewButtons = [];
findNode(sectionEl, (n) => {
	if (n.type === "button" && n.props && n.props.onClick) previewButtons.push(n);
	return false;
});
if (previewButtons.length !== 2) {
	console.error("FAIL: expected two preview buttons", previewButtons.length);
	process.exit(1);
}
resetPlayed();
resetGains();
previewButtons[0].props.onClick(); // 完成音 preview
previewButtons[1].props.onClick(); // 提问音 preview
expect("preview plays both chimes while muted", played, [659.25, 987.77, 880, 587.33]);
expect("preview gains at 50%", gains, [0.175, 0.175, 0.19, 0.19]);

// 9. a fresh session seeds independently
const props2 = { sessionId: "s2", useSession: (sel) => sel(snapshot) };
resetPlayed();
render(SoundToggle, props2, freshSessionBag);
effects.forEach((fn) => fn());
expect("new session seeds silently", played, []);

console.log("\nSMOKE TEST PASS");
