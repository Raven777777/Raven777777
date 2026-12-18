/**
 * minipi — minimal pi mode.
 *
 * /minipi on   -> only the `powershell` tool is active and the whole system prompt is
 *                 replaced by this directory's AGENT.md + TOOL.md.
 * /minipi off  -> the tool set from before comes back.
 * --minipi     -> start with minipi on.
 *
 * The tool is pi's own PowerShell tool definition, so it keeps streaming output, the
 * truncated-output temp file, the process-tree kill and the built-in renderer. minipi
 * adds a UTF-8/plain-text prelude, a per-call `cwd` and a timeout in seconds.
 *
 * shortcut: pi has no runtime "unload extension" API, so other extensions keep their
 * event handlers loaded. minipi removes their tools and prompt space.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	PowerShellOperations,
	PowerShellToolDetails,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	createLocalPowerShellOperations,
	createPowerShellToolDefinition,
	getPowerShellConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const STATE_TYPE = "minipi-state";
const TOOL_NAME = "powershell";
const STATUS_KEY = "minipi";
const FLAG_NAME = "minipi";
const MAX_TIMEOUT_SECONDS = 2_147_483;
const PROMPT_FILES = ["AGENT.md", "TOOL.md"] as const;
const FALLBACK_TOOLS = ["read", "bash", "edit", "write"];

/**
 * Runs before every command: UTF-8 output without a BOM and plain text only, so the
 * model neither mangles Chinese paths and logs nor pays for ANSI colour or progress
 * bars. Each line tolerates older shells.
 */
const PRELUDE = [
	"try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}",
	"try { $OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}",
	"try { if ($PSVersionTable.PSVersion.Major -ge 7) { $PSStyle.OutputRendering = 'PlainText' } } catch {}",
	"try { $ProgressPreference = 'SilentlyContinue' } catch {}",
].join("\n");

/**
 * `using namespace` and `param()` must open a script, so a command that starts with one
 * runs without the prelude and without pi's own UTF-8 prefix.
 */
const LEADING_STATEMENT = /^\s*(?:using\s+namespace\b|param\s*\()/i;

function withPrelude(command: string): string {
	return LEADING_STATEMENT.test(command) ? command : `${PRELUDE}\n${command}`;
}

interface MinipiState {
	enabled: boolean;
	/**
	 * Tool set to bring back when minipi is off. It is kept in the state entry while off
	 * as well: the transcript records the tools a run declared, so a session that ran
	 * while minipi was on is resumed with `powershell` only and still needs unlocking.
	 */
	savedTools?: string[];
}

interface ShellInfo {
	/** The executable pi will run. */
	path: string;
	/** false when only Windows PowerShell 5.1 is available. */
	pwsh7: boolean;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

let shellLookup: ShellInfo | undefined;

/** Look up the shell pi would run, without starting a process. Successes are cached. */
function detectShell(): ShellInfo | { error: string } {
	if (shellLookup) return shellLookup;
	const detected = detectShellUncached();
	if (!("error" in detected)) shellLookup = detected;
	return detected;
}

function detectShellUncached(): ShellInfo | { error: string } {
	if (process.platform !== "win32") {
		const pwsh = findPwsh();
		return pwsh
			? { path: pwsh, pwsh7: true }
			: { error: "pwsh 7 not found on PATH. Install PowerShell 7 or add pwsh to PATH." };
	}
	try {
		const { shell } = getPowerShellConfig();
		return { path: shell, pwsh7: /^pwsh(\.exe)?$/i.test(basename(shell)) };
	} catch (error) {
		return { error: errorMessage(error) };
	}
}

let pwshLookup: string | undefined;
let pwshSearched = false;

function findPwsh(): string | undefined {
	if (pwshSearched) return pwshLookup;
	pwshSearched = true;
	const pathValue = process.env.PATH ?? "";
	for (const dir of pathValue.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, process.platform === "win32" ? "pwsh.exe" : "pwsh");
		try {
			accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
			pwshLookup = candidate;
			return pwshLookup;
		} catch {
			// Keep looking.
		}
	}
	return undefined;
}

function shellLabel(shell: ShellInfo | undefined): string {
	return shell?.pwsh7 === false ? "Windows PowerShell 5.1" : "pwsh";
}

let promptCache: { key: string; text: string } | undefined;

/**
 * AGENT.md + TOOL.md. Cached, but re-read when either file changes on disk, so editing
 * the prompt and sending the next message is enough to see the effect. If a reload fails
 * after a good load, the last good prompt is kept instead of leaking pi's full default
 * prompt into minipi mode.
 */
function loadPrompt(allowStale = true): string {
	try {
		const key = PROMPT_FILES.map((file) => {
			const stat = statSync(join(EXT_DIR, file));
			return `${file}:${stat.mtimeMs}:${stat.size}`;
		}).join("|");
		if (promptCache?.key === key) return promptCache.text;
		const parts = PROMPT_FILES.map((file) =>
			readFileSync(join(EXT_DIR, file), "utf8")
				.replace(/^\uFEFF/, "")
				.trim(),
		);
		if (parts.some((part) => part.length === 0)) {
			throw new Error("AGENT.md and TOOL.md must not be empty");
		}
		promptCache = { key, text: parts.join("\n\n---\n\n") };
		return promptCache.text;
	} catch (error) {
		if (allowStale && promptCache) return promptCache.text;
		throw new Error(`cannot load ${PROMPT_FILES.join(" + ")}: ${errorMessage(error)}`);
	}
}

const parameters = Type.Object({
	command: Type.String({ description: "PowerShell command or multiline script" }),
	cwd: Type.Optional(
		Type.String({
			description:
				"Directory for this call: absolute, relative to the session directory, or ~. A missing directory stops before the command runs.",
		}),
	),
	timeout: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: MAX_TIMEOUT_SECONDS,
			description: "Seconds before the process tree is killed (optional, no default)",
		}),
	),
});

function resolveCallCwd(input: string | undefined, sessionCwd: string): string | undefined {
	const raw = input?.trim();
	if (!raw) return undefined;
	const expanded =
		raw === "~" ? homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? join(homedir(), raw.slice(2)) : raw;
	return resolve(sessionCwd, expanded);
}

function normalizeToolNames(names: readonly string[] | undefined): string[] | undefined {
	if (!names) return undefined;
	const cleaned = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
	return cleaned.length > 0 ? cleaned : undefined;
}

function parseState(data: unknown): MinipiState | undefined {
	if (!data || typeof data !== "object") return undefined;
	const record = data as Record<string, unknown>;
	if (typeof record.enabled !== "boolean") return undefined;
	const savedTools = Array.isArray(record.savedTools)
		? normalizeToolNames(record.savedTools.filter((name): name is string => typeof name === "string"))
		: undefined;
	return { enabled: record.enabled, savedTools };
}

function assertDirectory(cwd: string): void {
	let info: ReturnType<typeof statSync>;
	try {
		info = statSync(cwd);
	} catch {
		throw new Error(`Working directory does not exist: ${cwd}\nCannot execute PowerShell commands.`);
	}
	if (!info.isDirectory()) {
		throw new Error(`Working directory is not a directory: ${cwd}\nCannot execute PowerShell commands.`);
	}
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	const timeoutMs = timeout * 1000;
	if (timeoutMs > 2_147_483_647) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

function killUnixProcessTree(pid: number): void {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already dead.
		}
	}
}

/** Wait for exit without hanging on a detached descendant holding stdout/stderr open. */
function waitForChildProcess(child: ReturnType<typeof spawn>): Promise<number | null> {
	return new Promise((resolvePromise, rejectPromise) => {
		let settled = false;
		let exited = false;
		let exitCode: number | null = null;
		let postExitTimer: NodeJS.Timeout | undefined;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;

		const cleanup = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
			child.removeListener("close", onClose);
			child.stdout?.removeListener("end", onStdoutEnd);
			child.stderr?.removeListener("end", onStderrEnd);
			child.stdout?.removeListener("data", onIdleData);
			child.stderr?.removeListener("data", onIdleData);
		};
		const finalize = (code: number | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolvePromise(code);
		};
		const maybeFinalizeAfterExit = () => {
			if (exited && !settled && stdoutEnded && stderrEnded) finalize(exitCode);
		};
		const armIdleTimer = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			postExitTimer = setTimeout(() => finalize(exitCode), 100);
		};
		const onIdleData = () => {
			if (exited && !settled) armIdleTimer();
		};
		const onStdoutEnd = () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		};
		const onStderrEnd = () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		};
		const onError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectPromise(error);
		};
		const onExit = (code: number | null) => {
			exited = true;
			exitCode = code;
			maybeFinalizeAfterExit();
			if (!settled) armIdleTimer();
		};
		const onClose = (code: number | null) => finalize(code);

		child.stdout?.once("end", onStdoutEnd);
		child.stderr?.once("end", onStderrEnd);
		child.stdout?.on("data", onIdleData);
		child.stderr?.on("data", onIdleData);
		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);
	});
}

/**
 * Windows PowerShell 5.1 turns redirected native stderr into error records and sets `$?`
 * to false, so `git push 2>&1 | Select-Object -Last 3` exits 1 although git exited 0.
 * Exit 0 when the last failure is only such a record and the native command exited 0.
 * The lone `;` keeps an unfinished last statement, such as `Get-ChildItem |`, a parse
 * error instead of continuing into the suffix and running it.
 */
const LEGACY_EXIT_SUFFIX =
	'\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';

/** The executable and arguments pi uses for PowerShell, on either platform. */
function resolveShellTarget(): { shell: string; args: string[]; legacy51: boolean } {
	if (process.platform === "win32") {
		const { shell, args } = getPowerShellConfig();
		return { shell, args, legacy51: !/^pwsh(\.exe)?$/i.test(basename(shell)) };
	}
	const shell = findPwsh();
	if (!shell) throw new Error("pwsh 7 not found on PATH.");
	return { shell, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"], legacy51: false };
}

/** Kill a process and everything it started. */
function killProcessTree(pid: number): void {
	if (process.platform !== "win32") {
		killUnixProcessTree(pid);
		return;
	}
	const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
	try {
		const killer = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		});
		killer.once("error", () => {});
	} catch {
		// The child is already gone.
	}
}

/**
 * Runs a command with nothing in front of it: no UTF-8 prefix and no prelude, so a script
 * that must open with `param()` or `using namespace` still parses. It is also the only
 * path on non-Windows, where pi's built-in PowerShell operations refuse to start.
 */
function createRawPowerShellOperations(): PowerShellOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) throw new Error("aborted");
			assertDirectory(cwd);
			const target = resolveShellTarget();
			// A final backtick would continue the last line into the suffix.
			const body = target.legacy51 && !command.endsWith("`") ? `${command}${LEGACY_EXIT_SUFFIX}` : command;
			const child = spawn(target.shell, [...target.args, body], {
				cwd,
				detached: process.platform !== "win32",
				env: env ?? process.env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			let timedOut = false;
			let timeoutHandle: NodeJS.Timeout | undefined;
			const kill = () => {
				if (child.pid) killProcessTree(child.pid);
			};
			child.stdout?.on("data", onData);
			child.stderr?.on("data", onData);
			if (timeoutMs !== undefined) {
				timeoutHandle = setTimeout(() => {
					timedOut = true;
					kill();
				}, timeoutMs);
			}
			if (signal) {
				if (signal.aborted) kill();
				else signal.addEventListener("abort", kill, { once: true });
			}
			try {
				const exitCode = await waitForChildProcess(child);
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				const signalCode = child.signalCode;
				const resolvedExitCode =
					exitCode ??
					(signalCode ? 128 + ((osConstants.signals as Record<string, number>)[signalCode] ?? 0) : 1);
				return { exitCode: resolvedExitCode };
			} finally {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				signal?.removeEventListener("abort", kill);
			}
		},
	};
}

const rawOperations = createRawPowerShellOperations();
/** pi's Windows operations add their own UTF-8 prefix, which `param()`/`using` scripts cannot take. */
const primaryOperations = process.platform === "win32" ? createLocalPowerShellOperations() : rawOperations;

const baseTool = createPowerShellToolDefinition(process.cwd(), {
	operations: {
		exec: (command, cwd, options) =>
			(LEADING_STATEMENT.test(command) ? rawOperations : primaryOperations).exec(command, cwd, options),
	},
	spawnHook: ({ command, cwd, env }) => ({ command: withPrelude(command), cwd, env }),
});

/** A view of the extension context whose `cwd` is the directory for this call. */
function withCwd(ctx: ExtensionToolContext, cwd: string): ExtensionToolContext {
	const descriptors = Object.getOwnPropertyDescriptors(ctx);
	descriptors.cwd = { value: cwd, enumerable: true, configurable: true, writable: false };
	return Object.defineProperties({}, descriptors) as ExtensionToolContext;
}

export default function minipi(pi: ExtensionAPI) {
	let enabled = false;
	/** Tool set to bring back when minipi turns off; also what a later resume unlocks with. */
	let savedTools: string[] | undefined;
	let shell: ShellInfo | undefined;

	const setStatus = (ctx: ExtensionContext, text: string | undefined) => ctx.ui.setStatus(STATUS_KEY, text);
	const showEnabled = (ctx: ExtensionContext) =>
		setStatus(ctx, ctx.ui.theme.fg("warning", `⚡ minipi · ${shell?.pwsh7 === false ? "PS5.1" : "pwsh"}`));
	const persist = () => pi.appendEntry<MinipiState>(STATE_TYPE, { enabled, savedTools });
	const promptFor = (ctx: ExtensionContext) =>
		`${loadPrompt()}\n\nWorking directory: ${ctx.cwd}\nShell: ${shellLabel(shell)} — fresh process per call`;
	const promptStatus = () => {
		try {
			const bytes = Buffer.byteLength(loadPrompt(), "utf8");
			return `${PROMPT_FILES.join(" + ")} (${(bytes / 1024).toFixed(1)} KB)`;
		} catch (error) {
			return `unavailable (${errorMessage(error)})`;
		}
	};

	const registeredTools = () => new Set(pi.getAllTools().map((tool) => tool.name));
	/** true when the live loadout is exactly minipi's lock. */
	const locked = () => {
		const active = pi.getActiveTools();
		return active.length === 1 && active[0] === TOOL_NAME;
	};

	/** Bring back a tool set, ignoring names pi does not know. Never empties the loadout. */
	const restoreTools = (restoreTo?: readonly string[]) => {
		const existing = registeredTools();
		const candidates = [restoreTo ?? savedTools ?? [], FALLBACK_TOOLS];
		for (const candidate of candidates) {
			const names = [...new Set(candidate.filter((name) => existing.has(name)))];
			if (names.length > 0) {
				pi.setActiveTools(names);
				return;
			}
		}
	};

	/** Turn minipi on. Returns false and notifies when the mode would be unusable. */
	const activate = (ctx: ExtensionContext, previousTools: string[] | undefined, persistState: boolean) => {
		try {
			loadPrompt(false);
		} catch (error) {
			ctx.ui.notify(`minipi: ${errorMessage(error)}`, "error");
			return false;
		}
		const detected = detectShell();
		if ("error" in detected) {
			ctx.ui.notify(`minipi: ${detected.error}`, "error");
			return false;
		}
		if (!registeredTools().has(TOOL_NAME)) {
			ctx.ui.notify(`minipi: the ${TOOL_NAME} tool is not available in this session`, "error");
			return false;
		}
		shell = detected;
		if (!detected.pwsh7) ctx.ui.notify(`minipi: pwsh 7 not found, using ${shellLabel(shell)}`, "warning");
		// Only a fresh turn-on (or a branch that carries its own set) may record a new
		// restore list; re-locking an already locked session must not save the lock itself.
		if (!enabled || previousTools !== undefined) {
			savedTools = normalizeToolNames(previousTools ?? pi.getActiveTools()) ?? FALLBACK_TOOLS;
		}
		enabled = true;
		pi.setActiveTools([TOOL_NAME]);
		showEnabled(ctx);
		if (persistState) persist();
		return true;
	};

	/**
	 * Turn minipi off. Also unlocks a session that is not enabled but still carries the
	 * lock: the transcript restores the tools a run declared, so a session that ran while
	 * minipi was on is resumed with `powershell` only, and a failed `/minipi on` leaves it
	 * that way.
	 */
	const deactivate = (ctx: ExtensionContext, persistState: boolean) => {
		const wasLocked = enabled || locked();
		enabled = false;
		if (wasLocked) restoreTools();
		setStatus(ctx, undefined);
		if (persistState) persist();
	};

	/** Rebuild the mode from the active session branch (startup, resume, /tree). */
	const applyState = (ctx: ExtensionContext) => {
		let state: MinipiState | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE_TYPE) {
				state = parseState(entry.data);
			}
		}
		if (state?.enabled && activate(ctx, state.savedTools, false)) return;
		// Not enabled on this branch: keep the branch's restore list and make sure the
		// session is not left on the lock.
		savedTools = state?.savedTools ?? savedTools;
		deactivate(ctx, false);
	};

	const tool: ToolDefinition<typeof parameters, PowerShellToolDetails | undefined> = {
		...baseTool,
		name: TOOL_NAME,
		label: "PowerShell",
		description:
			"Run a PowerShell command (PowerShell 7, or Windows PowerShell 5.1) in the session's working directory " +
			"and return stdout/stderr. Output is capped at the last 2000 lines / 50KB; the full text is saved to a " +
			"temp file whose path the result names. Non-zero exit codes, timeouts and aborts are error results. " +
			"Each call is a fresh -NoProfile -NonInteractive process, so nothing persists: pass cwd instead of " +
			"Set-Location.",
		promptSnippet: "Run PowerShell commands",
		promptGuidelines: [
			`Use ${TOOL_NAME} for shell work; pass cwd instead of chaining Set-Location between calls.`,
		],
		defaultActive: false,
		parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!params.command.trim()) throw new Error("command is empty");
			const cwd = resolveCallCwd(params.cwd, ctx.cwd || process.cwd());
			if (cwd) assertDirectory(cwd);
			// The shell tool takes its directory from ctx, so hand it a view with this call's.
			const callCtx = cwd ? withCwd(ctx, cwd) : ctx;
			return baseTool.execute(
				toolCallId,
				{ command: params.command, timeout: params.timeout },
				signal,
				onUpdate,
				callCtx,
			);
		},
	};

	pi.registerTool(tool);

	pi.registerFlag(FLAG_NAME, {
		description: "Start with minipi on (same as /minipi on)",
		type: "boolean",
		default: false,
	});

	pi.registerCommand("minipi", {
		description: "minipi minimal mode: /minipi [on|off|status] (no argument toggles)",
		getArgumentCompletions: (prefix) => {
			const lower = prefix.trim().toLowerCase();
			const items = ["on", "off", "status"]
				.filter((value) => value.startsWith(lower))
				.map((value) => ({ value, label: value }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const turnOn = () => {
				if (activate(ctx, undefined, true)) {
					ctx.ui.notify(`minipi on: ${TOOL_NAME} only (${shellLabel(shell)})`, "info");
				}
			};
			const turnOff = () => {
				deactivate(ctx, true);
				ctx.ui.notify("minipi off: tools restored", "info");
			};
			if (arg === "" || arg === "toggle") {
				if (enabled) turnOff();
				else turnOn();
				return;
			}
			if (arg === "on") {
				if (enabled) ctx.ui.notify("minipi is already on", "info");
				else turnOn();
				return;
			}
			if (arg === "off") {
				if (!enabled && !locked()) {
					ctx.ui.notify("minipi is already off", "info");
					return;
				}
				turnOff();
				return;
			}
			if (arg === "status") {
				const active = pi.getActiveTools();
				if (enabled) {
					ctx.ui.notify(
						`minipi: on · tool=${TOOL_NAME} · shell=${shellLabel(shell)} (${shell?.path ?? "?"}) · ` +
							`prompt=${promptStatus()} · ${active.length} active · ${savedTools?.length ?? 0} saved`,
						"info",
					);
				} else {
					ctx.ui.notify(
						`minipi: off · ${active.length} tools active (${active.join(", ") || "none"}) · prompt=${promptStatus()}`,
						"info",
					);
				}
				return;
			}
			ctx.ui.notify("Usage: /minipi [on|off|status]", "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		applyState(ctx);
		if (pi.getFlag(FLAG_NAME) === true && !enabled) activate(ctx, undefined, true);
	});
	pi.on("session_tree", async (_event, ctx) => applyState(ctx));

	pi.on("before_agent_start", async (event, ctx) => {
		if (!enabled) return;
		// Re-assert the lock in the live loadout, in case another extension changed it.
		if (!locked()) pi.setActiveTools([TOOL_NAME]);
		let prompt: string;
		try {
			prompt = promptFor(ctx);
		} catch (error) {
			ctx.ui.notify(`minipi: ${errorMessage(error)}`, "error");
			return;
		}
		// Keep the run's structured options as small as the forced prompt: no project
		// context, skills, append prompt or other extensions' sections, and a customPrompt
		// so pi builds no default preamble/tools/rules/docs sections either. The transcript
		// records these sections, so this also stops them from growing or being patched.
		const options = event.systemPromptOptions;
		options.selectedTools = [TOOL_NAME];
		options.hiddenTools = [];
		options.customPrompt = prompt;
		options.appendSystemPrompt = "";
		options.contextFiles = [];
		options.skills = [];
		options.toolSnippets = {};
		options.toolGuidelines = {};
		options.promptGuidelines = [];
		options.sections = {};
		// forceSystemPrompt is the exact text every provider receives as the leading system
		// prompt; the return value states the override in the handler chain as well.
		options.forceSystemPrompt = prompt;
		return { systemPrompt: prompt };
	});
}