/**
 * Slack 读写接入（Slack Web API）
 *
 * 配置（任选其一，推荐第一种）：
 *   1) 在本会话运行 /slack token，交互式粘贴 token，保存到 <agentDir>/slack.json
 *      （也可手动写：{ "botToken": "xoxb-…", "userToken": "xoxp-…", "defaultChannel": "#general" }）
 *   2) 环境变量 SLACK_BOT_TOKEN / SLACK_USER_TOKEN / SLACK_TOKEN
 *
 * 命令：
 *   /slack              查看状态（配置文件、token 类型、工作区、身份）
 *   /slack token        粘贴并校验 token（xoxb- 机器人 / xoxp- 用户）
 *   /slack test         校验已配置的 token
 *   /slack default X    设置默认频道
 *   /slack send #频道 文本
 *
 * 工具：
 *   slack_read  channels | history | thread | search | users | members
 *   slack_write send | reply | update | delete | react | unreact
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateHead,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const API_BASE = "https://slack.com/api/";
const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || dirname(HERE);
const CONFIG_PATH = join(AGENT_DIR, "slack.json");

const SETUP_HINT = `未找到 Slack token。配置步骤：
1. 打开 https://api.slack.com/apps → Create New App → From scratch
2. OAuth & Permissions → Bot Token Scopes 添加：
   channels:read, groups:read, channels:history, groups:history,
   chat:write, reactions:write, users:read, users:read.email
   （要私聊/读 DM 再加：im:read, im:history, mpim:read, mpim:history）
3. Install to Workspace → 复制 xoxb- 开头的 Bot User OAuth Token
4. 在本会话运行 /slack token 粘贴 token（保存到 ${CONFIG_PATH}）

注意：
- 机器人只能读/写它已加入的频道，先在 Slack 里 /invite @你的机器人
- 搜索全工作区（slack_read action=search）需要 User Token（xoxp-），scope: search:read`;

// ---------------------------------------------------------------------------
// 配置与 token
// ---------------------------------------------------------------------------

type StoredConfig = { botToken?: string; userToken?: string; defaultChannel?: string };
type Tokens = { bot?: string; user?: string; cfg: StoredConfig };

async function loadConfig(): Promise<StoredConfig> {
	try {
		return JSON.parse(await readFile(CONFIG_PATH, "utf8")) as StoredConfig;
	} catch {
		return {};
	}
}

async function saveConfig(cfg: StoredConfig): Promise<void> {
	await mkdir(dirname(CONFIG_PATH), { recursive: true });
	await writeFile(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
	try {
		await chmod(CONFIG_PATH, 0o600);
	} catch {
		// Windows 上可能不支持，忽略
	}
}

function clean(value: string | undefined): string | undefined {
	const v = value?.trim();
	return v ? v : undefined;
}

async function getTokens(): Promise<Tokens> {
	const cfg = await loadConfig();
	let bot = clean(process.env.SLACK_BOT_TOKEN) ?? clean(cfg.botToken);
	let user = clean(process.env.SLACK_USER_TOKEN) ?? clean(cfg.userToken);
	const generic = clean(process.env.SLACK_TOKEN);
	if (generic) {
		if (generic.startsWith("xoxp-")) user ??= generic;
		else bot ??= generic;
	}
	return { bot, user, cfg };
}

function pickToken(tokens: Tokens, purpose: "read" | "write" | "search"): string {
	if (purpose === "search") {
		if (!tokens.user) {
			throw new Error(`slack_read action=search 需要 User Token（xoxp-，scope: search:read）。\n${SETUP_HINT}`);
		}
		return tokens.user;
	}
	const token = tokens.bot ?? tokens.user;
	if (!token) throw new Error(SETUP_HINT);
	return token;
}

function maskToken(token?: string): string {
	if (!token) return "(未设置)";
	const kind = token.startsWith("xoxb-")
		? "bot"
		: token.startsWith("xoxp-")
			? "user"
			: token.startsWith("xoxa-")
				? "app"
				: token.startsWith("xoxr-")
					? "refresh"
					: "unknown";
	return `${kind} …${token.slice(-6)}`;
}

// ---------------------------------------------------------------------------
// Slack Web API
// ---------------------------------------------------------------------------

type SlackDetails = {
	action: string;
	count: number;
	channel?: string;
	ts?: string;
	permalink?: string;
};

type AuthTestResult = {
	ok: boolean;
	url?: string;
	team?: string;
	team_id?: string;
	user?: string;
	user_id?: string;
	bot_id?: string;
};

function explainSlackError(method: string, code: string, data: Record<string, unknown>): string {
	const needed = data?.needed ? ` 需要 scope: ${String(data.needed)}` : "";
	const provided = data?.provided ? ` 已有: ${String(data.provided)}` : "";
	switch (code) {
		case "invalid_auth":
		case "not_authed":
		case "token_revoked":
		case "account_inactive":
			return `Slack 认证失败（${code}）：token 无效或已撤销。运行 /slack token 重新设置。`;
		case "missing_scope":
			return `Slack 权限不足（${method}: missing_scope）。${needed}${provided}。到 Slack App → OAuth & Permissions 添加后重新安装应用。`;
		case "not_in_channel":
			return `机器人不在该频道（${method}）。先在 Slack 里 /invite @你的机器人，或给扩展配置 User Token（xoxp-）。`;
		case "channel_not_found":
			return `频道不存在或无权访问（${method}）：检查频道名/ID。`;
		case "is_archived":
			return `频道已归档（${method}）。`;
		case "ratelimited":
			return `Slack 限流（${method}），请稍后重试。`;
		case "invalid_arguments":
		case "invalid_arg_name":
		case "missing_argument":
			return `Slack 参数错误（${method}: ${code}）。`;
		case "message_not_found":
			return `消息不存在（${method}）：ts 可能已过期或被删除。`;
		case "cant_update_message":
		case "cant_delete_message":
		case "edit_window_closed":
			return `无法修改/删除该消息（${method}: ${code}）：只能操作自己发的、且在允许的时间窗口内的消息。`;
		case "already_reacted":
			return `这条消息已经加过该表情了（${method}）。`;
		case "no_reaction":
			return `这条消息没有该表情（${method}）。`;
		case "too_many_emoji":
		case "invalid_name":
			return `表情名不合法（${method}: ${code}）：用英文短名，如 tada（不带冒号）。`;
		default:
			return `Slack API 错误（${method}）：${code}${needed}`;
	}
}

class SlackApiError extends Error {
	readonly method: string;
	readonly code: string;
	readonly data: Record<string, unknown>;

	constructor(method: string, code: string, data: Record<string, unknown>) {
		super(explainSlackError(method, code, data));
		this.name = "SlackApiError";
		this.method = method;
		this.code = code;
		this.data = data;
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function slackApi<T = Record<string, any>>(
	method: string,
	params: Record<string, unknown>,
	token: string,
	signal?: AbortSignal,
	attempt = 0,
): Promise<T> {
	const payload: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value !== null && value !== "") payload[key] = value;
	}

	let res: Response;
	try {
		res = await fetch(API_BASE + method, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(payload),
			signal,
		});
	} catch (err) {
		if ((err as Error)?.name === "AbortError") throw err;
		throw new Error(`网络错误：无法访问 Slack API（${method}）：${(err as Error).message}`);
	}

	if (res.status === 429 && attempt < 2) {
		const wait = Math.min(Number(res.headers.get("retry-after") ?? "1") || 1, 10);
		await sleep(wait * 1000);
		return slackApi<T>(method, params, token, signal, attempt + 1);
	}

	const raw = await res.text();
	let data: Record<string, any>;
	try {
		data = JSON.parse(raw) as Record<string, any>;
	} catch {
		throw new Error(`Slack ${method} 返回非 JSON（HTTP ${res.status}）：${raw.slice(0, 300)}`);
	}
	if (!data.ok) throw new SlackApiError(method, String(data.error ?? `http_${res.status}`), data);
	return data as T;
}

async function authTest(token: string, signal?: AbortSignal): Promise<AuthTestResult> {
	return slackApi<AuthTestResult>("auth.test", {}, token, signal);
}

// ---------------------------------------------------------------------------
// 缓存：用户表 / 频道解析
// ---------------------------------------------------------------------------

let usersCache: { at: number; users: any[] } | null = null;

async function fetchUsers(token: string, signal?: AbortSignal): Promise<any[]> {
	if (usersCache && Date.now() - usersCache.at < 30 * 60_000) return usersCache.users;

	const users: any[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 20; page++) {
		const data = await slackApi<any>("users.list", { limit: 200, cursor }, token, signal);
		users.push(...(data.members ?? []));
		cursor = data.response_metadata?.next_cursor || undefined;
		if (!cursor) break;
	}
	if (users.length > 0) usersCache = { at: Date.now(), users };
	return users;
}

/** 没有 users:read 权限时退化为显示用户 ID，不抛错。 */
async function getUserMap(token: string, signal?: AbortSignal): Promise<Map<string, string>> {
	try {
		const users = await fetchUsers(token, signal);
		return new Map(
			users.map((u) => [
				String(u.id),
				String(u.profile?.display_name || u.real_name || u.name || u.id),
			]),
		);
	} catch {
		return new Map();
	}
}

async function listChannels(
	token: string,
	signal?: AbortSignal,
	types = "public_channel,private_channel",
	excludeArchived = true,
): Promise<any[]> {
	const all: any[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 5; page++) {
		const data = await slackApi<any>(
			"conversations.list",
			{ types, limit: 200, cursor, exclude_archived: excludeArchived },
			token,
			signal,
		);
		all.push(...(data.channels ?? []));
		cursor = data.response_metadata?.next_cursor || undefined;
		if (!cursor) break;
	}
	return all;
}

function looksLikeChannelId(value: string): boolean {
	return /^[CGD][A-Z0-9]{6,}$/.test(value);
}

type ChannelRef = { id: string; name?: string };

async function resolveChannel(
	input: string | undefined,
	token: string,
	cfg: StoredConfig,
	signal?: AbortSignal,
): Promise<ChannelRef> {
	const raw = (input ?? cfg.defaultChannel ?? "").trim();
	if (!raw) {
		throw new Error(
			"缺少 channel：传入频道名（#general / general）或频道 ID，或在 slack.json 配置 defaultChannel。",
		);
	}
	if (looksLikeChannelId(raw)) return { id: raw };

	const name = raw.replace(/^#/, "").toLowerCase();
	let channels: any[];
	try {
		channels = await listChannels(token, signal);
	} catch (err) {
		throw new Error(
			`无法按名字解析频道 "${raw}"：${(err as Error).message}\n` +
				"可直接传入频道 ID（Slack 打开频道 → 关于 → 频道 ID），或补齐 channels:read / groups:read 权限后重试。",
		);
	}
	const named = channels.map((c) => ({ id: String(c.id), name: String(c.name ?? "") }));

	const exact = named.find((c) => c.name.toLowerCase() === name);
	if (exact) return exact;

	const fuzzy = named.filter((c) => c.name.toLowerCase().includes(name));
	if (fuzzy.length === 1) return fuzzy[0];
	if (fuzzy.length > 1) {
		throw new Error(
			`频道名 "${raw}" 不唯一，候选：${fuzzy
				.slice(0, 10)
				.map((c) => `#${c.name}(${c.id})`)
				.join(", ")}`,
		);
	}

	const suggestion = named
		.slice(0, 15)
		.map((c) => `#${c.name}`)
		.join(", ");
	throw new Error(
		`找不到频道 "${raw}"（已检索 ${named.length} 个频道）。` +
			(suggestion ? `\n可见频道示例：${suggestion}` : "") +
			"\n可直接传入频道 ID：Slack 中打开频道 → 关于 → 频道 ID。",
	);
}

// ---------------------------------------------------------------------------
// 文本格式化
// ---------------------------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, "0");

function fmtTime(ts?: string | number): string {
	const n = Number(ts);
	if (!n) return "-";
	const d = new Date(n * 1000);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtMessage(m: any, users: Map<string, string>): string {
	const who = m.user
		? (users.get(String(m.user)) ?? String(m.user))
		: (m.username ?? m.bot_id ?? m.subtype ?? "unknown");

	const bits: string[] = [];
	if (m.thread_ts && m.thread_ts !== m.ts) bits.push(`回复于 thread_ts=${m.thread_ts}`);
	else if (m.reply_count) bits.push(`${m.reply_count} 条回复，thread_ts=${m.ts}`);
	if (m.reactions?.length) {
		bits.push(m.reactions.map((r: any) => `:${r.name}:×${r.count}`).join(" "));
	}
	if (m.files?.length) {
		bits.push(`${m.files.length} 个文件：${m.files.map((f: any) => f.name ?? f.title ?? f.id).join(", ")}`);
	}
	if (m.subtype) bits.push(`subtype=${m.subtype}`);

	const body = String(m.text ?? "").replace(/\r/g, "").trim();
	const safeBody = (body || (m.files?.length ? "(无文本，有附件)" : "(空消息)")).replace(/\n/g, "\n    ");

	return `[${fmtTime(m.ts)}] ${who}: ${safeBody}${bits.length ? `\n    {${bits.join("; ")}}` : ""} (ts=${m.ts})`;
}

function finalize(text: string, details: SlackDetails) {
	const truncated = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	let out = truncated.content;
	if (truncated.truncated) {
		out += `\n\n[输出已截断：共 ${text.split("\n").length} 行，仅显示前 ${DEFAULT_MAX_LINES} 行 / ${Math.round(
			DEFAULT_MAX_BYTES / 1024,
		)}KB]`;
	}
	return {
		content: [{ type: "text" as const, text: out || "(空)" }],
		details,
	};
}

async function getPermalink(
	token: string,
	channel: string,
	ts: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	try {
		const data = await slackApi<any>("chat.getPermalink", { channel, message_ts: ts }, token, signal);
		return data.permalink as string | undefined;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// 工具 schema
// ---------------------------------------------------------------------------

const readSchema = Type.Object({
	action: StringEnum(["channels", "history", "thread", "search", "users", "members"] as const),
	channel: Type.Optional(
		Type.String({ description: "频道名（#general / general）或频道 ID（C0123…）；缺省用配置的 defaultChannel" }),
	),
	thread_ts: Type.Optional(Type.String({ description: "父消息 ts（action=thread 必填）" })),
	query: Type.Optional(
		Type.String({ description: "搜索词（action=search）；支持 Slack 语法，如 in:#general、from:@alice" }),
	),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "条数上限，默认 30（channels 为 200）" })),
	oldest: Type.Optional(Type.String({ description: "起始时间戳/日期（history），如 1710000000.000000" })),
	latest: Type.Optional(Type.String({ description: "结束时间戳/日期（history）" })),
});

const writeSchema = Type.Object({
	action: StringEnum(["send", "reply", "update", "delete", "react", "unreact"] as const),
	channel: Type.Optional(
		Type.String({ description: "频道名（#general / general）或频道 ID（C0123…）；缺省用配置的 defaultChannel" }),
	),
	text: Type.Optional(Type.String({ description: "消息文本（Slack mrkdwn 语法）；send/reply/update 必填" })),
	thread_ts: Type.Optional(Type.String({ description: "在该消息的时间线下回复（reply 必填，send 可选）" })),
	ts: Type.Optional(Type.String({ description: "目标消息 ts（update/delete/react/unreact 必填）" })),
	emoji: Type.Optional(Type.String({ description: "表情短名，如 tada（不要带冒号）；react/unreact 必填" })),
});

// ---------------------------------------------------------------------------
// /slack 命令
// ---------------------------------------------------------------------------

function describeAuth(result: AuthTestResult): string {
	return `工作区 ${result.team ?? "?"} (${result.team_id ?? "?"}) · 身份 ${result.user ?? "?"}${
		result.bot_id ? ` · bot_id=${result.bot_id}` : ""
	}`;
}

async function showStatus(ctx: ExtensionCommandContext, signal?: AbortSignal): Promise<void> {
	const tokens = await getTokens();
	const lines: string[] = [`配置文件：${CONFIG_PATH}`];
	lines.push(`bot token：${maskToken(tokens.bot)}${process.env.SLACK_BOT_TOKEN ? "（环境变量）" : ""}`);
	lines.push(`user token：${maskToken(tokens.user)}${process.env.SLACK_USER_TOKEN ? "（环境变量）" : ""}`);
	if (tokens.cfg.defaultChannel) lines.push(`默认频道：${tokens.cfg.defaultChannel}`);

	if (!tokens.bot && !tokens.user) {
		lines.push("", SETUP_HINT);
	} else {
		for (const [label, token] of [
			["bot", tokens.bot],
			["user", tokens.user],
		] as const) {
			if (!token) continue;
			try {
				lines.push(`  ${label}: ✓ ${describeAuth(await authTest(token, signal))}`);
			} catch (err) {
				lines.push(`  ${label}: ✗ ${(err as Error).message}`);
			}
		}
		if (tokens.bot && !tokens.user) {
			lines.push("提示：slack_read action=search 需要 User Token（xoxp-，scope: search:read）。");
		}
	}

	ctx.ui.notify(lines.join("\n"), "info");
}

async function saveToken(ctx: ExtensionCommandContext, kind: "bot" | "user", token: string): Promise<void> {
	const cfg = await loadConfig();
	if (kind === "user") cfg.userToken = token;
	else cfg.botToken = token;
	await saveConfig(cfg);
	usersCache = null;
}

async function runSlackCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
	const [subRaw, ...rest] = args.trim().split(/\s+/);
	const sub = (subRaw ?? "").toLowerCase();
	const tokens = await getTokens();

	if (!sub || sub === "status") {
		await showStatus(ctx);
		return;
	}

	if (sub === "token" || sub === "set" || sub === "login") {
		if (!ctx.hasUI) {
			ctx.ui.notify("请在有界面的会话里运行 /slack token（避免 token 进入对话记录）。", "error");
			return;
		}
		const input = await ctx.ui.input(
			"粘贴 Slack token（xoxb-… 机器人 / xoxp-… 用户）",
			"xoxb-…",
		);
		if (!input?.trim()) return;
		const token = input.trim();
		try {
			const info = await authTest(token);
			const kind: "bot" | "user" = token.startsWith("xoxp-") ? "user" : "bot";
			await saveToken(ctx, kind, token);
			ctx.ui.notify(`✓ 已保存 ${kind} token\n${describeAuth(info)}`, "info");
		} catch (err) {
			ctx.ui.notify(`token 校验失败，未保存：${(err as Error).message}`, "error");
		}
		return;
	}

	if (sub === "test") {
		if (!tokens.bot && !tokens.user) {
			ctx.ui.notify(SETUP_HINT, "error");
			return;
		}
		const lines: string[] = [];
		for (const [label, token] of [
			["bot", tokens.bot],
			["user", tokens.user],
		] as const) {
			if (!token) continue;
			try {
				lines.push(`✓ ${label}: ${describeAuth(await authTest(token))}`);
			} catch (err) {
				lines.push(`✗ ${label}: ${(err as Error).message}`);
			}
		}
		ctx.ui.notify(lines.join("\n"), lines.some((l) => l.startsWith("✗")) ? "error" : "info");
		return;
	}

	if (sub === "default") {
		const channel = rest.join(" ").trim();
		if (!channel) {
			ctx.ui.notify(`当前默认频道：${tokens.cfg.defaultChannel ?? "(未设置)"}\n用法：/slack default #general`, "info");
			return;
		}
		const cfg = await loadConfig();
		cfg.defaultChannel = channel;
		await saveConfig(cfg);
		ctx.ui.notify(`✓ 默认频道已设为 ${channel}`, "info");
		return;
	}

	if (sub === "send") {
		const match = rest.join(" ").match(/^(\S+)\s+([\s\S]+)$/);
		if (!match) {
			ctx.ui.notify("用法：/slack send #频道 消息内容", "info");
			return;
		}
		const token = pickToken(tokens, "write");
		const channel = await resolveChannel(match[1], token, tokens.cfg);
		const posted = await slackApi<any>("chat.postMessage", { channel: channel.id, text: match[2] }, token);
		ctx.ui.notify(`✓ 已发送到 ${channel.name ? `#${channel.name}` : channel.id} (ts=${posted.ts})`, "info");
		return;
	}

	ctx.ui.notify("用法：/slack [status|token|test|default #频道|send #频道 内容]", "info");
}

// ---------------------------------------------------------------------------
// 扩展入口
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "slack_read",
		label: "Slack Read",
		description:
			"读取 Slack：列出频道(channels)、读频道消息(history)、读线程(thread)、搜索消息(search，需 user token)、" +
			"查用户(users)、查频道成员(members)。时间为服务器本地时间，消息末尾带 ts 可用于回复/引用。",
		promptSnippet: "读取 Slack 频道、消息、线程、搜索、用户",
		promptGuidelines: [
			"Use slack_read when the user asks to check Slack channels, read Slack messages or threads, find users, or search Slack.",
		],
		annotations: { readOnlyHint: true },
		parameters: readSchema,
		async execute(_toolCallId, params, signal) {
			const tokens = await getTokens();
			const cfg = tokens.cfg;

			switch (params.action) {
				case "channels": {
					const token = pickToken(tokens, "read");
					const channels = await listChannels(token, signal);
					const rows = channels
						.slice()
						.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")))
						.map((c) => {
							const flags = [
								c.is_private ? "私有" : "公开",
								c.is_member === false ? "未加入" : "已加入",
								c.is_archived ? "已归档" : null,
							]
								.filter(Boolean)
								.join(",");
							const topic = String(c.purpose?.value ?? c.topic?.value ?? "")
								.replace(/\s+/g, " ")
								.trim()
								.slice(0, 100);
							return `#${c.name}  id=${c.id}  (${flags})${topic ? ` — ${topic}` : ""}`;
						});
					const text = rows.length
						? `可见频道 ${rows.length} 个：\n${rows.join("\n")}`
						: "没有可见频道（检查 channels:read / groups:read 权限）。";
					return finalize(text, { action: params.action, count: rows.length });
				}

				case "history": {
					const token = pickToken(tokens, "read");
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					const limit = params.limit ?? 30;
					const data = await slackApi<any>(
						"conversations.history",
						{ channel: channel.id, limit, oldest: params.oldest, latest: params.latest },
						token,
						signal,
					);
					const users = await getUserMap(token, signal);
					const messages = [...(data.messages ?? [])].reverse();
					const label = channel.name ? `#${channel.name}` : channel.id;
					const text = messages.length
						? `${label} (${channel.id}) — ${messages.length} 条消息（时间正序，最多 ${limit} 条）\n${messages
								.map((m) => fmtMessage(m, users))
								.join("\n")}`
						: `${label} (${channel.id}) — 没有消息。`;
					return finalize(text, { action: params.action, count: messages.length, channel: channel.id });
				}

				case "thread": {
					const token = pickToken(tokens, "read");
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					if (!params.thread_ts) {
						throw new Error("thread 需要 thread_ts（父消息的 ts）。可先用 history 查看，消息末尾有 ts=…。");
					}
					const limit = params.limit ?? 100;
					const data = await slackApi<any>(
						"conversations.replies",
						{ channel: channel.id, ts: params.thread_ts, limit },
						token,
						signal,
					);
					const users = await getUserMap(token, signal);
					const messages = data.messages ?? [];
					const text = messages.length
						? `${channel.name ? `#${channel.name}` : channel.id} 线程 ${params.thread_ts} — ${messages.length} 条（时间正序）\n${messages
								.map((m) => fmtMessage(m, users))
								.join("\n")}`
						: `线程 ${params.thread_ts} 没有消息。`;
					return finalize(text, {
						action: params.action,
						count: messages.length,
						channel: channel.id,
						ts: params.thread_ts,
					});
				}

				case "search": {
					const token = pickToken(tokens, "search");
					if (!params.query) {
						throw new Error("search 需要 query。支持 Slack 语法，如 `in:#general budget`、`from:@alice deploy`。");
					}
					const data = await slackApi<any>(
						"search.messages",
						{ query: params.query, count: params.limit ?? 20, sort: "timestamp", sort_dir: "desc" },
						token,
						signal,
					);
					const matches: any[] = data.messages?.matches ?? [];
					const rows = matches.map((m) => {
						const channelName = m.channel?.name ? `#${m.channel.name}` : String(m.channel_id ?? "?");
						const body = String(m.text ?? "")
							.replace(/\r/g, "")
							.replace(/\n/g, " ")
							.slice(0, 300);
						return `[${fmtTime(m.ts)}] ${channelName} ${m.username ?? m.user ?? ""}: ${body} (ts=${m.ts}${
							m.channel?.id ? `, channel=${m.channel.id}` : ""
						})${m.permalink ? `\n    ${m.permalink}` : ""}`;
					});
					const total = data.messages?.total ?? matches.length;
					const text = rows.length
						? `搜索 "${params.query}"：共 ${total} 条，显示 ${rows.length} 条\n${rows.join("\n")}`
						: `搜索 "${params.query}"：无结果。`;
					return finalize(text, { action: params.action, count: rows.length });
				}

				case "users": {
					const token = pickToken(tokens, "read");
					const users = await fetchUsers(token, signal);
					const query = params.query
						? params.query.replace(/^@/, "").toLowerCase()
						: undefined;
					const limit = params.limit ?? 100;
					const matched = users
						.filter((u) => {
							if (!query) return true;
							const hay = [u.name, u.real_name, u.profile?.display_name, u.profile?.email, u.id]
								.filter(Boolean)
								.join(" ")
								.toLowerCase();
							return hay.includes(query);
						})
						.sort((a, b) =>
							String(a.name ?? "").localeCompare(String(b.name ?? "")),
						)
						.slice(0, limit);
					const rows = matched.map((u) => {
						const name = u.profile?.display_name || u.real_name || u.name || u.id;
						const email = u.profile?.email ? ` · ${u.profile.email}` : "";
						const flags = [u.is_bot ? "bot" : null, u.deleted ? "已停用" : null].filter(Boolean).join(",");
						return `${name} (@${u.name ?? "?"}) id=${u.id}${flags ? ` (${flags})` : ""}${email}`;
					});
					const text = rows.length
						? `用户 ${rows.length} 个${query ? `（匹配 "${params.query}"）` : ""}：\n${rows.join("\n")}`
						: `没有匹配 "${params.query}" 的用户。`;
					return finalize(text, { action: params.action, count: rows.length });
				}

				case "members": {
					const token = pickToken(tokens, "read");
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					const limit = params.limit ?? 100;
					const data = await slackApi<any>(
						"conversations.members",
						{ channel: channel.id, limit: Math.min(limit, 200) },
						token,
						signal,
					);
					const ids: string[] = data.members ?? [];
					const users = await getUserMap(token, signal);
					const rows = ids.map((id) => `${users.get(id) ?? id} (${id})`);
					const text = rows.length
						? `${channel.name ? `#${channel.name}` : channel.id} 成员 ${rows.length} 个：\n${rows.join("\n")}`
						: `${channel.name ? `#${channel.name}` : channel.id} 没有可见成员。`;
					return finalize(text, { action: params.action, count: rows.length, channel: channel.id });
				}
			}

			throw new Error(`未知 action: ${String(params.action)}`);
		},
	});

	pi.registerTool({
		name: "slack_write",
		label: "Slack Write",
		description:
			"写入 Slack：发消息(send)、线程回复(reply)、编辑(update)、删除(delete)、加表情(react)、取消表情(unreact)。" +
			"send/reply/update 使用 Slack mrkdwn 文本；删除类操作前应先向用户确认。",
		promptSnippet: "在 Slack 发消息、回复线程、编辑/删除消息、加表情",
		promptGuidelines: [
			"Use slack_write when the user asks to send, reply to, edit, delete, or react to a Slack message.",
			"Before slack_write with action delete, confirm with the user which message will be removed.",
		],
		annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true },
		parameters: writeSchema,
		async execute(_toolCallId, params, signal) {
			const tokens = await getTokens();
			const cfg = tokens.cfg;
			const token = pickToken(tokens, "write");

			switch (params.action) {
				case "send":
				case "reply": {
					if (!params.text?.trim()) throw new Error(`${params.action} 需要 text。`);
					if (params.action === "reply" && !params.thread_ts) {
						throw new Error("reply 需要 thread_ts（要回复的父消息 ts）。");
					}
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					const posted = await slackApi<any>(
						"chat.postMessage",
						{
							channel: channel.id,
							text: params.text,
							thread_ts: params.thread_ts,
							mrkdwn: true,
						},
						token,
						signal,
					);
					const permalink = await getPermalink(token, channel.id, String(posted.ts), signal);
					const where = channel.name ? `#${channel.name}` : channel.id;
					return finalize(
						`✓ 已发送到 ${where}${params.thread_ts ? `（线程 ${params.thread_ts}）` : ""}\n` +
							`ts=${posted.ts}${permalink ? `\n${permalink}` : ""}\n\n${params.text}`,
						{
							action: params.action,
							count: 1,
							channel: channel.id,
							ts: String(posted.ts),
							permalink,
						},
					);
				}

				case "update": {
					if (!params.ts) throw new Error("update 需要 ts（要编辑的消息 ts）。");
					if (!params.text?.trim()) throw new Error("update 需要 text。");
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					const updated = await slackApi<any>(
						"chat.update",
						{ channel: channel.id, ts: params.ts, text: params.text },
						token,
						signal,
					);
					const permalink = await getPermalink(token, channel.id, String(updated.ts ?? params.ts), signal);
					return finalize(
						`✓ 已更新 ${channel.name ? `#${channel.name}` : channel.id} 中的消息 ts=${params.ts}${permalink ? `\n${permalink}` : ""}`,
						{
							action: params.action,
							count: 1,
							channel: channel.id,
							ts: String(updated.ts ?? params.ts),
							permalink,
						},
					);
				}

				case "delete": {
					if (!params.ts) throw new Error("delete 需要 ts（要删除的消息 ts）。");
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					await slackApi<any>(
						"chat.delete",
						{ channel: channel.id, ts: params.ts },
						token,
						signal,
					);
					return finalize(
						`✓ 已删除 ${channel.name ? `#${channel.name}` : channel.id} 中的消息 ts=${params.ts}`,
						{ action: params.action, count: 1, channel: channel.id, ts: params.ts },
					);
				}

				case "react":
				case "unreact": {
					if (!params.ts) throw new Error(`${params.action} 需要 ts（目标消息 ts）。`);
					const emoji = params.emoji?.replace(/:/g, "").trim();
					if (!emoji) throw new Error(`${params.action} 需要 emoji（英文短名，如 tada）。`);
					const channel = await resolveChannel(params.channel, token, cfg, signal);
					await slackApi<any>(
						params.action === "react" ? "reactions.add" : "reactions.remove",
						{ channel: channel.id, timestamp: params.ts, name: emoji },
						token,
						signal,
					);
					return finalize(
						`✓ 已${params.action === "react" ? "添加" : "移除"}表情 :${emoji}:（${channel.name ? `#${channel.name}` : channel.id}, ts=${params.ts}）`,
						{ action: params.action, count: 1, channel: channel.id, ts: params.ts },
					);
				}
			}

			throw new Error(`未知 action: ${String(params.action)}`);
		},
	});

	pi.registerCommand("slack", {
		description: "Slack 接入：状态 / 设置 token / 测试 / 默认频道 / 发消息",
		getArgumentCompletions: (prefix: string) => {
			const items = ["status", "token", "test", "default", "send"].map((value) => ({ value, label: value }));
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			try {
				await runSlackCommand(pi, args, ctx);
			} catch (err) {
				ctx.ui.notify(`Slack 出错：${(err as Error).message}`, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const tokens = await getTokens();
		if (!tokens.bot && !tokens.user) {
			ctx.ui.setStatus("slack", "Slack: 未配置 token（/slack token）");
		} else {
			ctx.ui.setStatus("slack", "Slack: 已配置");
		}
	});
}
