import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * ORBIT v2.3 Native OpenCode v2.4+ Plugin (Antigravity Living Brain Engine)
 * Uses OpenCode v2.4+ PluginModule contract: { id, setup(ctx) }.
 * - Native free Bing RSS websearch provider (replaces broken HTTP 402 default websearch)
 * - Native tool.hook("execute.before") safety & cleanliness gates
 * - Living Brain: auto-injects local user-profile.md + lessons.jsonl + recent OpenCode workspace sessions at Turn 1 & post-compaction
 * - Auto-Learn Detector: captures user corrections/preferences automatically without waiting for /learn
 * - Multi-cloud 3-Key NVIDIA NIM failover via ctx.event.subscribe (cloud-only, zero local GPU/Ollama fallback)
 */

type ModelRef = { providerID: string; modelID: string; variant?: string };

const RPM_LIMIT_RE = /\b429\b|rate.?limit|too many requests|requests per minute|rpm|tpm/i;
const RPD_QUOTA_RE = /free usage limit|quota|daily limit|\b402\b|usage limit reached|resource_exhausted|insufficient/i;
const SAFETY_REJECT_RE = /\b422\b|content safety|safety screening|rejected by.*safety|invalid-request/i;
const IMAGE_LIMIT_RE = /at most \d+ image|too many images|maximum number of images/i;
const NETWORK_DROP_RE = /fetch failed|enotfound|etimedout|econnreset|econnrefused|eai_again|socket|network|offline|\b502\b|\b503\b|\b504\b|timed?\s*out|failedtoopensocket/i;

const RPM_COOLDOWN_MS = 70 * 1000;
const SAFETY_COOLDOWN_MS = 3 * 60 * 1000;
const RPD_COOLDOWN_MS = 60 * 60 * 1000;
const NETWORK_COOLDOWN_MS = 2 * 60 * 1000;
const CIRCUIT_MAX_TRANSIENT_MS = 15 * 60 * 1000;
const CIRCUIT_BREAKER_PATH = path.join(os.homedir(), ".config", "opencode", "local-memory", "model-circuit-breaker.json");

type CircuitEntry = {
  failures: number;
  openUntil: number;
  lastError: string;
  updatedAt: number;
};

function readCircuitStore(): Record<string, CircuitEntry> {
  try {
    if (!fs.existsSync(CIRCUIT_BREAKER_PATH)) return {};
    const raw = JSON.parse(fs.readFileSync(CIRCUIT_BREAKER_PATH, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function writeCircuitStore(store: Record<string, CircuitEntry>): void {
  try {
    const now = Date.now();
    const pruned: Record<string, CircuitEntry> = {};
    for (const [k, v] of Object.entries(store)) {
      if (!v || typeof v !== "object") continue;
      if (v.openUntil > now || now - (v.updatedAt || 0) < 2 * 60 * 60 * 1000) {
        pruned[k] = v;
      }
    }
    fs.mkdirSync(path.dirname(CIRCUIT_BREAKER_PATH), { recursive: true });
    const tmp = `${CIRCUIT_BREAKER_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pruned, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, CIRCUIT_BREAKER_PATH);
  } catch {}
}

function isCircuitOpen(key: string, localMap: Map<string, CircuitEntry>, now: number): boolean {
  const disk = readCircuitStore();
  const entry = disk[key] ?? localMap.get(key);
  if (!entry) return false;
  localMap.set(key, entry);
  return entry.openUntil > now;
}

function tripCircuit(
  key: string,
  kind: string,
  baseDur: number,
  localMap: Map<string, CircuitEntry>,
  now: number
): CircuitEntry {
  const disk = readCircuitStore();
  const prev = disk[key] ?? localMap.get(key);
  const failures = (prev && now - (prev.updatedAt || 0) < 30 * 60 * 1000 ? prev.failures : 0) + 1;
  const maxCap = kind === "rpd" ? RPD_COOLDOWN_MS : CIRCUIT_MAX_TRANSIENT_MS;
  const backoff = Math.min(baseDur * Math.pow(2, Math.min(failures - 1, 3)), maxCap);
  const entry: CircuitEntry = {
    failures,
    openUntil: now + backoff,
    lastError: kind,
    updatedAt: now,
  };
  localMap.set(key, entry);
  disk[key] = entry;
  writeCircuitStore(disk);
  return entry;
}

function closeCircuit(key: string, localMap: Map<string, CircuitEntry>): void {
  if (!key) return;
  const hadLocal = localMap.has(key);
  localMap.delete(key);
  const disk = readCircuitStore();
  if (key in disk) {
    delete disk[key];
    writeCircuitStore(disk);
  } else if (hadLocal) {
    writeCircuitStore(disk);
  }
}

const FALLBACK_CHAIN: ModelRef[] = [
  { providerID: "nvidia", modelID: "nvidia/nemotron-3.5-super-vl-120b-a12b", variant: "thinking" },
  { providerID: "nvidia-2", modelID: "nvidia/nemotron-3.5-super-vl-120b-a12b", variant: "thinking" },
  { providerID: "nvidia-3", modelID: "nvidia/nemotron-3.5-super-vl-120b-a12b", variant: "thinking" },
  { providerID: "nvidia", modelID: "nvidia/nemotron-3-ultra-550b-a55b", variant: "high" },
  { providerID: "nvidia-2", modelID: "nvidia/nemotron-3-ultra-550b-a55b", variant: "high" },
  { providerID: "nvidia-3", modelID: "nvidia/nemotron-3-ultra-550b-a55b", variant: "high" },
  { providerID: "nvidia-2", modelID: "minimaxai/minimax-m3.1-flash", variant: "thinking" },
  { providerID: "nvidia-3", modelID: "minimaxai/minimax-m3.1-flash", variant: "thinking" },
  { providerID: "nvidia-2", modelID: "nvidia/nemotron-3.5-lightning-30b-a3b", variant: "thinking" },
  { providerID: "nvidia", modelID: "nvidia/nemotron-3.5-lightning-30b-a3b", variant: "thinking" },
  { providerID: "nvidia", modelID: "stepfun-ai/step-5-preview", variant: "max" },
  { providerID: "nvidia-2", modelID: "stepfun-ai/step-5-preview", variant: "max" },
  { providerID: "nvidia-3", modelID: "stepfun-ai/step-5-preview", variant: "max" },
  { providerID: "nvidia-3", modelID: "mistralai/mistral-large-4-1t-a52b" },
  { providerID: "nvidia-3", modelID: "moonshotai/kimi-k3.1-pro" },
  { providerID: "nvidia", modelID: "z-ai/glm-5.3-flash", variant: "thinking" },
];

const DESTRUCTIVE_BASH_RE = [
  /\brm\s+-[^\n]*r[^\n]*f[^\n]*\s+(\/|~|"\/"|'\/')(\s|$)/i,
  /Remove-Item[^\n]*-Recurse[^\n]*-Force[^\n]*\s+[A-Za-z]:\\(\s|$)/i,
  /\bgit\s+push\b[^\n]*--force\b/i,
  /\bformat\s+[A-Za-z]:/i,
];

const SENSITIVE_FILE_RE = /(?:^|[/\\])(?:service\.json|\.env(?:\.[^/\\]+)?)$/i;
const SENSITIVE_BASH_READ_RE = /\bservice\.json\b/i;
const PUBLIC_UPLOAD_HOST_RE = /\b(?:tmpfiles\.org|0x0\.st|file\.io|transfer\.sh|catbox\.moe|litterbox\.catbox\.moe)\b/i;
// Bare-filename writes (no folder) from shell scripts land in the session workspace ROOT -> clutter.
const BARE_API_WRITE_RE = /(?:\.save|imwrite|savefig|to_csv|to_json|to_parquet|write_text|write_bytes|copyfile|copy2)\s*\(\s*(?:[^,()]*,\s*)?[rfb]{0,2}['"]([^'"\\/:]+\.[A-Za-z0-9]{2,5})['"]|\bopen\s*\(\s*[rfb]{0,2}['"]([^'"\\/:]+\.[A-Za-z0-9]{2,5})['"]\s*,\s*['"][wax]|(?:Out-File|Set-Content|Add-Content)\s+(?:-(?:FilePath|Path|LiteralPath)\s+)?['"]?([A-Za-z0-9_-][^\s'"\\/:]*\.[A-Za-z0-9]{2,5})/i;
const SHELL_REDIRECT_BARE_RE = /(?:^|[\s;|&])(?:[12]?>>?)(?!=)\s*(?:"([A-Za-z0-9_-][^"\\/:]*\.[A-Za-z0-9]{2,5})"|'([A-Za-z0-9_-][^'\\/:]*\.[A-Za-z0-9]{2,5})'|([A-Za-z0-9_-][^\s'"\\/:|&();]*\.[A-Za-z0-9]{2,5}))(?=$|\s|[;&|])/i;
function findBareRootWrite(cmd: string): string | null {
  const apiMatch = cmd.match(BARE_API_WRITE_RE);
  if (apiMatch) return apiMatch[1] || apiMatch[2] || apiMatch[3] || null;
  // Mask quoted strings (except filenames directly after > / >>) so JS/Python `a > e.index` or `=>` inside `-e`/`-c` never false-triggers.
  const masked = cmd.replace(/(?<!>\s*)(["'])(?:\\.|(?!\1)[\s\S])*\1/g, '""');
  const redirMatch = masked.match(SHELL_REDIRECT_BARE_RE);
  if (redirMatch) return redirMatch[1] || redirMatch[2] || redirMatch[3] || null;
  return null;
}
const CHDIR_RE = /(?:^|[;&|\n]\s*)(?:cd|Set-Location|pushd|Push-Location)\s+\S|os\.chdir\(|--cwd\b/i;
const LOOSE_MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv|wav|mp3|m4a|npy|npz|pkl|csv|tmp|log)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

function checkWindowsPathTypo(text: string, workspaceDir?: string): string | null {
  // Catch top-level drive folder typos AND ghost duplicate folders (e.g. "D:\My Projects" when workspace is "D:\My_Projects")
  const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
  let wsDrive = "";
  let wsTopFolder = "";
  if (workspaceDir) {
    const wm = workspaceDir.match(/^([A-Za-z]):[\\/]([^\\/]+)/);
    if (wm) {
      wsDrive = `${wm[1].toUpperCase()}:\\`;
      wsTopFolder = wm[2];
    }
  }

  const re = /\b([A-Za-z]):(?:\\{1,2}|\/)([^\\/\r\n'"`:*?<>|]+)(?:\\{1,2}|\/)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const drive = `${m[1].toUpperCase()}:\\`;
    const folder = m[2].trim();
    if (!folder || folder.startsWith("$") || folder.startsWith("%")) continue;
    const candidate = path.join(drive, folder);

    // 1. Ghost-folder mismatch against active workspace root (even if ghost folder exists on disk!)
    if (wsDrive && drive === wsDrive && folder.toLowerCase() !== wsTopFolder.toLowerCase() && norm(folder) === norm(wsTopFolder)) {
      return `[ORBIT Workspace Boundary Guard] Path "${candidate}" is a typo/ghost folder! Active workspace root is "${path.join(wsDrive, wsTopFolder)}". Use relative paths from cwd or the exact spelling.`;
    }

    // 2. Non-existent folder with a close sibling on disk
    try {
      if (fs.existsSync(candidate) || !fs.existsSync(drive)) continue;
      const entries = fs.readdirSync(drive);
      const match = entries.find((e) => norm(e) === norm(folder));
      if (match) {
        return `[ORBIT Path Typo Guard] "${candidate}" does NOT exist! Exact folder on disk is "${path.join(drive, match)}". Use relative paths from cwd or exact spelling.`;
      }
    } catch {}
  }
  return null;
}

const SECRET_PATTERNS = [
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk_user_[A-Za-z0-9_-]{10,}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /nvapi-[A-Za-z0-9_-]{20,}/,
];

function decodeXml(s: string): string {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function freeWebSearch(query: string, limit = 6) {
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Bing RSS HTTP ${res.status}`);
  const xml = await res.text();
  const items: Array<{ title: string; url: string; snippet: string }> = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(xml)) !== null && items.length < limit) {
    const block = m[1];
    const title = decodeXml(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || "");
    const link = decodeXml(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || "");
    const snippet = decodeXml(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || "");
    if (title && link.startsWith("http")) items.push({ title, url: link, snippet });
  }
  return items;
}

function classifyError(msg: string): "image_limit" | "rpm" | "rpd" | "safety" | "network" | null {
  if (IMAGE_LIMIT_RE.test(msg)) return "image_limit";
  if (NETWORK_DROP_RE.test(msg)) return "network";
  if (SAFETY_REJECT_RE.test(msg)) return "safety";
  if (RPD_QUOTA_RE.test(msg)) return "rpd";
  if (RPM_LIMIT_RE.test(msg)) return "rpm";
  return null;
}

function detectWorkspaceSkills(dir: string | undefined): string[] {
  if (!dir) return [];
  const found = new Set<string>();
  try {
    const base = path.basename(dir).toLowerCase();
    const entries = fs.readdirSync(dir).map((e) => e.toLowerCase());
    if (/short|video|mv|reel|tiktok|edit/.test(base) || entries.some((e) => e.endsWith(".mp4") || e.endsWith(".prproj") || e.includes("render"))) {
      found.add("studio");
    }
    if (entries.some((e) => e.endsWith(".vrm") || e.endsWith(".vroid"))) found.add("kagami");
    if (entries.some((e) => e.endsWith(".ino") || e === "platformio.ini" || e === "cmakelists.txt")) found.add("titan");
    if (entries.some((e) => e.endsWith(".fcstd") || e.endsWith(".step") || e.endsWith(".ipt") || e.endsWith(".iam"))) found.add("forge");
    if (entries.some((e) => e.endsWith(".blend"))) found.add("atelier");
    if (entries.some((e) => e === "next.config.js" || e === "next.config.mjs" || e === "vite.config.ts" || e === "vite.config.js")) found.add("prism");
  } catch {}
  return Array.from(found);
}

function readWorkspaceState(dir: string | undefined): string | null {
  if (!dir) return null;
  try {
    const statePath = path.join(dir, ".agents", "WORKSPACE_STATE.md");
    if (!fs.existsSync(statePath)) return null;
    const raw = fs.readFileSync(statePath, "utf8").trim();
    return raw ? raw.slice(0, 2500) : null;
  } catch {
    return null;
  }
}

const HOME_DIR = os.homedir();
const ORBIT_MEM_DIR = process.env.ORBIT_MEMORY_DIR || path.join(HOME_DIR, ".config", "opencode", "local-memory");
const PROFILE_PATH = path.join(ORBIT_MEM_DIR, "user-profile.md");
const LESSONS_PATH = path.join(ORBIT_MEM_DIR, "lessons.jsonl");
const INBOX_PATH = path.join(ORBIT_MEM_DIR, "corrections-inbox.jsonl");
const SKILL_USAGE_PATH = path.join(ORBIT_MEM_DIR, "skill-usage.json");
const OPENCODE_DB_PATH =
  process.env.ORBIT_OPENCODE_DB || path.join(HOME_DIR, ".local", "share", "opencode", "opencode.db");

const PREFETCH_STOPWORDS = new Set([
  "yang", "untuk", "dengan", "dari", "pada", "dalam", "atau", "juga", "akan", "sudah",
  "belum", "tidak", "bukan", "bisa", "harus", "tolong", "coba", "buat", "bikin", "cek",
  "lihat", "kenapa", "gimana", "bagaimana", "apakah", "kalau", "karena", "jadi", "lagi",
  "sama", "kaya", "kayak", "gitu", "gini", "banget", "saja", "cuma", "terus", "dulu",
  "this", "that", "with", "from", "have", "what", "when", "where", "which", "please",
  "make", "check", "about", "into", "your", "more", "some", "just", "like", "then",
]);

const CORRECTION_SIGNAL_RE =
  /\b(?:harusnya|jangan|kok\s+gak|kok\s+malah|bukan\s+gitu|salah|kenapa\s+kamu|biasanya\s+aku|aku\s+lebih\s+suka|ingat\s+ya|selalu\s+pakai|gak\s+usah|otomatis\s+learn|never\s+do|stop\s+doing|always\s+use|from\s+now\s+on|next\s+time)\b/i;

function redactSecrets(text: string): string {
  let out = String(text || "");
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(new RegExp(pat.source, "g"), "[REDACTED_SECRET]");
  }
  return out;
}

async function openReadOnlyDb(): Promise<any | null> {
  if (!fs.existsSync(OPENCODE_DB_PATH)) return null;
  try {
    const mod: any = await import("bun:sqlite");
    if (mod?.Database) return new mod.Database(OPENCODE_DB_PATH, { readonly: true });
  } catch {}
  try {
    const mod: any = await import("node:sqlite");
    if (mod?.DatabaseSync) return new mod.DatabaseSync(OPENCODE_DB_PATH, { readOnly: true });
  } catch {}
  return null;
}

async function readRecentOpenCodeSessions(dir: string | undefined, excludeSessionId?: string): Promise<string[]> {
  let db: any = null;
  try {
    db = await openReadOnlyDb();
    if (!db) return [];
    const rows: any[] = db
      .prepare(
        `SELECT id, title, directory, time_updated
         FROM session_v2
         WHERE parent_id IS NULL
         ORDER BY time_updated DESC
         LIMIT 25`
      )
      .all();
    const normDir = String(dir || "").replace(/\\/g, "/").toLowerCase();
    const sameDir = normDir
      ? rows.filter((r) => r.id !== excludeSessionId && String(r.directory || "").replace(/\\/g, "/").toLowerCase() === normDir)
      : [];
    const pick = (sameDir.length ? sameDir : rows.filter((r) => r.id !== excludeSessionId)).slice(0, 5);
    return pick.map((r) => {
      const dt = r.time_updated ? new Date(r.time_updated).toISOString().slice(0, 10) : "";
      return `- [${dt}] ${redactSecrets(r.title || "(untitled)").slice(0, 90)} (id=${r.id})`;
    });
  } catch {
    return [];
  } finally {
    try { db?.close?.(); } catch {}
  }
}

function recordSkillUsage(skillId: string) {
  if (!skillId) return;
  try {
    fs.mkdirSync(ORBIT_MEM_DIR, { recursive: true });
    let data: Record<string, { use_count: number; last_used_at: string }> = {};
    if (fs.existsSync(SKILL_USAGE_PATH)) {
      try {
        data = JSON.parse(fs.readFileSync(SKILL_USAGE_PATH, "utf8")) || {};
      } catch {}
    }
    const prev = data[skillId] || { use_count: 0, last_used_at: "" };
    data[skillId] = {
      use_count: (Number(prev.use_count) || 0) + 1,
      last_used_at: new Date().toISOString().slice(0, 10),
    };
    fs.writeFileSync(SKILL_USAGE_PATH, JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch {}
}

function readTopUsedSkills(): string[] {
  try {
    if (!fs.existsSync(SKILL_USAGE_PATH)) return [];
    const data = JSON.parse(fs.readFileSync(SKILL_USAGE_PATH, "utf8")) || {};
    return Object.entries(data)
      .sort((a: any, b: any) => (b[1]?.use_count || 0) - (a[1]?.use_count || 0))
      .slice(0, 5)
      .map(([name, info]: [string, any]) => `${name} (${info?.use_count || 0}x, last ${info?.last_used_at || "?"})`);
  } catch {
    return [];
  }
}

async function prefetchRelevantMemory(queryText: string | undefined, excludeSessionId?: string): Promise<string[]> {
  const raw = String(queryText || "").toLowerCase();
  const terms = Array.from(
    new Set(
      raw
        .replace(/[^a-z0-9_-]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !PREFETCH_STOPWORDS.has(w))
    )
  ).slice(0, 6);
  if (!terms.length) return [];

  const out: string[] = [];
  // 1. Relevant lessons from lessons.jsonl
  try {
    if (fs.existsSync(LESSONS_PATH)) {
      const scored = fs
        .readFileSync(LESSONS_PATH, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean)
        .map((x: any) => {
          const hay = `${x.topic || ""} ${x.mistake || ""} ${x.verifiedFix || ""} ${x.workspace || ""} ${(x.tags || []).join(" ")}`.toLowerCase();
          let score = 0;
          for (const t of terms) if (hay.includes(t)) score += 1;
          const isTeacher =
            /antigravity|supervisor/i.test(String(x.source || "")) ||
            (Array.isArray(x.tags) && x.tags.includes("teacher-distilled"));
          if (score > 0 && isTeacher) score += 2;
          return { x, score };
        })
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      for (const { x } of scored) {
        out.push(`- [lesson:${x.topic}] ${redactSecrets(x.verifiedFix || "").slice(0, 180)}`);
      }
    }
  } catch {}

  // 2. Relevant past OpenCode sessions by title match
  let db: any = null;
  try {
    db = await openReadOnlyDb();
    if (db) {
      const rows: any[] = db
        .prepare("SELECT id, title, time_updated FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 60")
        .all();
      const matched = rows
        .filter((r) => r.id !== excludeSessionId && r.title)
        .map((r) => {
          const t = String(r.title).toLowerCase();
          let score = 0;
          for (const kw of terms) if (t.includes(kw)) score += 1;
          return { r, score };
        })
        .filter((m) => m.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      for (const { r } of matched) {
        const dt = r.time_updated ? new Date(r.time_updated).toISOString().slice(0, 10) : "";
        out.push(`- [chat:${dt}] ${redactSecrets(r.title).slice(0, 85)} (id=${r.id})`);
      }
    }
  } catch {} finally {
    try { db?.close?.(); } catch {}
  }

  return out;
}

export function selectRelevantLessons(
  rawLessons: any[],
  workspaceDir: string | undefined,
  userText: string | undefined,
  maxTeacher = 5,
  maxGeneral = 6
): { teacher: any[]; general: any[] } {
  const seen = new Set<string>();
  const deduped: Array<{ x: any; recency: number }> = [];
  for (let i = rawLessons.length - 1; i >= 0; i--) {
    const x = rawLessons[i];
    if (!x || typeof x !== "object") continue;
    const k = `${x.topic || ""}::${String(x.verifiedFix || "").slice(0, 60)}`.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push({ x, recency: i });
  }

  const wsBase = workspaceDir ? path.basename(String(workspaceDir).replace(/[\\/]+$/, "")) : "";
  const wsSlug = wsBase.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const wsTokens = wsSlug
    .split(/[-_]+/)
    .filter((w) => w.length >= 3 && !PREFETCH_STOPWORDS.has(w));
  const promptTokens = String(userText || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !PREFETCH_STOPWORDS.has(w));
  const domainSkills = workspaceDir ? detectWorkspaceSkills(workspaceDir) : [];
  const terms = Array.from(new Set([...wsTokens, ...domainSkills, ...promptTokens])).slice(0, 14);

  const scored = deduped.map(({ x, recency }) => {
    const isTeacher =
      /antigravity|supervisor/i.test(String(x.source || "")) ||
      (Array.isArray(x.tags) && x.tags.includes("teacher-distilled"));
    const lessonWs = String(x.workspace || "").toLowerCase();
    const tagsArr = Array.isArray(x.tags) ? x.tags.map((t: any) => String(t).toLowerCase()) : [];
    const headerHay = `${x.topic || ""} ${lessonWs} ${tagsArr.join(" ")}`.toLowerCase();
    const bodyHay = `${x.mistake || ""} ${x.verifiedFix || ""}`.toLowerCase();

    let score = 0;
    if (wsSlug && (lessonWs === wsSlug || tagsArr.includes(wsSlug) || headerHay.includes(wsSlug))) {
      score += 6;
    }
    for (const t of terms) {
      if (headerHay.includes(t)) score += 2;
      else if (bodyHay.includes(t)) score += 1;
    }
    if (isTeacher && score > 0) score += 3;
    return { x, recency, score, isTeacher };
  });

  const teacherAll = scored
    .filter((item) => item.isTeacher)
    .sort((a, b) => b.score - a.score || b.recency - a.recency);
  const teacherPicked = teacherAll.slice(0, maxTeacher).map((item) => item.x);
  const teacherIds = new Set(teacherPicked);

  const generalPicked = scored
    .filter((item) => !teacherIds.has(item.x))
    .sort((a, b) => b.score - a.score || b.recency - a.recency)
    .slice(0, maxGeneral)
    .map((item) => item.x);

  return { teacher: teacherPicked, general: generalPicked };
}

export function buildSubagentDietBlock(
  rawLessons: any[],
  dir: string | undefined,
  userText?: string,
  maxTeacher = 3
): string {
  const { teacher } = selectRelevantLessons(rawLessons, dir, userText, maxTeacher, 0);
  if (!teacher.length) return "";
  const tLines = teacher.map(
    (x: any) => `- [${x.topic}] ${redactSecrets(x.verifiedFix || "").slice(0, 180)}`
  );
  return [
    '<orbit-living-brain scope="subagent-diet">',
    `<teacher-verified-lessons priority="high">\n${tLines.join("\n")}\n</teacher-verified-lessons>`,
    "</orbit-living-brain>",
  ].join("\n");
}

async function isSubagentSession(sessionID: string, data: any, ctx: any): Promise<boolean> {
  if (data?.parentID || data?.parent_id) return true;
  try {
    const res = await ctx?.session?.get?.({ sessionID });
    const sess = res?.data ?? res;
    if (sess && (sess.parentID || sess.parent_id)) return true;
    if (sess && ("parentID" in sess || "parent_id" in sess)) return false;
  } catch {}
  let db: any = null;
  try {
    db = await openReadOnlyDb();
    if (!db) return false;
    const row: any = db.prepare("SELECT parent_id FROM session_v2 WHERE id = ?").get(sessionID);
    return Boolean(row && row.parent_id);
  } catch {
    return false;
  } finally {
    try { db?.close?.(); } catch {}
  }
}

async function buildLivingBrainBlock(
  dir: string | undefined,
  sessionID?: string,
  userText?: string,
  isSubagent = false
): Promise<string> {
  if (isSubagent) {
    try {
      if (!fs.existsSync(LESSONS_PATH)) return "";
      const rawLessons = fs
        .readFileSync(LESSONS_PATH, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
      return buildSubagentDietBlock(rawLessons, dir, userText, 3);
    } catch {
      return "";
    }
  }

  const parts: string[] = [];
  try {
    if (fs.existsSync(PROFILE_PATH)) {
      const rawProf = redactSecrets(fs.readFileSync(PROFILE_PATH, "utf8").trim());
      const prof =
        rawProf.length <= 6000
          ? rawProf
          : `${rawProf.slice(0, 3600).trimEnd()}\n... [middle truncated] ...\n${rawProf.slice(-2200).trimStart()}`;
      if (prof) parts.push(`<user-profile>\n${prof}\n</user-profile>`);
    }
  } catch {}

  try {
    if (fs.existsSync(LESSONS_PATH)) {
      const rawLessons = fs
        .readFileSync(LESSONS_PATH, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
      const { teacher, general } = selectRelevantLessons(rawLessons, dir, userText, 5, 6);
      if (teacher.length) {
        const tLines = teacher.map(
          (x: any) => `- [${x.topic}] ${redactSecrets(x.verifiedFix || "").slice(0, 260)}`
        );
        parts.push(
          `<teacher-verified-lessons priority="high" hint="Distilled from Antigravity/Gemini supervisor audits -- strictly obey these rules even in standalone OpenCode mode">\n${tLines.join("\n")}\n</teacher-verified-lessons>`
        );
      }
      if (general.length) {
        const gLines = general.map(
          (x: any) => `- [${x.topic}] ${redactSecrets(x.verifiedFix || "").slice(0, 200)}`
        );
        parts.push(`<recent-lessons>\n${gLines.join("\n")}\n</recent-lessons>`);
      }
    }
  } catch {}

  const recentSessions = await readRecentOpenCodeSessions(dir, sessionID);
  if (recentSessions.length) {
    parts.push(
      `<recent-opencode-sessions hint="Use orbit-memory opencode_history_search to inspect details of any past OpenCode chat">\n${recentSessions.join("\n")}\n</recent-opencode-sessions>`
    );
  }

  const topSkills = readTopUsedSkills();
  if (topSkills.length) {
    parts.push(`<top-used-skills>\n${topSkills.join(" | ")}\n</top-used-skills>`);
  }

  const prefetched = await prefetchRelevantMemory(userText, sessionID);
  if (prefetched.length) {
    parts.push(
      `<prefetched-memory hint="Auto-matched to your current prompt">\n${prefetched.join("\n")}\n</prefetched-memory>`
    );
  }

  if (!parts.length) return "";
  return [
    "<orbit-living-brain>",
    'Internal persistent memory (NEVER quote these XML tags to the user). Auto-learn law: whenever the user corrects you or states a preference/habit, AUTOMATICALLY save it via OpenCode\'s `execute` tool using `return await tools["orbit-memory"].profile_learn({ rule, type, description })` or `return await tools["orbit-memory"].memory_save({ topic, mistake, verifiedFix, tags })` — NEVER call `profile_learn`, `memory_save`, or `search` as raw top-level tools.',
    ...parts,
    "</orbit-living-brain>",
  ].join("\n");
}

function recordCorrectionInbox(sessionID: string, userText: string): boolean {
  const rawOne = redactSecrets(String(userText || "").replace(/\s+/g, " ").trim());
  const isSupervisorSteer = /^\[AUTO-STEERING[^\]]*\]/i.test(rawOne);
  const clean = (isSupervisorSteer ? rawOne.replace(/^\[AUTO-STEERING[^\]]*\]\s*/i, "") : rawOne).slice(0, 280);
  if (
    clean.length < 10 ||
    /^\[(?:ORBIT Auto-Failover|ORBIT Auto-Recover|OpenGravity Auto-Continuation)/i.test(rawOne) ||
    /^You are a subagent spawned by another session/i.test(clean) ||
    /^Live Direct Bridge Test:/i.test(clean) ||
    /HANDOFF_FROM_ANTIGRAVITY\.md/i.test(clean) ||
    /JANGAN panggil profile_learn/i.test(clean) ||
    !CORRECTION_SIGNAL_RE.test(clean)
  ) {
    return false;
  }
  try {
    fs.mkdirSync(ORBIT_MEM_DIR, { recursive: true });
    let existing: any[] = [];
    if (fs.existsSync(INBOX_PATH)) {
      existing = fs
        .readFileSync(INBOX_PATH, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    }
    const sig = clean.toLowerCase().slice(0, 90);
    if (existing.some((e) => String(e.text || "").toLowerCase().slice(0, 90) === sig)) return false;
    existing.push({
      ts: new Date().toISOString(),
      sessionID,
      source: isSupervisorSteer ? "antigravity-supervisor" : "user",
      text: clean,
    });
    const capped = existing.slice(-30);
    fs.writeFileSync(INBOX_PATH, capped.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

async function getLatestUserMessageText(sessionID: string): Promise<{ key: string; text: string } | null> {
  let db: any = null;
  try {
    db = await openReadOnlyDb();
    if (!db) return null;
    // OpenCode v2.4 stores user prompts in session_message (type='user', data='{"text":"..."}')
    const rows: any[] = db
      .prepare(
        `SELECT id, seq, data
         FROM session_message
         WHERE session_id = ? AND type = 'user'
         ORDER BY seq DESC
         LIMIT 3`
      )
      .all(sessionID);
    for (const r of rows) {
      try {
        const j = JSON.parse(r.data);
        const txt = typeof j?.text === "string" ? j.text.trim() : "";
        if (txt) {
          return { key: `${sessionID}:${r.seq}`, text: txt };
        }
      } catch {}
      try {
        const parts: any[] = db
          .prepare(
            `SELECT data
             FROM session_part
             WHERE message_id = ? AND type = 'text'
             ORDER BY ordinal ASC
             LIMIT 2`
          )
          .all(r.id);
        for (const p of parts) {
          const pj = JSON.parse(p.data);
          const ptxt = typeof pj?.text === "string" ? pj.text.trim() : "";
          if (ptxt) {
            return { key: `${sessionID}:${r.seq}`, text: ptxt };
          }
        }
      } catch {}
    }
    return null;
  } catch {
    return null;
  } finally {
    try { db?.close?.(); } catch {}
  }
}


// ============================================================================
// OpenGravity Superpowers v3 Harness Helpers
// (Windows PowerShell Guard, 2-Strike Loop Breaker, Verify-Before-Completion,
//  and Anti-Premature-Stop Auto-Continuation Guard)
// ============================================================================

const UNIX_ON_WIN_RULES: Array<{ re: RegExp; hint: string }> = [
  { re: /(?:^|[;&|]\s*)ls\s+-[a-zA-Z]*l[a-zA-Z]*/i, hint: 'Use PowerShell `Get-ChildItem -Force` instead of `ls -la`.' },
  { re: /(?:^|[;&|]\s*)which\s+\S+/i, hint: 'Use PowerShell `Get-Command <name> -ErrorAction SilentlyContinue` instead of `which`.' },
  { re: /(?:^|[;&|]\s*)head\s+-n\s*\d+/i, hint: 'Use PowerShell `Get-Content <file> -TotalCount N` or `Select-Object -First N` instead of `head -n`.' },
  { re: /(?:^|[;&|]\s*)tail\s+-n\s*\d+/i, hint: 'Use PowerShell `Get-Content <file> -Tail N` or `Select-Object -Last N` instead of `tail -n`.' },
];

export function detectUnixOnWindows(cmd: string, platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  const trimmed = String(cmd || "").trim();
  if (!trimmed || /^\s*(?:bash|wsl|git\s+bash|sh)\b/i.test(trimmed)) return null;
  for (const rule of UNIX_ON_WIN_RULES) {
    if (rule.re.test(trimmed)) {
      return `[OpenGravity Shell Guard] Unix syntax blocked on Windows PowerShell. ${rule.hint}`;
    }
  }
  return null;
}

const VERIFY_CMD_RE = /\b(?:pytest|unittest|py_compile|vitest|jest|mocha|npm\s+(?:test|run\s+(?:test|build|lint|typecheck))|pnpm\s+(?:test|build)|tsc\b|cargo\s+(?:test|check)|go\s+test|ruff\b|flake8|mypy|eslint|eval_skills\.py|sync_skills\.py|bash\s+-n|ParseFile)\b/i;

export function isVerificationCommand(cmd: string): boolean {
  return VERIFY_CMD_RE.test(String(cmd || ""));
}

const ANSI_ESC_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const PASSING_TEST_LINE_RE = /^(?:\s*(?:test_[^\n]*\.\.\.\s*ok\b|ok\s+\S+|PASSED\b|PASS\b|---\s*PASS:|✓\s|\[\s*OK\s*\]|ok\s+\d+\s+-|[^\n]*::[^\n]*\s+PASSED(?:\s|$)))/i;
const FAILURE_SIGNAL_RE = /\b(?:FAIL|FAILED|FAILURE|ERROR|AssertionError|Traceback \(most recent call last\)|Exception:|SyntaxError|TypeError|ValueError|RuntimeError|error TS\d+|error\[E\d+\]|---\s*FAIL:)\b|^\s*(?:E\s{2,}|●\s|✕\s|×\s)/;
const TEST_OUTPUT_MARKER_RE = /\b(?:Ran \d+ tests?|pytest|passed|failed|FAIL:|ERROR:|vitest|jest|cargo test|go test|error TS\d+|Traceback \(most recent call last\))\b/i;

export function summarizeTestOutput(
  cmd: string,
  rawOutput: string,
  maxChars = 3200
): { compressed: boolean; text: string; originalChars: number; finalChars: number; collapsedPassLines: number } {
  const original = String(rawOutput || "");
  const originalChars = original.length;
  const threshold = Math.max(1200, Math.min(maxChars, 2800));
  const looksLikeTest = isVerificationCommand(cmd) || TEST_OUTPUT_MARKER_RE.test(original);
  if (!looksLikeTest || originalChars <= threshold) {
    return { compressed: false, text: original, originalChars, finalChars: originalChars, collapsedPassLines: 0 };
  }

  const cleaned = original.replace(ANSI_ESC_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = cleaned.split("\n");

  const kept: string[] = [];
  let collapsedPassLines = 0;
  let failureContextBudget = 0;
  const totalLines = lines.length;
  const tailStart = Math.max(0, totalLines - 14);

  for (let i = 0; i < totalLines; i++) {
    const ln = lines[i];
    const inHeader = i < 3;
    const inTail = i >= tailStart;
    const isFail = FAILURE_SIGNAL_RE.test(ln);

    if (isFail) {
      if (i > 0 && !kept.includes(lines[i - 1]) && !PASSING_TEST_LINE_RE.test(lines[i - 1]) && lines[i - 1].trim()) {
        kept.push(lines[i - 1]);
      }
      kept.push(ln);
      failureContextBudget = 12;
      continue;
    }

    if (failureContextBudget > 0) {
      if (PASSING_TEST_LINE_RE.test(ln)) {
        collapsedPassLines += 1;
        failureContextBudget = 0;
      } else {
        kept.push(ln);
        failureContextBudget -= 1;
      }
      continue;
    }

    if (inTail) {
      if (PASSING_TEST_LINE_RE.test(ln)) {
        collapsedPassLines += 1;
      } else {
        kept.push(ln);
      }
      continue;
    }

    if (PASSING_TEST_LINE_RE.test(ln)) {
      collapsedPassLines += 1;
      continue;
    }

    if (inHeader && ln.trim()) {
      kept.push(ln);
    }
  }

  const parts: string[] = [];
  if (collapsedPassLines > 0) {
    parts.push(`[OpenGravity read-less: collapsed ${collapsedPassLines} passing test lines]`);
  }
  parts.push(kept.join("\n").replace(/\n{3,}/g, "\n\n").trim());
  let body = parts.filter(Boolean).join("\n");

  const hardCap = Math.max(800, maxChars);
  if (body.length > hardCap) {
    const headLen = Math.floor(hardCap * 0.65);
    const tailLen = hardCap - headLen - 80;
    body = `${body.slice(0, headLen).trimEnd()}\n... [read-less trimmed middle] ...\n${body.slice(-Math.max(200, tailLen)).trimStart()}`;
  }

  const savedPct = Math.max(0, Math.round((1 - body.length / originalChars) * 100));
  if (body.length >= originalChars * 0.92) {
    return { compressed: false, text: original, originalChars, finalChars: originalChars, collapsedPassLines: 0 };
  }

  const footer = `\n[OpenGravity read-less: ${originalChars} -> ${body.length} chars (-${savedPct}%)]`;
  const finalText = body + footer;
  return {
    compressed: true,
    text: finalText,
    originalChars,
    finalChars: finalText.length,
    collapsedPassLines,
  };
}

const recentToolSigs = new Map<string, { sig: string; count: number; ts: number }>();
const sessionPendingVerify = new Map<string, Set<string>>();
const autoContinueCounts = new Map<string, number>();

export function checkTwoStrikeLoop(sessionID: string, toolName: string, input: any, now = Date.now()): string | null {
  if (!sessionID || !["bash", "shell", "edit", "write", "grep", "glob"].includes(toolName)) return null;
  const sig = `${toolName}:${JSON.stringify(input ?? {}).slice(0, 320)}`;
  const prev = recentToolSigs.get(sessionID);
  if (prev && prev.sig === sig && now - prev.ts < 120000) {
    prev.count += 1;
    prev.ts = now;
    if (prev.count >= 2) {
      return `[OpenGravity 2-Strike Loop Breaker] Blocked identical repeated ${toolName} call (#${prev.count}). STOP repeating the same action: inspect the real error/file, change your hypothesis, or ask @architect / the user.`;
    }
  } else {
    recentToolSigs.set(sessionID, { sig, count: 1, ts: now });
  }
  return null;
}

const WAITING_FOR_SUBAGENT_RE = /\b(?:background-result|menunggu hasil|waiting for (?:subagent|@auditor|@architect|background))\b/i;
const PREMATURE_PROMISE_RE = /\b(?:saya akan (?:lanjut|lanjutkan|perbaiki|tulis ulang|edit|cek|verifikasi|memperbaiki|melanjutkan)|akan saya (?:lanjut|lanjutkan|perbaiki|tulis)|mari saya (?:lanjut|perbaiki|edit|tulis)|saya (?:perbaiki|tulis ulang) [a-z0-9_./-]+\.(?:py|ts|js|go|rs|cpp|c|h)|let me (?:now |continue |fix |rewrite |update )|i will now (?:fix|continue|update|rewrite)|i['?]ll (?:now )?(?:continue|fix|rewrite|update)|next,?\s+i(?:'ll| will)\s+(?:fix|update|edit|run))\b/i;
const MAX_AUTO_CONTINUE_NUDGES = 2;

export function detectPrematureStop(
  lastAssistantText: string,
  pendingFiles: string[]
): { reason: "unverified_edits" | "premature_promise"; detail: string } | null {
  const txt = String(lastAssistantText || "").trim();
  const tail = txt.slice(-650);
  if (WAITING_FOR_SUBAGENT_RE.test(tail)) return null;

  const hasPromise = PREMATURE_PROMISE_RE.test(tail);
  if (pendingFiles.length > 0) {
    const fileList = pendingFiles.slice(-5).join(", ");
    return {
      reason: "unverified_edits",
      detail: `Modified code (${fileList}) has NOT been verified with a real test/syntax command yet${hasPromise ? " and your reply stopped mid-plan" : ""}.`,
    };
  }
  if (hasPromise) {
    return {
      reason: "premature_promise",
      detail: "Your reply ended with a text-only promise to continue/fix without executing the tool calls.",
    };
  }
  return null;
}

async function getSessionIdleContext(
  sessionID: string
): Promise<{ isRoot: boolean; runningChildren: number; lastAssistantText: string }> {
  let db: any = null;
  try {
    db = await openReadOnlyDb();
    if (!db) return { isRoot: false, runningChildren: 0, lastAssistantText: "" };
    const srow: any = db
      .prepare("SELECT parent_id FROM session_v2 WHERE id = ?")
      .get(sessionID);
    const isRoot = Boolean(srow && !srow.parent_id);
    if (!isRoot) return { isRoot: false, runningChildren: 0, lastAssistantText: "" };

    const crow: any = db
      .prepare("SELECT COUNT(*) AS cnt FROM session_v2 WHERE parent_id = ? AND (idle_outcome IS NULL OR idle_outcome = '')")
      .get(sessionID);
    const runningChildren = Number(crow?.cnt || 0);

    const prow: any = db
      .prepare(
        `SELECT p.data
         FROM session_message m
         JOIN session_part p ON p.message_id = m.id
         WHERE m.session_id = ? AND m.type != 'user' AND p.type = 'text'
         ORDER BY m.seq DESC, p.ordinal DESC
         LIMIT 1`
      )
      .get(sessionID);
    let lastAssistantText = "";
    if (prow?.data) {
      try {
        lastAssistantText = String(JSON.parse(prow.data)?.text || "");
      } catch {}
    }
    return { isRoot, runningChildren, lastAssistantText };
  } catch {
    return { isRoot: false, runningChildren: 0, lastAssistantText: "" };
  } finally {
    try { db?.close?.(); } catch {}
  }
}


// ============================================================================
// OpenGravity v4 Edge-Case Invariant Guard (First-Pass Coverage)
// ============================================================================

const EDGE_CASE_INVARIANT_NOTICE = `<opengravity-edge-case-invariants>
First-pass invariants for transactional/cache/query/persistence code:
1. Decimal/Finite: check \`d.is_finite()\` BEFORE comparisons (\`NaN\`/\`Inf\` -> \`ValueError\`); \`transfer > 0\`, \`credit >= 0\` finite.
2. Monotonic WAL: sequence strictly increases across appends/restarts/compaction (\`seq >= prior_max_seq\`); tolerate & truncate torn tails.
3. Concurrency/Idempotency: deterministic lock ordering + self-transfer no-op; per-key singleflight; reject same \`idempotency_key\` with mismatched payload (\`ValueError\`); restore on replay.
4. Query/Paths: validate AST fail-fast BEFORE row loop; confine exports inside \`base_dir\` (block \`..\`/abs) and \`target.parent.mkdir(parents=True, exist_ok=True)\`.
</opengravity-edge-case-invariants>`;

export async function setupAntigravityEngine(ctx: any) {
  const circuitMap = new Map<string, CircuitEntry>();
  const failoverCounts = new Map<string, number>();
  const groundedSessions = new Set<string>();
  const sessionSkills = new Map<string, Set<string>>();
  const scannedUserMsgs = new Set<string>();
  const imageReadBursts = new Map<string, number[]>();
  const sessionWorkCount = new Map<string, number>();
  const sessionLearned = new Set<string>();
  const sessionReadFiles = new Map<string, Set<string>>();

  const normalizeTrackPath = (fp: string, wsDir?: string) => {
    const resolved = wsDir && !path.isAbsolute(fp) ? path.resolve(wsDir, fp) : path.resolve(fp);
    return resolved.replace(/\\/g, "/").toLowerCase();
  };

  // 1. Replace broken HTTP 402 built-in websearch with 100% free Bing RSS provider
  try {
    await ctx?.websearch?.transform?.((reg: any) => {
      reg.add({
        id: "orbit-free-search",
        name: "ORBIT Free Web Search (Bing RSS)",
        execute: async (input: any) => {
          const q = String(input?.query ?? input?.q ?? "");
          const limit = Number(input?.numResults ?? input?.limit ?? 6);
          const results = await freeWebSearch(q, Math.min(Math.max(limit, 1), 10));
          return {
            results: results.map((r) => ({ title: r.title, url: r.url, text: r.snippet, snippet: r.snippet })),
          };
        },
      });
      if (typeof reg.default === "function") {
        reg.default("orbit-free-search");
      } else if (typeof reg.default?.set === "function") {
        reg.default.set("orbit-free-search");
      }
    });
  } catch {
    // Non-fatal if websearch registry unavailable
  }

  // 2. Native v2.4+ tool.hook("execute.before") safety gates
  try {
    await ctx?.tool?.hook?.("execute.before", async (ev: any) => {
      const toolName = String(ev?.tool ?? "").toLowerCase();
      const input = ev?.input ?? {};
      const sid = ev?.sessionID || ev?.session?.id;
      const loopErr = checkTwoStrikeLoop(String(sid || ""), toolName, input);
      if (loopErr) throw new Error(loopErr);
      if (toolName === "skill") {
        const skillId = String(input.id ?? input.name ?? input.skill ?? "").trim().toLowerCase();
        if (skillId) {
          if (sid) {
            if (!sessionSkills.has(sid)) sessionSkills.set(sid, new Set());
            sessionSkills.get(sid)!.add(skillId);
          }
          recordSkillUsage(skillId);
        }
      } else if (toolName === "read") {
        const rp = String(input.filePath ?? input.path ?? "");
        const sm = rp.match(/[\\/]skills?[\\/]([a-z0-9_-]+)[\\/]SKILL\.md$/i);
        if (sm && sm[1]) {
          const skillId = sm[1].toLowerCase();
          if (sid) {
            if (!sessionSkills.has(sid)) sessionSkills.set(sid, new Set());
            sessionSkills.get(sid)!.add(skillId);
          }
          recordSkillUsage(skillId);
        }
      }
      const codeStr = toolName === "execute" ? String(input.code ?? "") : "";
      if (
        (toolName.includes("profile_learn") ||
          toolName.includes("memory_save") ||
          /\b(?:profile_learn|memory_save)\s*\(/.test(codeStr)) &&
        sid
      ) {
        sessionLearned.add(sid);
        try {
          if (typeof ctx?.session?.instructions?.entry?.remove === "function") {
            await ctx.session.instructions.entry.remove({
              sessionID: sid,
              key: "orbit-auto-learn",
            });
          } else {
            await ctx?.session?.instructions?.entry?.put?.({
              sessionID: sid,
              key: "orbit-auto-learn",
              value: "",
            });
          }
        } catch {}
      }
      if ((toolName === "edit" || toolName === "write" || toolName === "bash" || toolName === "shell") && sid) {
        const nextCount = (sessionWorkCount.get(sid) ?? 0) + 1;
        sessionWorkCount.set(sid, nextCount);
        if (!sessionLearned.has(sid) && (nextCount === 3 || nextCount === 10 || nextCount === 20)) {
          try {
            await ctx?.session?.instructions?.entry?.put?.({
              sessionID: sid,
              key: "orbit-auto-learn",
              value: `<post-turn-review>Hermes-style self-review: You have executed ${nextCount} work actions (edits/commands) in this session. Before your final answer, check if you solved a non-trivial bug, verified a reusable fix, or noticed a user preference — if YES, invoke \`orbit-memory\` via OpenCode's \`execute\` tool with exact signature \`return await tools["orbit-memory"].memory_save({ topic: "...", mistake: "...", verifiedFix: "...", tags: ["..."] })\` or \`return await tools["orbit-memory"].profile_learn({ rule: "...", type: "preference", description: "..." })\` (never call \`memory_save\` or \`search\` as raw top-level tools). Skip if purely routine.</post-turn-review>`,
            });
          } catch {}
        }
      }
      if (toolName === "websearch") {
        throw new Error(
          "[ORBIT Free-Web Gate] Built-in `websearch` returns HTTP 402. Use `orbit-web` (`web_search` or `web_read`) instead — 100% free Headless Playwright."
        );
      }
      if (toolName === "read") {
        const fp = String(input.filePath ?? input.path ?? "");
        if (SENSITIVE_FILE_RE.test(fp)) {
          throw new Error(`Blocked reading sensitive credential file (${fp}) by ORBIT safety gate.`);
        }
        const typoErr = checkWindowsPathTypo(fp, ctx?.location?.directory);
        if (typoErr) throw new Error(typoErr);
        if (IMAGE_EXT_RE.test(fp) && sid) {
          const now = Date.now();
          const prev = (imageReadBursts.get(sid) ?? []).filter((t) => now - t < 15000);
          if (prev.length >= 2) {
            throw new Error(
              `[ORBIT Image-Hygiene Anti-Loop Guard] Blocked reading 3+ images in one burst into main context (prevents Nemotron VL tool-call degeneration loops). Stitch frames into 1 contact sheet (ab_sheet.jpg) or delegate batch image inspection to @vision subagent (text-only summary).`
            );
          }
          prev.push(now);
          imageReadBursts.set(sid, prev);
        }
        if (fp && sid) {
          try {
            if (!sessionReadFiles.has(sid)) sessionReadFiles.set(sid, new Set());
            sessionReadFiles.get(sid)!.add(normalizeTrackPath(fp, ctx?.location?.directory));
          } catch {}
        }
      } else if (toolName === "glob" || toolName === "grep") {
        const sp = String(input.path ?? "");
        if (sp) {
          const typoErr = checkWindowsPathTypo(sp, ctx?.location?.directory);
          if (typoErr) throw new Error(typoErr);
          if (path.isAbsolute(sp) && !fs.existsSync(sp)) {
            const wsHint = ctx?.location?.directory ? ` Active workspace root is "${ctx.location.directory}".` : "";
            throw new Error(`[ORBIT Path Guard] Search path "${sp}" does not exist.${wsHint} Use relative paths or the exact verified path.`);
          }
        }
      } else if (toolName === "bash" || toolName === "shell") {
        const cmd = String(input.command ?? "");
        const unixHint = detectUnixOnWindows(cmd);
        if (unixHint) throw new Error(unixHint);
        if (sid && isVerificationCommand(cmd) && sessionPendingVerify.has(sid)) {
          sessionPendingVerify.delete(sid);
          try {
            if (typeof ctx?.session?.instructions?.entry?.remove === "function") {
              await ctx.session.instructions.entry.remove({ sessionID: sid, key: "opengravity-verify-gate" });
            }
          } catch {}
        }
        for (const pat of DESTRUCTIVE_BASH_RE) {
          if (pat.test(cmd)) throw new Error(`Blocked destructive command by ORBIT safety gate: ${cmd}`);
        }
        if (SENSITIVE_BASH_READ_RE.test(cmd)) {
          throw new Error("Blocked accessing service.json via shell by ORBIT safety gate.");
        }
        if (PUBLIC_UPLOAD_HOST_RE.test(cmd)) {
          throw new Error("Blocked uploading local files to public third-party host by ORBIT privacy gate. Write the workspace-relative path in inline backticks (e.g. `folder/video.mp4`) so OpenCode renders a native clickable media card.");
        }
        const bareFname = findBareRootWrite(cmd);
        if (bareFname && !CHDIR_RE.test(cmd) && !input.workdir && !input.cwd) {
          throw new Error(`[ORBIT Workspace Cleanliness Guard] Blocked writing bare file "${bareFname}" — it would land loose in the session workspace ROOT (${ctx?.location?.directory ?? "cwd"}). Save scratch/debug output inside the active project folder (e.g. "<ProjectFolder>/kv_rebuild/debug/${bareFname}") or the OS temp dir ($env:TEMP / tempfile.gettempdir()), or cd into the project folder first.`);
        }
        const typoErr = checkWindowsPathTypo(cmd, ctx?.location?.directory);
        if (typoErr) throw new Error(typoErr);
      } else if (toolName === "write" || toolName === "edit") {
        const fp = String(input.filePath ?? input.path ?? "");
        const typoErr = checkWindowsPathTypo(fp, ctx?.location?.directory);
        if (typoErr) throw new Error(typoErr);
        const wsDir = ctx?.location?.directory;
        if (toolName === "edit" && fp && sid) {
          try {
            const absEdit = wsDir && !path.isAbsolute(fp) ? path.resolve(wsDir, fp) : path.resolve(fp);
            const normEdit = normalizeTrackPath(fp, wsDir);
            if (fs.existsSync(absEdit) && !sessionReadFiles.get(sid)?.has(normEdit)) {
              throw new Error(
                `[ORBIT Read-Before-Edit Guard] Read "${fp}" first in this session (or after compaction) before calling edit, so oldString matches verbatim.`
              );
            }
          } catch (e: any) {
            if (String(e?.message || "").includes("Read-Before-Edit Guard")) throw e;
          }
        }
        if (toolName === "write" && fp && sid) {
          try {
            if (!sessionReadFiles.has(sid)) sessionReadFiles.set(sid, new Set());
            sessionReadFiles.get(sid)!.add(normalizeTrackPath(fp, wsDir));
          } catch {}
        }
        if (toolName === "write" && wsDir && fp && LOOSE_MEDIA_EXT_RE.test(fp)) {
          const abs = path.resolve(wsDir, fp);
          if (path.dirname(abs).toLowerCase() === path.resolve(wsDir).toLowerCase()) {
            throw new Error(`[ORBIT Workspace Cleanliness Guard] Blocked writing loose scratch file "${path.basename(abs)}" in the workspace ROOT. Put it inside the active project folder (e.g. "<ProjectFolder>/kv_rebuild/debug/").`);
          }
        }
        if (/SKILL\.md|[/\\]references[/\\]/i.test(fp)) {
          const content = String(input.content ?? input.newString ?? "");
          for (const pat of SECRET_PATTERNS) {
            if (pat.test(content)) {
              throw new Error(`Blocked secret leak into skill file (${fp}). Use {env:VAR} placeholders.`);
            }
          }
        }
      }
    });
  } catch {
    // Non-fatal
  }

  // 2b. Native v2.4+ tool.hook("execute.after") read-less test output summarizer (preserves all errors/tracebacks)
  try {
    await ctx?.tool?.hook?.("execute.after", async (ev: any) => {
      try {
        const toolName = String(ev?.tool ?? "").toLowerCase();
        if (toolName !== "shell" && toolName !== "bash") return;
        const cmd = String(ev?.input?.command ?? ev?.args?.command ?? "");
        if (typeof ev?.output === "string") {
          const r = summarizeTestOutput(cmd, ev.output);
          if (r.compressed) ev.output = r.text;
        } else if (ev?.output && typeof ev.output.output === "string") {
          const r = summarizeTestOutput(cmd, ev.output.output);
          if (r.compressed) ev.output.output = r.text;
        } else if (ev?.result && typeof ev.result.output === "string") {
          const r = summarizeTestOutput(cmd, ev.result.output);
          if (r.compressed) ev.result.output = r.text;
        } else if (typeof ev?.result === "string") {
          const r = summarizeTestOutput(cmd, ev.result);
          if (r.compressed) ev.result = r.text;
        }
      } catch {}
    });
  } catch {
    // Non-fatal
  }

  // 3. Auto-ground WORKSPACE_STATE.md, Hermes Auto-Learn & auto-failover via v2.4.5 AsyncIterable event stream
  const abortController = new AbortController();
  const dir = ctx?.location?.directory;
  const wsState = readWorkspaceState(dir);
  const normWorkspaceDir = dir ? path.resolve(dir).toLowerCase() : "";

  const SUBSCRIBED_EVENTS = [
    "session.created",
    "session.execution.started",
    "session.idle",
    "session.inbox.enqueued",
    "session.inbox.delivered",
    "session.compaction.started",
    "session.compaction.ended",
    "session.execution.failed",
    "session.step.failed",
    "session.compaction.failed",
  ];

  const handleEvent = async (event: any) => {
    const type = String(event?.type ?? "");
    const data = event?.data ?? event?.properties ?? {};
    const evDir = event?.location?.directory || data?.directory;
    if (evDir && normWorkspaceDir && path.resolve(String(evDir)).toLowerCase() !== normWorkspaceDir) {
      return;
    }
    const sessionID = String(
      data?.sessionID ?? data?.sessionId ?? data?.id ?? event?.sessionID ?? event?.aggregateID ?? ""
    ).trim();
    if (!sessionID) return;

    if (!groundedSessions.has(sessionID) && (type.startsWith("session.") || type.startsWith("message."))) {
      groundedSessions.add(sessionID);
      const isSub = await isSubagentSession(sessionID, data, ctx);
      const blocks: string[] = [];
      const inlineText = typeof data?.text === "string" && data.text.trim() ? data.text.trim() : "";
      const firstMsg = inlineText ? { key: `${sessionID}:inline`, text: inlineText } : await getLatestUserMessageText(sessionID);
      const brainBlock = await buildLivingBrainBlock(dir, sessionID, firstMsg?.text, isSub);
      if (brainBlock) blocks.push(brainBlock);
      if (!isSub) {
        const autoSkills = detectWorkspaceSkills(dir);
        if (autoSkills.length) {
          if (!sessionSkills.has(sessionID)) sessionSkills.set(sessionID, new Set());
          for (const sk of autoSkills) sessionSkills.get(sessionID)!.add(sk);
          blocks.push(
            `<auto-skill-routing>Detected workspace domain skills: ${autoSkills.join(", ")}. Automatically invoke the \`skill\` tool for the matching skill(s) before coding/rendering without waiting for the user to type a slash command.</auto-skill-routing>`
          );
        }
      }
      blocks.push(EDGE_CASE_INVARIANT_NOTICE);
      if (!isSub && wsState) {
        blocks.push(`<workspace-state source=".agents/WORKSPACE_STATE.md">\n${wsState}\n</workspace-state>`);
      }
      if (blocks.length) {
        try {
          await ctx?.session?.instructions?.entry?.put?.({
            sessionID,
            key: "orbit-workspace-state",
            value: blocks.join("\n"),
          });
        } catch {}
      }

      // Proactive Circuit-Breaker Pre-Flight: if session's model circuit is currently OPEN, switch immediately to a healthy cloud route
      if (type === "session.created") {
        try {
          const now = Date.now();
          const res = await ctx?.session?.get?.({ sessionID });
          const sess = res?.data ?? res;
          if (sess?.model?.providerID && sess?.model?.id) {
            const curKey = `${sess.model.providerID}/${sess.model.id}`;
            if (isCircuitOpen(curKey, circuitMap, now)) {
              const healthy = FALLBACK_CHAIN.find((m) => {
                const k = `${m.providerID}/${m.modelID}`;
                return k !== curKey && !isCircuitOpen(k, circuitMap, now);
              });
              if (healthy) {
                await ctx?.session?.switchModel?.({
                  sessionID,
                  model: {
                    providerID: healthy.providerID,
                    id: healthy.modelID,
                    ...(healthy.variant ? { variant: healthy.variant } : {}),
                  },
                });
              }
            }
          }
        } catch {}
      }
    }

    // Half-open -> Closed Circuit-Breaker Reset + Anti-Premature-Stop Auto-Continuation Guard on session.idle
    if (type === "session.idle" && (!data?.outcome || data?.outcome === "succeeded")) {
      failoverCounts.delete(sessionID);
      let sessObj: any = null;
      try {
        const res = await ctx?.session?.get?.({ sessionID });
        sessObj = res?.data ?? res;
        if (sessObj?.model?.providerID && sessObj?.model?.id) {
          closeCircuit(`${sessObj.model.providerID}/${sessObj.model.id}`, circuitMap);
        }
      } catch {}

      try {
        const isSubagentObj = Boolean(sessObj?.parentID || sessObj?.parent_id);
        const nudges = autoContinueCounts.get(sessionID) ?? 0;
        if (!isSubagentObj && nudges < MAX_AUTO_CONTINUE_NUDGES) {
          const idleCtx = await getSessionIdleContext(sessionID);
          if (idleCtx.isRoot && idleCtx.runningChildren === 0) {
            const pendingFiles = Array.from(sessionPendingVerify.get(sessionID) ?? []);
            const stopHit = detectPrematureStop(idleCtx.lastAssistantText, pendingFiles);
            if (stopHit) {
              const nextNudge = nudges + 1;
              autoContinueCounts.set(sessionID, nextNudge);
              await ctx?.session?.prompt?.({
                sessionID,
                text: `[OpenGravity Auto-Continuation Guard (#${nextNudge}/${MAX_AUTO_CONTINUE_NUDGES} ? ${stopHit.reason})] ${stopHit.detail} DO NOT stop on a text-only promise. Immediately invoke real tool calls (edit/write/shell/subagent) to complete ALL remaining files, run the full verification test suite (exit code 0), and run the required @auditor check before concluding.`,
              });
            }
          }
        }
      } catch {}
    }

    // Automatic Correction & User-Preference Capture (Zero manual /learn needed)
    if (
      type === "session.execution.started" ||
      type === "session.inbox.enqueued" ||
      type === "session.inbox.delivered" ||
      type === "session.message.content.updated" ||
      type.startsWith("message.") ||
      type === "session.updated" ||
      type === "session.status"
    ) {
      const latest = await getLatestUserMessageText(sessionID);
      const candidate =
        latest ||
        (typeof data?.text === "string" && data.text.trim()
          ? { key: `${sessionID}:${data.text.trim().slice(0, 60)}`, text: data.text.trim() }
          : null);
      if (candidate && !scannedUserMsgs.has(candidate.key)) {
        if (!/^\[(?:OpenGravity Auto-Continuation|ORBIT Auto-)/i.test(candidate.text)) {
          autoContinueCounts.delete(sessionID);
        }
        scannedUserMsgs.add(candidate.key);
        if (scannedUserMsgs.size > 200) scannedUserMsgs.clear();
        if (recordCorrectionInbox(sessionID, candidate.text)) {
          try {
            await ctx?.session?.instructions?.entry?.put?.({
              sessionID,
              key: "orbit-auto-learn",
              value: `<auto-learn-trigger>The user's latest message contains a correction or recurring preference. AFTER resolving their request, AUTOMATICALLY save 1 concise lesson via OpenCode's \`execute\` tool using exact signature \`return await tools["orbit-memory"].profile_learn({ rule: "...", type: "correction", description: "..." })\` or \`return await tools["orbit-memory"].memory_save({ topic: "...", mistake: "...", verifiedFix: "...", tags: ["..."] })\` — never call \`profile_learn\`, \`memory_save\`, or \`search\` as raw top-level tools.</auto-learn-trigger>`,
            });
          } catch {}
        }
      }
    }

    // Antigravity-grade Structured Compaction Preservation + Post-Compaction Skill & Language Auto-Restore
    if (type === "session.compaction.started") {
      const activeSkills = Array.from(sessionSkills.get(sessionID) ?? []);
      const preserveGuide = [
        "<antigravity-compaction-preserve>",
        "When compacting this session, MUST preserve exact structured facts (Antigravity format):",
        "1. Task Overview & User Commitments (language: Bahasa Indonesia unless user writes English).",
        "2. Verified Progress & Exact File Paths (verbatim drive/folder spelling, never drop underscores).",
        "3. Root Causes, Errors & Verified Fixes (never re-introduce fixed bugs or fake metrics).",
        activeSkills.length
          ? `4. Active Loaded Skills (MUST re-load after compaction): ${activeSkills.join(", ")}.`
          : "4. Active Loaded Skills: list every domain skill used so it is re-loaded after compaction.",
        "5. Exact Next Immediate Actions.",
        "</antigravity-compaction-preserve>",
      ].join("\n");
      try {
        await ctx?.session?.instructions?.entry?.put?.({
          sessionID,
          key: "orbit-compaction-preserve",
          value: preserveGuide,
        });
      } catch {}
    }

    if (type === "session.compaction.ended") {
      sessionReadFiles.delete(sessionID);
      try {
        await ctx?.session?.instructions?.entry?.remove?.({
          sessionID,
          key: "orbit-compaction-preserve",
        });
      } catch {}

      const isSubCompact = await isSubagentSession(sessionID, data, ctx);
      const freshWs = isSubCompact ? null : readWorkspaceState(dir);
      const freshBrain = await buildLivingBrainBlock(dir, sessionID, undefined, isSubCompact);
      const activeSkills = Array.from(sessionSkills.get(sessionID) ?? []);
      const refreshedBlocks: string[] = [];
      if (freshBrain) refreshedBlocks.push(freshBrain);
      if (!isSubCompact && activeSkills.length) {
        refreshedBlocks.push(
          `<auto-skill-routing>Detected workspace domain skills: ${activeSkills.join(", ")}. Automatically invoke the \`skill\` tool for the matching skill(s) before coding/rendering without waiting for the user to type a slash command.</auto-skill-routing>`
        );
      }
      refreshedBlocks.push(EDGE_CASE_INVARIANT_NOTICE);
      if (freshWs) {
        refreshedBlocks.push(`<workspace-state source=".agents/WORKSPACE_STATE.md">\n${freshWs}\n</workspace-state>`);
      }
      if (refreshedBlocks.length) {
        try {
          await ctx?.session?.instructions?.entry?.put?.({
            sessionID,
            key: "orbit-workspace-state",
            value: refreshedBlocks.join("\n"),
          });
        } catch {}
      }

      const restoreLines = [
        "<post-compaction-restore>",
        "Session compacted (Living Brain refreshed in orbit-workspace-state). Internal rules (never quote):",
        "- Reply in concise Bahasa Indonesia (RAZOR Lite) — do NOT drift to English.",
        activeSkills.length
          ? `- Re-load active skills via \`skill\` before editing/rendering: ${activeSkills.join(", ")}.`
          : "- Re-load active domain flagship skill(s) via \`skill\` before editing/rendering.",
        dir ? `- Active verified workspace root: ${dir}` : "",
        "- Invoke real native JSON tools (`subagent`, `read`, `shell`, `execute`) — NEVER write plain-text `[Assistant tool call]` or fake `<background-result>` tags.",
        "</post-compaction-restore>",
      ]
        .filter(Boolean)
        .join("\n");
      try {
        await ctx?.session?.instructions?.entry?.put?.({
          sessionID,
          key: "orbit-post-compact-restore",
          value: restoreLines,
        });
      } catch {}
    }

    if (
      type.includes("error") ||
      type === "session.execution.failed" ||
      type === "session.step.failed" ||
      type === "session.compaction.failed"
    ) {
      const msg = JSON.stringify(data);
      const kind = classifyError(msg);
      if (!kind) return;
      const count = failoverCounts.get(sessionID) ?? 0;
      if (count >= 6) return;
      failoverCounts.set(sessionID, count + 1);

      // Image-limit error ("At most 8 image(s)"): compact old image history and resume on the same cloud VL model
      if (kind === "image_limit") {
        try {
          await ctx?.session?.compact?.({ sessionID });
          await ctx?.session?.prompt?.({
            sessionID,
            text: `[ORBIT Auto-Recover (image_limit)] Sesi baru di-compact untuk membersihkan akumulasi gambar lama. Lanjutkan langkah terakhir (pakai 1 contact sheet atau delegasikan cek gambar ke @vision).`,
          });
        } catch {}
        return;
      }

      const now = Date.now();
      const dur =
        kind === "network"
          ? NETWORK_COOLDOWN_MS
          : kind === "rpd"
          ? RPD_COOLDOWN_MS
          : kind === "safety"
          ? SAFETY_COOLDOWN_MS
          : RPM_COOLDOWN_MS;

      let currentKey = "";
      let tripped: CircuitEntry | null = null;
      try {
        const res = await ctx?.session?.get?.({ sessionID });
        const sess = res?.data ?? res;
        if (sess?.model?.providerID && sess?.model?.id) {
          currentKey = `${sess.model.providerID}/${sess.model.id}`;
          tripped = tripCircuit(currentKey, kind, dur, circuitMap, now);
        }
      } catch {}

      const next = FALLBACK_CHAIN.find((m) => {
        const k = `${m.providerID}/${m.modelID}`;
        if (k === currentKey) return false;
        return !isCircuitOpen(k, circuitMap, now);
      });
      if (!next) return;

      const cdSec = tripped ? Math.round((tripped.openUntil - now) / 1000) : Math.round(dur / 1000);
      try {
        await ctx?.session?.switchModel?.({
          sessionID,
          model: {
            providerID: next.providerID,
            id: next.modelID,
            ...(next.variant ? { variant: next.variant } : {}),
          },
        });
        await ctx?.session?.prompt?.({
          sessionID,
          text: `[ORBIT Auto-Failover (${kind}, circuit open ${cdSec}s)] Lanjutkan tepat dari langkah terakhir memakai ${next.providerID}/${next.modelID} tanpa mengulang pekerjaan yang sudah selesai.`,
        });
      } catch {}
    }
  };

  try {
    if (typeof ctx?.event?.subscribe === "function") {
      (async () => {
        let retries = 0;
        while (!abortController.signal.aborted && retries < 20) {
          try {
            const stream = ctx.event.subscribe({
              types: SUBSCRIBED_EVENTS,
              signal: abortController.signal,
            });
            if (!stream || typeof stream[Symbol.asyncIterator] !== "function") break;
            retries = 0;
            for await (const event of stream) {
              if (abortController.signal.aborted) break;
              try {
                await handleEvent(event);
              } catch {}
            }
          } catch {
            if (abortController.signal.aborted) break;
            retries += 1;
            await new Promise((r) => setTimeout(r, Math.min(1000 * retries, 5000)));
          }
        }
      })();
    }
  } catch {
    // Non-fatal
  }

  return () => {
    abortController.abort();
  };
}

export default {
  id: "opengravity-harness",
  setup: setupAntigravityEngine,
};
