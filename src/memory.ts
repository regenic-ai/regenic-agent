import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MemoryKind = "about" | "rule" | "log";

/** Characters of each memory text that enter the prompt. Longer text keeps its latest part. */
export const MEMORY_LIMITS = { role: 1_500, about: 1_500, rules: 3_000, log: 2_000 } as const;

export const DEFAULT_ROLE = "你是用户的个人助手，替用户处理事情。能直接回答就直接回答，缺关键信息时向用户提问。";

const RECENT_LIMIT = 10;

export interface MemoryPage {
  role: string;
  about: string;
  rules: string;
  log: string;
}

/** A line the assistant saved through `remember`. It stays listed while the line is still on the page. */
export interface RememberedLine {
  id: string;
  kind: MemoryKind;
  line: string;
  day: string;
  at: string;
}

/** What enters the prompt text. */
export interface MemoryProfile {
  role: string;
  about: string;
  rules: string;
}

export class MemoryFiles {
  constructor(private readonly directory: string, private readonly timeZone: string) {
    mkdirSync(join(directory, "log"), { recursive: true });
    for (const name of ["role.md", "about.md", "rules.md"]) {
      const path = join(directory, name);
      try {
        readFileSync(path);
      } catch {
        writeFileSync(path, "");
      }
    }
  }

  page(now = new Date()): MemoryPage {
    return {
      role: read(join(this.directory, "role.md")) || DEFAULT_ROLE,
      about: read(join(this.directory, "about.md")),
      rules: read(join(this.directory, "rules.md")),
      log: read(this.path("log", now)),
    };
  }

  recent(now = new Date()): RememberedLine[] {
    const day = dayStamp(now, this.timeZone);
    const page = this.page(now);
    return this.readRecent().filter((entry) =>
      (entry.kind !== "log" || entry.day === day) && lines(fieldOf(page, entry.kind)).includes(entry.line));
  }

  remember(kind: MemoryKind, text: string, now: Date): void {
    const line = kind === "log" ? `- ${text.trim()}` : text.trim();
    if (line === "-" || !line) return;
    append(this.path(kind, now), line);
    const entry = { id: randomUUID(), kind, line, day: dayStamp(now, this.timeZone), at: now.toISOString() };
    this.writeRecent([...this.recent(now), entry].slice(-RECENT_LIMIT));
  }

  /** Removes the last copy of a remembered line from its page. */
  forget(id: string, now: Date): void {
    const entry = this.recent(now).find((item) => item.id === id);
    if (!entry) return;
    const current = read(this.path(entry.kind, now)).split("\n");
    current.splice(current.map((line) => line.trim()).lastIndexOf(entry.line), 1);
    const body = current.join("\n").trim();
    writeFileSync(this.path(entry.kind, now), body ? `${body}\n` : "");
    this.writeRecent(this.recent(now).filter((item) => item.id !== id));
  }

  write(kind: MemoryKind | "role", text: string, now: Date): void {
    const body = text.replace(/\r\n/g, "\n").trim();
    const saved = kind === "role" && body === DEFAULT_ROLE ? "" : body;
    writeFileSync(this.path(kind, now), saved ? `${saved}\n` : "");
  }

  private path(kind: MemoryKind | "role", now: Date): string {
    if (kind === "role") return join(this.directory, "role.md");
    if (kind === "about") return join(this.directory, "about.md");
    if (kind === "rule") return join(this.directory, "rules.md");
    return join(this.directory, "log", `${dayStamp(now, this.timeZone)}.md`);
  }

  private readRecent(): RememberedLine[] {
    try {
      const parsed = JSON.parse(readFileSync(join(this.directory, "recent.json"), "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed as RememberedLine[] : [];
    } catch {
      return [];
    }
  }

  private writeRecent(entries: RememberedLine[]): void {
    writeFileSync(join(this.directory, "recent.json"), JSON.stringify(entries));
  }
}

export function memoryProfile(page: MemoryPage): MemoryProfile {
  return {
    role: clip(page.role, MEMORY_LIMITS.role) || DEFAULT_ROLE,
    about: clip(page.about, MEMORY_LIMITS.about),
    rules: clip(page.rules, MEMORY_LIMITS.rules),
  };
}

export function memoryToday(page: MemoryPage): string {
  return clip(page.log, MEMORY_LIMITS.log);
}

function fieldOf(page: MemoryPage, kind: MemoryKind): string {
  return kind === "about" ? page.about : kind === "rule" ? page.rules : page.log;
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

function clip(value: string, limit: number): string {
  const text = value.trim();
  return text.length <= limit ? text : text.slice(text.length - limit);
}

function dayStamp(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function append(path: string, line: string): void {
  const current = read(path);
  writeFileSync(path, current ? `${current}\n${line}\n` : `${line}\n`);
}
