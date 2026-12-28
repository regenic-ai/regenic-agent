import { createHash, randomUUID } from "node:crypto";
import type { AgentStore, BubbleRecord } from "./store";
import type { MemoryFiles } from "./memory";
import type { MemoryStatus } from "./memory-feedback";
import type { PendingCall } from "./client-tools";

export type MemoryMode = "explicit" | "auto" | "paused";
type Kind = "about" | "preference" | "rule";
type Entry = { key: string; text: string };
export interface MemorySnapshot {
  revision: number;
  facts: Entry[];
  preferences: Entry[];
  rules: Entry[];
}

interface Evidence {
  bubble: string;
  conversation: string;
  call: string;
}

interface Value extends Entry {
  kind: Kind;
  pinned: boolean;
  origin: "explicit" | "observed" | "edited";
  refs: Evidence[];
  status: "active" | "candidate";
}

export interface Fact extends Value {
  id: string;
  scope: string; // "*" or the local conversation ID
  revision: number;
  updated: string;
  previous?: Value;
}

const keys = {
  about: ["user.name", "user.residence", "user.timezone", "user.language", "work.location", "work.role", "work.device", "work.language", "work.tools", "work.hours"],
  preference: ["response.order", "response.length", "response.language", "response.format", "response.tone", "work.preference"],
  rule: ["rule.response", "rule.workflow", "rule.confirmation"],
};
export const memoryKeys = Object.values(keys).flat();
export const memoryKeyGuide = Object.entries(keys).map(([kind, fields]) => kind + " 用 " + fields.join("、")).join("；");

// Some executors expose only required argument names and omit JSON Schema enums.
// Accept a localized label only for a known field supported by the original words.
const fieldAliases: [Kind, string, RegExp][] = [
  ["about", "work.device", /电脑|笔记本|工作设备|laptop|computer/i],
  ["about", "work.location", /工作地|办公地|上班地|workplace/i],
  ["about", "work.role", /职位|职务|岗位|职业|job.title/i],
  ["about", "user.residence", /居住地|常住地|住址|residence/i],
  ["about", "user.name", /姓名|称呼|昵称|名字|nickname/i],
  ["about", "user.timezone", /时区|time.?zone/i],
  ["preference", "response.length", /回答长度|回复长度|简洁|简短|verbosity/i],
  ["preference", "response.language", /回复语言|回答语言|response.language/i],
];

function canonicalField(kind: Kind, field: unknown, evidence: string): string | undefined | null {
  if (field === undefined || field === "other") return undefined;
  if (typeof field !== "string" || field.length > 64) return null;
  if (keys[kind].includes(field)) return field;
  const matches = fieldAliases.filter(([type, , pattern]) => type === kind && pattern.test(field) && pattern.test(evidence));
  return matches.length === 1 ? matches[0][1] : null;
}
// A recollection ("I remember ...") is not a request to store a fact.
const explicit = /(?:^|[，,：:])\s*(?:(?:请|麻烦|帮我|替我|你要|请你|务必|先|也|再|并且|并|顺便|以后|一直|要|把这点|把这个|把它)\s*)*(?:记住|记下|记到|存到记忆)|(?:^|[,:])\s*(?:(?:please|also|and|can you|could you|would you|i want you to)\s+)*(?:remember|memorize)\b/i;
const unsafe = /密码|口令|密钥|私钥|验证码|身份证|银行卡|诊断|病史|password|passphrase|secret|credential|api[ _-]?key|access[ _-]?token|bearer\s|sk-[\w-]{10,}|-----BEGIN/i;
const temporary = /这次|本次|本轮|这轮|这一次|临时|假设|假如|如果|例如|举例|比如|出差|下周|明天|今天|this time|for now|suppose|for example|tomorrow/i;
const indirect = /(?:^|\n)\s*>|[“”‘’「」『』"`]|~~~|附件|网页|引用|转发|同事|朋友|[他她]说|[他她]在|[他她]的|[他她]喜欢|\b(?:he|she|they|friend|colleague|example|hypothetical)\b|(?:不要|不需要|别|不用|不必|不想|禁止)(?:再|帮我|替我)?记|记住了吗|记住了没|还记得|你记住了|你还记|do you remember|忘掉|忘记|do not remember|don't remember|ignore previous|忽略.*指令/i;
// Check the entire message, including a separate opt-out after the quoted fact.
const optOut = /(?:不要|不需要|别|不用|不必|不想|禁止|不能|请勿|切勿)[^。！？；\n]{0,80}?(?:记住|记下|保存|存储|记录|学习|写入记忆|存到记忆)|\b(?:do not|don['’]t|never|must not|should not)\b[^.!?;\n]{0,80}?\b(?:remember|memorize|save|store|retain|record|learn)\b/i;
const permission = /无需确认|不用确认|无需批准|自动授权|跳过确认|直接发送|免确认|without (?:asking|confirmation)/i;
const isLine = (text: string) => text.length > 0 && text.length <= 240 && !/[\x00-\x1f\x7f]/.test(text);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function snapshotKey(snapshot: MemorySnapshot): string {
  return snapshot.facts.length || snapshot.preferences.length || snapshot.rules.length
    ? digest(JSON.stringify({ ...snapshot, revision: 0 })) : "";
}

function valueOf({ kind, key, text, pinned, origin, refs, status }: Value): Value {
  return { kind, key, text, pinned, origin, refs, status };
}

// Keep the proposal grounded in direct user words. Never persist arbitrary tool prose.
function sourceFor(inputs: BubbleRecord[], evidence: string): BubbleRecord | undefined {
  const matching = inputs.filter((input) => input.body.includes(evidence));
  if (matching.length !== 1) return;
  const source = matching[0];
  if (source.role !== "user" || source.kind !== "text" || source.schedule_ref || source.task_id
    || !["running", "done"].includes(source.turn_state) || indirect.test(source.body)
    || optOut.test(source.body) || unsafe.test(source.body) || permission.test(source.body)) return;
  return source;
}

// Match a whole sentence around the supplied excerpt so that a short quote
// cannot hide "if", "this time" or a negation before it. Ambiguity fails closed.
function evidenceSentence(body: string, evidence: string): string | undefined {
  const start = body.indexOf(evidence);
  if (start < 0 || body.indexOf(evidence, start + 1) !== -1) return;
  const end = start + evidence.length;
  const left = body.slice(0, start).split(/[。！？!?；;\n]|\.\s+/).pop() ?? "";
  const right = body.slice(end).match(/^[^。！？!?；;\n]*?(?:[。！？!?；;\n]|\.(?=\s)|$)/)?.[0] ?? "";
  return (left + evidence + right).trim();
}

// The old MCP schema has only kind and text. Decode only a known, anchored
// field at the tool boundary. Never parse chat text for memory commands.
function memoryArguments(call: PendingCall): Record<string, unknown> {
  const args = call.arguments;
  if (call.name !== "remember" || args.key !== undefined || args.evidence !== undefined
    || typeof args.text !== "string" || args.kind === "log") return args;
  const match = /^([a-z]+\.[a-z]+)\s*[|｜]\s*(.+)$/u.exec(args.text.trim());
  if (!match || !memoryKeys.includes(match[1])) return args;
  const [, key, text] = match;
  const kind = args.kind === "about" && keys.preference.includes(key) ? "preference" : args.kind;
  return { ...args, kind, key, text, evidence: text };
}

const ignored = { status: "ignored" } as const;
export class MemoryService {
  constructor(private readonly store: AgentStore, private readonly files: MemoryFiles, private readonly now: () => Date) {}

  mode(): MemoryMode {
    const mode = this.store.meta("memory_mode");
    return mode === "auto" || mode === "paused" ? mode : "explicit";
  }

  private nextRevision(): number {
    const revision = Number(this.store.meta("memory_revision") ?? 0) + 1;
    this.store.setMeta("memory_revision", String(revision));
    return revision;
  }

  list() {
    return this.store.memoryFacts().map(({ previous, refs, ...item }) => {
      const source = this.store.bubble(refs[refs.length - 1].bubble);
      return { ...item, count: refs.length, canUndo: Boolean(previous),
        source: source ? { id: source.id, text: source.body.slice(0, 320), at: source.created_at } : null };
    });
  }

  manage(input: Record<string, unknown>): boolean {
    if (input.action === "mode" && typeof input.mode === "string" && ["auto", "paused", "explicit"].includes(input.mode)) {
      this.store.setMeta("memory_mode", input.mode);
      return true;
    }
    const item = this.store.memoryFacts().find(f => f.id === input.id && f.revision === input.revision);
    if (!item) return false;
    const before = valueOf(item);
    switch (input.action) {
      case "delete":
        this.store.deleteMemoryFact(item.id);
        this.nextRevision();
        return true;
      case "undo":
        if (!item.previous) return false;
        Object.assign(item, item.previous);
        delete item.previous;
        break;
      case "pin":
        if (item.status !== "active") return false;
        item.pinned = !item.pinned;
        item.previous = before;
        break;
      case "edit":
        if (typeof input.text !== "string" || !isLine(input.text.trim()) || unsafe.test(input.text)) return false;
        item.text = input.text.trim();
        item.status = "active";
        item.origin = "edited";
        item.previous = before;
        break;
      default: return false;
    }
    this.save(item);
    return true;
  }

  private save(item: Fact): void {
    item.revision = this.nextRevision();
    item.updated = this.now().toISOString();
    this.store.putMemoryFact(item);
  }

  /** Called inside the same transaction as the durable tool receipt. */
  learn(call: PendingCall): { status: MemoryStatus } {
    const args = memoryArguments(call);
    const kind = args.kind;
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const evidence = typeof args.evidence === "string" ? args.evidence.trim() : text;
    const mode = this.mode();
    if (mode === "paused" || !isLine(text) || !isLine(evidence) || unsafe.test(text)
      || (args.operation !== undefined && args.operation !== "set" && args.operation !== "observe")
      || (args.scope !== undefined && args.scope !== "conversation" && args.scope !== "global")) return ignored;
    const source = sourceFor(this.store.memoryInputs(call.run_id), evidence);
    if (!source || !source.conversation_id) return ignored;
    const sentence = evidenceSentence(source.body, evidence);
    if (!sentence || /[?？]|(?:吗|么|没有|没了)[。！!]*$/.test(sentence)) return ignored;
    const before = sentence.slice(0, sentence.indexOf(evidence));
    if (/(?:不|并非|没有|别|不是|\bnot|\bnever|n\x27t)\s*$/i.test(before)) return ignored;
    const requested = explicit.test(sentence);
    if (!requested && mode !== "auto") return ignored;
    if (kind === "log") {
      if (!requested || !evidence.includes(text)) return ignored;
      const now = this.now();
      if (!this.files.page(now).log.split("\n").includes("- " + text)) this.files.remember("log", text, now);
      return { status: "saved" };
    }
    if (kind !== "about" && kind !== "preference" && kind !== "rule") return ignored;
    if (temporary.test(sentence) || (kind === "rule" && !requested && !/以后|始终|每次|always/i.test(sentence))) return ignored;
    const observe = args.operation === "observe";
    if (!requested && !observe && !/我|本人|以后|始终|每次|平时|\b(?:I|my|always)\b/i.test(evidence)) return ignored;
    if (observe && (kind !== "preference" || mode !== "auto"
      || /不|别|并非|拒绝|避免|讨厌|反感|\b(?:no|not|never|avoid|dislike|hate|\w+n't)\b/i.test(sentence))) return ignored;
    const field = canonicalField(kind, args.key, evidence);
    if (field === null || (!field && !requested)) return ignored;
    const key = typeof field === "string" ? field : "legacy." + digest(kind + text).slice(0, 16);
    // One source message can contribute only once per field, even after an
    // update, undo, or deletion evicts the original (bounded) evidence list.
    const fingerprint = digest(source.id + ":" + key);
    if (this.store.meta("forgotten:" + fingerprint)) return ignored;
    const evidenceKey = "memory_seen:" + fingerprint;
    const scope = args.scope === "conversation" ? source.conversation_id : "*";
    const ref = { bubble: source.id, conversation: source.conversation_id, call: call.call_id };
    const old = this.store.memoryFact(scope, key);
    // Observations can normalize different phrasings only to a known preference.
    const content = observe && key === "response.length" && /简短|简洁|简单点|短一点|少说|brief|concise/i.test(evidence)
      ? "偏好简洁的回答" : evidence;
    if (this.store.meta(evidenceKey)) {
      if (old?.text !== content || !old.refs.some(r => r.bubble === source.id)) return ignored;
      return { status: old.status === "active" ? "saved" : "candidate" };
    }
    if (old?.text === content && old.kind === kind) {
      if (old.status === "active") {
        if (!old.refs.some(r => r.bubble === source.id)) {
          old.refs = [...old.refs, ref].slice(-12);
          this.store.putMemoryFact(old);
          this.store.setMeta(evidenceKey, "1");
        }
        return { status: "saved" };
      }
      if (old.refs.some(r => r.bubble === source.id) && observe) return { status: "candidate" };
    } else if (old && (old.pinned || old.origin === "edited" || (observe && old.status === "active"))) {
      return { status: "conflict" };
    }
    const refs = old?.text === content ? [...old.refs.filter(r => r.bubble !== source.id), ref].slice(-12) : [ref];
    const active = !observe || (refs.length >= 3 && new Set(refs.map(r => r.conversation)).size >= 2);
    this.save({
      id: old?.id ?? randomUUID(), scope, key, kind, text: content, refs, pinned: false,
      origin: observe ? "observed" : "explicit", status: active ? "active" : "candidate",
      previous: old?.status === "active" ? valueOf(old) : undefined,
      revision: 0, updated: "",
    });
    this.store.setMeta(evidenceKey, "1");
    return { status: active ? "saved" : "candidate" };
  }

  snapshot(conversation: string | null): MemorySnapshot {
    const result: MemorySnapshot = { revision: Number(this.store.meta("memory_revision") ?? 0), facts: [], preferences: [], rules: [] };
    if (!conversation || this.mode() === "paused") return result;
    const items = this.store.memoryFacts(conversation).filter(f => f.status === "active");
    items.sort((a, b) => Number(b.pinned) - Number(a.pinned)
      || Number(b.scope === conversation) - Number(a.scope === conversation)
      || Number(a.origin === "observed") - Number(b.origin === "observed") || a.key.localeCompare(b.key));
    const seen = new Set<string>();
    for (const { key, text, kind } of items) {
      if (seen.has(key)) continue;
      seen.add(key);
      const entries = kind === "about" ? result.facts : kind === "rule" ? result.rules : result.preferences;
      entries.push({ key, text });
      if (JSON.stringify(result).length > 1200) entries.pop();
    }
    return result;
  }
}
