/**
 * Browser half of the custom translation flow.
 *
 * This file is a hand-authored plugin bundle: plain JavaScript wrapped in the
 * loader's CJS-factory envelope, requesting only `react` from the platform
 * module table. It registers one shell page:
 *
 *   - `translate-flow` — the flow page: a node chain plus a viewer.
 *
 * ## The graph
 *
 * The chain is a flat, ordered node list:
 *
 *     input, module, output, module, output, ...
 *
 * `input` and `output` nodes are never authored by hand. Dropping a module onto
 * a drop target inserts the module *and* the output node that follows it, so the
 * chain always reads "…produced this, then that". Removing a module removes its
 * output node with it, and moving a module moves the pair.
 *
 * ## Isolation
 *
 * The flow runs one host call per module and nothing else. Each call carries
 * `{ runId, moduleId, prompt, input, provider?, model? }` — the module's own
 * prompt and its own input, and no field through which one module's context
 * could reach another. The chain lives here, in the panel; the host keeps seeing
 * one isolated call at a time.
 *
 * The one thing that crosses a boundary is the previous module's output *text*,
 * which is passed as the next module's `input`. That is the whole contract, and
 * the viewer shows the host's own `isolation` summary for the selected module so
 * the claim is checkable rather than asserted.
 *
 * ## Persistence
 *
 * Module definitions, per-module prompt overrides, the default route and the
 * graph shape are kept in this browser profile's `localStorage`. **User text is
 * never persisted**: input, per-module input and every output are stripped
 * before the graph is written, so the flow survives a reload without leaving a
 * translation behind.
 *
 * @module dsh-plugin-translate-flow/client
 */

window.__ModuleLoader__.load({
	id: "dsh-plugin-translate-flow",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const h = React.createElement;
		const { useState, useEffect, useRef } = React;

		/** Sidebar entry id and `main` slot key for the flow page. */
		const PANEL_FLOW = "translate-flow";
		/** `localStorage` key holding the saved document. */
		const STORAGE_KEY = "dsh-plugin-translate-flow:v1";
		/** Separator for provider/model pairs inside one `<option>` value. */
		const ROUTE_SEP = "\u0000";
		/** Document schema version; a mismatch is discarded rather than guessed at. */
		const DOC_VERSION = 1;
		/** Most custom modules a document may hold; enforced on read and on write. */
		const MAX_CUSTOM_MODULES = 50;

		/**
		 * Local fallback copy of the built-in modules.
		 *
		 * The host's `describe` is authoritative and is what the panel normally
		 * renders; this copy exists so a panel whose host half is older than its
		 * client half still shows usable candidate cards instead of an empty grid.
		 */
		const FALLBACK_MODULES = [
			{
				id: "zh2en",
				name: "中译英",
				nameEn: "ZH → EN",
				from: "Chinese",
				to: "English",
				prompt: "You are a professional Chinese-to-English translator. Translate the user's text into natural, idiomatic English while preserving meaning, names and numbers. Output only the translation.",
			},
			{
				id: "en2zh",
				name: "英译中",
				nameEn: "EN → ZH",
				from: "English",
				to: "Chinese",
				prompt: "You are a professional English-to-Simplified-Chinese translator. Translate the user's text faithfully and completely. Preserve names, numbers and formatting. Output only the translation.",
			},
			{
				id: "zh-academic",
				name: "学术中文润色",
				nameEn: "Academic Chinese polish",
				from: "Chinese",
				to: "Chinese",
				prompt: "你是资深中文学术编辑。请将用户提供的中文文本润色为自然、流畅、地道的学术中文表达，保持原意、事实、数字和专有名词不变，不增删信息。只输出润色后的中文文本。",
			},
			{
				id: "en-academic",
				name: "学术英文润色",
				nameEn: "Academic English polish",
				from: "English",
				to: "English",
				prompt: "You are a professional academic English editor. Polish the user's English text for clarity, flow and academic tone while preserving meaning, facts, names and numbers. Output only the polished text.",
			},
		];

		/** The 精译 chain, used when the host does not name one. */
		const FALLBACK_PRECISION_FLOW = ["en2zh", "zh-academic", "zh2en"];

		/**
		 * Local fallback copy of the two presets.
		 *
		 * The host's `describe` is authoritative and is what the panel normally
		 * renders; this copy is what lets a panel whose host half is older than its
		 * client half still offer both round trips instead of none.
		 */
		const FALLBACK_PRESETS = [
			{ id: "zh", name: "汉语精译", nameEn: "Chinese precision", flow: ["zh2en", "en-academic", "en2zh"] },
			{ id: "en", name: "英文精译", nameEn: "English precision", flow: ["en2zh", "zh-academic", "zh2en"] },
		];

		/** Coerce a host preset list into the shape this panel renders, or `null`. */
		function cleanPresets(value) {
			if (!Array.isArray(value)) return null;
			const presets = value
				.filter((entry) => entry && typeof entry === "object"
					&& isText(entry.id) && isText(entry.name) && Array.isArray(entry.flow))
				.map((entry) => ({
					id: String(entry.id),
					name: String(entry.name),
					nameEn: isText(entry.nameEn) ? String(entry.nameEn) : String(entry.name),
					flow: entry.flow.filter((id) => isText(id)).map(String),
				}))
				.filter((entry) => entry.flow.length > 0);
			return presets.length > 0 ? presets : null;
		}

		/** Host Remote contribution this plugin mounts for itself. */
		const REMOTE_CONTRIBUTION = {
			package: "dsh-plugin-translate-flow",
			descriptors: [
				{
					id: "dsh-plugin-translate-flow#translateFlow/runModule",
					service: "translateFlowPanel",
					namespace: "translateFlow",
					method: "runModule",
					invocation: { kind: "direct" },
					parameters: [
						{
							name: "request",
							wire: "request",
							source: "json",
							codec: strictCodec("dsh-plugin-translate-flow/types#FlowRunRequest"),
						},
					],
					result: strictCodec("dsh-plugin-translate-flow/types#FlowRunResult"),
				},
				{
					id: "dsh-plugin-translate-flow#translateFlow/cancelRun",
					service: "translateFlowPanel",
					namespace: "translateFlow",
					method: "cancelRun",
					invocation: { kind: "direct" },
					parameters: [
						{
							name: "request",
							wire: "request",
							source: "json",
							codec: strictCodec("dsh-plugin-translate-flow/types#FlowCancelRequest"),
						},
					],
					result: strictCodec("dsh-plugin-translate-flow/types#FlowCancelResult"),
				},
				{
					id: "dsh-plugin-translate-flow#translateFlow/describe",
					service: "translateFlowPanel",
					namespace: "translateFlow",
					method: "describe",
					invocation: { kind: "direct" },
					parameters: [],
					result: strictCodec("dsh-plugin-translate-flow/types#FlowDescribeResult"),
				},
				{
					id: "dsh-plugin-translate-flow#translateFlow/listRoutes",
					service: "translateFlowPanel",
					namespace: "translateFlow",
					method: "listRoutes",
					invocation: { kind: "direct" },
					parameters: [],
					result: strictCodec("dsh-plugin-translate-flow/types#FlowRoutesResult"),
				},
			],
		};

		/**
		 * Client-side codecs.
		 *
		 * The gateway validates that every generated codec is `strict` but never
		 * calls `create()` in the browser; the host validates payloads against the
		 * real schemas in `lib/typert.host.js`. A passthrough factory therefore
		 * satisfies the client contract without shipping a validator library.
		 */
		function strictCodec(typeSymbol) {
			return {
				mode: "strict",
				typeSymbol,
				create: () => ({ parse: (value) => value }),
			};
		}

		// ── theme ────────────────────────────────────────────────────────────
		// Alias tokens published by @deepseek-ai/dsh-client-ui-theme, so the panel
		// follows light and dark without knowing which is active.
		const C = {
			bg: "var(--dsw-alias-bg-base)",
			layer1: "var(--dsw-alias-bg-layer-1)",
			layer2: "var(--dsw-alias-bg-layer-2)",
			border1: "var(--dsw-alias-border-l1)",
			border2: "var(--dsw-alias-border-l2)",
			brand: "var(--dsw-alias-brand-primary)",
			text: "var(--dsw-alias-label-primary)",
			textDim: "var(--dsw-alias-label-secondary)",
			textFaint: "var(--dsw-alias-label-tertiary)",
			error: "var(--dsw-alias-state-error-primary)",
			success: "var(--dsw-alias-state-success-primary)",
			warn: "var(--dsw-alias-state-warn-primary)",
			idle: "var(--dsw-alias-state-idle-primary)",
		};

		/** Injected once per activation: the panel's animation and polished styles. */
		const CSS_TAG_ID = "dsh-plugin-translate-flow/api.css";
		const CSS_TEXT = [
			"@keyframes dsh-tf-breathe{0%,100%{opacity:1}50%{opacity:.45}}",
			".dsh-tf-running{animation:dsh-tf-breathe 1.3s ease-in-out infinite}",
			"@media (prefers-reduced-motion: reduce){.dsh-tf-running{animation:none}}",
			"@keyframes dsh-tf-slide-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}",
			".dsh-tf-enter{animation:dsh-tf-slide-in .22s ease-out forwards}",
			".dsh-tf-chip{border-radius:999px;padding:1px 9px;border:1px solid;line-height:18px;white-space:nowrap;font-size:10.5px;font-weight:500;letter-spacing:.1px}",
			".dsh-tf-focus-ring:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}",
			".dsh-tf-divider{height:1px;background:var(--dsw-alias-border-l1);border:none;margin:8px 0}",
			/* polished surfaces */
			".dsh-tf-card{transition:box-shadow .18s ease,border-color .18s ease,transform .18s ease}",
			".dsh-tf-card:hover{box-shadow:0 4px 14px rgba(0,0,0,.06)}",
			".dsh-tf-node{transition:box-shadow .16s ease,border-color .16s ease,background .16s ease}",
			".dsh-tf-node:hover{box-shadow:0 2px 10px rgba(0,0,0,.05)}",
			".dsh-tf-node-selected{box-shadow:0 0 0 1px var(--dsw-alias-brand-primary),0 4px 14px rgba(0,0,0,.06)}",
			".dsh-tf-candidate{transition:transform .14s ease,box-shadow .14s ease,border-color .14s ease,background .14s ease;cursor:grab}",
			".dsh-tf-candidate:hover{transform:translateY(-1px);box-shadow:0 6px 16px rgba(0,0,0,.08);border-color:var(--dsw-alias-brand-primary)}",
			".dsh-tf-candidate:active{cursor:grabbing;transform:translateY(0)}",
			".dsh-tf-btn{transition:background .14s ease,border-color .14s ease,color .14s ease,box-shadow .14s ease,opacity .14s ease}",
			".dsh-tf-btn:not(:disabled):hover{filter:brightness(0.98)}",
			".dsh-tf-btn-primary:not(:disabled):hover{box-shadow:0 4px 12px rgba(0,0,0,.12);filter:saturate(1.05)}",
			".dsh-tf-btn-ghost:not(:disabled):hover{background:var(--dsw-alias-bg-layer-2)}",
			".dsh-tf-drop{transition:all .16s ease}",
			".dsh-tf-drop-active{background:color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent) !important;border-color:var(--dsw-alias-brand-primary) !important}",
			".dsh-tf-field:focus{border-color:var(--dsw-alias-brand-primary) !important;box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}",
			".dsh-tf-muted-scroll::-webkit-scrollbar{width:8px;height:8px}",
			".dsh-tf-muted-scroll::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l2);border-radius:999px}",
			".dsh-tf-muted-scroll::-webkit-scrollbar-track{background:transparent}",
			".dsh-tf-section-label{font-size:10px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary)}",
		].join("");

		/** Install the panel's keyframes, returning a disposer for the tag. */
		function installStyles() {
			if (typeof document === "undefined") return () => {};
			if (document.querySelector(`style[data-plugin-css="${CSS_TAG_ID}"]`) !== null) return () => {};
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-plugin-translate-flow";
			tag.dataset.pluginCss = CSS_TAG_ID;
			tag.textContent = CSS_TEXT;
			document.head.appendChild(tag);
			return () => {
				try {
					tag.remove();
				} catch {
					/* already detached */
				}
			};
		}

		// ── layout tokens ────────────────────────────────────────────────────
		const panelStyle = {
			height: "100%",
			boxSizing: "border-box",
			overflow: "hidden",
			background: C.bg,
			color: C.text,
			padding: "16px 18px 18px",
			display: "flex",
			flexDirection: "column",
			gap: 14,
			minHeight: 0,
		};

		const cardStyle = {
			display: "flex",
			flexDirection: "column",
			minHeight: 0,
			background: C.layer1,
			border: `1px solid ${C.border1}`,
			borderRadius: 14,
			overflow: "hidden",
			boxSizing: "border-box",
			boxShadow: "0 1px 2px rgba(0,0,0,.03)",
		};

		const cardHeadStyle = {
			display: "flex",
			alignItems: "center",
			gap: 8,
			flexWrap: "wrap",
			padding: "10px 14px",
			borderBottom: `1px solid ${C.border1}`,
			fontSize: 12,
			minHeight: 40,
			boxSizing: "border-box",
			background: C.layer2,
		};

		const cardBodyStyle = {
			flex: "1 1 auto",
			minHeight: 0,
			overflow: "auto",
			padding: 12,
			display: "flex",
			flexDirection: "column",
			gap: 10,
		};

		const sectionTitleStyle = { fontSize: 13, fontWeight: 650, color: C.text, letterSpacing: 0.15 };
		const hintStyle = { fontSize: 11, color: C.textFaint };
		const labelStyle = { fontSize: 11, color: C.textDim, marginBottom: 5, display: "block", fontWeight: 550 };

		const fieldStyle = {
			width: "100%",
			boxSizing: "border-box",
			background: C.layer2,
			color: C.text,
			border: `1px solid ${C.border2}`,
			borderRadius: 8,
			padding: "7px 10px",
			font: "inherit",
			fontSize: 12.5,
			lineHeight: 1.5,
			outline: "none",
			transition: "border-color .15s ease, box-shadow .15s ease",
		};

		const monoStyle = { ...fieldStyle, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11.5 };

		/** A flexing read-only/writable text box. */
		const textAreaStyle = {
			...fieldStyle,
			flex: "1 1 auto",
			minHeight: 96,
			resize: "vertical",
			fontSize: 13.5,
			lineHeight: 1.75,
		};

		const selectStyle = { ...fieldStyle, cursor: "pointer", maxWidth: 320 };

		/** A chip: small, coloured, non-interactive. */
		function chipStyle(color) {
			return {
				fontSize: 10,
				padding: "0 7px",
				borderRadius: 999,
				border: `1px solid ${color}`,
				color,
				whiteSpace: "nowrap",
				lineHeight: "18px",
				fontWeight: 500,
				display: "inline-flex",
				alignItems: "center",
				gap: 4,
			};
		}

		function buttonStyle(variant, enabled) {
			const base = {
				border: `1px solid ${C.border2}`,
				borderRadius: 8,
				padding: "6px 12px",
				font: "inherit",
				fontSize: 12,
				lineHeight: 1.5,
				cursor: enabled ? "pointer" : "not-allowed",
				opacity: enabled ? 1 : 0.5,
				background: C.layer1,
				color: C.text,
				whiteSpace: "nowrap",
				transition: "all .15s ease",
				display: "inline-flex",
				alignItems: "center",
				gap: 6,
				justifyContent: "center",
				boxShadow: "0 1px 1px rgba(0,0,0,.02)",
			};
			if (variant === "primary" && enabled) {
				base.background = C.brand;
				base.border = `1px solid ${C.brand}`;
				base.color = C.bg;
				base.fontWeight = 650;
				base.padding = "7px 20px";
				base.fontSize = 13;
				base.boxShadow = "0 2px 8px rgba(0,0,0,.10)";
			}
			if (variant === "danger" && enabled) {
				base.border = `1px solid color-mix(in srgb, ${C.error} 45%, ${C.border2})`;
				base.color = C.error;
				base.background = "transparent";
			}
			if (variant === "ghost" && enabled) {
				base.color = C.textDim;
				base.border = `1px solid transparent`;
				base.background = "transparent";
				base.boxShadow = "none";
			}
			if (!enabled) {
				base.boxShadow = "none";
			}
			return base;
		}

		function buttonClass(variant) {
			const parts = ["dsh-tf-btn", "dsh-tf-focus-ring"];
			if (variant === "primary") parts.push("dsh-tf-btn-primary");
			if (variant === "ghost") parts.push("dsh-tf-btn-ghost");
			return parts.join(" ");
		}

		// ── locale ───────────────────────────────────────────────────────────
		/** Locale namespace for this plugin's own UI strings. */
		const LOCALE_NS = "translate-flow";

		/**
		 * Message catalogues.
		 *
		 * `zh` is also the fallback table: if the locale service is missing or its
		 * API differs in a future build, the panel renders Chinese instead of
		 * blanking out, so a locale problem degrades text and never the view.
		 */
		const MESSAGES = {
			zh: {
				"panel.status.running": "运行中",
				"panel.status.error": "失败",
				"panel.status.done": "完成",
				"panel.status.idle": "等待",

				"nav.flow": "翻译流程",
				"flow.title": "自定义翻译流程",
				"flow.subtitle": "拖入模块组成链路，系统自动补全输入 / 输出节点并依次执行",
				"flow.chainTitle": "流程链路",
				"flow.chainHint": "把右侧模块拖到虚线框内",
				"flow.chainEmpty": "链路里还没有模块。从右侧「候选模块」拖一个过来，或直接点击卡片追加到末尾。",
				"flow.input": "输入",
				"flow.inputEmpty": "点击后在右下方输入原文",
				"flow.output": "输出 {n}",
				"flow.outputWaiting": "等待生成",
				"flow.chars": "{n} 字符",
				"flow.dropHere": "拖放模块到这里",
				"flow.dropActive": "松开以插入模块",
				"flow.appendHere": "拖到此处可追加到末尾",
				"flow.model": "模型",
				"flow.followDefault": "跟随默认模型",
				"flow.prompt": "提示词",
				"flow.remove": "移除模块",
				"flow.moveUp": "上移",
				"flow.moveDown": "下移",
				"flow.elapsed": "{s}s",

				"candidates.title": "候选模块",
				"candidates.hint": "拖到左侧节点下方，或点击追加到末尾",
				"candidates.builtin": "默认",
				"candidates.edit": "编辑模块",
				"candidates.delete": "删除自定义模块",
				"candidates.add": "自定义模块",
				"candidates.addHint": "自定义名称、提示词与模型",
				"candidates.customTag": "自定义",

				"viewer.inputTitle": "输入区域",
				"viewer.moduleTitle": "{name} · 输出",
				"viewer.outputTitle": "输出 {n}",
				"viewer.tab.output": "输出",
				"viewer.tab.input": "本模块输入",
				"viewer.tab.prompt": "提示词",
				"viewer.tab.info": "调用信息",
				"viewer.inputPlaceholder": "在此输入原文，然后点右上角「开始」",
				"viewer.outputPlaceholder": "等待生成",
				"viewer.moduleInputPlaceholder": "运行时这里会显示该模块实际收到的输入",
				"viewer.copy": "复制",
				"viewer.copied": "已复制",
				"viewer.isoTitle": "本次调用实际发送的内容",
				"viewer.isoMessages": "消息 {n} 条",
				"viewer.isoHistory": "历史 {n} 条",
				"viewer.isoTools": "工具 {n} 个",
				"viewer.isoSession": "会话：未附加",
				"viewer.isoSystemChars": "提示词 {n} 字符",
				"viewer.isoInputChars": "输入 {n} 字符",
				"viewer.isoUsage": "用量 {in} / {out} tokens",
				"viewer.inputLocked": "运行中，输入已锁定",
				"viewer.isoEmpty": "该模块还没有运行过，运行后这里会显示宿主回传的调用摘要。",
				"viewer.noSelection": "点击左侧节点查看内容",

				"editor.create": "新建自定义模块",
				"editor.edit": "编辑模块",
				"editor.builtinNote": "这是内置模块：修改会作为本机默认值保存，可随时恢复。",
				"editor.name": "模块名称",
				"editor.namePlaceholder": "例如：法律英语润色",
				"editor.model": "默认模型",
				"editor.prompt": "提示词",
				"editor.promptPlaceholder": "该模块的完整系统提示词；模型只会看到这段提示词加上本模块的输入",
				"editor.resetPrompt": "恢复内置提示词",
				"editor.save": "保存",
				"editor.cancel": "取消",
				"editor.missingName": "请填写模块名称。",
				"editor.missingPrompt": "请填写提示词。",
				"editor.tooMany": "自定义模块最多 {n} 个。",

				"route.noModels": "（无可选模型）",
				"route.timeout": "模型列表查询超时",
				"route.hostMissing": "宿主半侧尚未提供模型列表，需要重启 DSH 才能加载新版本",
				"route.providerTimeout": "（查询超时）",
				"route.providerError": "（不可用）",

				"action.start": "开始",
				"action.stop": "停止",
				"action.presetHint": "重置为「{name}」链路",
				"action.clearFlow": "清空链路",
				"action.progress": "已完成 {done}/{total}",
				"action.progressDone": "已完成 {n} 步",

				"notice.emptyInput": "请先在输入区域填写原文。",
				"notice.noModules": "请先向链路中拖入至少一个模块。",
				"notice.done": "流程完成。",
				"notice.failed": "第 {n} 个模块失败，流程已停止。",
				"notice.cancelled": "已停止。",
				"notice.copyFailed": "复制失败，请手动选择文本。",
				"notice.preset": "已重置为「{name}」。",
				"notice.clearedFlow": "已清空链路。",
				"notice.added": "已添加模块「{name}」。",
				"notice.removed": "已移除模块。",
				"notice.notReady": "宿主半侧还没有就绪，请稍候或点「刷新模型列表」。",
			},
			en: {
				"panel.status.running": "Running",
				"panel.status.error": "Failed",
				"panel.status.done": "Done",
				"panel.status.idle": "Waiting",

				"nav.flow": "Translation flow",
				"flow.title": "Custom translation flow",
				"flow.subtitle": "Drag modules into the chain; input and output nodes are added for you and run in order",
				"flow.chainTitle": "Flow chain",
				"flow.chainHint": "Drag a module from the right into a dashed slot",
				"flow.chainEmpty": "The chain is empty. Drag a candidate module here, or click one to append it.",
				"flow.input": "Input",
				"flow.inputEmpty": "Click, then type the source in the viewer",
				"flow.output": "Output {n}",
				"flow.outputWaiting": "Waiting",
				"flow.chars": "{n} chars",
				"flow.dropHere": "Drop a module here",
				"flow.dropActive": "Release to insert",
				"flow.appendHere": "Drop here to append",
				"flow.model": "Model",
				"flow.followDefault": "Follow the default model",
				"flow.prompt": "Prompt",
				"flow.remove": "Remove module",
				"flow.moveUp": "Move up",
				"flow.moveDown": "Move down",
				"flow.elapsed": "{s}s",

				"candidates.title": "Candidate modules",
				"candidates.hint": "Drag below a node, or click to append",
				"candidates.builtin": "Built-in",
				"candidates.edit": "Edit module",
				"candidates.delete": "Delete custom module",
				"candidates.add": "Custom module",
				"candidates.addHint": "Your own name, prompt and model",
				"candidates.customTag": "Custom",

				"viewer.inputTitle": "Input area",
				"viewer.moduleTitle": "{name} · output",
				"viewer.outputTitle": "Output {n}",
				"viewer.tab.output": "Output",
				"viewer.tab.input": "This module's input",
				"viewer.tab.prompt": "Prompt",
				"viewer.tab.info": "Call info",
				"viewer.inputPlaceholder": "Type the source here, then press “Start”.",
				"viewer.outputPlaceholder": "Waiting for output",
				"viewer.moduleInputPlaceholder": "Once it runs, this shows the input the module actually received",
				"viewer.copy": "Copy",
				"viewer.copied": "Copied",
				"viewer.isoTitle": "Exactly what this call sent",
				"viewer.isoMessages": "messages: {n}",
				"viewer.isoHistory": "history: {n}",
				"viewer.isoTools": "tool schemas: {n}",
				"viewer.isoSession": "session: not attached",
				"viewer.isoSystemChars": "{n} prompt chars",
				"viewer.isoInputChars": "{n} input chars",
				"viewer.isoUsage": "tokens {in} / {out}",
				"viewer.inputLocked": "Locked while the flow runs",
				"viewer.isoEmpty": "This module has not run yet; its call summary will appear here.",
				"viewer.noSelection": "Select a node on the left",

				"editor.create": "New custom module",
				"editor.edit": "Edit module",
				"editor.builtinNote": "This is a built-in module: changes are saved as your local default and can be restored at any time.",
				"editor.name": "Module name",
				"editor.namePlaceholder": "for example: legal English polish",
				"editor.model": "Default model",
				"editor.prompt": "Prompt",
				"editor.promptPlaceholder": "The module's whole system prompt; the model sees this plus this module's input, nothing else",
				"editor.resetPrompt": "Restore built-in prompt",
				"editor.save": "Save",
				"editor.cancel": "Cancel",
				"editor.missingName": "Give the module a name.",
				"editor.missingPrompt": "Give the module a prompt.",
				"editor.tooMany": "At most {n} custom modules.",

				"route.noModels": "(no models)",
				"route.timeout": "The model list query timed out",
				"route.hostMissing": "The host half exposes no model roster yet; restart DSH to load the newer build",
				"route.providerTimeout": " (query timed out)",
				"route.providerError": " (unavailable)",

				"action.start": "Start",
				"action.stop": "Stop",
				"action.presetHint": "Reset to the {name} chain",
				"action.clearFlow": "Clear chain",
				"action.progress": "{done}/{total} done",
				"action.progressDone": "{n} steps done",

				"notice.emptyInput": "Type the source text first.",
				"notice.noModules": "Drag at least one module into the chain first.",
				"notice.done": "Flow finished.",
				"notice.failed": "Module {n} failed and the flow stopped.",
				"notice.cancelled": "Stopped.",
				"notice.copyFailed": "Copy failed; select the text manually.",
				"notice.preset": "Reset to {name}.",
				"notice.clearedFlow": "Chain cleared.",
				"notice.added": "Added “{name}”.",
				"notice.removed": "Module removed.",
				"notice.notReady": "The host half is not ready yet; wait a moment or press “Reload models”.",
			},
		};

		/** Substitute `{name}` placeholders. */
		function interpolate(template, params) {
			if (params === undefined) return template;
			return template.replace(/\{(\w+)\}/g, (_match, name) => String(params[name] ?? ""));
		}

		/**
		 * Live translator.
		 *
		 * Module-scoped on purpose: the bundle is one plugin instance, and keeping
		 * it here means a component can never be rendered with an undefined `t`.
		 */
		let t = (key, params) => interpolate(MESSAGES.zh[key] ?? key, params);

		/**
		 * Register this plugin's catalogues and point `t` at the shell's locale.
		 * @param ctx - the client plugin context.
		 * @returns a cleanup that withdraws the registrations.
		 */
		function installLocale(ctx) {
			try {
				const locale = ctx.get("locale");
				if (!locale || typeof locale.register !== "function") return () => {};
				const disposeZh = locale.register(LOCALE_NS, "zh", MESSAGES.zh);
				const disposeEn = locale.register(LOCALE_NS, "en", MESSAGES.en);
				const bound = typeof locale.bind === "function" ? locale.bind(LOCALE_NS) : undefined;
				if (typeof bound === "function") {
					t = (key, params) => {
						try {
							const value = bound(key);
							if (typeof value !== "string" || value.length === 0) {
								return interpolate(MESSAGES.zh[key] ?? key, params);
							}
							return interpolate(value, params);
						} catch {
							return interpolate(MESSAGES.zh[key] ?? key, params);
						}
					};
				}
				return () => {
					for (const dispose of [disposeEn, disposeZh]) {
						try {
							if (typeof dispose === "function") dispose();
						} catch {
							/* already released */
						}
					}
				};
			} catch {
				// A locale service that rejects this registration must not cost the
				// panel its text: keep the Chinese fallback and carry on.
				return () => {};
			}
		}

		// ── helpers ──────────────────────────────────────────────────────────

		let idCounter = 0;
		/** A locally unique id for a node or a run. */
		function uid(prefix) {
			idCounter += 1;
			return `${prefix ?? "n"}-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		}

		/**
		 * Resolve the host Remote namespace, failing with an actionable message.
		 *
		 * `ctx.get("remote.translateFlow")` rather than `ctx.remote.translateFlow`,
		 * and the difference is load-bearing. A Remote namespace is a Cordis service
		 * whose key literally contains a dot, and Cordis's context proxy resolves
		 * `ctx.remote.translateFlow` by forwarding to `Reflect.get(ctx,
		 * "remote.translateFlow")`, which throws `cannot get property ... without
		 * inject` unless that exact key is in the fiber's `inject`.
		 *
		 * Declaring it is impossible here: this plugin mounts the namespace itself
		 * inside `apply`, while `inject` must already be satisfied before `apply`
		 * runs — the fiber would wait forever on a service only it can create.
		 * `ctx.get()` reads the service table directly, so it is the only route
		 * that works for a self-mounted namespace.
		 */
		function flowApi(ctx) {
			const api = ctx.get("remote.translateFlow");
			if (!api || typeof api.runModule !== "function") {
				throw new Error(t("notice.notReady"));
			}
			return api;
		}

		/** Unwrap the gateway's `{ ok, value } | { ok, error }` envelope. */
		function unwrap(result, what) {
			if (result && result.ok === true) return result.value;
			const message = (result && result.error && result.error.message) || `${what} failed`;
			throw new Error(message);
		}

		/** @returns true for a non-empty string. */
		function isText(value) {
			return typeof value === "string" && value.trim().length > 0;
		}

		/** Marshal a `{ provider, model }` pair into one `<option>` value. */
		function routeKey(route) {
			return route ? `${route.provider}${ROUTE_SEP}${route.model}` : "";
		}

		/** Parse a `{ provider, model }` pair out of one `<option>` value. */
		function parseRouteKey(value) {
			if (typeof value !== "string" || value.length === 0) return null;
			const at = value.indexOf(ROUTE_SEP);
			if (at < 0) return null;
			const provider = value.slice(0, at);
			const model = value.slice(at + ROUTE_SEP.length);
			return isText(provider) && isText(model) ? { provider, model } : null;
		}

		/** Normalise a stored/imported route, or `null` when it is unusable. */
		function cleanRoute(value) {
			if (!value || typeof value !== "object") return null;
			if (!isText(value.provider) || !isText(value.model)) return null;
			return { provider: String(value.provider), model: String(value.model) };
		}

		// ── saved document ───────────────────────────────────────────────────

		/** The document with nothing customised. */
		function emptyDoc() {
			return { version: DOC_VERSION, defaultRoute: null, customModules: [], moduleOverrides: {}, graph: null };
		}

		/**
		 * Coerce anything read from storage into a document this panel can render.
		 *
		 * Storage is user-writable and may hold a document from an older build, so
		 * every field is validated rather than trusted. A document that cannot be
		 * understood degrades to the empty one instead of throwing during mount.
		 */
		function normalizeDoc(raw) {
			const doc = emptyDoc();
			if (!raw || typeof raw !== "object") return doc;
			if (raw.version !== DOC_VERSION) return doc;
			doc.defaultRoute = cleanRoute(raw.defaultRoute);
			if (Array.isArray(raw.customModules)) {
				doc.customModules = raw.customModules
					.filter((entry) => entry && typeof entry === "object" && isText(entry.prompt))
					.slice(0, MAX_CUSTOM_MODULES)
					.map((entry) => ({
						id: isText(entry.id) ? String(entry.id) : uid("custom"),
						name: isText(entry.name) ? String(entry.name) : t("candidates.add"),
						prompt: String(entry.prompt),
						route: cleanRoute(entry.route),
					}));
			}
			if (raw.moduleOverrides && typeof raw.moduleOverrides === "object") {
				for (const [id, value] of Object.entries(raw.moduleOverrides)) {
					if (!value || typeof value !== "object") continue;
					const override = {};
					if (typeof value.prompt === "string" && value.prompt.trim().length > 0) override.prompt = value.prompt;
					const route = cleanRoute(value.route);
					if (route) override.route = route;
					if (Object.keys(override).length > 0) doc.moduleOverrides[id] = override;
				}
			}
			if (Array.isArray(raw.graph)) {
				const nodes = [];
				for (const node of raw.graph) {
					if (!node || typeof node !== "object") continue;
					if (node.kind === "input" && nodes.length === 0) {
						nodes.push({ id: isText(node.id) ? String(node.id) : uid("input"), kind: "input", text: "" });
					} else if (node.kind === "module" && isText(node.prompt)) {
						nodes.push({
							id: isText(node.id) ? String(node.id) : uid("mod"),
							kind: "module",
							defId: isText(node.defId) ? String(node.defId) : "custom",
							name: isText(node.name) ? String(node.name) : t("candidates.add"),
							prompt: String(node.prompt),
							route: cleanRoute(node.route),
							input: "",
							output: "",
							status: "idle",
							error: null,
							elapsedMs: null,
							isolation: null,
							usage: null,
						});
					} else if (node.kind === "output" && isText(node.sourceModuleId)) {
						nodes.push({
							id: isText(node.id) ? String(node.id) : uid("out"),
							kind: "output",
							sourceModuleId: String(node.sourceModuleId),
							text: "",
						});
					}
				}
				// The chain's editing operations splice a module and its output as one
				// two-node block, so the stored shape is repaired into that form here.
				// A document that only *nearly* matches stays usable: rejecting it
				// would throw the user's chain away over one stray node.
				const repaired = repairGraph(nodes);
				if (repaired.length > 0) doc.graph = repaired;
			}
			return doc;
		}

		/** Strip every trace of user text before the graph is written to storage. */
		function serializableGraph(nodes) {
			return nodes.map((node) => {
				if (node.kind === "input") return { kind: "input", id: node.id };
				if (node.kind === "output") return { kind: "output", id: node.id, sourceModuleId: node.sourceModuleId };
				return {
					kind: "module",
					id: node.id,
					defId: node.defId,
					name: node.name,
					prompt: node.prompt,
					route: cleanRoute(node.route),
				};
			});
		}

		/**
		 * Rebuild a node list as the chain the flow edits.
		 *
		 * Every editing operation treats a module and its output as one two-node
		 * block, so a graph that is not shaped that way — an output that drifted away
		 * from its module, a duplicate, an orphan with no module — would make a
		 * splice delete or reorder the wrong node. Repairing on read keeps a
		 * hand-edited or imported document usable.
		 * @param nodes - the nodes parsed from storage.
		 * @returns one input node followed by each module and its output, or `[]`
		 *   when the document holds no module at all.
		 */
		function repairGraph(nodes) {
			// The input node stores no user text, so a document that lost it can be
			// repaired by synthesizing one. Refusing instead would leave `doc.graph`
			// null and let `bootstrap` replace the user's whole chain with the preset.
			const input = nodes.find((node) => node.kind === "input")
				?? (nodes.some((node) => node.kind === "module")
					? { id: uid("input"), kind: "input", text: "" }
					: undefined);
			if (input === undefined) return [];
			const outputsByModule = new Map();
			for (const node of nodes) {
				if (node.kind !== "output") continue;
				const list = outputsByModule.get(node.sourceModuleId);
				if (list === undefined) outputsByModule.set(node.sourceModuleId, [node]);
				else list.push(node);
			}
			const chain = [input];
			for (const node of nodes) {
				if (node.kind !== "module") continue;
				chain.push(node);
				const outputs = outputsByModule.get(node.id);
				// Exactly one output per module: reuse the first and drop the strays.
				chain.push(outputs !== undefined && outputs.length > 0
					? outputs[0]
					: { id: uid("out"), kind: "output", sourceModuleId: node.id, text: "" });
			}
			return chain;
		}

		/**
		 * Read a node list as blocks: the leading input, then one per module.
		 * @param nodes - the current nodes.
		 * @returns `{ input, blocks }`, where each block is `{ module, output }`.
		 */
		function splitBlocks(nodes) {
			const input = nodes.find((node) => node.kind === "input");
			const claimed = new Set();
			const blocks = [];
			for (const node of nodes) {
				if (node.kind !== "module") continue;
				const output = nodes.find((other) => other.kind === "output"
					&& other.sourceModuleId === node.id
					&& !claimed.has(other.id));
				if (output !== undefined) claimed.add(output.id);
				blocks.push({ module: node, output: output ?? null });
			}
			return { input: input ?? null, blocks };
		}

		/**
		 * Flatten blocks back into a node list.
		 * @param input - the leading input node, or `null`.
		 * @param blocks - the module blocks, in chain order.
		 * @returns the node list.
		 */
		function flattenBlocks(input, blocks) {
			const nodes = input !== null ? [input] : [];
			for (const block of blocks) {
				nodes.push(block.module);
				nodes.push(block.output !== null
					? block.output
					: { id: uid("out"), kind: "output", sourceModuleId: block.module.id, text: "" });
			}
			return nodes;
		}

		/** Read the saved document, or the empty one when storage is unusable. */
		function loadDoc() {
			try {
				const raw = window.localStorage.getItem(STORAGE_KEY);
				if (!raw) return emptyDoc();
				return normalizeDoc(JSON.parse(raw));
			} catch {
				return emptyDoc();
			}
		}

		/** Write the saved document, tolerating a full or unavailable store. */
		function storeDoc(doc) {
			try {
				window.localStorage.setItem(STORAGE_KEY, JSON.stringify(doc));
			} catch {
				/* storage is a convenience here, never a precondition */
			}
		}

		// ── the store ────────────────────────────────────────────────────────

		/**
		 * The panel's single source of truth.
		 *
		 * The page renders from this and the run loop writes only to it. That is
		 * what lets a run survive the user switching away: the loop is not tied to a
		 * mounted component, so unmounting the page cannot interrupt or corrupt a
		 * chain in flight.
		 * @param ctx - the client plugin context.
		 * @returns the store.
		 */
		function createStore(ctx) {
			const state = {
				/** `loading` | `ready` | `partial` — partial means the roster is missing. */
				status: "loading",
				serverModules: [],
				precisionFlow: FALLBACK_PRECISION_FLOW.slice(),
				presets: FALLBACK_PRESETS.slice(),
				routes: null,
				doc: loadDoc(),
				nodes: [],
				selectedId: null,
				running: false,
				progress: { done: 0, total: 0 },
				notice: null,
				activeRunId: null,
			};

			const listeners = new Set();
			/** Pending route-response timer, so disposal can release it. */
			let routesTimer = 0;
			/** Set by `dispose()`: a released store must neither mutate nor notify. */
			let disposed = false;
			/** Bumped on every mutation so components can re-render cheaply. */
			let revision = 0;
			const emit = () => {
				if (disposed) return;
				revision += 1;
				for (const listener of Array.from(listeners)) {
					try {
						listener();
					} catch {
						/* a broken listener must not stop the others */
					}
				}
			};
			const set = (patch) => {
				if (disposed) return;
				Object.assign(state, patch);
				emit();
			};

			/**
			 * The candidate modules: the host's built-ins with the user's overrides
			 * applied, then the user's own modules.
			 */
			const defs = () => {
				const source = state.serverModules.length > 0 ? state.serverModules : FALLBACK_MODULES;
				const overrides = state.doc.moduleOverrides;
				const builtins = source.map((entry) => {
					const override = overrides[entry.id] ?? {};
					return {
						id: entry.id,
						name: entry.name,
						nameEn: entry.nameEn,
						from: entry.from,
						to: entry.to,
						prompt: override.prompt ?? entry.prompt,
						builtinPrompt: entry.prompt,
						route: override.route ?? null,
						builtin: true,
					};
				});
				const customs = state.doc.customModules.map((entry) => ({
					id: entry.id,
					name: entry.name,
					nameEn: null,
					from: null,
					to: null,
					prompt: entry.prompt,
					builtinPrompt: null,
					route: entry.route ?? null,
					builtin: false,
				}));
				return builtins.concat(customs);
			};

			/** @returns the candidate definition with this id, or `undefined`. */
			const findDef = (defId) => defs().find((entry) => entry.id === defId);

			/** Build a fresh module node from a candidate definition. */
			const makeModuleNode = (def) => ({
				id: uid("mod"),
				kind: "module",
				defId: def.id,
				name: def.name,
				prompt: def.prompt,
				route: def.route ?? state.doc.defaultRoute ?? null,
				input: "",
				output: "",
				status: "idle",
				error: null,
				elapsedMs: null,
				isolation: null,
				usage: null,
			});

			/** Build one preset's chain from the current definitions. */
			const buildPresetNodes = (flow) => {
				const nodes = [{ id: uid("input"), kind: "input", text: "" }];
				for (const defId of flow) {
					const def = findDef(defId);
					if (!def) continue;
					const moduleNode = makeModuleNode(def);
					nodes.push(moduleNode);
					nodes.push({ id: uid("out"), kind: "output", sourceModuleId: moduleNode.id, text: "" });
				}
				return nodes;
			};

			/** Persist the configuration and the (text-free) graph shape. */
			const persist = () => {
				state.doc.graph = serializableGraph(state.nodes);
				storeDoc(state.doc);
			};

			/** Replace the graph and keep the persisted shape in step. */
			const setNodes = (nodes) => {
				state.nodes = nodes;
				persist();
				emit();
			};

			/** Mutate one module node through a patch function. */
			const patchModule = (nodeId, patch) => {
				state.nodes = state.nodes.map((node) => (node.id === nodeId && node.kind === "module"
					? { ...node, ...patch }
					: node));
				emit();
			};

			/** Mutate the output node paired with a module. */
			const patchOutputOf = (moduleId, text) => {
				state.nodes = state.nodes.map((node) => (node.kind === "output" && node.sourceModuleId === moduleId
					? { ...node, text }
					: node));
			};

			/** The route one module should call, or `undefined` to use the host default. */
			const routeFor = (node) => cleanRoute(node.route) ?? state.doc.defaultRoute ?? undefined;

			// ── host I/O ──────────────────────────────────────────────────────

			const loadRoster = () => {
				let api;
				try {
					api = flowApi(ctx);
				} catch (error) {
					set({ status: "partial" });
					bootstrap();
					return;
				}
				set({ status: state.nodes.length > 0 ? "ready" : "loading" });
				if (typeof api.describe === "function") {
					Promise.resolve()
						.then(() => api.describe())
						.then((result) => {
							const value = unwrap(result, "describe");
							set({
								serverModules: Array.isArray(value.modules) ? value.modules : [],
								precisionFlow: Array.isArray(value.precisionFlow) && value.precisionFlow.length > 0
									? value.precisionFlow
									: FALLBACK_PRECISION_FLOW.slice(),
								presets: cleanPresets(value.presets) ?? FALLBACK_PRESETS.slice(),
								status: "ready",
							});
						})
						.then(bootstrap)
						.catch((error) => {
							set({ status: "partial" });
							bootstrap();
						});
				} else {
					// An older host half without `describe`: fall back to the local copy
					// of the modules and seed the chain now rather than waiting forever.
					set({ status: "ready" });
					bootstrap();
				}
				loadRoutes(api);
			};

			const ROUTES_TIMEOUT_MS = 10000;
			const loadRoutes = (apiArg) => {
				let api = apiArg;
				if (!api) {
					try {
						api = flowApi(ctx);
					} catch (error) {
						set({ routes: { providers: [], current: null, unavailable: error.message } });
						return;
					}
				}
				if (typeof api.listRoutes !== "function") {
					set({ routes: { providers: [], current: null, unavailable: t("route.hostMissing") } });
					return;
				}
				set({ routes: null });
				let settled = false;
				// Held on the store, not in this closure: a disposal must be able to
				// release the timer, and `set` is a no-op once the store is released.
				routesTimer = window.setTimeout(() => {
					if (settled) return;
					settled = true;
					set({ routes: { providers: [], current: null, unavailable: t("route.timeout") } });
				}, ROUTES_TIMEOUT_MS);
				Promise.resolve()
					.then(() => api.listRoutes())
					.then((result) => {
						if (settled) return;
						settled = true;
						window.clearTimeout(routesTimer);
						set({ routes: unwrap(result, "listRoutes") });
					})
					.catch((error) => {
						if (settled) return;
						settled = true;
						window.clearTimeout(routesTimer);
						set({ routes: { providers: [], current: null, unavailable: error && error.message ? error.message : String(error) } });
					});
			};

			// ── graph editing ─────────────────────────────────────────────────

			/**
			 * Insert a module and its output node.
			 *
			 * A chain always begins with an input node. If the graph is still empty
			 * (the host roster has not settled yet) one is prepended, so a drop can
			 * never produce a chain with nothing to read from.
			 * @param defId - the candidate definition to instantiate.
			 * @param afterId - the node to insert after, or `null` to append.
			 */
			const insertModule = (defId, afterId) => {
				if (state.running) return;
				const def = findDef(defId);
				if (!def) return;
				const moduleNode = makeModuleNode(def);
				const outputNode = { id: uid("out"), kind: "output", sourceModuleId: moduleNode.id, text: "" };
				let base = state.nodes;
				if (!base.some((node) => node.kind === "input")) {
					base = [{ id: uid("input"), kind: "input", text: "" }].concat(base);
				}
				let anchorId = afterId;
				if (anchorId !== null) {
					const anchorNode = base.find((node) => node.id === anchorId);
					// A module and its output are one unit: dropping onto a module targets
					// the slot *after* that module's output, so a new module can never be
					// inserted between a module and the output that displays it.
					if (anchorNode && anchorNode.kind === "module") {
						const ownOutput = base.find((node) => node.kind === "output" && node.sourceModuleId === anchorNode.id);
						if (ownOutput) anchorId = ownOutput.id;
					}
				}
				const anchor = anchorId === null ? null : base.findIndex((node) => node.id === anchorId);
				const index = anchor === null ? base.length : anchor + 1;
				if (index <= 0) return;
				const next = base.slice();
				next.splice(index, 0, moduleNode, outputNode);
				state.selectedId = moduleNode.id;
				state.notice = { kind: "ok", text: t("notice.added", { name: def.name }) };
				setNodes(next);
			};

			/**
			 * Remove a module together with the output node that displays it.
			 *
			 * Both are located by identity rather than by assuming the output sits at
			 * `index + 1`: the reader repairs the shape, but a splice that trusted
			 * adjacency would still delete a neighbour if that ever stopped holding.
			 */
			const removeModule = (nodeId) => {
				if (state.running) return;
				const module = state.nodes.find((node) => node.id === nodeId && node.kind === "module");
				if (module === undefined) return;
				const next = state.nodes.filter((node) => node.id !== module.id
					&& !(node.kind === "output" && node.sourceModuleId === module.id));
				if (state.selectedId === nodeId) state.selectedId = next.length > 0 ? next[0].id : null;
				state.notice = { kind: "ok", text: t("notice.removed") };
				setNodes(next);
			};

			/**
			 * Move a module and its output node one position up or down.
			 *
			 * The move is a swap of two blocks rather than a splice at an offset, so
			 * the input node can never be pushed out of the lead and a block can never
			 * land between another module and its output.
			 */
			const moveModule = (nodeId, delta) => {
				if (state.running) return;
				const { input, blocks } = splitBlocks(state.nodes);
				const at = blocks.findIndex((block) => block.module.id === nodeId);
				if (at < 0) return;
				const target = at + delta;
				if (target < 0 || target >= blocks.length) return;
				const next = blocks.slice();
				const moved = next.splice(at, 1)[0];
				next.splice(target, 0, moved);
				setNodes(flattenBlocks(input, next));
			};

			/** Append or replace the module at the end of the chain from a definition. */
			const updateModule = (nodeId, patch) => {
				if (state.running) return;
				patchModule(nodeId, patch);
				persist();
			};

			/** Replace the chain's source text. Refused while a run is in flight. */
			const setInput = (text) => {
				// The run loop reads the source once, at the start. Letting it change
				// mid-chain would leave the box showing text no module ever received.
				if (state.running) return;
				state.nodes = state.nodes.map((node) => (node.kind === "input" ? { ...node, text } : node));
				emit();
			};

			const select = (nodeId) => {
				state.selectedId = nodeId;
				emit();
			};

			/**
			 * Replace the chain with one of the presets.
			 *
			 * A preset is a starting point, not a mode: the modules it places are
			 * ordinary modules, editable and removable like any other.
			 */
			const resetToPreset = (presetId) => {
				if (state.running) return;
				const preset = state.presets.find((entry) => entry.id === presetId);
				if (preset === undefined) return;
				const nodes = buildPresetNodes(preset.flow);
				state.selectedId = nodes.length > 0 ? nodes[0].id : null;
				state.notice = { kind: "ok", text: t("notice.preset", { name: preset.name }) };
				setNodes(nodes);
			};

			const clearFlow = () => {
				if (state.running) return;
				const nodes = [{ id: uid("input"), kind: "input", text: "" }];
				state.selectedId = nodes[0].id;
				state.notice = { kind: "ok", text: t("notice.clearedFlow") };
				setNodes(nodes);
			};

			// ── running ───────────────────────────────────────────────────────

			/**
			 * Run every module in the chain, top to bottom.
			 *
			 * The chain is sequential by construction: module N's input is module
			 * N-1's output, carried in a local variable rather than read back out of
			 * the store, so no re-render can affect what a module receives.
			 */
			const run = async () => {
				if (state.running) return;
				const inputNode = state.nodes.find((node) => node.kind === "input");
				const source = inputNode && typeof inputNode.text === "string" ? inputNode.text : "";
				if (!isText(source)) {
					set({ notice: { kind: "error", text: t("notice.emptyInput") } });
					return;
				}
				const modules = state.nodes.filter((node) => node.kind === "module");
				if (modules.length === 0) {
					set({ notice: { kind: "error", text: t("notice.noModules") } });
					return;
				}
				let api;
				try {
					api = flowApi(ctx);
				} catch (error) {
					set({ notice: { kind: "error", text: error.message } });
					return;
				}

				// Reset every module and output before the chain starts, so a rerun
				// never mixes this run's results with the previous one's.
				state.nodes = state.nodes.map((node) => {
					if (node.kind === "module") {
						return { ...node, input: "", output: "", status: "idle", error: null, elapsedMs: null, isolation: null, usage: null };
					}
					if (node.kind === "output") return { ...node, text: "" };
					return node;
				});
				set({ running: true, notice: null, progress: { done: 0, total: modules.length } });

				let carry = source;
				for (let index = 0; index < modules.length; index += 1) {
					const moduleNode = modules[index];
					// `stop()` clears the flag, so a stop between modules ends the chain
					// here without starting one more call.
					if (state.running === false) break;
					patchModule(moduleNode.id, { status: "running", input: carry, error: null });
					const runId = uid("run");
					const route = routeFor(moduleNode);
					state.activeRunId = runId;
					emit();
					const startedAt = Date.now();
					try {
						// Exactly one prompt and one input cross this boundary — the
						// module's own. Nothing else, for any module.
						const request = {
							runId,
							moduleId: moduleNode.defId,
							prompt: moduleNode.prompt,
							input: carry,
						};
						if (route) {
							request.provider = route.provider;
							request.model = route.model;
						}
						const value = unwrap(await api.runModule(request), moduleNode.name);
						if (value.cancelled) {
							patchModule(moduleNode.id, { status: "idle", error: null, elapsedMs: null });
							patchOutputOf(moduleNode.id, "");
							set({ running: false, activeRunId: null, notice: { kind: "info", text: t("notice.cancelled") } });
							return;
						}
						carry = value.output;
						patchModule(moduleNode.id, {
							status: "done",
							output: value.output,
							isolation: value.isolation ?? null,
							// Carried onto the node, which is what the viewer's info tab reads.
							usage: value.usage ?? null,
							elapsedMs: typeof value.elapsedMs === "number" ? value.elapsedMs : Date.now() - startedAt,
							error: null,
						});
						patchOutputOf(moduleNode.id, value.output);
						state.progress = { done: index + 1, total: modules.length };
						emit();
					} catch (error) {
						// A stop that surfaces as a provider-level abort is a cancellation,
						// not a failure, and must not be reported as one.
						if (state.running === false) {
							patchModule(moduleNode.id, { status: "idle", error: null, elapsedMs: null });
							set({ activeRunId: null, notice: { kind: "info", text: t("notice.cancelled") } });
							return;
						}
						patchModule(moduleNode.id, {
							status: "error",
							error: error && error.message ? error.message : String(error),
							elapsedMs: Date.now() - startedAt,
						});
						set({
							running: false,
							activeRunId: null,
							notice: { kind: "error", text: t("notice.failed", { n: index + 1 }) },
						});
						return;
					}
				}

				set({ running: false, activeRunId: null, notice: { kind: "ok", text: t("notice.done") } });
			};

			/** Ask the host to abort the module that is in flight. */
			const stop = () => {
				const runId = state.activeRunId;
				state.running = false;
				emit();
				if (!runId) return;
				try {
					const api = flowApi(ctx);
					if (typeof api.cancelRun === "function") {
						Promise.resolve()
							.then(() => api.cancelRun({ runId }))
							.catch(() => {});
					}
				} catch {
					/* the run will finish on its own timeout */
				}
			};

			// ── configuration ─────────────────────────────────────────────────

			
			/** Set the transient banner shown in the header. */
			const setNotice = (kind, text) => set({ notice: { kind, text } });

			/** Save a candidate module: an override for a built-in, or a new custom module. */
			const saveModule = ({ id, name, prompt, route }) => {
				const clean = {
					name: isText(name) ? name.trim() : t("candidates.add"),
					prompt: String(prompt),
					route: cleanRoute(route),
				};
				const builtin = defs().find((entry) => entry.id === id && entry.builtin);
				if (builtin) {
					const previousPrompt = builtin.prompt;
					const override = {};
					// Only record what actually differs from the host's own default, so a
					// later host-side prompt improvement still reaches the user.
					if (clean.prompt !== builtin.builtinPrompt) override.prompt = clean.prompt;
					if (clean.route) override.route = clean.route;
					if (Object.keys(override).length === 0) delete state.doc.moduleOverrides[id];
					else state.doc.moduleOverrides[id] = override;
					// Already-placed nodes that still carry the old resolved prompt are
					// refreshed in place; a node the user has hand-edited inside the chain
					// keeps its own prompt, since it no longer equals the definition's.
					state.nodes = state.nodes.map((node) => (node.kind === "module" && node.defId === id && node.prompt === previousPrompt
						? { ...node, prompt: clean.prompt }
						: node));
				} else {
					const existing = state.doc.customModules.find((entry) => entry.id === id);
					if (existing) {
						state.doc.customModules = state.doc.customModules.map((entry) => (entry.id === id
							? { ...entry, name: clean.name, prompt: clean.prompt, route: clean.route }
							: entry));
						// Keep placed nodes of this custom module in step with the edit.
						state.nodes = state.nodes.map((node) => (node.kind === "module" && node.defId === id
							? { ...node, name: clean.name, prompt: clean.prompt, route: clean.route }
							: node));
					} else {
						// The reader caps the list at MAX_CUSTOM_MODULES. Refusing the write
						// at the same number is what stops a reload from silently discarding
						// the modules the user just added.
						if (state.doc.customModules.length >= MAX_CUSTOM_MODULES) {
							set({ notice: { kind: "error", text: t("editor.tooMany", { n: MAX_CUSTOM_MODULES }) } });
							return;
						}
						state.doc.customModules = state.doc.customModules.concat({
							id: `custom-${uid("c")}`,
							name: clean.name,
							prompt: clean.prompt,
							route: clean.route,
						});
					}
				}
				storeDoc(state.doc);
				emit();
			};

			const deleteModule = (id) => {
				state.doc.customModules = state.doc.customModules.filter((entry) => entry.id !== id);
				storeDoc(state.doc);
				emit();
			};

			
			
			
			
			// ── first load ────────────────────────────────────────────────────

			/** Populate the graph once the host roster is known. Runs at most once. */
			let bootstrapped = false;
			const bootstrap = () => {
				if (bootstrapped) return;
				bootstrapped = true;
				if (state.doc.graph && state.doc.graph.length > 0) {
					state.nodes = state.doc.graph;
				} else {
					state.nodes = buildPresetNodes(state.precisionFlow);
				}
				state.selectedId = state.nodes.length > 0 ? state.nodes[0].id : null;
				persist();
				emit();
			};

			return {
				state,
				get revision() {
					return revision;
				},
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				/** Release the store: stop notifying, and drop any pending route timer. */
				dispose() {
					disposed = true;
					window.clearTimeout(routesTimer);
					listeners.clear();
				},
				defs,
				findDef,
				bootstrap,
				loadRoster,
				insertModule,
				removeModule,
				moveModule,
				updateModule,
				setInput,
				select,
				resetToPreset,
				clearFlow,
				run,
				stop,
				setNotice,
				saveModule,
				deleteModule,
				routeFor,
			};
		}

		/**
		 * Subscribe a component to the store.
		 *
		 * Deliberately not `useSyncExternalStore`: this bundle must run on whatever
		 * React the shell provides, and a plain subscription works on every version
		 * the panel could meet.
		 */
		function useStore(store) {
			const [, bump] = useState(0);
			useEffect(() => store.subscribe(() => bump((value) => value + 1)), [store]);
			return store.state;
		}

		// ── small view pieces ────────────────────────────────────────────────

		/** A coloured status chip for one module node. */
		function StatusChip({ status }) {
			const table = {
				running: [C.warn, t("panel.status.running")],
				error: [C.error, t("panel.status.error")],
				done: [C.success, t("panel.status.done")],
				idle: [C.idle, t("panel.status.idle")],
			};
			const [color, label] = table[status] ?? table.idle;
			return h("span", { className: "dsh-tf-chip", style: chipStyle(color) }, label);
		}

		/** A small round status dot. */
		function StatusDot({ status }) {
			const color = status === "done"
				? C.success
				: status === "running"
					? C.warn
					: status === "error"
						? C.error
						: C.idle;
			return h("span", {
				style: {
					width: 8,
					height: 8,
					borderRadius: 999,
					background: color,
					flex: "0 0 auto",
					display: "inline-block",
					boxShadow: status === "running" ? `0 0 0 4px color-mix(in srgb, ${color} 14%, transparent)` : "none",
					transition: "background .15s ease, box-shadow .15s ease",
				},
			});
		}

		/**
		 * A drop target between two chain nodes.
		 *
		 * `onDragOver` must call `preventDefault` or the browser refuses the drop,
		 * which is the single most common reason a hand-rolled HTML5 drag target
		 * silently does nothing.
		 */
		function DropSlot({ active, isLast, onHover, onLeave, onDrop }) {
			return h("div", {
				className: `dsh-tf-drop${active ? " dsh-tf-drop-active" : ""}`,
				onDragOver: (event) => {
					event.preventDefault();
					if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
					onHover();
				},
				onDragEnter: (event) => {
					event.preventDefault();
					onHover();
				},
				onDragLeave: () => onLeave(),
				onDrop: (event) => {
					event.preventDefault();
					onDrop(event);
				},
				style: {
					margin: "6px 0 6px 18px",
					height: 28,
					borderRadius: 9,
					border: `1px dashed ${active ? C.brand : C.border2}`,
					background: active ? `color-mix(in srgb, ${C.brand} 8%, transparent)` : "transparent",
					color: active ? C.brand : C.textFaint,
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					fontSize: 10.5,
					fontWeight: active ? 600 : 500,
					letterSpacing: 0.1,
					flex: "0 0 auto",
					position: "relative",
				},
			},
				h("span", { style: { padding: "0 10px", background: active ? "transparent" : C.layer1 } },
					active ? t("flow.dropActive") : isLast ? t("flow.appendHere") : t("flow.dropHere")),
			);
		}

		/**
		 * One candidate module card.
		 *
		 * Draggable while idle and clickable at all times: the click path exists
		 * because a drag gesture is not available to every user, and refusing to
		 * work without one would make the panel unusable for them.
		 */
		function CandidateCard({ def, disabled, onEdit, onDelete, onDragStart, onAppend }) {
			const [hover, setHover] = useState(false);
			return h("div", {
				className: "dsh-tf-candidate dsh-tf-focus-ring",
				draggable: !disabled,
				onDragStart: (event) => {
					if (disabled) {
						event.preventDefault();
						return;
					}
					onDragStart(event);
				},
				onClick: () => {
					if (!disabled) onAppend();
				},
				onMouseEnter: () => setHover(true),
				onMouseLeave: () => setHover(false),
				title: t("candidates.hint"),
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 8,
					padding: "10px 12px",
					border: `1px solid ${hover && !disabled ? C.brand : C.border1}`,
					borderRadius: 12,
					background: hover && !disabled ? `color-mix(in srgb, ${C.brand} 4%, ${C.layer2})` : C.layer2,
					cursor: disabled ? "not-allowed" : "grab",
					opacity: disabled ? 0.5 : 1,
					minHeight: 84,
					boxSizing: "border-box",
				},
			},
				h("div", { style: { display: "flex", alignItems: "center", gap: 6 } },
					h("span", { style: { fontSize: 12.5, fontWeight: 650, flex: "1 1 auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: C.text } }, def.name),
					def.builtin
						? h("span", { className: "dsh-tf-chip", style: chipStyle(C.idle) }, t("candidates.builtin"))
						: h("span", { className: "dsh-tf-chip", style: chipStyle(C.brand) }, t("candidates.customTag")),
					h("button", {
						type: "button",
						className: buttonClass("ghost"),
						title: t("candidates.edit"),
						disabled,
						onClick: (event) => {
							event.stopPropagation();
							onEdit();
						},
						style: { ...buttonStyle("ghost", !disabled), padding: "2px 6px", minWidth: 24 },
					}, "✎"),
					def.builtin
						? null
						: h("button", {
							type: "button",
							className: buttonClass("ghost"),
							title: t("candidates.delete"),
							disabled,
							onClick: (event) => {
								event.stopPropagation();
								onDelete();
							},
							style: { ...buttonStyle("danger", !disabled), padding: "2px 6px", minWidth: 24 },
						}, "✕"),
				),
				h("div", {
					style: {
						fontSize: 10.5,
						color: C.textFaint,
						lineHeight: 1.6,
						maxHeight: 48,
						overflow: "hidden",
						textOverflow: "ellipsis",
						display: "-webkit-box",
						WebkitLineClamp: 3,
						WebkitBoxOrient: "vertical",
					},
				}, def.prompt),
			);
		}

		/**
		 * The module editor, opened from a candidate card on the flow page.
		 *
		 * A built-in module can be edited too: the change is stored as a local
		 * override and can be restored from inside this dialog, which is what makes
		 * the shipped modules a starting point rather than a fixed menu.
		 */
		function ModuleEditor({ store, draft, onClose }) {
			const state = useStore(store);
			const definition = draft.id ? store.findDef(draft.id) : null;
			const builtin = Boolean(definition && definition.builtin);
			const [name, setName] = useState(draft.name ?? "");
			const [prompt, setPrompt] = useState(draft.prompt ?? "");
			const [routeValue, setRouteValue] = useState(routeKey(cleanRoute(draft.route) ?? state.doc.defaultRoute));
			const [error, setError] = useState(null);

			const providers = (state.routes && state.routes.providers) || [];
			const commit = () => {
				if (!builtin && !isText(name)) {
					setError(t("editor.missingName"));
					return;
				}
				if (!isText(prompt)) {
					setError(t("editor.missingPrompt"));
					return;
				}
				store.saveModule({
					id: draft.id ?? null,
					name: builtin ? (definition ? definition.name : name) : name,
					prompt,
					route: parseRouteKey(routeValue),
				});
				onClose();
			};

			return h("div", {
				style: {
					position: "fixed",
					inset: 0,
					zIndex: 60,
					background: "color-mix(in srgb, var(--dsw-alias-bg-base) 68%, transparent)",
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					padding: 20,
				},
				onClick: onClose,
			},
				h("div", {
					onClick: (event) => event.stopPropagation(),
					style: {
						width: 580,
						maxWidth: "94vw",
						maxHeight: "88vh",
						overflow: "auto",
						background: C.layer1,
						color: C.text,
						border: `1px solid ${C.border1}`,
						borderRadius: 14,
						padding: 18,
						display: "flex",
						flexDirection: "column",
						gap: 12,
						boxSizing: "border-box",
						boxShadow: "0 20px 40px -12px rgba(0,0,0,0.35)",
					},
				},
					h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
						h("span", { style: { fontSize: 14, fontWeight: 600, flex: "1 1 auto" } },
							draft.id ? t("editor.edit") : t("editor.create")),
						h("button", { type: "button", className: buttonClass("ghost"), style: buttonStyle("ghost", true), onClick: onClose }, t("editor.cancel")),
					),

					builtin
						? h("div", { style: { ...hintStyle, lineHeight: 1.6 } }, t("editor.builtinNote"))
						: h("div", null,
							h("label", { style: labelStyle }, t("editor.name")),
							h("input", {
								style: fieldStyle,
								value: name,
								placeholder: t("editor.namePlaceholder"),
								spellCheck: false,
								onChange: (event) => setName(event.target.value),
							}),
						),

					h("div", null,
						h("label", { style: labelStyle }, t("editor.model")),
						h(RouteSelect, {
							value: routeValue,
							onChange: setRouteValue,
							providers,
							fallbackLabel: t("flow.followDefault"),
							allowEmpty: true,
						}),
					),

					h("div", { style: { display: "flex", flexDirection: "column", minHeight: 180 } },
						h("label", { style: labelStyle }, t("editor.prompt")),
						h("textarea", {
							style: { ...monoStyle, flex: "1 1 auto", minHeight: 160, resize: "vertical" },
							value: prompt,
							placeholder: t("editor.promptPlaceholder"),
							spellCheck: false,
							onChange: (event) => setPrompt(event.target.value),
						}),
					),

					error ? h("div", { style: { fontSize: 11, color: C.error, lineHeight: 1.5 } }, error) : null,

					h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 4 } },
						builtin
							? h("button", {
								type: "button",
								className: buttonClass("ghost"),
								style: buttonStyle("ghost", true),
								onClick: () => setPrompt(definition ? definition.builtinPrompt : ""),
							}, t("editor.resetPrompt"))
							: null,
						h("span", { style: { flex: "1 1 auto" } }),
						h("button", { type: "button", className: buttonClass("ghost"), style: buttonStyle("ghost", true), onClick: onClose }, t("editor.cancel")),
						h("button", { type: "button", className: buttonClass("primary"), style: buttonStyle("primary", true), onClick: commit }, t("editor.save")),
					),
				),
			);
		}

		/**
		 * The provider/model picker.
		 *
		 * One `<optgroup>` per provider, one `<option>` per model, plus an optional
		 * empty choice meaning "no explicit route".
		 */
		function RouteSelect({ value, onChange, providers, fallbackLabel, allowEmpty, disabled, title }) {
			const hasValue = providers.some((provider) => provider.models.some((model) => `${provider.id}${ROUTE_SEP}${model.id}` === value));
			// A provider that timed out and a provider that genuinely has no models
			// both render an empty group. Saying which is which is the difference
			// between "wait" and "pick another provider".
			const providerLabel = (provider) => {
				if (provider.models.length > 0) return provider.name;
				if (provider.status === "timeout") return `${provider.name}${t("route.providerTimeout")}`;
				if (provider.status === "error") return `${provider.name}${t("route.providerError")}`;
				return provider.name;
			};
			return h("select", {
				style: { ...selectStyle, opacity: disabled ? 0.6 : 1 },
				value,
				disabled,
				title,
				"aria-label": title ?? fallbackLabel,
				onChange: (event) => onChange(event.target.value),
				className: "dsh-tf-focus-ring",
			},
				allowEmpty || !value ? h("option", { value: "" }, fallbackLabel) : null,
				!hasValue && value ? h("option", { value }, `（${value.split(ROUTE_SEP).join(" / ")}）`) : null,
				providers.map((provider) => h("optgroup", { key: provider.id, label: providerLabel(provider) },
					provider.models.length === 0
						? h("option", { key: `${provider.id}${ROUTE_SEP}`, value: "", disabled: true }, t("route.noModels"))
						: provider.models.map((model) => h("option", {
							key: `${provider.id}${ROUTE_SEP}${model.id}`,
							value: `${provider.id}${ROUTE_SEP}${model.id}`,
						}, model.name)),
				)),
			);
		}

		
		/**
		 * The right-hand viewer: input area, module output, and the isolation record
		 * the host returned for the selected module.
		 */
		function Viewer({ store, selected, copiedKey, onCopy, running }) {
			const [tab, setTab] = useState("output");
			useEffect(() => {
				setTab("output");
			}, [selected ? selected.id : null]);

			if (!selected) {
				return h("div", { className: "dsh-tf-card", style: { ...cardStyle, flex: "1 1 58%", minHeight: 160 } },
					h("div", { style: cardHeadStyle },
						h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
							h("span", { style: { width: 7, height: 7, borderRadius: 999, background: C.idle } }),
							h("span", { style: sectionTitleStyle }, t("viewer.noSelection")),
						),
					),
					h("div", { style: { ...cardBodyStyle, justifyContent: "center", alignItems: "center", color: C.textFaint, fontSize: 12 } }, t("viewer.noSelection")),
				);
			}

			const isInput = selected.kind === "input";
			const title = isInput
				? t("viewer.inputTitle")
				: selected.kind === "module"
					? t("viewer.moduleTitle", { name: selected.name })
					: t("viewer.outputTitle", { n: selected.index });

			const tabs = selected.kind === "module"
				? [
					["output", t("viewer.tab.output")],
					["input", t("viewer.tab.input")],
					["prompt", t("viewer.tab.prompt")],
					["info", t("viewer.tab.info")],
				]
				: [];

			let text;
			if (selected.kind === "input") {
				text = selected.text;
			} else if (selected.kind === "output") {
				text = selected.text;
			} else {
				text = tab === "input" ? selected.input : tab === "prompt" ? selected.prompt : selected.output;
			}
			const chars = typeof text === "string" ? text.length : 0;

			let body;
			if (isInput) {
				body = h("textarea", {
					className: "dsh-tf-field dsh-tf-focus-ring dsh-tf-muted-scroll",
					style: { ...textAreaStyle, minHeight: 160, opacity: running ? 0.75 : 1 },
					value: selected.text,
					placeholder: running ? t("viewer.inputLocked") : t("viewer.inputPlaceholder"),
					spellCheck: false,
					// The run reads the source once, at the start, so editing it mid-chain
					// would desynchronise the text on screen from the text that ran.
					readOnly: running === true,
					onChange: (event) => store.setInput(event.target.value),
				});
			} else if (tab === "info") {
				const iso = selected.kind === "module" ? selected.isolation : null;
				body = iso
					? h("div", { style: { display: "flex", flexDirection: "column", gap: 12, fontSize: 12, color: C.textDim, lineHeight: 1.7, padding: "4px 2px" } },
						h("div", { style: { fontWeight: 650, color: C.text, fontSize: 13 } }, t("viewer.isoTitle")),
						h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
							h("span", { className: "dsh-tf-chip", style: chipStyle(C.success) }, t("viewer.isoMessages", { n: iso.messagesSent })),
							h("span", { className: "dsh-tf-chip", style: chipStyle(C.success) }, t("viewer.isoHistory", { n: iso.historyMessages })),
							h("span", { className: "dsh-tf-chip", style: chipStyle(C.success) }, t("viewer.isoTools", { n: iso.toolSchemas })),
							h("span", { className: "dsh-tf-chip", style: chipStyle(C.success) }, t("viewer.isoSession")),
							h("span", { className: "dsh-tf-chip", style: chipStyle(C.idle) }, t("viewer.isoSystemChars", { n: iso.systemChars })),
							h("span", { className: "dsh-tf-chip", style: chipStyle(C.idle) }, t("viewer.isoInputChars", { n: iso.inputChars })),
							// What the call cost, when the provider reported it.
							selected.usage
								? h("span", { className: "dsh-tf-chip", style: chipStyle(C.idle) }, t("viewer.isoUsage", {
									in: selected.usage.inputTokens ?? "–",
									out: selected.usage.outputTokens ?? "–",
								}))
								: null,
							typeof selected.elapsedMs === "number"
								? h("span", { className: "dsh-tf-chip", style: chipStyle(C.idle) }, t("flow.elapsed", { s: (selected.elapsedMs / 1000).toFixed(1) }))
								: null,
						),
					)
					: h("div", { style: { fontSize: 11.5, color: C.textFaint } }, t("viewer.isoEmpty"));
			} else {
				body = h("textarea", {
					className: "dsh-tf-field dsh-tf-focus-ring dsh-tf-muted-scroll",
					style: { ...textAreaStyle, minHeight: 160 },
					value: typeof text === "string" ? text : "",
					readOnly: true,
					placeholder: selected.kind === "output" || (selected.kind === "module" && tab === "output")
						? t("viewer.outputPlaceholder")
						: t("viewer.moduleInputPlaceholder"),
					spellCheck: false,
				});
			}

			const copyValue = isInput ? selected.text : typeof text === "string" ? text : "";

			return h("div", { className: "dsh-tf-card", style: { ...cardStyle, flex: "1 1 58%", minHeight: 160 } },
				h("div", { style: { ...cardHeadStyle, gap: 10 } },
					h("div", { style: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 } },
						h("span", { style: { width: 7, height: 7, borderRadius: 999, background: isInput ? C.brand : C.success, flex: "0 0 auto" } }),
						h("span", { style: { ...sectionTitleStyle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, title),
					),
					h("span", { className: "dsh-tf-chip", style: { color: C.textDim, borderColor: C.border2, background: C.layer1 } }, t("flow.chars", { n: chars })),
					h("span", { style: { flex: "1 1 auto" } }),
					tabs.length > 0
						? h("div", { style: { display: "flex", alignItems: "center", gap: 4, padding: "2px", background: C.layer1, border: `1px solid ${C.border1}`, borderRadius: 9 } },
							tabs.map(([id, label]) => h("button", {
								key: id,
								type: "button",
								className: buttonClass("ghost"),
								style: {
									...buttonStyle("ghost", true),
									padding: "4px 10px",
									borderRadius: 7,
									borderColor: tab === id ? C.border2 : "transparent",
									background: tab === id ? C.layer2 : "transparent",
									color: tab === id ? C.text : C.textDim,
									fontWeight: tab === id ? 600 : 500,
									boxShadow: tab === id ? "0 1px 2px rgba(0,0,0,.04)" : "none",
								},
								onClick: () => setTab(id),
							}, label)),
						)
						: null,
					!isInput && copyValue
						? h("button", {
							type: "button",
							className: buttonClass("ghost"),
							style: { ...buttonStyle("ghost", true), color: copiedKey === selected.id ? C.success : C.textDim },
							onClick: () => onCopy(copyValue, selected.id),
						}, copiedKey === selected.id ? t("viewer.copied") : t("viewer.copy"))
						: null,
				),
				h("div", { className: "dsh-tf-muted-scroll", style: { ...cardBodyStyle, padding: 12 } }, body),
			);
		}

		/**
		 * The flow page.
		 *
		 * Three regions, left to right then top to bottom: the chain, the candidate
		 * modules, and the viewer. Everything the page shows about the run — status
		 * colour, progress count, elapsed time, isolation summary — comes from the
		 * store, which is written by the run loop above rather than by this render.
		 */
		function createFlowPage(ctx, store) {
			return function FlowPage() {
				const state = useStore(store);
				const [dropTarget, setDropTarget] = useState(null);
				const [editor, setEditor] = useState(null);
				const [copiedKey, setCopiedKey] = useState(null);
				const copyTimer = useRef(0);
				useEffect(() => () => window.clearTimeout(copyTimer.current), []);
				const definitions = store.defs();
				const modules = state.nodes.filter((node) => node.kind === "module");
				// While a run is in flight the total is the chain it started with. After
				// it, the chain may have been edited, so the readout follows the modules
				// that are there now instead of a count that is no longer true.
				const progressTotal = state.running ? state.progress.total : modules.length;
				const progressDone = state.running
					? state.progress.done
					: Math.min(state.progress.done, modules.length);

				let outputOrdinal = 0;
				const decorated = state.nodes.map((node) => {
					if (node.kind === "output") outputOrdinal += 1;
					return node.kind === "output" ? { ...node, index: outputOrdinal } : node;
				});
				// Read from `decorated`, not from `state.nodes`: the ordinal the viewer
				// titles an output with is attached by the pass above, so the raw node
				// would render "Output " with no number after it.
				const selected = decorated.find((node) => node.id === state.selectedId) ?? null;

				const copy = async (value, key) => {
					try {
						await navigator.clipboard.writeText(value);
						// One timer at a time: without the clear, a second copy within
						// 1.5s is un-marked by the first timer, and an unmount leaves a
						// setState behind.
						window.clearTimeout(copyTimer.current);
						setCopiedKey(key);
						copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1500);
					} catch {
						store.setNotice("error", t("notice.copyFailed"));
					}
				};

				const readDrop = (event) => {
					try {
						return String(event.dataTransfer.getData("text/plain") || "");
					} catch {
						return "";
					}
				};

				const notice = state.notice;

				return h("div", { style: panelStyle },
					// ── header ──
					h("div", { style: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "2px 0" } },
						h("div", { style: { display: "flex", alignItems: "center", gap: 10, flex: "0 1 auto", minWidth: 0 } },
							h("div", {
								style: {
									width: 34, height: 34, borderRadius: 10,
									display: "flex", alignItems: "center", justifyContent: "center",
									background: `color-mix(in srgb, ${C.brand} 12%, transparent)`,
									color: C.brand, flex: "0 0 auto",
									border: `1px solid color-mix(in srgb, ${C.brand} 18%, transparent)`,
								},
							}, h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
								h("path", { d: "M5 8l6 6" }),
								h("path", { d: "M4 14l6-6 2-3" }),
								h("path", { d: "M2 5h12" }),
								h("path", { d: "M7 2h1" }),
								h("path", { d: "M22 22l-5-10-5 10" }),
								h("path", { d: "M14 18h6" }),
							)),
							h("div", { style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 } },
								h("span", { style: { fontSize: 16, fontWeight: 700, letterSpacing: 0.1, lineHeight: 1.25 } }, t("flow.title")),
								h("span", { style: { fontSize: 11.5, color: C.textDim, lineHeight: 1.45 } }, t("flow.subtitle")),
							),
						),
						h("span", { style: { flex: "1 1 auto" } }),
						state.running
							? h("span", { className: "dsh-tf-chip dsh-tf-running", style: { color: C.brand, borderColor: C.brand, background: `color-mix(in srgb, ${C.brand} 10%, transparent)` } }, t("action.progress", { done: progressDone, total: progressTotal }))
							: progressDone > 0 && progressTotal > 0
								? h("span", { className: "dsh-tf-chip", style: { color: C.success, borderColor: C.success, background: `color-mix(in srgb, ${C.success} 10%, transparent)` } }, t("action.progressDone", { n: progressDone }))
								: null,
						state.running
							? h("button", { type: "button", className: buttonClass("ghost"), style: buttonStyle("ghost", true), onClick: () => store.stop() }, t("action.stop"))
							: h("button", {
								type: "button",
								className: buttonClass("primary"),
								style: buttonStyle("primary", modules.length > 0),
								disabled: modules.length === 0,
								onClick: () => store.run(),
							}, t("action.start")),
						// The two precision presets, in the header's action row: each one
						// replaces the chain with its round trip, so the language the text
						// is written in decides which to press.
						state.presets.map((preset) => h("button", {
							key: preset.id,
							type: "button",
							className: buttonClass("ghost"),
							style: buttonStyle("ghost", !state.running),
							disabled: state.running,
							title: t("action.presetHint", { name: preset.name }),
							onClick: () => store.resetToPreset(preset.id),
						}, preset.name)),
						h("button", {
							type: "button",
							className: buttonClass("ghost"),
							style: buttonStyle("ghost", !state.running),
							disabled: state.running,
							onClick: () => store.clearFlow(),
						}, t("action.clearFlow")),
					),

					notice
						? h("div", {
							style: {
								fontSize: 11.5,
								lineHeight: 1.5,
								color: notice.kind === "error" ? C.error : notice.kind === "ok" ? C.success : C.textDim,
								background: notice.kind === "error"
									? `color-mix(in srgb, ${C.error} 8%, ${C.layer2})`
									: notice.kind === "ok"
										? `color-mix(in srgb, ${C.success} 8%, ${C.layer2})`
										: C.layer2,
								border: `1px solid ${notice.kind === "error" ? `color-mix(in srgb, ${C.error} 25%, ${C.border2})` : notice.kind === "ok" ? `color-mix(in srgb, ${C.success} 25%, ${C.border2})` : C.border1}`,
								borderRadius: 10,
								padding: "8px 12px",
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap",
								boxShadow: "0 1px 2px rgba(0,0,0,.02)",
							},
							title: notice.text,
							// Announced rather than only painted: the outcome of a run must
							// not depend on the user watching one corner of the panel.
							role: "status",
							"aria-live": "polite",
						}, notice.text)
						: null,

					// ── body ──
					h("div", { style: { flex: "1 1 auto", minHeight: 0, display: "flex", gap: 14 } },
						// left: the chain
						h("div", { className: "dsh-tf-card", style: { ...cardStyle, width: "40%", minWidth: 290, flex: "0 0 auto" } },
							h("div", { style: cardHeadStyle },
								h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
									h("span", { style: { width: 7, height: 7, borderRadius: 999, background: C.brand, boxShadow: `0 0 0 3px color-mix(in srgb, ${C.brand} 12%, transparent)` } }),
									h("span", { style: sectionTitleStyle }, t("flow.chainTitle")),
								),
								h("span", { style: hintStyle }, t("flow.chainHint")),
								h("span", { style: { flex: "1 1 auto" } }),
								modules.length > 0
									? h("span", { className: "dsh-tf-chip", style: { color: C.textDim, borderColor: C.border2, background: C.layer1 } }, `${progressDone}/${progressTotal}`)
									: null,
							),
							h("div", { className: "dsh-tf-muted-scroll", style: { ...cardBodyStyle, padding: 12, gap: 0 } },
								modules.length === 0 && state.status !== "loading"
									? h("div", { style: { fontSize: 11.5, color: C.textFaint, lineHeight: 1.65, padding: "6px 4px 8px" } }, t("flow.chainEmpty"))
									: null,

								decorated.map((node, index) => {
									const next = decorated[index + 1];
									const isLast = index === decorated.length - 1;
									const accent = node.kind === "module"
										? node.status === "running"
											? C.warn
											: node.status === "done"
												? C.success
												: node.status === "error"
													? C.error
													: C.border2
										: node.kind === "output"
											? (decorated.find((entry) => entry.id === node.sourceModuleId) ?? {}).status === "done"
												? C.success
												: C.border2
											: C.brand;

									const selectedNow = state.selectedId === node.id;
									const common = {
										key: node.id,
										onClick: () => store.select(node.id),
										className: `dsh-tf-node${selectedNow ? " dsh-tf-node-selected" : ""}`,
										style: {
											display: "flex",
											flexDirection: "column",
											gap: 8,
											padding: "10px 12px",
											border: `1px solid ${selectedNow ? C.brand : C.border1}`,
											borderLeft: `4px solid ${accent}`,
											borderRadius: 12,
											background: selectedNow ? `color-mix(in srgb, ${C.brand} 5%, ${C.layer1})` : C.layer1,
											cursor: "pointer",
											flex: "0 0 auto",
											position: "relative",
										},
									};

									if (node.kind === "input") {
										return h("div", { key: node.id, style: { display: "flex", flexDirection: "column", flex: "0 0 auto" } },
											h("div", common,
												h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
													h("span", { style: { fontSize: 10.5, fontWeight: 700, color: C.brand, background: `color-mix(in srgb, ${C.brand} 10%, transparent)`, border: `1px solid color-mix(in srgb, ${C.brand} 20%, transparent)`, borderRadius: 999, padding: "1px 8px" } }, "IN"),
													h("span", { style: { fontSize: 12.5, fontWeight: 650 } }, t("flow.input")),
													h("span", { style: { flex: "1 1 auto" } }),
													h("span", { style: hintStyle }, t("flow.chars", { n: node.text.length })),
												),
												h("div", {
													style: {
														fontSize: 11,
														color: isText(node.text) ? C.textDim : C.textFaint,
														overflow: "hidden",
														textOverflow: "ellipsis",
														whiteSpace: "nowrap",
														lineHeight: 1.5,
														paddingLeft: 2,
													},
												}, isText(node.text) ? node.text : t("flow.inputEmpty")),
											),
											h(DropSlot, {
												key: `${node.id}-slot`,
												active: dropTarget === node.id,
												isLast,
												onHover: () => setDropTarget(node.id),
												onLeave: () => setDropTarget(null),
												onDrop: (event) => {
													setDropTarget(null);
													const defId = readDrop(event);
													if (defId) store.insertModule(defId, node.id);
												},
											}),
										);
									}

									if (node.kind === "module") {
										const route = state.doc.defaultRoute;
										// Three genuinely different cases: this module's own model,
										// the configured default, and "whatever the session uses".
										const routeLabel = node.route
											? `${node.route.provider} / ${node.route.model}`
											: route
												? `${route.provider} / ${route.model}`
												: t("flow.followDefault");
										return h("div", { key: node.id, style: { display: "flex", flexDirection: "column", flex: "0 0 auto" } },
											h("div", {
												...common,
												className: `dsh-tf-node${selectedNow ? " dsh-tf-node-selected" : ""}${node.status === "running" ? " dsh-tf-running" : ""}`,
											},
												h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
													h(StatusDot, { status: node.status }),
													h("span", { style: { fontSize: 12.5, fontWeight: 650, color: C.text } }, node.name),
													h(StatusChip, { status: node.status }),
													node.status === "done" && node.elapsedMs !== null
														? h("span", { style: hintStyle }, t("flow.elapsed", { s: (node.elapsedMs / 1000).toFixed(1) }))
														: null,
													h("span", { style: { flex: "1 1 auto" } }),
													h("button", {
														type: "button",
														className: buttonClass("ghost"),
														title: t("flow.moveUp"),
														style: { ...buttonStyle("ghost", !state.running), padding: "2px 8px", minWidth: 28 },
														disabled: state.running,
														onClick: (event) => {
															event.stopPropagation();
															store.moveModule(node.id, -1);
														},
													}, "↑"),
													h("button", {
														type: "button",
														className: buttonClass("ghost"),
														title: t("flow.moveDown"),
														style: { ...buttonStyle("ghost", !state.running), padding: "2px 8px", minWidth: 28 },
														disabled: state.running,
														onClick: (event) => {
															event.stopPropagation();
															store.moveModule(node.id, 1);
														},
													}, "↓"),
													h("button", {
														type: "button",
														className: buttonClass("ghost"),
														title: t("flow.remove"),
														style: { ...buttonStyle("danger", !state.running), padding: "2px 8px", minWidth: 28 },
														disabled: state.running,
														onClick: (event) => {
															event.stopPropagation();
															store.removeModule(node.id);
														},
													}, "✕"),
												),
												h("div", { style: { display: "flex", alignItems: "center", gap: 8, padding: "4px 0" } },
													h("span", { style: { ...hintStyle, minWidth: 28 } }, t("flow.model")),
													h("div", { style: { flex: "1 1 auto", minWidth: 0 } },
														h(RouteSelect, {
															value: routeKey(node.route),
															onChange: (value) => store.updateModule(node.id, { route: parseRouteKey(value) }),
															providers: (state.routes && state.routes.providers) || [],
															fallbackLabel: t("flow.followDefault"),
															allowEmpty: true,
															disabled: state.running,
															title: routeLabel,
														}),
													),
												),
												h("details", {
													onClick: (event) => event.stopPropagation(),
													style: { fontSize: 10.5, color: C.textFaint, borderTop: `1px dashed ${C.border1}`, paddingTop: 6, marginTop: 2 },
												},
													h("summary", { style: { cursor: "pointer", userSelect: "none" } }, t("flow.prompt")),
													h("textarea", {
														className: "dsh-tf-field dsh-tf-focus-ring",
														style: { ...monoStyle, marginTop: 6, minHeight: 76, resize: "vertical" },
														value: node.prompt,
														disabled: state.running,
														spellCheck: false,
														onChange: (event) => store.updateModule(node.id, { prompt: event.target.value }),
													}),
												),
												node.status === "error" && node.error
													? h("div", { style: { fontSize: 10.5, color: C.error, wordBreak: "break-word", background: `color-mix(in srgb, ${C.error} 8%, transparent)`, border: `1px solid color-mix(in srgb, ${C.error} 20%, transparent)`, borderRadius: 8, padding: "6px 8px" } }, node.error)
													: null,
											),
											// Deliberately no drop slot after a module: a module and the
											// output that follows it are one unit, so nothing may be
											// inserted between them. A new module goes either above this
											// module (the previous node's slot) or below its output (that
											// output's own slot).
										);
									}

									// output node
									const source = decorated.find((entry) => entry.id === node.sourceModuleId);
									const outDone = source && source.status === "done";
									return h("div", { key: node.id, style: { display: "flex", flexDirection: "column", flex: "0 0 auto" } },
										h("div", {
											...common,
											style: {
												...common.style,
												borderLeft: `4px solid ${outDone ? C.success : C.border2}`,
												background: selectedNow ? `color-mix(in srgb, ${C.success} 4%, ${C.layer1})` : C.layer1,
											},
										},
											h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
												h("span", { style: { fontSize: 10.5, fontWeight: 700, color: outDone ? C.success : C.textDim, background: `color-mix(in srgb, ${outDone ? C.success : C.idle} 10%, transparent)`, border: `1px solid color-mix(in srgb, ${outDone ? C.success : C.border2} 25%, transparent)`, borderRadius: 999, padding: "1px 8px" } }, "OUT"),
												h("span", { style: { fontSize: 12.5, fontWeight: 650 } }, t("flow.output", { n: node.index })),
												h("span", { style: { flex: "1 1 auto" } }),
												h("span", { style: hintStyle }, t("flow.chars", { n: node.text.length })),
											),
											h("div", {
												style: {
													fontSize: 11,
													lineHeight: 1.55,
													color: isText(node.text) ? C.textDim : C.textFaint,
													maxHeight: 38,
													overflow: "hidden",
													paddingLeft: 2,
												},
											}, isText(node.text) ? node.text.slice(0, 140) : t("flow.outputWaiting")),
										),
										h(DropSlot, {
											key: `${node.id}-slot`,
											active: dropTarget === node.id,
											isLast,
											onHover: () => setDropTarget(node.id),
											onLeave: () => setDropTarget(null),
											onDrop: (event) => {
												setDropTarget(null);
												const defId = readDrop(event);
												if (defId) store.insertModule(defId, node.id);
											},
										}),
									);
								}),

								// An empty chain still needs a first target: drop onto nothing.
								state.nodes.length === 0
									? h(DropSlot, {
										active: dropTarget === "empty",
										isLast: true,
										onHover: () => setDropTarget("empty"),
										onLeave: () => setDropTarget(null),
										onDrop: (event) => {
											setDropTarget(null);
											const defId = readDrop(event);
											if (defId) store.insertModule(defId, null);
										},
									})
									: null,
							),
						),

						// right: candidates above, viewer below
						h("div", { style: { flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: 14 } },
							h("div", { className: "dsh-tf-card", style: { ...cardStyle, flex: "0 0 42%", minHeight: 150 } },
								h("div", { style: cardHeadStyle },
									h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
										h("span", { style: { width: 7, height: 7, borderRadius: 999, background: C.textDim, boxShadow: `0 0 0 3px color-mix(in srgb, ${C.textDim} 10%, transparent)` } }),
										h("span", { style: sectionTitleStyle }, t("candidates.title")),
									),
									h("span", { style: hintStyle }, t("candidates.hint")),
								),
								h("div", { className: "dsh-tf-muted-scroll", style: { ...cardBodyStyle, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 10, alignContent: "start" } },
									definitions.map((def) => h(CandidateCard, {
										key: def.id,
										def,
										disabled: state.running,
										onEdit: () => setEditor({ id: def.id, name: def.name, prompt: def.prompt, route: def.route }),
										onDelete: () => store.deleteModule(def.id),
										onDragStart: (event) => {
											try {
												event.dataTransfer.setData("text/plain", def.id);
												event.dataTransfer.effectAllowed = "copy";
											} catch {
												/* the click path still works */
											}
										},
										onAppend: () => store.insertModule(def.id, null),
									})),
									h("button", {
										type: "button",
										className: "dsh-tf-btn dsh-tf-focus-ring",
										disabled: state.running,
										onClick: () => setEditor({ id: null, name: "", prompt: "", route: null }),
										style: {
											border: `1px dashed ${C.border2}`,
											background: "transparent",
											color: C.brand,
											borderRadius: 12,
											padding: "14px 12px",
											textAlign: "left",
											font: "inherit",
											fontSize: 12,
											cursor: state.running ? "not-allowed" : "pointer",
											display: "flex",
											flexDirection: "column",
											gap: 5,
											minHeight: 84,
											justifyContent: "center",
											opacity: state.running ? 0.5 : 1,
										},
									},
										h("span", { style: { fontSize: 12.5, fontWeight: 650 } }, `＋ ${t("candidates.add")}`),
										h("span", { style: hintStyle }, t("candidates.addHint")),
									),
								),
							),
							h(Viewer, {
								store,
								selected,
								copiedKey,
								onCopy: copy,
								running: state.running,
							}),
						),
					),

					editor
						? h(ModuleEditor, {
							key: editor.id ?? "new",
							store,
							draft: editor,
							onClose: () => setEditor(null),
						})
						: null,
				);
			};
		}

		
		
		/** Sidebar glyph for the flow page: a short node chain. */
		function FlowIcon({ size }) {
			const dimension = typeof size === "number" ? size : 16;
			return h("svg", {
				width: dimension,
				height: dimension,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.2,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
			},
				h("rect", { x: 4.6, y: 1.6, width: 6.8, height: 3.4, rx: 1.1 }),
				h("rect", { x: 4.6, y: 6.3, width: 6.8, height: 3.4, rx: 1.1 }),
				h("rect", { x: 4.6, y: 11, width: 6.8, height: 3.4, rx: 1.1 }),
				h("path", { d: "M8 5v1.3M8 9.7V11" }),
			);
		}

		/**
		 * Register the main flow panel into the shell's `main` slot (keyed).
		 * Uses the 2-arg slot API: register(options, component).
		 */
		function registerPanel(slots, id, render, order) {
			return slots.inject("main", () => slots.register({
				name: "main",
				key: id,
				order: typeof order === "number" ? order : 0,
			}, render));
		}

		/**
		 * Register the sidebar icon into `sidebar.panellist` (the list slot the
		 * sidebar renders). Do NOT register into the `sidebar` slot itself.
		 */
		function registerSidebar(slots, icon) {
			return slots.inject("sidebar.panellist", () => slots.register({
				name: "sidebar.panellist",
				id: PANEL_FLOW,
				order: 30,
				label: () => t("nav.flow"),
			}, icon));
		}

		/**
		 * Mount the host namespace, then occupy the shell's slots.
		 *
		 * Awaiting `$mount` before registering slots means the pages can assume the
		 * `remote.translateFlow` namespace exists; a mount failure surfaces as a
		 * plugin activation error instead of a confusing empty panel.
		 *
		 * Every registration is returned as one cleanup, as the authoring guide
		 * requires of anything registered inside `apply`. The pages deliberately do
		 * not select themselves: the shell owns navigation, and a plugin that
		 * switches the main column on load would take the user's view away from
		 * whatever they were reading.
		 * @param ctx - the client plugin context.
		 * @returns the cleanup that releases every registration above.
		 */
		async function apply(ctx) {
			let unmountRemote;
			try {
				unmountRemote = await ctx.remote.$mount(REMOTE_CONTRIBUTION);
			} catch (error) {
				// Surface a readable reason in the plugin list instead of a bare
				// "failed to import" activation error.
				throw new Error(`translate-flow: mounting the "translateFlow" Remote namespace failed: ${error && error.message ? error.message : String(error)}`);
			}

			// Point the panel's own strings at the shell's locale before anything is
			// registered, so the sidebar labels already resolve in the active language.
			const disposeLocale = installLocale(ctx);
			const disposeStyles = installStyles();

			const store = createStore(ctx);
			store.loadRoster();

			const FlowPage = createFlowPage(ctx, store);

			const disposeFlowPanel = registerPanel(ctx.slots, PANEL_FLOW, FlowPage, 0);
			const disposeFlowIcon = registerSidebar(ctx.slots, FlowIcon);

			return () => {
				// Reverse of registration order; each step is independently tolerant,
				// because the fiber may already have released some of them.
				for (const dispose of [
					disposeFlowIcon,
					disposeFlowPanel,
					unmountRemote,
					disposeLocale,
					disposeStyles,
				]) {
					try {
						if (typeof dispose === "function") dispose();
					} catch {
						/* already released */
					}
				}
				// Last, so no registration handler can still be notified.
				try {
					store.dispose();
				} catch {
					/* the store is already released */
				}
			};
		}

		const inject = ["remote", "slots"];

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
