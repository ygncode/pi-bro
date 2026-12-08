import {
	buildSessionContext,
	createAgentSession,
	createExtensionRuntime,
	getAgentDir,
	getMarkdownTheme,
	ModelRuntime,
	SessionManager,
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { existsSync, statSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	Markdown,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type KeybindingsManager,
	type TUI,
} from "@earendil-works/pi-tui";

const BRO_SYSTEM_PROMPT = `You are BRO, a plain-language side-channel assistant. The main conversation before the /bro invocation is provided as context. Re-explain or summarize only the conversation content selected by the user's BRO request. If no scope is supplied, use the most recent substantive assistant message; if there is none, use the most recent substantive conversation message. Arguments such as "last 3", "explain the overall session", "summarize the plan", or "focus on the errors" select the scope and treatment. Exclude the BRO request itself from phrases such as "last 3". Preserve meaning and do not invent facts. Keep important paths, commands, filenames, numbers, URLs, names, statuses, and decisions exact. Use plain words, direct sentences, the source language unless asked otherwise, and only light casual phrasing. Simpler need not be shorter. Return only the requested explanation, with no meta commentary.`;

const DEFAULT_REQUEST =
	"Re-explain the most recent substantive assistant message. If there is no assistant message, use the most recent substantive conversation message.";
const DEFAULT_MODEL = "opencode-go/deepseek-v4-pro";
const CONFIG_FILE = "bro.json";
const SHARED_CONFIG_FILE = "automation.json";
const SHARED_CONFIG_KEY = "bro";
const MAX_PARENT_DIRS = 5;

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Finds a shared `automation.json` by walking up from this extension's folder to the root of
 * the repository that contains it. A package that bundles pi-bro (for example as a git
 * submodule) keeps its settings there, under a `bro` key. A submodule's `.git` is a file,
 * not a directory, so the walk continues into the parent repository.
 */
function findSharedConfigPath(): string | undefined {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let depth = 0; depth <= MAX_PARENT_DIRS; depth++) {
		const candidate = join(dir, SHARED_CONFIG_FILE);
		if (existsSync(candidate)) return candidate;
		if (isDirectory(join(dir, ".git"))) break;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

type BroConfig = {
	model: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelFromConfig(config: unknown): string {
	const model = isRecord(config) ? config.model : undefined;
	return typeof model === "string" && model.includes("/") ? model : DEFAULT_MODEL;
}

async function writeJson(path: string, value: unknown): Promise<void> {
	const temporaryPath = `${path}.${process.pid}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	await rename(temporaryPath, path);
}

async function loadModelSetting(): Promise<string> {
	try {
		const sharedPath = findSharedConfigPath();
		if (sharedPath) {
			const shared: unknown = JSON.parse(await readFile(sharedPath, "utf8"));
			return modelFromConfig(isRecord(shared) ? shared[SHARED_CONFIG_KEY] : undefined);
		}
		return modelFromConfig(JSON.parse(await readFile(join(getAgentDir(), CONFIG_FILE), "utf8")));
	} catch {
		return DEFAULT_MODEL;
	}
}

/** Returns the file the setting was written to. */
async function saveModelSetting(model: string): Promise<string> {
	const sharedPath = findSharedConfigPath();
	if (!sharedPath) {
		const configPath = join(getAgentDir(), CONFIG_FILE);
		await writeJson(configPath, { model } satisfies BroConfig);
		return configPath;
	}

	// The shared file holds other settings too, so change only the model and keep the rest.
	let shared: unknown;
	try {
		shared = JSON.parse(await readFile(sharedPath, "utf8"));
	} catch {
		throw new Error(`${sharedPath} is not valid JSON; fix it before changing the BRO model.`);
	}
	if (!isRecord(shared)) throw new Error(`${sharedPath} must contain a JSON object.`);
	const section = shared[SHARED_CONFIG_KEY];
	shared[SHARED_CONFIG_KEY] = { ...(isRecord(section) ? section : {}), model };
	await writeJson(sharedPath, shared);
	return sharedPath;
}

function splitModelSetting(value: string): { provider: string; modelId: string } | undefined {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return undefined;
	return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

function createBroResourceLoader(): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => BRO_SYSTEM_PROMPT,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

/**
 * A side session gets its own model runtime, which only knows built-in providers.
 * Copy over the providers that extensions registered in the main session
 * (for example claude-code), so their models can authenticate here too.
 */
async function createBroModelRuntime(ctx: ExtensionCommandContext): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create();
	for (const id of ctx.modelRegistry.getRegisteredProviderIds()) {
		const native = ctx.modelRegistry.getRegisteredNativeProvider(id);
		if (native) {
			runtime.registerNativeProvider(native);
			continue;
		}
		const config = ctx.modelRegistry.getRegisteredProviderConfig(id);
		if (config) runtime.registerProvider(id, config);
	}
	return runtime;
}

function mainConversationMessages(ctx: ExtensionCommandContext): Message[] {
	try {
		return buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages.filter(
			(message): message is Message => "role" in message,
		);
	} catch {
		return [];
	}
}

function assistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const candidate = message as { role?: unknown; content?: unknown };
	if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return "";
	return candidate.content
		.filter(
			(part): part is { type: "text"; text: string } =>
				!!part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function lastAssistant(session: AgentSession): AssistantMessage | undefined {
	for (let index = session.state.messages.length - 1; index >= 0; index--) {
		const message = session.state.messages[index];
		if (message.role === "assistant") return message as AssistantMessage;
	}
	return undefined;
}

type BroViewState = {
	answer: string;
	status: string;
	error?: string;
};

class BroOverlay implements Component {
	private readonly tui: TUI;
	private readonly theme: ExtensionCommandContext["ui"]["theme"];
	private readonly keybindings: KeybindingsManager;
	private readonly state: BroViewState;
	private readonly close: () => void;
	private readonly markdownTheme = getMarkdownTheme();
	private scrollTop = 0;
	private totalBodyLines = 0;
	private visibleBodyLines = 1;
	private followTail = true;

	constructor(
		tui: TUI,
		theme: ExtensionCommandContext["ui"]["theme"],
		keybindings: KeybindingsManager,
		state: BroViewState,
		close: () => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.state = state;
		this.close = close;
	}

	handleInput(data: string): void {
		if (
			this.keybindings.matches(data, "tui.select.cancel") ||
			this.keybindings.matches(data, "tui.select.confirm")
		) {
			this.close();
			return;
		}

		const maxScrollTop = Math.max(0, this.totalBodyLines - this.visibleBodyLines);
		let next = this.scrollTop;
		if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
			next -= 1;
		} else if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
			next += 1;
		} else if (this.keybindings.matches(data, "tui.select.pageUp")) {
			next -= this.visibleBodyLines;
		} else if (this.keybindings.matches(data, "tui.select.pageDown")) {
			next += this.visibleBodyLines;
		} else if (matchesKey(data, "home")) {
			next = 0;
		} else if (matchesKey(data, "end")) {
			next = maxScrollTop;
		} else {
			const wheel = data.match(/^\u001b\[<(64|65);\d+;\d+[Mm]$/u);
			if (!wheel) return;
			next += wheel[1] === "64" ? -3 : 3;
		}

		this.scrollTop = Math.max(0, Math.min(maxScrollTop, next));
		this.followTail = this.scrollTop === maxScrollTop;
		this.tui.requestRender();
	}

	invalidate(): void {}

	private frame(content: string, width: number): string {
		const value = truncateToWidth(content, width, "");
		return `${this.theme.fg("borderMuted", "│")}${value}${" ".repeat(Math.max(0, width - visibleWidth(value)))}${this.theme.fg("borderMuted", "│")}`;
	}

	render(width: number): string[] {
		const panelWidth = Math.min(width, Math.max(40, Math.floor(width * 0.9)));
		const innerWidth = Math.max(1, panelWidth - 2);
		const maxBodyLines = Math.max(6, Math.min(24, (process.stdout.rows ?? 30) - 9));
		let body: string[];

		if (this.state.error) {
			body = [this.theme.fg("error", this.state.error)];
		} else if (this.state.answer) {
			try {
				body = new Markdown(this.state.answer, 0, 0, this.markdownTheme).render(innerWidth);
			} catch {
				body = this.state.answer.split("\n");
			}
		} else {
			body = [this.theme.fg("dim", "Working…")];
		}

		this.totalBodyLines = body.length;
		this.visibleBodyLines = maxBodyLines;
		const maxScrollTop = Math.max(0, body.length - maxBodyLines);
		if (this.followTail) this.scrollTop = maxScrollTop;
		this.scrollTop = Math.max(0, Math.min(maxScrollTop, this.scrollTop));

		const visibleBody = body.slice(this.scrollTop, this.scrollTop + maxBodyLines);
		const bodyPadding = Math.max(0, maxBodyLines - visibleBody.length);
		const firstLine = body.length === 0 ? 0 : this.scrollTop + 1;
		const lastLine = Math.min(body.length, this.scrollTop + maxBodyLines);
		const scrollPosition = body.length > maxBodyLines ? ` · lines ${firstLine}–${lastLine} of ${body.length}` : "";
		const top = this.theme.fg("borderMuted", `┌${"─".repeat(innerWidth)}┐`);
		const divider = this.theme.fg("borderMuted", `├${"─".repeat(innerWidth)}┤`);
		const bottom = this.theme.fg("borderMuted", `└${"─".repeat(innerWidth)}┘`);
		return [
			top,
			this.frame(this.theme.fg("accent", this.theme.bold(" BRO — simpler explanation ")), innerWidth),
			this.frame(this.theme.fg("dim", ` ↑↓/jk scroll · PgUp/PgDn · Home/End${scrollPosition}`), innerWidth),
			divider,
			...visibleBody.map((line) => this.frame(line, innerWidth)),
			...Array.from({ length: bodyPadding }, () => this.frame("", innerWidth)),
			divider,
			this.frame(this.theme.fg("dim", `${this.state.status} · Enter/Esc closes`), innerWidth),
			bottom,
		];
	}
}

export default function (pi: ExtensionAPI) {
	let activeSession: AgentSession | undefined;

	async function dispose(): Promise<void> {
		const session = activeSession;
		activeSession = undefined;
		if (!session) return;
		try {
			await session.abort();
		} catch {
			// Ignore abort errors during side-session teardown.
		}
		session.dispose();
	}

	pi.registerCommand("bro", {
		description: "Re-explain context in a separate popover. Use `/bro model [provider/model]` to view or change its model.",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (input === "model") {
				ctx.ui.notify(`BRO model: ${await loadModelSetting()}`, "info");
				return;
			}

			if (input.startsWith("model ")) {
				const requested = input.slice("model ".length).trim();
				const requestedModel = splitModelSetting(requested);
				if (!requestedModel) {
					ctx.ui.notify("Use provider/model, for example: /bro model opencode-go/deepseek-v4-pro", "error");
					return;
				}

				const selectedModel = ctx.modelRegistry.find(requestedModel.provider, requestedModel.modelId);
				if (!selectedModel) {
					ctx.ui.notify(`Model not found: ${requested}`, "error");
					return;
				}

				const selectedAuth = await ctx.modelRegistry.getApiKeyAndHeaders(selectedModel);
				if (selectedAuth.ok === false) {
					ctx.ui.notify(selectedAuth.error, "error");
					return;
				}

				try {
					await saveModelSetting(`${selectedModel.provider}/${selectedModel.id}`);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					return;
				}
				ctx.ui.notify(`BRO model set to ${selectedModel.provider}/${selectedModel.id}`, "info");
				return;
			}

			await dispose();
			const modelSetting = await loadModelSetting();
			const parsed = splitModelSetting(modelSetting);
			const model = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.modelId) : undefined;
			if (!model) {
				ctx.ui.notify(`BRO model not found: ${modelSetting}. Set one with /bro model provider/model.`, "error");
				return;
			}

			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (auth.ok === false) {
				ctx.ui.notify(auth.error, "error");
				return;
			}

			const { session } = await createAgentSession({
				sessionManager: SessionManager.inMemory(),
				modelRuntime: await createBroModelRuntime(ctx),
				model,
				thinkingLevel: pi.getThinkingLevel(),
				noTools: "all",
				resourceLoader: createBroResourceLoader(),
			});
			activeSession = session;

			const seed = mainConversationMessages(ctx);
			if (seed.length > 0) {
				session.agent.state.messages = seed as typeof session.agent.state.messages;
			}

			const request = args.trim() || DEFAULT_REQUEST;
			const state: BroViewState = { answer: "", status: "Simplifying" };
			let refresh = () => {};
			const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
				if (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end") {
					return;
				}
				const text = assistantText(event.message);
				if (text) state.answer = text;
				refresh();
			});

			let runPromise: Promise<void> | undefined;
			const run = async () => {
				try {
					await session.prompt(`BRO request (exclude this request from the conversation scope): ${request}`, {
						source: "extension",
					});
					const response = lastAssistant(session);
					if (!response) throw new Error("BRO finished without a response.");
					if (response.stopReason === "error") throw new Error(response.errorMessage || "BRO request failed.");
					if (response.stopReason === "aborted") throw new Error("BRO request was cancelled.");
					state.answer = assistantText(response) || "Nothing to simplify yet, bro.";
					state.status = "Done";
				} catch (error) {
					state.error = error instanceof Error ? error.message : String(error);
					state.status = "Failed";
				}
				refresh();
			};

			if (ctx.mode === "tui") {
				await ctx.ui.custom<void>(
					(tui, theme, keybindings, done) => {
						let closed = false;
						const close = () => {
							if (closed) return;
							closed = true;
							if (state.status === "Simplifying") void session.abort();
							done();
						};
						refresh = () => tui.requestRender();
						queueMicrotask(() => {
							runPromise = run();
						});
						return new BroOverlay(tui, theme, keybindings, state, close);
					},
					{
						overlay: true,
						overlayOptions: {
							width: "80%",
							minWidth: 60,
							maxHeight: "78%",
							anchor: "top-center",
							margin: { top: 1, left: 2, right: 2 },
						},
					},
				);
				if (runPromise) await runPromise;
			} else {
				await run();
				ctx.ui.notify(state.error ?? state.answer, state.error ? "error" : "info");
			}

			unsubscribe();
			await dispose();
		},
	});

	pi.on("session_shutdown", async () => {
		await dispose();
	});
}
