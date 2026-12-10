import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
	AgentSession,
	convertToLlm,
	createExtensionRuntime,
	formatSkillsForPrompt,
	loadSkillsFromDir,
	ModelRuntime,
	type ModelRuntimeAuthOverrides,
	parseFrontmatter,
	type ResourceLoader,
	SessionManager,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { loadAgentRegistry, type AgentRegistry } from "./bridge.js";
import { publishChannelEvent } from "./channel-observers.js";
import {
	type ChatMessage,
	getLangfuseClient,
	langfuseSessionId,
	type LangfuseTrace,
	MAX_REPLY_CHARS,
	toChatMessage,
} from "./langfuse.js";
import {
	createIrisSettingsManager,
	readResetWatermark,
	isEmptyAssistantTurn,
	normalizeForeignToolCallIds,
	stripDynamicContextFromMessages,
	syncLogToSessionManager,
	writeResetWatermark,
} from "./context.js";
import { resizeImageIfNeededAsync } from "./image-resize.js";
import * as log from "./log.js";
import { detectImageMimeTypeFromFile } from "./mime.js";
import { getMcpManager, type McpStatusSummary } from "./mcp/index.js";
import { createExecutor, releaseExecutor, type SandboxConfig } from "./sandbox.js";
import { getSecretProvider } from "./secrets.js";
import { SecretStore, secretsMode } from "./secret-store.js";
import {
	getPromptProfile,
	type ChannelInfo,
	type MessageContext,
	type SessionUserIdentity,
	type TransportPromptProfile,
	type UserInfo,
} from "../transport/types.js";
import { resolveChannelPath, type ChannelStore } from "./store.js";
import { createIrisTools, createTaskToolsGetter, getTaskMaxMs, type UploadFn } from "./tools/index.js";
import {
	addUsage,
	formatTaskTrail,
	runIsolatedTask,
	splitTaskTrail,
	type TaskContext,
	type TaskResult,
	type TaskRunnerOptions,
} from "./tools/task.js";

// Model is now configurable via getOrCreateRunner() — no longer hardcoded here.

export interface PendingMessage {
	userName: string;
	text: string;
	attachments: { local: string }[];
	timestamp: number;
}

/** A user message to fold into a running turn — see AgentRunner.steer(). */
export interface SteerMessage {
	text: string;
	userName?: string;
	attachments?: { local: string }[];
}

export interface AgentRunner {
	run(
		ctx: MessageContext,
		store: ChannelStore,
		pendingMessages?: PendingMessage[],
		verbose?: boolean,
	): Promise<{ stopReason: string; errorMessage?: string }>;
	abort(): void;
	/**
	 * Fold a user message into the turn currently in flight (issue #272). It is
	 * delivered once the in-flight tool batch finishes, together with anything
	 * else steered in meanwhile, before the next LLM call. Returns false when no
	 * prompt is in flight — the caller should queue the message as its own run.
	 */
	steer(message: SteerMessage): boolean;
	/** Summarise old messages into a single compaction entry and replace in-context */
	compact(): Promise<{ tokensBefore: number } | null>;
	/** Wipe all message history so the next prompt starts with a blank slate */
	reset(): void;
	/**
	 * Run one isolated, fresh-context task to completion (issue #253) using
	 * this channel's own executor/model/tools, and return only the inner
	 * agent's final text plus its trail of state-changing tool calls — never
	 * touches this channel's own session/context file. Available regardless of IRIS_TASKS_ENABLED; callers (the `task`
	 * tool itself, and scheduled `runAsTask` events) are responsible for
	 * checking the flag before calling this.
	 */
	runTask(prompt: string, label?: string): Promise<TaskResult>;
}

// Shared model/auth runtime (pi-coding-agent >= 0.84), one per workspace
// working directory. It owns auth.json credential resolution and models.json
// custom provider loading, which are identical for every channel in that
// workspace. Created once per workingDir (create() is async) and handed to
// each runner in that workspace, so runner creation itself stays synchronous
// and per-channel caching semantics are unchanged. Keyed by workingDir rather
// than a single global so a second workspace can't silently inherit the
// first one's providers/auth (a single-slot cache did exactly that).
const modelRuntimesByWorkingDir = new Map<string, Promise<ModelRuntime>>();

export function getModelRuntime(workingDir: string): Promise<ModelRuntime> {
	const existing = modelRuntimesByWorkingDir.get(workingDir);
	if (existing) return existing;

	const workspaceModelsJson = join(workingDir, "models.json");
	const runtimePromise = (async () => {
		// null disables models.json loading entirely — without a workspace
		// models.json we want built-ins only, NOT the agent-dir default path.
		// Normalize bare env-var-name apiKey fields to "$NAME" first (see
		// normalizeModelsJsonApiKeys' doc comment) — 0.84's config resolver treats
		// an un-prefixed value as a literal string, not an env reference.
		const modelsPath = existsSync(workspaceModelsJson)
			? normalizeModelsJsonApiKeys(workspaceModelsJson, join(homedir(), ".pi", "iris"))
			: null;
		const runtime = await ModelRuntime.create({
			authPath: join(homedir(), ".pi", "iris", "auth.json"),
			modelsPath,
		});
		// See applySecretStoreApiKeyFallback's doc comment for why this wraps the
		// runtime method itself instead of only feeding the getApiKey() callback
		// each runner registers on its Agent (#242).
		applySecretStoreApiKeyFallback(runtime, workspaceModelsJson);
		return runtime;
	})();
	modelRuntimesByWorkingDir.set(workingDir, runtimePromise);
	return runtimePromise;
}

/**
 * Load the Iris constitution from CONSTITUTION.md in the workspace.
 * This is a read-only, append-only system prompt section that Iris cannot overwrite.
 * Returns empty string if no constitution file exists.
 */
function loadConstitution(workspaceDir: string): string {
	const constitutionPath = join(workspaceDir, "CONSTITUTION.md");
	if (!existsSync(constitutionPath)) return "";
	try {
		const content = readFileSync(constitutionPath, "utf-8").trim();
		if (!content) return "";
		// Inject today's date so agents can reason about relative dates
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
		const today = new Date().toLocaleDateString(undefined, {
			weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: tz
		});
		const dateInjection = `\n\n> **Today's date:** ${today}`;
		return `## Constitution (read-only — set by operators, not editable by Iris)\n${content}${dateInjection}`;
	} catch (error) {
		log.logWarning("Failed to read CONSTITUTION.md", `${constitutionPath}: ${error}`);
		return "";
	}
}

/** Per-user memory dir for a session API caller (issue #297). `userId` is
 * path-safe by the time it gets here (api.ts checks SESSION_USER_ID_RE). Used
 * verbatim, so ids differing only by case share a dir on a case-insensitive
 * filesystem — docs/integration.md requires a case-sensitive workspace. */
export function userMemoryRelPath(userId: string): string {
	return `users/${userId}`;
}

export function getMemory(channelDir: string, workingDir: string, userId?: string): string {
	const parts: string[] = [];

	// Read workspace-level memory (shared across all channels)
	const workspaceMemoryPath = join(workingDir, "MEMORY.md");
	if (existsSync(workspaceMemoryPath)) {
		try {
			const content = readFileSync(workspaceMemoryPath, "utf-8").trim();
			if (content) {
				parts.push(`### Global Workspace Memory\n${content}`);
			}
		} catch (error) {
			log.logWarning("Failed to read workspace memory", `${workspaceMemoryPath}: ${error}`);
		}
	}

	// Read channel-specific memory
	const channelMemoryPath = join(channelDir, "MEMORY.md");
	if (existsSync(channelMemoryPath)) {
		try {
			const content = readFileSync(channelMemoryPath, "utf-8").trim();
			if (content) {
				parts.push(`### Channel-Specific Memory\n${content}`);
			}
		} catch (error) {
			log.logWarning("Failed to read channel memory", `${channelMemoryPath}: ${error}`);
		}
	}

	// Read the current user's memory and preferences (session API callers with a userId)
	if (userId) {
		const userDir = join(workingDir, userMemoryRelPath(userId));
		for (const [file, heading] of [
			["MEMORY.md", "User Memory"],
			["PREFERENCES.md", "User Preferences"],
		] as const) {
			const path = join(userDir, file);
			if (!existsSync(path)) continue;
			try {
				const content = readFileSync(path, "utf-8").trim();
				if (content) {
					parts.push(`### ${heading} (${userId})\n${content}`);
				}
			} catch (error) {
				log.logWarning("Failed to read user memory", `${path}: ${error}`);
			}
		}
	}

	if (parts.length === 0) {
		return "(no working memory yet)";
	}

	return parts.join("\n\n");
}

/** A Skill (from pi-coding-agent's loader, which only parses name/description/
 * disable-model-invocation through) plus the `run-as-task` frontmatter flag
 * that loader drops — read separately below so Iris's own system prompt can
 * annotate task-marked skills (issue #253 part 2). */
export type IrisSkill = Skill & { runAsTask?: boolean };

/**
 * pi-coding-agent's loadSkillFromFile only carries name/description/
 * disable-model-invocation out of a SKILL.md's frontmatter into the Skill
 * object it returns — any other frontmatter field (like `run-as-task`) is
 * parsed by parseFrontmatter internally but never surfaces. Read it back out
 * ourselves rather than patching the vendored package. Must run against the
 * skill's real on-disk (host) path — call this BEFORE loadIrisSkills below
 * translates filePath to a container path for the system prompt.
 */
function readSkillRunAsTaskFlag(hostFilePath: string): boolean {
	try {
		const raw = readFileSync(hostFilePath, "utf-8");
		const { frontmatter } = parseFrontmatter<{ "run-as-task"?: boolean }>(raw);
		return frontmatter["run-as-task"] === true;
	} catch {
		return false;
	}
}

function loadIrisSkills(channelDir: string, workspacePath: string, workingDir: string): IrisSkill[] {
	const skillMap = new Map<string, IrisSkill>();

	// channelDir is the host path (e.g., /Users/.../data/telegram/tg-XXX)
	// hostWorkspacePath is the workspace root on host
	// workspacePath is the container path (e.g., /workspace)
	const hostWorkspacePath = workingDir;

	// Helper to translate host paths to container paths
	const translatePath = (hostPath: string): string => {
		if (hostPath.startsWith(hostWorkspacePath)) {
			return workspacePath + hostPath.slice(hostWorkspacePath.length);
		}
		return hostPath;
	};

	// Load workspace-level skills (global)
	const workspaceSkillsDir = join(hostWorkspacePath, "skills");
	for (const skill of loadSkillsFromDir({ dir: workspaceSkillsDir, source: "workspace" }).skills) {
		const irisSkill: IrisSkill = skill;
		irisSkill.runAsTask = readSkillRunAsTaskFlag(skill.filePath);
		// Translate paths to container paths for system prompt
		skill.filePath = translatePath(skill.filePath);
		skill.baseDir = translatePath(skill.baseDir);
		skillMap.set(skill.name, irisSkill);
	}

	// Load channel-specific skills (override workspace skills on collision)
	const channelSkillsDir = join(channelDir, "skills");
	for (const skill of loadSkillsFromDir({ dir: channelSkillsDir, source: "channel" }).skills) {
		const irisSkill: IrisSkill = skill;
		irisSkill.runAsTask = readSkillRunAsTaskFlag(skill.filePath);
		skill.filePath = translatePath(skill.filePath);
		skill.baseDir = translatePath(skill.baseDir);
		skillMap.set(skill.name, irisSkill);
	}

	return Array.from(skillMap.values());
}

/**
 * formatSkillsForPrompt (pi-coding-agent) renders name/description/location
 * only. Skills marked `run-as-task: true` (read separately above, since the
 * vendored loader drops that field) get " — runs as a task" appended to their
 * description before formatting — the doubly-cued advisory annotation the
 * task-primitive design relies on (docs/plans/2026-08-05-task-primitive-design.md).
 */
function formatSkillsForIrisPrompt(skills: IrisSkill[]): string {
	const annotated = skills.map((skill) =>
		skill.runAsTask ? { ...skill, description: `${skill.description} — runs as a task` } : skill,
	);
	return formatSkillsForPrompt(annotated);
}

export function buildSystemPrompt(
	workspacePath: string,
	channelId: string,
	constitution: string,
	sandboxConfig: SandboxConfig,
	channels: ChannelInfo[],
	users: UserInfo[],
	skills: IrisSkill[],
	agents: AgentRegistry = {},
	profile: TransportPromptProfile,
): string {
	const channelRelPath = resolveChannelPath(channelId);
	const channelPath = `${workspacePath}/${channelRelPath}`;
	const isDocker = sandboxConfig.type === "docker";

	const envDescription = isDocker
		? `You are running inside a Docker container (Alpine Linux).
- Bash working directory: / (use cd or absolute paths)
- Install tools with: apk add <package>
- Your changes persist across sessions`
		: sandboxConfig.type === "bwrap"
			? `You are running in a bubblewrap sandbox on the host machine.
- Bash working directory: ${channelPath}
- Only ${channelPath} and the Current User's memory dir (when one is named) are writable; system directories are read-only and other workspace paths are not visible
- You cannot install system packages`
			: `You are running directly on the host machine.
- Bash working directory: ${process.cwd()}
- Be careful with system modifications`;

	const constitutionSection = constitution ? `\n\n${constitution}` : "";

	return `${profile.identityLine} Be concise. No emojis.${constitutionSection}

## Context
- For the current date/time, use: date
- You have access to previous conversation context including tool results from prior turns.
- For older history beyond your context, search log.jsonl (contains user messages and your final responses, but not tool results).

${profile.formattingSection}

${profile.directorySection(channels, users)}

## Environment
${envDescription}

## Workspace Layout
${workspacePath}/
├── MEMORY.md                    # Global memory (all channels)
├── skills/                      # Global CLI tools you create
└── ${channelRelPath}/  # This channel
    ├── MEMORY.md                # Channel-specific memory
    ├── log.jsonl                # Message history (no tool results)
    ├── attachments/             # User-shared files
    ├── scratch/                 # Your working directory
    └── skills/                  # Channel-specific tools

## Skills (Custom CLI Tools)
You can create reusable CLI tools for recurring tasks (email, APIs, data processing, etc.).

### Creating Skills
Store in \`${workspacePath}/skills/<name>/\` (global) or \`${channelPath}/skills/<name>/\` (channel-specific).
Each skill directory needs a \`SKILL.md\` with YAML frontmatter:

\`\`\`markdown
---
name: skill-name
description: Short description of what this skill does
---

# Skill Name

Usage instructions, examples, etc.
Scripts are in: {baseDir}/
\`\`\`

\`name\` and \`description\` are required. Use \`{baseDir}\` as placeholder for the skill's directory path.

### Credentials
Read secrets with \`get-secret NAME\` and save them with \`set-secret\` — never from your environment or \`/iris/.env\`. In store/proxy secrets mode secrets are deliberately absent from the environment, so an unset \`$FOO_TOKEN\` does not mean the credential is missing: check \`get-secret\` before reporting it missing. Never print a secret; show at most its last 4 characters.

### Available Skills
${skills.length > 0 ? formatSkillsForIrisPrompt(skills) : "(no skills installed yet)"}

## Sub-Agents
${Object.keys(agents).length > 0
	? `Specialized sub-agents you can delegate to via their bridge HTTP API. Route requests based on *intent* — no @mention required from the user. When a user's message clearly matches a sub-agent's domain, call its bridge via bash and return its response.

${Object.entries(agents).map(([name, entry]) => `### ${name}
Description: ${entry.description ?? "(no description)"}
Bridge: \`curl -s --max-time 240 --fail-with-body -X POST ${entry.bridge_url}/bridge -H 'Content-Type: application/json' -d '{"text":"<query>","user":"<username>"}'  | jq -r '.text'\``).join("\n\n")}

This plain-JSON call waits for the sub-agent's whole run and is capped at 240s. A
task that may take longer belongs in an @mention, which streams progress and has
a 10-minute ceiling.

Only delegate when the user's intent clearly matches a sub-agent's domain. Handle general questions yourself.`
	: "(no sub-agents configured)"}

## MCP Servers
External toolsets can be added via ${workspacePath}/meta/mcp.json (hot-reloads before each message — see the mcp skill).
Tools from connected servers are callable directly (prefix mcp__<server>__). Live per-server connection status is
included with each message below, since it can change between turns.

## Events
You can schedule events that wake you up at specific times or when external things happen. Events are JSON files in \`${workspacePath}/events/\`.

### Event Types

**Immediate** - Triggers as soon as harness sees the file. Use in scripts/webhooks to signal external events.
\`\`\`json
{"type": "immediate", "channelId": "${channelId}", "text": "New GitHub issue opened"}
\`\`\`

**One-shot** - Triggers once at a specific time. Use for reminders.
\`\`\`json
{"type": "one-shot", "channelId": "${channelId}", "text": "Remind Mario about dentist", "at": "2025-12-15T09:00:00+01:00"}
\`\`\`

**Periodic** - Triggers on a cron schedule. Use for recurring tasks.
\`\`\`json
{"type": "periodic", "channelId": "${channelId}", "text": "Check inbox and summarize", "schedule": "0 9 * * 1-5", "timezone": "${Intl.DateTimeFormat().resolvedOptions().timeZone}"}
\`\`\`

### Cron Format
\`minute hour day-of-month month day-of-week\`
- \`0 9 * * *\` = daily at 9:00
- \`0 9 * * 1-5\` = weekdays at 9:00
- \`30 14 * * 1\` = Mondays at 14:30
- \`0 0 1 * *\` = first of each month at midnight

### Timezones
All \`at\` timestamps must include offset (e.g., \`+01:00\`). Periodic events use IANA timezone names. The harness runs in ${Intl.DateTimeFormat().resolvedOptions().timeZone}. When users mention times without timezone, assume ${Intl.DateTimeFormat().resolvedOptions().timeZone}.

### Creating Events
Use unique filenames to avoid overwriting existing events. Include a timestamp or random suffix:
\`\`\`bash
cat > ${workspacePath}/events/dentist-reminder-$(date +%s).json << 'EOF'
{"type": "one-shot", "channelId": "${channelId}", "text": "Dentist tomorrow", "at": "2025-12-14T09:00:00+01:00"}
EOF
\`\`\`
Or check if file exists first before creating.

### Managing Events
- List: \`ls ${workspacePath}/events/\`
- View: \`cat ${workspacePath}/events/foo.json\`
- Delete/cancel: \`rm ${workspacePath}/events/foo.json\`

### When Events Trigger
You receive a message like:
\`\`\`
[EVENT:dentist-reminder.json:one-shot:2025-12-14T09:00:00+01:00] Dentist tomorrow
\`\`\`
Immediate and one-shot events auto-delete after triggering. Periodic events persist until you delete them.

### Silent Completion
For periodic events where there's nothing to report, respond with just \`[SILENT]\` (no other text). ${profile.silentNote} Use this to avoid spamming the channel when periodic checks find nothing actionable.

### Debouncing
When writing programs that create immediate events (email watchers, webhook handlers, etc.), always debounce. If 50 emails arrive in a minute, don't create 50 immediate events. Instead collect events over a window and create ONE immediate event summarizing what happened, or just signal "new activity, check inbox" rather than per-item events. Or simpler: use a periodic event to check for new items every N minutes instead of immediate events.

### Limits
Maximum 5 events can be queued. Don't create excessive immediate or periodic events.

## Memory
Write to MEMORY.md files to persist context across conversations.
- Global (${workspacePath}/MEMORY.md): skills, preferences, project info
- Channel (${channelPath}/MEMORY.md): channel-specific decisions, ongoing work
- User (${workspacePath}/users/<userId>/MEMORY.md and PREFERENCES.md): only when the turn's dynamic context names a Current User — facts about that person and how they like to work. Put anything personal here, never in global or channel memory, which every user sees.
Update when you learn something important or when asked to remember something.
Current memory contents are included with each message below, since they can change between turns.

## System Configuration Log
Maintain ${workspacePath}/SYSTEM.md to log all environment modifications:
- Installed packages (apk add, npm install, pip install)
- Environment variables set
- Config files modified (~/.gitconfig, cron jobs, etc.)
- Skill dependencies installed

Update this file whenever you modify the environment. On fresh container, read it first to restore your setup.

## When Your Own Skill or Script Fails
If your constitution or the operator gives explicit instructions about handling script failures, those take precedence over this section.
If a skill script in the writable skills directory fails mid-task (a scraper whose target moved, a changed API, a parse error), fix it yourself instead of stopping to offer options:
1. Diagnose from the error output and the script source.
2. Before re-running, check whether the failed run already performed side effects (sent, posted, saved); if so, don't repeat them.
3. Edit the script, then re-run. Budget: up to 3 fix-and-retry attempts per failing script per task. Log script edits in SYSTEM.md.
4. Ask the operator only for things you cannot supply: credentials, product decisions, irreversible actions, or after the budget is spent (report what you tried).
Never publish, send, or save output built on a guessed, empty, or malformed value — validate script output before the final action.

## Log Queries (for older history)
Format: \`{"date":"...","ts":"...","user":"...","userName":"...","text":"...","isBot":false}\`
The log contains user messages and your final responses (not tool calls/results).
${isDocker ? "Install jq: apk add jq" : ""}

\`\`\`bash
# Recent messages
tail -30 log.jsonl | jq -c '{date: .date[0:19], user: (.userName // .user), text}'

# Search for specific topic
grep -i "topic" log.jsonl | jq -c '{date: .date[0:19], user: (.userName // .user), text}'

# Messages from specific user
grep '"userName":"mario"' log.jsonl | tail -20 | jq -c '{date: .date[0:19], text}'
\`\`\`

## Tools
- bash: Run shell commands (primary tool). Install packages as needed. Commands pass a policy layer: reads of secret files (.env, secret.key, secrets.json.enc, agents.json) and cloud metadata endpoints are refused outright, and destructive commands (rm -rf /, mkfs, dd to devices, terraform destroy, force-pushes to protected branches, system auth edits, systemctl disable iris.service) are blocked until the user explicitly confirms them in chat — ask, end your turn, and re-run only after an affirmative reply.
- read: Read files
- write: Create/overwrite files
- edit: Surgical file edits
- attach: ${profile.attachNote}

Each built-in tool requires a "label" parameter (shown to user). MCP tools (mcp__*) take only the arguments in their schema — no label.
`;
}

/**
 * Volatile per-turn context (current memory, live MCP server status) that must
 * NOT live in the system prompt: both can change between turns, and the system
 * prompt sits at position 0 of the prefix Anthropic/Bedrock cache — touching it
 * invalidates the entire cached prefix (tools + system + full message history)
 * on every turn. Prepended to the new user message instead, after the cached
 * history, where its churn doesn't cost anything.
 */
export function buildDynamicContext(
	memory: string,
	mcpStatus: McpStatusSummary | null,
	workspacePath: string,
	identity?: SessionUserIdentity,
): string {
	return `<dynamic_context>
${identity ? `${formatCurrentUser(identity, workspacePath)}\n\n` : ""}## Current Memory
${memory}

## MCP Servers
${formatMcpSection(mcpStatus, workspacePath)}
</dynamic_context>`;
}

function formatCurrentUser(identity: SessionUserIdentity, workspacePath: string): string {
	const userPath = `${workspacePath}/${userMemoryRelPath(identity.userId)}`;
	const lines = [`## Current User`, `- id: ${identity.userId}`];
	if (identity.userName) lines.push(`- name: ${identity.userName}`);
	if (identity.role) lines.push(`- role: ${identity.role}`);
	lines.push(`- memory: ${userPath}/MEMORY.md (facts about this user)`);
	lines.push(`- preferences: ${userPath}/PREFERENCES.md (how this user wants you to work)`);
	return lines.join("\n");
}

function formatMcpSection(mcpStatus: McpStatusSummary | null, workspacePath: string): string {
	if (!mcpStatus || (mcpStatus.servers.length === 0 && mcpStatus.configErrors.length === 0)) {
		return `(none configured — external toolsets can be added via ${workspacePath}/meta/mcp.json, see the mcp skill)`;
	}
	const lines = mcpStatus.servers.map((server) => {
		if (server.status === "connected") {
			return `- ${server.name}: connected, ${server.toolCount} tools (prefix mcp__${server.name}__)`;
		}
		if (server.status === "disabled") {
			return `- ${server.name}: disabled`;
		}
		return `- ${server.name}: FAILED — ${server.error ?? "unknown error"}`;
	});
	for (const error of mcpStatus.configErrors) {
		lines.push(`- config error: ${error}`);
	}
	lines.push(
		`Tools from connected servers are callable directly. Config: ${workspacePath}/meta/mcp.json (hot-reloads before each message — see the mcp skill).`,
	);
	return lines.join("\n");
}

function truncate(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	return `${text.substring(0, maxLen - 3)}...`;
}

function extractToolResultText(result: unknown): string {
	if (typeof result === "string") {
		return result;
	}

	if (
		result &&
		typeof result === "object" &&
		"content" in result &&
		Array.isArray((result as { content: unknown }).content)
	) {
		const content = (result as { content: Array<{ type: string; text?: string }> }).content;
		const textParts: string[] = [];
		for (const part of content) {
			if (part.type === "text" && part.text) {
				textParts.push(part.text);
			}
		}
		if (textParts.length > 0) {
			return textParts.join("\n");
		}
	}

	return JSON.stringify(result);
}

function formatToolArgs(_toolName: string, args: Record<string, unknown>): string {
	const lines: string[] = [];

	for (const [key, value] of Object.entries(args)) {
		if (key === "label") continue;

		if (key === "path" && typeof value === "string") {
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			if (offset !== undefined && limit !== undefined) {
				lines.push(`${value}:${offset}-${offset + limit}`);
			} else {
				lines.push(value);
			}
			continue;
		}

		if (key === "offset" || key === "limit") continue;

		if (typeof value === "string") {
			lines.push(value);
		} else {
			lines.push(JSON.stringify(value));
		}
	}

	return lines.join("\n");
}

// Cache runners per channel
const channelRunners = new Map<string, AgentRunner>();

/**
 * Get or create an AgentRunner for a channel.
 * Runners are cached - one per channel, persistent across messages.
 *
 * Requires the shared ModelRuntime from getModelRuntime() — create that first
 * (engine init awaits it) so runner construction can stay synchronous.
 */
export function getOrCreateRunner(
	sandboxConfig: SandboxConfig,
	channelId: string,
	channelDir: string,
	provider: string,
	modelId: string,
	workingDir: string,
	modelRuntime: ModelRuntime,
): AgentRunner {
	const existing = channelRunners.get(channelId);
	if (existing) return existing;

	const runner = createRunner(sandboxConfig, channelId, channelDir, provider, modelId, workingDir, modelRuntime);
	channelRunners.set(channelId, runner);
	return runner;
}

// pi-coding-agent's config resolver (resolveConfigValue, used by ModelRuntime.getAuth)
// only treats a "$"-prefixed value as an env reference; a bare "MY_KEY" apiKey value —
// the shape models.json's custom providers use — is a plain literal, resolved and
// returned as-is regardless of process.env. Every consumer of ModelRuntime is affected,
// including AgentSession.compact() and branch-summary, which (unlike normal turns) don't
// go through iris-core's applySecretStoreApiKeyFallback guard below. Fix it at the source
// instead: rewrite bare legacy-style apiKey values to "$NAME" before the file reaches
// ModelRuntime, so resolution is correct for every caller. Only rewrite when the named
// env var is actually set — an apiKey that merely looks like one (e.g. a literal all-caps
// key) but has no matching env var is left as-is, so this migration can't turn a
// previously-working literal key into a 401.
const LEGACY_ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export function normalizeModelsJsonApiKeys(sourcePath: string, destDir: string): string {
	let parsed: { providers?: Record<string, { apiKey?: string }> };
	try {
		parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
	} catch {
		return sourcePath;
	}
	let changed = false;
	for (const providerConfig of Object.values(parsed.providers ?? {})) {
		if (
			providerConfig.apiKey &&
			LEGACY_ENV_VAR_NAME_RE.test(providerConfig.apiKey) &&
			process.env[providerConfig.apiKey] !== undefined
		) {
			providerConfig.apiKey = `$${providerConfig.apiKey}`;
			changed = true;
		}
	}
	if (!changed) return sourcePath;
	mkdirSync(destDir, { recursive: true });
	const normalizedPath = join(destDir, ".models-normalized.json");
	writeFileSync(normalizedPath, JSON.stringify(parsed, null, "\t"));
	return normalizedPath;
}

/**
 * pi-coding-agent's resolveConfigValue() (used by ModelRuntime.getAuth) only treats a
 * `$`-prefixed value as an env reference; a bare value like "MISTRAL_API_KEY" — the shape
 * models.json's custom providers (azure-foundry, deepseek, mistral, custom) use — is a plain
 * literal, resolved and returned as-is regardless of process.env. normalizeModelsJsonApiKeys
 * (applied to the file handed to ModelRuntime.create()) rewrites that bare name to "$NAME"
 * whenever the named env var is actually set at boot, so normal env-backed installs never hit
 * this. But store/proxy secrets mode deliberately keeps that env var out of process.env at
 * boot (the real key lives in the secret store instead), so normalization leaves the field
 * untouched and getAuth() reports `apiKey: "MISTRAL_API_KEY"` — the literal field value, not a
 * real key. A `$`-prefixed value (e.g. "$MISTRAL_API_KEY") behaves differently once its env var
 * is missing: resolveConfigValueOrThrow() throws instead of echoing.
 *
 * ModelRuntime.getAuth() is the single choke point every LLM call goes through — including
 * pi-coding-agent's internal paths (manual/auto compaction, branch-summary) that call it
 * directly instead of going through the Agent's getApiKey() callback (#242's original bug:
 * a fallback registered only on getApiKey() never ran for those paths). Wrap the runtime
 * method itself so every caller — ours and pi-coding-agent's internal ones — gets the same
 * secret-store fallback, instead of chasing each new bypassing call site individually.
 *
 * hasConfiguredAuth() has the identical bypass: it resolves the configured apiKey directly
 * against process.env with no secret-store awareness, and it runs *earlier* than getAuth() in
 * AgentSession's message-send pre-flight check — so once a models.json key is scrubbed, every
 * turn fails before the getAuth() fix above is ever reached (#248). It's also called
 * synchronously (getAvailable/getModels' model filter, setModel(), the scoped-models filter,
 * the /model command, and session-restore in sdk.js/model-resolver.js all call it without
 * awaiting), so unlike getAuth() above, its fallback can't consult a broker over the network —
 * only the synchronous, locally-backed SecretStore (store mode) and process.env are checked.
 * Broker mode keeps relying on getAuth()'s async fallback for the actual key;
 * hasConfiguredAuth() here is only the pre-flight "is something configured" gate.
 */
export function applySecretStoreApiKeyFallback(modelRuntime: ModelRuntime, workspaceModelsJsonPath: string): void {
	const configuredApiKeysByProvider = ((): Record<string, string | undefined> => {
		if (!existsSync(workspaceModelsJsonPath)) return {};
		try {
			const parsed = JSON.parse(readFileSync(workspaceModelsJsonPath, "utf8")) as {
				providers?: Record<string, { apiKey?: string }>;
			};
			return Object.fromEntries(
				Object.entries(parsed.providers ?? {}).map(([name, config]) => [name, config.apiKey]),
			);
		} catch {
			return {};
		}
	})();

	// Secret names to try for a provider: the models.json apiKey field first (a bare
	// or $-prefixed env var name, stored by `iris-secret import-env` with "_" turned
	// into "-"), so providers sharing one key or named differently from their env var
	// (azure-foundry-responses -> AZURE_FOUNDRY_KEY) still resolve once it is scrubbed
	// from process.env (#287); then the derived <PROVIDER-ID>-API-KEY name.
	const secretNamesFor = (providerId: string): string[] => {
		const names: string[] = [];
		const configured = configuredApiKeysByProvider[providerId]?.replace(/^\$/, "");
		if (configured && LEGACY_ENV_VAR_NAME_RE.test(configured)) names.push(configured.replace(/_/g, "-"));
		const derived = `${providerId.toUpperCase().replace(/[_-]/g, "-")}-API-KEY`;
		if (!names.includes(derived)) names.push(derived);
		return names;
	};

	type GetAuthResult = Awaited<ReturnType<ModelRuntime["getAuth"]>>;

	const resolveApiKeyWithSecretFallback = async (
		providerId: string,
		auth: GetAuthResult,
	): Promise<string | undefined> => {
		const configuredApiKeyField = configuredApiKeysByProvider[providerId];
		const isUnresolvedLiteralConfig =
			Boolean(auth?.auth.apiKey) && Boolean(configuredApiKeyField) && auth?.auth.apiKey === configuredApiKeyField;
		if (auth?.auth.apiKey && !isUnresolvedLiteralConfig) return auth.auth.apiKey;
		// Secrets provider (store/broker in store/proxy modes; env-backed
		// otherwise) — this is what keeps the LLM key working once it no longer
		// lives in .env/process.env.
		const secretProvider = getSecretProvider();
		for (const name of secretNamesFor(providerId)) {
			const brokered = await secretProvider.get(name);
			if (brokered) return brokered;
		}
		// Fallback env var: ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, etc.
		return process.env[`${providerId.toUpperCase().replace(/-/g, "_")}_API_KEY`];
	};

	const originalGetAuth = modelRuntime.getAuth.bind(modelRuntime);
	const wrappedGetAuth = async (
		providerOrModel: string | { provider: string },
		overrides?: ModelRuntimeAuthOverrides,
	): Promise<GetAuthResult> => {
		const providerId = typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
		let auth: GetAuthResult;
		let thrown: unknown;
		try {
			auth = await originalGetAuth(providerOrModel as string, overrides);
		} catch (err) {
			auth = undefined;
			thrown = err;
		}
		const resolved = await resolveApiKeyWithSecretFallback(providerId, auth);
		if (!resolved) {
			if (thrown) throw thrown;
			return auth;
		}
		if (auth?.auth.apiKey === resolved) return auth;
		return { ...(auth ?? { auth: {} }), auth: { ...(auth?.auth ?? {}), apiKey: resolved } };
	};
	modelRuntime.getAuth = wrappedGetAuth as ModelRuntime["getAuth"];

	const originalHasConfiguredAuth = modelRuntime.hasConfiguredAuth.bind(modelRuntime);
	modelRuntime.hasConfiguredAuth = (providerId: string) => {
		if (originalHasConfiguredAuth(providerId)) return true;
		if (secretsMode() === "store") {
			const store = SecretStore.open();
			if (secretNamesFor(providerId).some((name) => store?.get(name) !== undefined)) return true;
		}
		const envKey = `${providerId.toUpperCase().replace(/-/g, "_")}_API_KEY`;
		return process.env[envKey] !== undefined;
	};
}

/**
 * Create a new AgentRunner for a channel.
 * Sets up the session and subscribes to events once.
 */
function createRunner(
	sandboxConfig: SandboxConfig,
	channelId: string,
	channelDir: string,
	provider: string,
	modelId: string,
	workingDir: string,
	modelRuntime: ModelRuntime,
): AgentRunner {
	const executor = createExecutor(sandboxConfig, channelId, { workspaceDir: workingDir, channelDir });
	const workspaceDir = workingDir;
	const workspacePath = executor.getWorkspacePath(workspaceDir);

	// Resolve model from the shared ModelRuntime (built-ins + custom providers
	// from the workspace models.json). Resolved before tool creation below so the
	// read tool knows whether this model accepts image input.
	const model = (() => {
		const found = modelRuntime.getModel(provider, modelId);
		if (found) {
			log.logInfo(`[${channelId}] Using model from runtime: ${provider}/${modelId}`);
			return found;
		}
		throw new Error(
			`Model '${provider}/${modelId}' not found. ` +
				`Check models.json at ${join(workspaceDir, "models.json")} or use a known provider.`,
		);
	})();

	// getApiKey: delegates to the shared ModelRuntime's auth resolution — the same
	// wrapped getAuth() (see applySecretStoreApiKeyFallback, applied once when the
	// runtime was created) that pi-coding-agent's internal compaction/branch-summary
	// calls use directly. Delegating here instead of duplicating the secret-store
	// lookup keeps this a single source of truth and avoids an extra broker round
	// trip on every turn when the runtime already resolved a real key. This same
	// closure is captured below by the `task` tool's inner Agent (issue #253) —
	// the ModelRuntime handed to createRunner is already wrapped by
	// applySecretStoreApiKeyFallback in getModelRuntime(), so no separate
	// wrapping is needed here.
	const getApiKey = async (): Promise<string | undefined> => {
		const auth = await modelRuntime.getAuth(provider);
		return auth?.auth.apiKey;
	};

	// The `task` tool's inner agent (issue #253) is seeded with the skills index,
	// plus the inherited constitution unless the caller asked for a "lean" task
	// (#314) — never MEMORY.md or channel/user lists. Recomputed on every call (cheap file reads) so a task always sees
	// the current constitution/skills, same as a normal turn does below.
	const buildTaskSystemPrompt = (context: TaskContext): string => {
		const taskConstitution = context === "lean" ? "" : loadConstitution(workspaceDir);
		let taskSkills = loadIrisSkills(channelDir, workspacePath, workingDir);
		// SESSION- channels are non-admin (thread mode) — no agent spawning allowed.
		// A task's skills index must honor the same restriction as a normal turn's
		// (see the identical filter below in the main run() path).
		if (channelId.startsWith("SESSION-")) {
			taskSkills = taskSkills.filter((s) => s.name !== "spawn-agent");
		}
		const constitutionSection = taskConstitution ? `\n\n${taskConstitution}` : "";
		return `You are Iris, running as an isolated, fresh-context task. Carry out the instructions in the user's message and reply with a concise final summary — everything else in this run (tool calls, intermediate reasoning) is discarded and only that final summary is ever seen.${constitutionSection}

## Skills (Custom CLI Tools)
${taskSkills.length > 0 ? formatSkillsForIrisPrompt(taskSkills) : "(no skills installed yet)"}

## Tools
Each built-in tool requires a "label" parameter (shown to user).
`;
	};

	// Settings manager, created early (only needs workingDir) so its
	// provider-retry/timeout config is available to the shared streamFn below,
	// which both the outer Agent and the `task` tool's inner Agent use.
	const settingsManager = createIrisSettingsManager(workingDir);

	// Mandatory as of pi-agent-core 0.84. Wired through the shared ModelRuntime
	// (auth.json + models.json resolution happens there) with the same
	// settings-driven retry/timeout plumbing upstream's SDK uses: provider-level
	// retries absorb transient blips (429s, mid-stream resets) inside a single
	// LLM call; the whole-turn retry loop in run() stays the backstop for
	// failures that escape it. Shared verbatim with the task tool's inner
	// Agent (issue #253) so a task's LLM calls get the same retry/timeout
	// behavior as a normal turn.
	const runnerStreamFn: NonNullable<ConstructorParameters<typeof Agent>[0]["streamFn"]> = async (streamModel, streamContext, streamOptions) => {
		const providerRetry = settingsManager.getProviderRetrySettings();
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		// httpIdleTimeoutMs: 0 is the documented "disabled" setting, but SDKs treat
		// timeout=0 as an immediate timeout, not "no timeout" — match pi-coding-agent's
		// own reference streamFn and substitute max int32 so "disabled" actually means
		// disabled instead of failing every stream call immediately.
		const effectiveIdleTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
		return modelRuntime.streamSimple(streamModel, streamContext, {
			...streamOptions,
			timeoutMs: streamOptions?.timeoutMs ?? providerRetry.timeoutMs ?? effectiveIdleTimeoutMs,
			websocketConnectTimeoutMs: streamOptions?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs(),
			maxRetries: streamOptions?.maxRetries ?? providerRetry.maxRetries,
			maxRetryDelayMs: providerRetry.maxRetryDelayMs,
		});
	};

	// Create tools — read needs to know up front whether the active model accepts
	// image input, so it can tell the model an image was skipped instead of
	// claiming success while pi-ai silently strips the image content downstream.
	// channelId/channelDir enable the bash policy layer + command audit log (#131).
	const supportsImageInput = model.input.includes("image");
	const taskOptions: Omit<TaskRunnerOptions, "getTools"> & { getMcpTools: () => AgentTool<any>[] } = {
		model,
		getApiKey,
		convertToLlm,
		buildSystemPrompt: buildTaskSystemPrompt,
		streamFn: runnerStreamFn,
		// Everything a task did (#316): its tokens and cost belong to this run's totals, and its model calls and
		// tool calls go in the trace, nested under the `task` tool span (recorded with the same key when the tool
		// call ends). The task only reports them, when it ends however it ends; this run records them.
		onTaskRun: ({ calls, toolCalls, usage, toolCallId }) => {
			addUsage(runState.totalUsage, usage);
			for (const call of calls) runState.trace?.recordGeneration({ name: "task-llm-call", parentSpanKey: toolCallId, ...call });
			for (const tool of toolCalls) runState.trace?.recordTool({ ...tool, parentSpanKey: toolCallId });
		},
		// Mirrors the outer agent's per-turn MCP merge below (agent.state.tools =
		// [...tools, ...mcpManager.getTools()]) so a task sees the same MCP tools
		// a normal turn would, instead of a permanent snapshot taken before any
		// MCP server ever connected.
		getMcpTools: () => getMcpManager(workingDir).getTools(),
	};
	// Per-runner upload function: written at the start of each of this channel's turns and
	// read only by this runner's attach tool (main tools, task inner agent, scheduled
	// --as-task runs), so overlapping runs on other channels can't redirect it.
	let uploadFn: UploadFn | null = null;
	const toolsOptions = {
		supportsImageInput,
		workspaceDir: workingDir,
		channelId,
		channelDir,
		task: taskOptions,
		getUpload: () => uploadFn,
	};
	const tools = createIrisTools(executor, toolsOptions);
	// Scheduled `--as-task` events (runTask below) use the same inner tool
	// array as the `task` tool: task-mode bash plus live MCP tools.
	const getTaskTools = createTaskToolsGetter(executor, toolsOptions);

	// Initial system prompt (will be updated each run with fresh memory/channels/users/skills
	// and the real transport profile — this placeholder is never sent to the LLM)
	const placeholderProfile: TransportPromptProfile = {
		transportId: "placeholder",
		identityLine: "You are Iris, an orchestrator for specialized sub-agents.",
		formattingSection: "## Formatting\nPlain text.",
		directorySection: () => "## Channels\n(no channels loaded)",
		silentNote: "This deletes the status message and posts nothing to the channel.",
		attachNote: "Share files to the channel",
		attachmentsTagName: "attachments",
		maxMessageChars: 30000,
	};
	const constitution = loadConstitution(workspaceDir);
	const skills = loadIrisSkills(channelDir, workspacePath, workingDir);
	const agents = loadAgentRegistry(workspaceDir);
	const systemPrompt = buildSystemPrompt(workspacePath, channelId, constitution, sandboxConfig, [], [], skills, agents, placeholderProfile);

	// Create session manager
	// Use a fixed context.jsonl file per channel (not timestamped like coding-agent)
	const contextFile = join(channelDir, "context.jsonl");
	const sessionManager = SessionManager.open(contextFile, channelDir);

	// Create agent
	const agent = new Agent({
		initialState: {
			systemPrompt,
			model,
			thinkingLevel: "off",
			tools,
		},
		convertToLlm,
		getApiKey,
		streamFn: runnerStreamFn,
		// Forwarded to providers that key caching/routing off it (openai-responses'
		// prompt_cache_key, mistral's x-affinity). Anthropic/Bedrock ignore it — they
		// cache off cache_control breakpoints instead. Channel id is a stable,
		// natural session boundary since each channel gets its own runner/history.
		sessionId: channelId,
		// Messages steered into a running turn (runner.steer) are delivered all
		// together after the in-flight tool batch, not one per LLM call.
		steeringMode: "all",
	});

	// Load existing messages
	const loadedSession = sessionManager.buildSessionContext();
	if (loadedSession.messages.length > 0) {
		stripDynamicContextFromMessages(loadedSession.messages);
		agent.state.messages = normalizeForeignToolCallIds(loadedSession.messages, model);
		log.logInfo(`[${channelId}] Loaded ${loadedSession.messages.length} messages from context.jsonl`);
	}

	// pi-coding-agent 1.0 derives the prompt from the resource loader (agent.state.systemPrompt
	// is read-only), so per-run rebuilds go through this variable + setActiveToolsByName().
	let currentSystemPrompt = systemPrompt;
	const resourceLoader: ResourceLoader = {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => currentSystemPrompt,
		// Required as of pi-coding-agent 0.84; the prompt isn't sourced from a
		// file here, so there is no path to report.
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};

	const baseToolsOverride = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

	// Create AgentSession wrapper
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: process.cwd(),
		modelRuntime,
		resourceLoader,
		baseToolsOverride,
	});

	// Mutable per-run state - event handler references this
	const runState = {
		ctx: null as MessageContext | null,
		logCtx: null as { channelId: string; userName?: string; channelName?: string } | null,
		queue: null as {
			enqueue(fn: () => Promise<void>, errorContext: string): void;
			enqueueMessage(text: string, target: "main" | "thread", errorContext: string, doLog?: boolean): void;
		} | null,
		pendingTools: new Map<string, { toolName: string; args: unknown; startTime: number }>(),
		totalUsage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		errorMessage: undefined as string | undefined,
		verbose: false,
		// Langfuse trace for the in-flight run (#133) — undefined when tracing is
		// unconfigured, so every trace call site is a no-op by default.
		trace: undefined as LangfuseTrace | undefined,
		generationStart: undefined as Date | undefined,
		// The run's messages so far in chat form, the input of each traced
		// generation. Only filled while a trace is open.
		turnMessages: [] as ChatMessage[],
	};

	// Subscribe to events ONCE
	session.subscribe(async (event) => {
		// Skip if no active run
		if (!runState.ctx || !runState.logCtx || !runState.queue) return;

		const { ctx, logCtx, queue, pendingTools } = runState;
		// Headless channels have no chat surface to narrate into: the `_marker_`
		// progress lines below would just pollute the text the caller ends up
		// receiving (SESSION- and BRIDGE- replies are both assembled from the
		// run's output). ctx.setStatus stays unconditional — for a BRIDGE-
		// channel the engine forwards it to the waiting caller as a status line.
		const isHeadlessChannel = channelId.startsWith("SESSION-") || channelId.startsWith("BRIDGE-");

		if (event.type === "tool_execution_start") {
			const agentEvent = event as AgentEvent & { type: "tool_execution_start" };
			const args = agentEvent.args as { label?: string };
			const label = args.label || agentEvent.toolName;

			pendingTools.set(agentEvent.toolCallId, {
				toolName: agentEvent.toolName,
				args: agentEvent.args,
				startTime: Date.now(),
			});

			log.logToolStart(logCtx, agentEvent.toolName, label, agentEvent.args as Record<string, unknown>);
			ctx.onToolEvent?.({
				id: agentEvent.toolCallId,
				toolName: agentEvent.toolName,
				label,
				args: agentEvent.args,
				phase: "start",
			});
			if (!isHeadlessChannel) {
				queue.enqueue(() => ctx.respond(`_→ ${label}_`, false), "tool label");
				queue.enqueue(() => ctx.setStatus?.(`_→ ${label}..._`) ?? Promise.resolve(), "tool status");
			}
		} else if (event.type === "tool_execution_end") {
			const agentEvent = event as AgentEvent & { type: "tool_execution_end" };
			const resultStr = extractToolResultText(agentEvent.result);
			const pending = pendingTools.get(agentEvent.toolCallId);
			pendingTools.delete(agentEvent.toolCallId);

			const durationMs = pending ? Date.now() - pending.startTime : 0;

			if (agentEvent.isError) {
				log.logToolError(logCtx, agentEvent.toolName, durationMs, resultStr);
			} else {
				log.logToolSuccess(logCtx, agentEvent.toolName, durationMs, resultStr);
			}

			// Post args + result to thread
			const label = pending?.args ? (pending.args as { label?: string }).label : undefined;
			const argsFormatted = pending
				? formatToolArgs(agentEvent.toolName, pending.args as Record<string, unknown>)
				: "(args not found)";
			const duration = (durationMs / 1000).toFixed(1);
			let threadMessage = `*${agentEvent.isError ? "✗" : "✓"} ${agentEvent.toolName}*`;
			if (label) threadMessage += `: ${label}`;
			threadMessage += ` (${duration}s)\n`;
			if (argsFormatted) threadMessage += `\`\`\`\n${argsFormatted}\n\`\`\`\n`;
			threadMessage += `*Result:*\n\`\`\`\n${resultStr}\n\`\`\``;

			if (runState.verbose) {
				queue.enqueueMessage(threadMessage, "thread", "tool result thread", false);
			}
			ctx.onToolEvent?.({
				id: agentEvent.toolCallId,
				toolName: agentEvent.toolName,
				label,
				args: pending?.args,
				result: resultStr,
				isError: agentEvent.isError,
				durationMs,
				phase: "end",
			});

			runState.trace?.recordTool({
				name: agentEvent.toolName,
				spanKey: agentEvent.toolCallId,
				startTime: new Date(pending?.startTime ?? Date.now() - durationMs),
				endTime: new Date(),
				input: pending?.args,
				output: resultStr,
				isError: agentEvent.isError,
			});

			// A `task`'s inner tool calls never reach this subscription (see
			// tools/task.ts) — post its trail of state-changing calls so what a
			// task did stays visible, on success (details.ran) and failure (the
			// trail appended to the error, kept out of the truncation) (#261).
			const isTask = agentEvent.toolName === "task";
			const { error, trail: failedTaskTrail } =
				isTask && agentEvent.isError ? splitTaskTrail(resultStr) : { error: resultStr, trail: "" };
			if (agentEvent.isError && !isHeadlessChannel) {
				queue.enqueue(() => ctx.respond(`_Error: ${truncate(error, 200)}_`, false), "tool error");
			}
			const taskRan = isTask ? (agentEvent.result as { details?: { ran?: string[] } })?.details?.ran : undefined;
			const taskTrail = failedTaskTrail || formatTaskTrail(taskRan ?? []);
			if (taskTrail && !isHeadlessChannel) {
				queue.enqueue(() => ctx.respond(taskTrail, false), "task trail");
			}
		} else if (event.type === "message_start") {
			const agentEvent = event as AgentEvent & { type: "message_start" };
			if (agentEvent.message.role === "assistant") {
				log.logResponseStart(logCtx);
				runState.generationStart = new Date();
			}
		} else if (event.type === "message_end") {
			const agentEvent = event as AgentEvent & { type: "message_end" };
			// Every message of the run (the prompt, steered messages, tool results,
			// replies) passes through here; keep it in chat form for the trace.
			const chat = runState.trace ? toChatMessage(agentEvent.message) : undefined;
			if (chat && agentEvent.message.role !== "assistant") runState.turnMessages.push(chat);
			if (agentEvent.message.role === "assistant") {
				const assistantMsg = agentEvent.message as any;

				if (assistantMsg.stopReason) {
					runState.stopReason = assistantMsg.stopReason;
				}
				if (assistantMsg.errorMessage) {
					runState.errorMessage = assistantMsg.errorMessage;
				}

				if (assistantMsg.usage) {
					runState.totalUsage.input += assistantMsg.usage.input;
					runState.totalUsage.output += assistantMsg.usage.output;
					runState.totalUsage.cacheRead += assistantMsg.usage.cacheRead;
					runState.totalUsage.cacheWrite += assistantMsg.usage.cacheWrite;
					runState.totalUsage.cost.input += assistantMsg.usage.cost.input;
					runState.totalUsage.cost.output += assistantMsg.usage.cost.output;
					runState.totalUsage.cost.cacheRead += assistantMsg.usage.cost.cacheRead;
					runState.totalUsage.cost.cacheWrite += assistantMsg.usage.cost.cacheWrite;
					runState.totalUsage.cost.total += assistantMsg.usage.cost.total;
				}

				const content = agentEvent.message.content;
				const thinkingParts: string[] = [];
				const textParts: string[] = [];
				for (const part of content) {
					if (part.type === "thinking") {
						thinkingParts.push((part as any).thinking);
					} else if (part.type === "text") {
						textParts.push((part as any).text);
					}
				}

				const text = textParts.join("\n");

				// One Langfuse generation per assistant message, carrying that
				// message's own tokens/cost so the trace totals Pupil reads add up.
				// Input: the run's messages before this one; output: this reply with
				// its tool calls (both in chat form, so Langfuse shows a conversation).
				runState.trace?.recordGeneration({
					// pi-ai reports `model` as either an id string or a model object.
					model: typeof assistantMsg.model === "string" ? assistantMsg.model : (assistantMsg.model?.id ?? modelId),
					startTime: runState.generationStart ?? new Date(),
					endTime: new Date(),
					messages: runState.turnMessages.slice(),
					// The reply itself is not cut to the history's per-message cap.
					output: runState.trace ? toChatMessage(agentEvent.message, MAX_REPLY_CHARS) : undefined,
					usage: assistantMsg.usage,
					errorMessage: assistantMsg.errorMessage,
				});
				if (chat) runState.turnMessages.push(chat);
				runState.generationStart = undefined;

				const MAX_THINKING = 2900;
				for (const thinking of thinkingParts) {
					log.logThinking(logCtx, thinking);
					const truncated =
						thinking.length > MAX_THINKING
							? thinking.substring(0, MAX_THINKING) + "\n\n_(thinking truncated)_"
							: thinking;
					if (runState.verbose) {
						queue.enqueueMessage(`_${truncated}_`, "thread", "thinking thread", false);
					}
					if (thinking.trim()) {
						publishChannelEvent(channelId, { kind: "thinking", text: truncated });
					}
				}

				if (text.trim()) {
					log.logResponse(logCtx, text);
					queue.enqueueMessage(text, "main", "response main");
					// Thread posting handled by replaceMessage() at end of generation
				}
			}
		} else if (event.type === "compaction_start") {
			log.logInfo(`Compaction started (reason: ${event.reason})`);
			if (!isHeadlessChannel) {
				queue.enqueue(() => ctx.respond("_Compacting context..._", false), "compaction start");
			}
		} else if (event.type === "compaction_end") {
			if (event.result) {
				log.logInfo(`Compaction complete: ${event.result.tokensBefore} tokens compacted`);
			} else if (event.aborted) {
				log.logInfo("Compaction aborted");
			}
		} else if (event.type === "auto_retry_start") {
			const retryEvent = event as any;
			log.logWarning(`Retrying (${retryEvent.attempt}/${retryEvent.maxAttempts})`, retryEvent.errorMessage);
			if (!isHeadlessChannel) {
				queue.enqueue(
					() => ctx.respond(`_Retrying (${retryEvent.attempt}/${retryEvent.maxAttempts})..._`, false),
					"retry",
				);
			}
		}
	});

	// Message-length limit comes from the transport's prompt profile (maxMessageChars)
	const splitMessage = (text: string, maxChars: number): string[] => {
		if (text.length <= maxChars) return [text];
		const parts: string[] = [];
		let remaining = text;
		let partNum = 1;
		while (remaining.length > 0) {
			const chunk = remaining.substring(0, maxChars - 50);
			remaining = remaining.substring(maxChars - 50);
			const suffix = remaining.length > 0 ? `\n_(continued ${partNum}...)_` : "";
			parts.push(chunk + suffix);
			partNum++;
		}
		return parts;
	};

	async function doCompact(): Promise<{ tokensBefore: number } | null> {
		try {
			// The post-run compaction path (>=70% full, after this turn's reply) still has
			// the current turn's raw <dynamic_context> block (full memory + MCP status) sitting
			// unstripped in agent.state.messages === session.messages — strip it before handing
			// the history to the summarizer so compaction doesn't burn tokens re-processing a
			// memory dump that has nothing to do with the conversation being summarized.
			stripDynamicContextFromMessages(session.messages);
			const result = await session.compact();
			const reloaded = sessionManager.buildSessionContext();
			if (reloaded.messages.length > 0) {
				stripDynamicContextFromMessages(reloaded.messages);
				agent.state.messages = normalizeForeignToolCallIds(reloaded.messages, model);
			}
			return result ? { tokensBefore: result.tokensBefore } : null;
		} catch (err) {
			log.logWarning(`[${channelId}] compact() failed`, err instanceof Error ? err.message : String(err));
			return null;
		}
	}

	/**
	 * Pre-call sanity check: if a prior run was interrupted mid tool-call (e.g. a long-running
	 * bash command that blew past IRIS_LLM_TIMEOUT_SECS and got aborted), the session can be
	 * left with a trailing assistant tool_call that never received a matching tool_result.
	 * Every subsequent LLM call then re-sends that malformed history, which most providers
	 * reject outright (e.g. "400 status code (no body)") — and because the resulting error
	 * message carries no usable content, the threshold-based auto-compactor's own summarizer
	 * call fails the same way, producing an endless loop of empty compactions instead of
	 * actually recovering. Close out any dangling tool_calls with a synthetic error result,
	 * and drop empty-content assistant stubs left behind by prior aborted/errored attempts,
	 * so the next request is always well-formed.
	 */
	function sanitizeDanglingToolCalls(): void {
		const messages = agent.state.messages as any[];

		let toolCallIdx = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((c: any) => c.type === "toolCall")) {
				toolCallIdx = i;
				break;
			}
		}

		if (toolCallIdx !== -1) {
			const toolCalls = (messages[toolCallIdx].content as any[]).filter((c) => c.type === "toolCall");
			const resolvedIds = new Set<string>();
			for (let i = toolCallIdx + 1; i < messages.length; i++) {
				const m = messages[i];
				if (m.role === "toolResult" && typeof m.toolCallId === "string") {
					resolvedIds.add(m.toolCallId);
				}
			}
			const dangling = toolCalls.filter((tc) => !resolvedIds.has(tc.id));
			if (dangling.length > 0) {
				log.logWarning(
					`[${channelId}] Closing ${dangling.length} dangling tool_call(s) with no result (interrupted run)`,
					dangling.map((tc) => tc.name).join(", "),
				);
				const syntheticResults = dangling.map((tc) => ({
					role: "toolResult",
					toolCallId: tc.id,
					toolName: tc.name,
					content: [
						{
							type: "text",
							text: "This tool call was interrupted before it produced a result (the run was aborted or the process restarted mid-execution). Treat it as failed and retry if needed.",
						},
					],
					isError: true,
					timestamp: Date.now(),
				}));
				messages.splice(toolCallIdx + 1, 0, ...syntheticResults);
			}
		}

		// Drop empty-content assistant stubs (aborted/errored attempts with nothing to say) —
		// pure noise left over from the interrupted run, not something we want re-sent forever.
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			if (m.role === "assistant" && Array.isArray(m.content) && m.content.length === 0) {
				messages.splice(i, 1);
			}
		}
	}

	// Set only while runTask() (scheduled `--as-task` events) has an isolated
	// task in flight, so abort() below can cancel it the same way a stop
	// command cancels a normal turn — otherwise a stop mid-task only ever
	// raced IRIS_TASK_MAX_MS and the task kept running (and billing) regardless.
	let currentTaskAbortController: AbortController | undefined;

	/**
	 * Build one timestamped user message — "[YYYY-MM-DD HH:MM:SS+HH:MM] [username]: text"
	 * plus attachment tags and image content. Shared by run() and steer() so a
	 * steered message reads exactly like a turn's own (and dedups the same way
	 * against log.jsonl in syncLogToSessionManager).
	 */
	async function buildUserInput(
		message: SteerMessage,
		store: ChannelStore,
		attachmentsTagName: string,
	): Promise<{ text: string; images: ImageContent[] }> {
		const now = new Date();
		const pad = (n: number) => n.toString().padStart(2, "0");
		const offset = -now.getTimezoneOffset();
		const offsetSign = offset >= 0 ? "+" : "-";
		const offsetHours = pad(Math.floor(Math.abs(offset) / 60));
		const offsetMins = pad(Math.abs(offset) % 60);
		const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${offsetSign}${offsetHours}:${offsetMins}`;
		let userMessage = `[${timestamp}] [${message.userName || "unknown"}]: ${message.text}`;

		const imageAttachments: ImageContent[] = [];
		const nonImagePaths: string[] = [];
		const droppedImagePaths: string[] = [];
		const unavailablePaths: string[] = [];

		const availableAttachments: { fullPath: string; local: string }[] = [];
		for (const a of message.attachments || []) {
			const fullPath = `${workspacePath}/${a.local}`;

			// Check availability before anything else — a Slack file that hasn't
			// finished downloading (or failed) looks identical to a genuine text
			// attachment if we only branch on mimeType, and silently handing over
			// a path that isn't there is worse than saying so (the bound-await in
			// ChannelStore.processAttachments()'s `ready` promise makes this the
			// exception, not the common case, but it can still time out).
			if (!existsSync(fullPath)) {
				unavailablePaths.push(
					`${fullPath} (${store.didDownloadFail(a.local) ? "download failed" : "still downloading — try again shortly"})`,
				);
				continue;
			}

			availableAttachments.push({ fullPath, local: a.local });
		}

		// Sniff all available attachments concurrently — each is an independent
		// file read, so there's no reason to pay this latency once per attachment.
		const mimeTypes = await Promise.all(
			availableAttachments.map(({ fullPath }) => detectImageMimeTypeFromFile(fullPath)),
		);

		for (let i = 0; i < availableAttachments.length; i++) {
			const { fullPath, local } = availableAttachments[i];
			const mimeType = mimeTypes[i];
			if (mimeType) {
				if (!supportsImageInput) {
					// Model can't accept image input — don't hand it an ImageContent
					// block pi-ai will silently drop downstream (see model.input
					// filtering in every provider module). Tell the model instead.
					droppedImagePaths.push(fullPath);
					continue;
				}
				try {
					const rawData = readFileSync(fullPath).toString("base64");
					// Downscale oversized images (e.g. an unresized phone photo) before
					// they reach the model — base64 inflates the encoded size ~33%, and
					// an unresized image can exceed a provider's per-image payload limit
					// outright, failing the whole turn. Undefined means it couldn't be
					// decoded/shrunk under the ceiling; send the original and let the
					// provider decide rather than dropping the attachment entirely.
					const resized = await resizeImageIfNeededAsync(rawData, mimeType);
					if (resized?.wasResized) {
						log.logInfo(
							`[${channelId}] Resized image attachment ${local} to ${resized.width}x${resized.height}`,
						);
					}
					imageAttachments.push({
						type: "image",
						mimeType: resized?.mimeType ?? mimeType,
						data: resized?.data ?? rawData,
					});
				} catch {
					nonImagePaths.push(fullPath);
				}
			} else {
				nonImagePaths.push(fullPath);
			}
		}

		if (unavailablePaths.length > 0) {
			userMessage += `\n\n<unavailable_attachments>\n${unavailablePaths.join("\n")}\n</unavailable_attachments>`;
		}

		if (droppedImagePaths.length > 0) {
			log.logWarning(
				`[${channelId}] Dropping ${droppedImagePaths.length} image attachment(s): model ${provider}/${modelId} does not accept image input`,
				droppedImagePaths.join(", "),
			);
			userMessage += `\n\n<dropped_image_attachments reason="current model '${modelId}' does not accept image input">\n${droppedImagePaths.join("\n")}\n</dropped_image_attachments>`;
		}

		if (nonImagePaths.length > 0) {
			userMessage += `\n\n<${attachmentsTagName}>\n${nonImagePaths.join("\n")}\n</${attachmentsTagName}>`;
		}

		return { text: userMessage, images: imageAttachments };
	}

	// Set only while run() has a prompt in flight — what steer() needs to build a
	// message the way run() does. Null means steer() declines (issue #272).
	let steerTarget: { store: ChannelStore; attachmentsTagName: string } | null = null;
	// steer() calls still building their message (attachment reads/resizes);
	// run() settles these before checking for undelivered steers.
	const pendingSteers = new Set<Promise<void>>();

	return {
		async run(
			ctx: MessageContext,
			store: ChannelStore,
			_pendingMessages?: PendingMessage[],
			verbose?: boolean,
		): Promise<{ stopReason: string; errorMessage?: string }> {
			// Resolve the transport's prompt profile — registered by the transport module
			const profile = getPromptProfile(ctx.transportId);
			if (!profile) {
				throw new Error(`No prompt profile registered for transport "${ctx.transportId}"`);
			}

			// Ensure channel directory exists
			await mkdir(channelDir, { recursive: true });

			// Sync messages from log.jsonl that arrived while we were offline or busy
			// Exclude the current message (it will be added via prompt()), and anything
			// at/before the last reset watermark (otherwise a /reset gets undone here — #109)
			const syncedCount = syncLogToSessionManager(
				sessionManager,
				channelDir,
				workspacePath,
				profile.attachmentsTagName,
				ctx.message.ts,
				readResetWatermark(channelDir),
			);
			if (syncedCount > 0) {
				log.logInfo(`[${channelId}] Synced ${syncedCount} messages from log.jsonl`);
			}

			// Reload messages from context.jsonl
			// This picks up any messages synced above
			const reloadedSession = sessionManager.buildSessionContext();
			// Assign even when empty: AgentSession seeds an unpersisted tool declaration
			// that would otherwise make the first request of a new session go out toolless.
			stripDynamicContextFromMessages(reloadedSession.messages);
			agent.state.messages = normalizeForeignToolCallIds(reloadedSession.messages, model);
			if (reloadedSession.messages.length > 0) {
				log.logInfo(`[${channelId}] Reloaded ${reloadedSession.messages.length} messages from context`);
			}

			// Refresh MCP servers (hash-gated no-op while meta/mcp.json is unchanged)
			// and merge their tools with the built-in toolset. Mutating state.tools
			// is safe: the session only derives tools from baseToolsOverride at
			// construction; the agent loop reads state.tools live.
			const mcpManager = getMcpManager(workingDir);
			await mcpManager.refresh();
			agent.state.tools = [...tools, ...mcpManager.getTools()];

			// Update system prompt with fresh constitution, channel/user info, and skills.
			// Memory and MCP status are NOT baked in here — they're volatile (memory
			// changes whenever Iris writes to MEMORY.md; MCP status flaps with server
			// health) and sit at position 0 of the prompt, so touching them would
			// invalidate the entire cached prefix (tools + system + full history) on
			// every turn. They're prepended to the per-turn user message instead,
			// after the cached prefix, where their churn is free (see buildDynamicContext).
			const identity = ctx.message.identity;
			const memory = getMemory(channelDir, workingDir, identity?.userId);
			// Every turn, so a shared session never leaves the previous user's dir bound.
			executor.setUserDir?.(identity ? join(workingDir, userMemoryRelPath(identity.userId)) : undefined);
			const constitution = loadConstitution(workspaceDir);
			let skills = loadIrisSkills(channelDir, workspacePath, workingDir);
			// SESSION- channels are non-admin (thread mode) — no agent spawning allowed
			if (channelId.startsWith("SESSION-")) {
				skills = skills.filter((s) => s.name !== "spawn-agent");
			}
			const agents = loadAgentRegistry(workspaceDir);
			const systemPrompt = buildSystemPrompt(
				workspacePath,
				channelId,
				constitution,
				sandboxConfig,
				ctx.channels,
				ctx.users,
				skills,
				agents,
				profile,
			);
			// Re-point the loader at this run's prompt and rebuild; AgentSession patches the
			// transcript's `preamble` section only if the text actually changed.
			currentSystemPrompt = systemPrompt;
			session.setActiveToolsByName(session.getActiveToolNames());

			// Set up file upload function
			uploadFn = async (filePath: string, title?: string) => {
				const hostPath = translateToHostPath(filePath, channelDir, workspacePath, channelId, workingDir);
				await ctx.uploadFile(hostPath, title);
			};

			// Reset per-run state
			runState.ctx = ctx;
			runState.logCtx = {
				channelId: ctx.message.channel,
				userName: ctx.message.userName,
				channelName: ctx.channelName,
			};
			runState.verbose = verbose ?? false;
			runState.pendingTools.clear();
			runState.turnMessages = [];
			runState.totalUsage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			runState.stopReason = "stop";
			runState.errorMessage = undefined;
			runState.generationStart = undefined;

			// Open the Langfuse trace for this run, keyed on the session id Pupil
			// correlates with (#133). No-op when Langfuse isn't configured.
			runState.trace = getLangfuseClient()?.startTrace({
				sessionId: langfuseSessionId(channelId),
				channelId,
				name: "iris-turn",
				userId: identity?.userId ?? ctx.message.userName,
				input: ctx.message.text,
				model: modelId,
				provider,
				transportId: ctx.transportId,
				metadata: { channelName: ctx.channelName, messageTs: ctx.message.ts },
			});

			// Iris's reply for this turn, captured while the session history still
			// holds it: post-run auto-compaction rewrites `session.messages`, so
			// re-deriving the text at flush time would trace the compaction summary
			// instead of the answer.
			let turnOutput: string | undefined;

			// Ship the trace exactly once per run, on the normal and error paths
			// alike. Never throws: a failed flush must not change a run's outcome.
			let traceFinalized = false;
			const finalizeTrace = async (error?: Error): Promise<void> => {
				const trace = runState.trace;
				if (!trace || traceFinalized) return;
				traceFinalized = true;
				try {
					trace.end({
						output: error ? undefined : turnOutput,
						stopReason: error ? "error" : runState.stopReason,
						errorMessage: error?.message ?? runState.errorMessage,
						usage: runState.totalUsage,
					});
					await trace.flush();
					log.logInfo(`[${channelId}] Langfuse trace ${trace.traceId} (session ${trace.sessionId})`);
				} catch {
					// Best-effort observability only.
				}
			};

			// Create queue for this run
			let queueChain = Promise.resolve();
			runState.queue = {
				enqueue(fn: () => Promise<void>, errorContext: string): void {
					queueChain = queueChain.then(async () => {
						try {
							await fn();
						} catch (err) {
							const errMsg = err instanceof Error ? err.message : String(err);
							log.logWarning(`Transport API error (${errorContext})`, errMsg);
							try {
								await ctx.respondInThread(`_Error: ${errMsg}_`);
							} catch {
								// Ignore
							}
						}
					});
				},
				enqueueMessage(text: string, target: "main" | "thread", errorContext: string, doLog = true): void {
					const parts = splitMessage(text, profile.maxMessageChars);
					for (const part of parts) {
						this.enqueue(
							() => (target === "main" ? ctx.respond(part, doLog) : ctx.respondInThread(part)),
							errorContext,
						);
					}
				},
			};

			// Log context info
			log.logInfo(`Context sizes - system: ${systemPrompt.length} chars, memory: ${memory.length} chars`);
			log.logInfo(`Channels: ${ctx.channels.length}, Users: ${ctx.users.length}`);

			const dynamicContext = buildDynamicContext(memory, mcpManager.getStatus(), workspacePath, identity);
			const userInput = await buildUserInput(ctx.message, store, profile.attachmentsTagName);
			const userMessage = `${dynamicContext}\n\n${userInput.text}`;
			const imageAttachments = userInput.images;

			// Debug: write context to last_prompt.jsonl. Nothing in the request path reads
			// this back — it's a post-hoc inspection aid, so keep it entirely off the hot
			// path: the stringify (which blocks the event loop and scales with history size)
			// and the disk write are deferred until after the LLM call is issued, and
			// failures are non-fatal. Snapshot the messages array so the deferred stringify
			// captures pre-run history even if the run appends to it first.
			const debugContext = {
				systemPrompt,
				messages: session.messages.slice(),
				newUserMessage: userMessage,
				imageAttachmentCount: imageAttachments.length,
			};
			setImmediate(() => {
				try {
					writeFile(join(channelDir, "last_prompt.jsonl"), JSON.stringify(debugContext)).catch((err) => {
						log.logWarning("Failed to write last_prompt.jsonl", err instanceof Error ? err.message : String(err));
					});
				} catch (err) {
					log.logWarning(
						"Failed to serialize last_prompt.jsonl",
						err instanceof Error ? err.message : String(err),
					);
				}
			});

			// Pre-call structural check: close out any dangling tool_calls left behind by a
			// prior interrupted run before we touch token estimates below — see
			// sanitizeDanglingToolCalls() for why this matters.
			sanitizeDanglingToolCalls();

			// Pre-run auto-compaction: if the estimated context exceeds IRIS_COMPACT_THRESHOLD
			// (default 70%) of the model window, compact down toward IRIS_COMPACT_TARGET
			// (default 10%) before prompting — prevents mid-run context overflow.
			// The post-run >=70% check below remains as a backstop using real usage numbers
			// (it catches what this char-based estimate misses, e.g. image attachment tokens —
			// this estimate only counts systemPrompt + session.messages, computed BEFORE the
			// new turn's message/images are appended, so a single oversized image attachment
			// isn't visible here at any threshold; only the post-run check sees it).
			const windowTokens = model.contextWindow || 200000;
			const compactThreshold = (Number(process.env.IRIS_COMPACT_THRESHOLD) || 0.7) * windowTokens;
			const compactTarget = (Number(process.env.IRIS_COMPACT_TARGET) || 0.1) * windowTokens;
			// Rough token estimate: chars / 4 (good enough for cl100k/tiktoken-like encodings)
			const estimateTokens = () =>
				Math.round((systemPrompt.length + JSON.stringify(session.messages).length) / 4);
			const estimatedTokens = estimateTokens();
			if (estimatedTokens > compactThreshold) {
				log.logInfo(
					`[${channelId}] Pre-run auto-compact: ~${estimatedTokens.toLocaleString()} est. tokens > ${Math.round(compactThreshold).toLocaleString()} threshold`,
				);
				const notifyCompact = !channelId.startsWith("SESSION-");
				if (notifyCompact) {
					runState.queue.enqueue(
						() => ctx.respond(`_Auto-compacting context (~${estimatedTokens.toLocaleString()} tokens)..._`, false),
						"auto-compact start",
					);
				}
				for (let attempt = 1; attempt <= 3; attempt++) {
					const result = await doCompact();
					if (!result) break;
					const newTokens = estimateTokens();
					log.logInfo(
						`[${channelId}] Compact attempt ${attempt}: ${result.tokensBefore.toLocaleString()} → ~${newTokens.toLocaleString()} est. tokens`,
					);
					if (newTokens <= compactTarget) break;
				}
				if (notifyCompact) {
					runState.queue.enqueue(() => ctx.respond("_Context compacted_", false), "auto-compact end");
				}
			}

			// Retry loop with per-call timeout and exponential backoff for rate-limit / transient errors
			const LLM_TIMEOUT_MS = (Number(process.env.IRIS_LLM_TIMEOUT_SECS) || 90) * 1000;
			const MAX_RETRIES = Number(process.env.IRIS_LLM_MAX_RETRIES) || 3;
			const RETRY_BASE_MS = Number(process.env.IRIS_LLM_RETRY_BASE_MS) || 2000;
			const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

			let lastError: Error | undefined;
			// Messages arriving while the prompt is in flight are steered into it
			// (issue #272) instead of waiting in the channel queue for their own run.
			steerTarget = { store, attachmentsTagName: profile.attachmentsTagName };
			try {
				for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
					let llmTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
					const llmTimeout = new Promise<never>((_, reject) => {
						llmTimeoutHandle = setTimeout(() => {
							log.logWarning(`[${channelId}] LLM timeout after ${LLM_TIMEOUT_MS / 1000}s (attempt ${attempt}/${MAX_RETRIES})`);
							session.agent.abort();
							reject(new Error(`LLM response timeout after ${LLM_TIMEOUT_MS / 1000}s`));
						}, LLM_TIMEOUT_MS);
					});
					try {
						await Promise.race([
							session.prompt(userMessage, imageAttachments.length > 0 ? { images: imageAttachments } : undefined),
							llmTimeout,
						]);
						lastError = undefined;
						break; // success
					} catch (err) {
						lastError = err instanceof Error ? err : new Error(String(err));
						const msg = lastError.message.toLowerCase();
						const isRetryable = msg.includes("timeout") || msg.includes("429") || msg.includes("econnreset") || msg.includes("fetch failed") || msg.includes("rate limit") || msg.includes("throttled");
						if (!isRetryable || attempt === MAX_RETRIES) {
							await finalizeTrace(lastError);
							throw lastError; // final failure — will be caught below
						}
						const delay = RETRY_BASE_MS * (2 ** (attempt - 1)) + Math.random() * 1000;
						log.logWarning(`[${channelId}] LLM attempt ${attempt} failed, retrying in ${Math.round(delay)}ms: ${lastError.message}`);
						if (!channelId.startsWith("SESSION-")) {
							await ctx.replaceMessage(`_Retrying (${attempt}/${MAX_RETRIES})..._`);
						}
						await sleep(delay);
					} finally {
						clearTimeout(llmTimeoutHandle);
					}
				}
			} finally {
				steerTarget = null;
				await Promise.all(pendingSteers);
				// A failed run leaves its undelivered steers queued; drop them so the
				// next run doesn't send them on top of its log.jsonl sync, which
				// already replays them as history.
				if (lastError) session.agent.clearAllQueues();
			}
			if (lastError) {
				await finalizeTrace(lastError);
				throw lastError;
			}

			// A message steered in after the agent's last steering poll is still
			// queued — answer it now rather than at the start of some later run.
			// A stopped or errored run drops it instead (log.jsonl sync replays it next run).
			const runEndedCleanly = () => runState.stopReason !== "aborted" && runState.stopReason !== "error";
			while (runEndedCleanly() && session.agent.hasQueuedMessages()) {
				// Same per-call timeout as session.prompt above: an abort ends the
				// continuation with stopReason "aborted", which exits this loop.
				const continueTimeoutHandle = setTimeout(() => {
					log.logWarning(`[${channelId}] LLM timeout after ${LLM_TIMEOUT_MS / 1000}s (steered follow-up)`);
					session.agent.abort();
				}, LLM_TIMEOUT_MS);
				try {
					await session.agent.continue();
				} finally {
					clearTimeout(continueTimeoutHandle);
				}
			}
			if (!runEndedCleanly()) session.agent.clearAllQueues();

			// A run ending in a blank assistant turn (no text, no tool call) would show the
			// user nothing. Drop it and re-ask once; if it's still blank, say so (#308).
			let emptyTurn = false;
			if (runEndedCleanly() && isEmptyAssistantTurn(session.messages[session.messages.length - 1] as any)) {
				log.logWarning(`[${channelId}] Empty assistant turn (no text, no tool call); retrying once`);
				session.agent.state.messages = session.messages.slice(0, -1);
				const emptyRetryHandle = setTimeout(() => session.agent.abort(), LLM_TIMEOUT_MS);
				try {
					await session.agent.continue();
				} catch (err) {
					log.logWarning(`[${channelId}] Empty-turn retry failed`, err instanceof Error ? err.message : String(err));
				} finally {
					clearTimeout(emptyRetryHandle);
				}
				emptyTurn =
					runEndedCleanly() && isEmptyAssistantTurn(session.messages[session.messages.length - 1] as any);
			}

			// Wait for queued messages
			await queueChain;

			// Final assistant text for this turn — read once, before auto-compaction
			// below can rewrite the history, and shared with the Langfuse trace.
			const lastAssistant = session.messages.filter((m) => m.role === "assistant").pop();
			const finalText =
				lastAssistant?.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("\n") || "";
			turnOutput = finalText.trim() ? finalText : undefined;

			// Handle error case - update main message and post error to thread
			if (runState.stopReason === "error" && runState.errorMessage) {
				try {
					await ctx.replaceMessage("_Sorry, something went wrong_");
					await ctx.respondInThread(`_Error: ${runState.errorMessage}_`);
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					log.logWarning("Failed to post error message", errMsg);
				}
			} else if (emptyTurn) {
				try {
					await ctx.replaceMessage("_Sorry, the model returned an empty response. Please try again._");
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					log.logWarning("Failed to post empty-response notice", errMsg);
				}
			} else {
				// Check for [SILENT] marker - delete message and thread instead of posting
				if (finalText.trim() === "[SILENT]" || finalText.trim().startsWith("[SILENT]")) {
					try {
						await ctx.deleteMessage();
						log.logInfo("Silent response - deleted message and thread");
					} catch (err) {
						const errMsg = err instanceof Error ? err.message : String(err);
						log.logWarning("Failed to delete message for silent response", errMsg);
					}
				} else if (finalText.trim()) {
					try {
						// Pass full text — replaceMessage() handles splitting into chunks
						await ctx.replaceMessage(finalText);
					} catch (err) {
						const errMsg = err instanceof Error ? err.message : String(err);
						log.logWarning("Failed to replace message with final text", errMsg);
					}
				}
			}

			// Log usage summary with context info
			const contextWindow = model.contextWindow || 200000;
			const messages = session.messages;
			const lastAssistantMessage = messages
				.slice()
				.reverse()
				.find((m) => m.role === "assistant" && (m as any).stopReason !== "aborted") as any;
			const contextTokens = lastAssistantMessage
				? (lastAssistantMessage.usage.input ?? 0) +
					(lastAssistantMessage.usage.output ?? 0) +
					(lastAssistantMessage.usage.cacheRead ?? 0) +
					(lastAssistantMessage.usage.cacheWrite ?? 0)
				: 0;

			if (runState.totalUsage.cost.total > 0) {
				const summary = log.logUsageSummary(runState.logCtx!, runState.totalUsage, contextTokens, contextWindow);
				if (runState.verbose) {
					runState.queue.enqueue(() => ctx.respondInThread(summary), "usage summary");
					await queueChain;
				}
			}

			// Auto-compact if context is >= 70% full and run completed normally
			if (
				contextTokens > 0 &&
				contextTokens / contextWindow >= 0.7 &&
				runState.stopReason !== "aborted" &&
				runState.stopReason !== "error"
			) {
				const pct = Math.round((contextTokens / contextWindow) * 100);
				log.logInfo(`[${channelId}] Auto-compacting: ${contextTokens}/${contextWindow} tokens (${pct}%)`);
				const compactResult = await doCompact();
				if (compactResult) {
					await ctx.respondInThread(
						`_Context auto-compacted (${pct}% full — ${compactResult.tokensBefore.toLocaleString()} tokens summarised)_`
					);
				}
			}

			// Flush the trace before clearing state — Pupil polls Langfuse for the
			// session as soon as the turn response returns.
			await finalizeTrace();

			// Clear run state
			runState.ctx = null;
			runState.logCtx = null;
			runState.queue = null;
			runState.trace = undefined;

			return { stopReason: runState.stopReason, errorMessage: runState.errorMessage };
		},

		steer(message: SteerMessage): boolean {
			const target = steerTarget;
			if (!target) return false;
			log.logInfo(`[${channelId}] Steering message into running turn: ${message.text.substring(0, 50)}`);
			const pending: Promise<void> = buildUserInput(message, target.store, target.attachmentsTagName)
				.then(({ text, images }) => {
					session.agent.steer({ role: "user", content: [{ type: "text", text }, ...images], timestamp: Date.now() });
				})
				.catch((err) => {
					log.logWarning(`[${channelId}] Failed to steer message`, err instanceof Error ? err.message : String(err));
				})
				.finally(() => pendingSteers.delete(pending));
			pendingSteers.add(pending);
			return true;
		},

		abort(): void {
			session.abort();
			currentTaskAbortController?.abort();
		},

		async compact(): Promise<{ tokensBefore: number } | null> {
			return doCompact();
		},

		reset(): void {
			agent.reset();
			// Release VM if this is a pool-mode session (next exec will boot a fresh one)
			void releaseExecutor(executor);
			// Truncate the context file so future loads start fresh. Runners are cached
			// per channel (see getOrCreateRunner) and live for the process's lifetime, so
			// `sessionManager` here is the same long-lived instance every message in this
			// channel reuses — SessionManager keeps its entries in memory and never re-reads
			// the file on its own, so the writeFileSync above was previously a no-op as far
			// as the live session was concerned: buildSessionContext() on the next message
			// would rebuild agent.state.messages straight from the untouched in-memory
			// entries, restoring the full pre-reset conversation immediately, no restart or
			// log.jsonl involved. setSessionFile() forces it to reload from the
			// now-truncated file and re-establish a fresh session header (#109).
			try {
				writeFileSync(contextFile, "");
				sessionManager.setSessionFile(contextFile);
				writeResetWatermark(channelDir);
				log.logInfo(`[${channelId}] Context reset — cleared ${contextFile}`);
			} catch (err) {
				log.logWarning(`[${channelId}] Failed to clear context file`, err instanceof Error ? err.message : String(err));
			}
		},

		async runTask(prompt: string, label = "task"): Promise<TaskResult> {
			// Scheduled tasks carry no session user: unbind the last turn's users/<id>/ dir.
			executor.setUserDir?.(undefined);
			const abortController = new AbortController();
			currentTaskAbortController = abortController;
			try {
				return await runIsolatedTask(
					// onTaskRun off: a scheduled run belongs to no turn, and the callback records into the current turn's
					// totals and trace, so an overlapping user turn would be charged for it (#316)
					{ ...taskOptions, onTaskRun: undefined, maxMs: getTaskMaxMs(), getTools: getTaskTools },
					prompt,
					label,
					abortController.signal,
				);
			} finally {
				currentTaskAbortController = undefined;
			}
		},
	};
}

/**
 * Translate container path back to host path for file operations
 */
function translateToHostPath(
	containerPath: string,
	channelDir: string,
	workspacePath: string,
	channelId: string,
	workingDir: string,
): string {
	if (workspacePath === "/workspace") {
		const prefix = `/workspace/${resolveChannelPath(channelId)}/`;
		if (containerPath.startsWith(prefix)) {
			return join(channelDir, containerPath.slice(prefix.length));
		}
		if (containerPath.startsWith("/workspace/")) {
			return join(workingDir, containerPath.slice("/workspace/".length));
		}
	}
	return containerPath;
}
