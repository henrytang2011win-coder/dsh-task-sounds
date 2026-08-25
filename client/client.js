/*!
 * dsh-task-sounds — task-complete & question notification sounds for the
 * DeepSeek Harness Web UI. Browser half.
 *
 * Pure-client plugin:
 *   - registers a sound watcher + mute toggle on the session header
 *     utilities slot (`conversation.session.header.utilities`);
 *   - registers a settings page (`settings.section`) with the plugin intro,
 *     a volume slider, mute switch and preview buttons;
 *   - plays synthesized Web-Audio chimes when the agent finishes a turn
 *     (done) or asks the user a question / plan review / approval (question).
 *
 * Plain JavaScript, no build step, no runtime imports beyond the react seed:
 * the module loader resolves require("react") from the platform seed words.
 */
window.__ModuleLoader__.load({
	id: "dsh-task-sounds",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const { useEffect, useRef, useState, useCallback } = React;

		/* ------------------------------------------------------------------ */
		/*  Settings                                                          */
		/* ------------------------------------------------------------------ */

		const STORAGE_KEY = "dsh-task-sounds.settings";
		/**
		 * Only announce a completed turn whose end time is within this window.
		 * Older ends are history replay (initial load / paging older), which is
		 * seeded as seen on mount anyway — this is a second guard so a
		 * backgrounded completion up to 10 minutes ago still notifies.
		 */
		const TURN_FRESH_MS = 10 * 60 * 1000;
		/** Skip the "done" chime when a question chime just fired (a turn that ended by asking). */
		const DONE_COOLDOWN_MS = 1200;

		function clampVolume(value) {
			const n = Number(value);
			if (!Number.isFinite(n)) return 1;
			return Math.min(1, Math.max(0, n));
		}

		function loadSettings() {
			const loaded = { muted: false, volume: 1 };
			try {
				const raw = window.localStorage.getItem(STORAGE_KEY);
				if (raw) {
					const parsed = JSON.parse(raw);
					if (parsed !== null && typeof parsed === "object") {
						if (typeof parsed.muted === "boolean") loaded.muted = parsed.muted;
						if (parsed.volume !== void 0) loaded.volume = clampVolume(parsed.volume);
					}
				}
			} catch {
				/* storage unavailable — keep defaults */
			}
			return loaded;
		}

		const settings = { ...loadSettings() };
		/** "(sessionId):(turnNumber)" pairs already announced — history never re-chimes. */
		const seenTurns = new Set();
		/** Pending-wait keys already announced (key is stable across replay). */
		const seenWaits = new Set();
		/** Last time a question chime fired (dedupes the paired done chime). */
		let lastQuestionAt = 0;

		function persistSettings() {
			try {
				window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ muted: settings.muted, volume: settings.volume }));
			} catch {
				/* storage unavailable — in-memory only */
			}
		}

		/* ------------------------------------------------------------------ */
		/*  Web Audio chimes — synthesized, zero assets, zero network          */
		/* ------------------------------------------------------------------ */

		let audioContext = null;

		function getAudioContext() {
			if (typeof window === "undefined") return null;
			const Ctor = window.AudioContext || window.webkitAudioContext;
			if (!Ctor) return null;
			if (audioContext === null) {
				try {
					audioContext = new Ctor();
				} catch {
					return null;
				}
			}
			if (audioContext.state === "suspended") {
				audioContext.resume().catch(() => {});
			}
			return audioContext;
		}

		/** Schedule one soft sine tone with an exponential attack/decay envelope. */
		function tone(ctx, freq, start, dur, gain) {
			const osc = ctx.createOscillator();
			const amp = ctx.createGain();
			const t0 = ctx.currentTime + start;
			osc.type = "sine";
			osc.frequency.setValueAtTime(freq, t0);
			amp.gain.setValueAtTime(0.0001, t0);
			amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.015);
			amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
			osc.connect(amp);
			amp.connect(ctx.destination);
			osc.start(t0);
			osc.stop(t0 + dur + 0.05);
		}

		const CHIMES = {
			/** Two ascending notes (E5 → B5) — the agent finished its turn. */
			done(ctx, v) {
				tone(ctx, 659.25, 0.00, 0.20, 0.35 * v);
				tone(ctx, 987.77, 0.09, 0.30, 0.35 * v);
			},
			/** Descending "ding-dong" (A5 → D5) — the agent is asking you something. */
			question(ctx, v) {
				tone(ctx, 880.0, 0.00, 0.26, 0.38 * v);
				tone(ctx, 587.33, 0.13, 0.34, 0.38 * v);
			},
		};

		/**
		 * Play one chime. `force` bypasses the mute switch — used by the
		 * settings preview so volume can be tuned while muted.
		 */
		function play(kind, force) {
			if (settings.muted && !force) return;
			const ctx = getAudioContext();
			if (ctx === null) return;
			try {
				CHIMES[kind](ctx, settings.volume);
			} catch {
				/* audio is best-effort */
			}
		}

		/* ------------------------------------------------------------------ */
		/*  Watcher + header toggle: one small session-header utility         */
		/* ------------------------------------------------------------------ */

		/**
		 * Session-scoped list entry on `conversation.session.header.utilities`.
		 * The framework standard kit injects `useSession` (subscribes to the
		 * ConversationSnapshot) and `sessionId` as props. Renders a mute toggle;
		 * the sound watching happens in the same component's effect.
		 */
		function SoundToggle({ sessionId, useSession }) {
			const turnEnds = useSession((snapshot) => snapshot.turnEnds);
			const turnTimings = useSession((snapshot) => snapshot.turnTimings);
			const pending = useSession((snapshot) => snapshot.pending);
			const [muted, setMuted] = useState(settings.muted);
			/** The session the seen-sets were seeded for (slots may remount per session). */
			const seededSession = useRef(null);

			useEffect(() => {
				const now = Date.now();

				// First snapshot for this session: mark every current turn and wait
				// as already announced so replaying history never chimes.
				if (seededSession.current !== sessionId) {
					seededSession.current = sessionId;
					if (turnEnds) {
						for (const turn of turnEnds.keys()) seenTurns.add(sessionId + ":" + turn);
					}
					if (pending) {
						for (const wait of pending) seenWaits.add(wait.sessionId + ":" + wait.kind + ":" + wait.key);
					}
					return;
				}

				// A turn just completed: a turn number we have not announced yet
				// whose end is recent (not paged-in history).
				if (turnEnds) {
					for (const turn of turnEnds.keys()) {
						const key = sessionId + ":" + turn;
						if (seenTurns.has(key)) continue;
						seenTurns.add(key);
						const timing = turnTimings ? turnTimings.get(turn) : void 0;
						const end = timing ? timing.endTime : void 0;
						if (
							typeof end === "number" &&
							now - end <= TURN_FRESH_MS &&
							now - lastQuestionAt > DONE_COOLDOWN_MS
						) {
							play("done");
						}
					}
				}

				// The agent is asking the user (question / plan-review / approval):
				// a new pending interaction appeared.
				if (pending && pending.length > 0) {
					for (const wait of pending) {
						const key = wait.sessionId + ":" + wait.kind + ":" + wait.key;
						if (seenWaits.has(key)) continue;
						seenWaits.add(key);
						lastQuestionAt = now;
						play("question");
					}
				}
			}, [turnEnds, turnTimings, pending, sessionId]);

			const toggle = useCallback(() => {
				settings.muted = !settings.muted;
				setMuted(settings.muted);
				persistSettings();
			}, []);

			return React.createElement(
				"button",
				{
					type: "button",
					"aria-label": muted ? "Turn sounds on" : "Turn sounds off",
					title: muted ? "提示音已关闭 · sounds off" : "提示音已开启 · sounds on",
					onClick: toggle,
					style: {
						background: "none",
						border: "none",
						cursor: "pointer",
						fontSize: "14px",
						lineHeight: 1,
						padding: "4px",
						opacity: muted ? 0.45 : 0.9,
						color: "var(--dsw-alias-label-secondary, inherit)",
					},
				},
				muted ? "🔕" : "🔔"
			);
		}

		/* ------------------------------------------------------------------ */
		/*  Settings page: intro + volume + mute + preview                    */
		/* ------------------------------------------------------------------ */

		const NS = "dsh-task-sounds";
		const zh = {
			nav: "任务提示音",
			intro:
				"Agent 完成任务（回合结束）时播放一声上行「完成音」；Agent 在任务中向你提问、计划评审或请求权限并等待你回答时，播放一声下行「叮咚」。提示音由浏览器 Web Audio 实时合成，不占用资源；会话头部右上角的 🔔 可一键静音。",
			volume: "音量",
			muted: "静音",
			preview: "试听",
			previewDone: "完成音",
			previewQuestion: "提问音",
		};
		const en = {
			nav: "Task Sounds",
			intro:
				"Plays a rising chime when the agent finishes a turn, and a descending ding-dong when it asks you something (questions, plan reviews, approval prompts) and waits for your answer. Synthesized in the browser with Web Audio — zero assets. The 🔔 in the session header mutes instantly.",
			volume: "Volume",
			muted: "Mute",
			preview: "Preview",
			previewDone: "Done chime",
			previewQuestion: "Question chime",
		};

		const rowStyle = {
			display: "flex",
			alignItems: "center",
			gap: "12px",
			fontSize: "13px",
			color: "var(--dsw-alias-label-primary, inherit)",
		};
		const introStyle = {
			fontSize: "13px",
			lineHeight: "20px",
			color: "var(--dsw-alias-label-secondary, inherit)",
			margin: 0,
			maxWidth: 520,
		};
		const btnStyle = {
			background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))",
			border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))",
			borderRadius: "8px",
			color: "var(--dsw-alias-label-primary, inherit)",
			cursor: "pointer",
			fontSize: "12px",
			padding: "4px 10px",
		};

		/** Root-scoped list entry on `settings.section`: the plugin's settings page. */
		function TaskSoundsSection({ t }) {
			const [volume, setVolume] = useState(Math.round(settings.volume * 100));
			const [muted, setMuted] = useState(settings.muted);

			const changeVolume = useCallback((event) => {
				const value = Number(event.target.value);
				settings.volume = clampVolume(value / 100);
				persistSettings();
				setVolume(Math.round(settings.volume * 100));
			}, []);
			const toggleMuted = useCallback(() => {
				settings.muted = !settings.muted;
				persistSettings();
				setMuted(settings.muted);
			}, []);

			return React.createElement(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: "14px", padding: "4px 2px" } },
				React.createElement("p", { style: introStyle }, t("intro")),
				React.createElement(
					"label",
					{ style: rowStyle },
					React.createElement("span", { style: { flex: "none", width: 72 } }, t("volume")),
					React.createElement("input", {
						type: "range",
						min: 0,
						max: 100,
						value: volume,
						onChange: changeVolume,
						style: { flex: 1, maxWidth: 280, accentColor: "var(--dsw-alias-state-business-primary, #4f7cff)" },
					}),
					React.createElement("span", { style: { flex: "none", width: 44, textAlign: "right", fontVariantNumeric: "tabular-nums" } }, `${volume}%`)
				),
				React.createElement(
					"label",
					{ style: rowStyle },
					React.createElement("span", { style: { flex: "none", width: 72 } }, t("muted")),
					React.createElement("input", { type: "checkbox", checked: muted, onChange: toggleMuted })
				),
				React.createElement(
					"div",
					{ style: rowStyle },
					React.createElement("span", { style: { flex: "none", width: 72 } }, t("preview")),
					React.createElement("button", { type: "button", style: btnStyle, onClick: () => play("done", true) }, t("previewDone")),
					React.createElement("button", { type: "button", style: btnStyle, onClick: () => play("question", true) }, t("previewQuestion"))
				)
			);
		}

		/* ------------------------------------------------------------------ */
		/*  Plugin body                                                       */
		/* ------------------------------------------------------------------ */

		const name = "dsh-task-sounds";
		const inject = ["slots", "locale"];

		function apply(ctx) {
			const slots = ctx.get("slots");
			if (slots === undefined) return;

			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-task-sounds: dictionaries");
			const t = ctx.locale.bind(NS);

			slots.inject("conversation.session.header.utilities", () =>
				slots.register(
					{
						name: "conversation.session.header.utilities",
						id: "dsh-task-sounds",
						order: 1000,
					},
					SoundToggle
				)
			);

			slots.inject("settings.section", () =>
				slots.register(
					{
						name: "settings.section",
						id: "dsh-task-sounds",
						order: 90,
						label: () => t("nav"),
						inject: () => ({ t }),
					},
					TaskSoundsSection
				)
			);

			// Browsers suspend AudioContext until a user gesture: unlock on the
			// first interaction so later chimes are actually audible.
			if (typeof window !== "undefined") {
				const unlock = () => {
					const ctx2 = getAudioContext();
					if (ctx2 && ctx2.state === "suspended") ctx2.resume().catch(() => {});
				};
				const onPointer = () => {
					unlock();
					window.removeEventListener("pointerdown", onPointer);
					window.removeEventListener("keydown", onKey);
				};
				const onKey = () => {
					unlock();
					window.removeEventListener("pointerdown", onPointer);
					window.removeEventListener("keydown", onKey);
				};
				window.addEventListener("pointerdown", onPointer);
				window.addEventListener("keydown", onKey);
				ctx.effect(() => () => {
					window.removeEventListener("pointerdown", onPointer);
					window.removeEventListener("keydown", onKey);
				});
			}
		}

		module.exports = { name, inject, apply };
		return module.exports;
	},
});
