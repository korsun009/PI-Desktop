import os from "node:os";
import path from "node:path";
import { convertCodexItem, enrichCodexMessages, itemTime } from "./codex-items";
import { readRollout, scanRollout } from "./codex-rollout";
import { applyCodexDesktopProjects } from "./codex-desktop-projects";
import {
  archiveFileId,
  columns,
  iso,
  jsonObject,
  listRollouts,
  number,
  readCodexDatabase,
  sourceRollout,
  string,
  toMillis,
} from "./codex-source";
import type { ExternalSessionSummary, ImportedSession, ImportedUiMessage } from "./types";
import { importedSessionId } from "./types";

const STATE_DB = "state_5.sqlite";
const HISTORY_DB = "thread_history_1.sqlite";
const EPOCH = new Date(0).toISOString();

export function codexHistoryRoot(): string {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

async function stateSummaries(root: string): Promise<ExternalSessionSummary[]> {
  const rows = await readCodexDatabase(path.join(root, STATE_DB), (db) => {
    const thread = columns(db, "threads");
    const project = columns(db, "projects");
    if (!thread.has("id")) return [];
    const fields = [
      "rollout_path", "cwd", "title", "name", "preview", "first_user_message",
      "model", "model_provider", "reasoning_effort", "archived",
      "created_at_ms", "updated_at_ms", "created_at", "updated_at",
    ];
    const selects = fields.map((name) => thread.has(name) ? `t.${name}` : `NULL AS ${name}`);
    const projects = thread.has("project_id") && project.has("id") && project.has("name");
    const roots = projects && db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_roots'",
    ).get();
    const primaryRoot = roots
      ? "(SELECT r.path FROM project_roots r WHERE r.project_id = p.id ORDER BY r.position LIMIT 1)"
      : "NULL";
    return db.prepare(`
      SELECT t.id, ${selects.join(", ")}, ${projects ? "p.name" : "NULL"} AS project_label,
        ${primaryRoot} AS project_root
      FROM threads t
      ${projects ? "LEFT JOIN projects p ON t.project_id = p.id" : ""}
    `).all();
  });
  return (rows ?? []).flatMap((row) => {
    const externalId = string(row.id);
    if (!externalId) return [];
    const createdAt = iso(row.created_at_ms) ?? iso(toMillis(row.created_at)) ?? EPOCH;
    return [{
      source: "codex",
      externalId,
      title: string(row.name) ?? string(row.title) ?? string(row.preview) ??
        string(row.first_user_message) ?? externalId,
      projectPath: string(row.project_root) ?? string(row.cwd) ?? null,
      projectLabel: string(row.project_label),
      model: string(row.model) ?? null,
      createdAt,
      updatedAt: iso(row.updated_at_ms) ?? iso(toMillis(row.updated_at)) ?? createdAt,
      messageCount: null,
      filePath: string(row.rollout_path) ?? "",
      archived: row.archived === 1,
      codexSource: {
        root,
        providerId: string(row.model_provider),
        reasoningEffort: string(row.reasoning_effort),
      },
    }];
  });
}

export async function scanCodexHistory(root = codexHistoryRoot()): Promise<{
  sessions: ExternalSessionSummary[];
  truncated: boolean;
}> {
  root = path.resolve(root);
  const [indexed, rollouts] = await Promise.all([stateSummaries(root), listRollouts(root)]);
  const byId = new Map(indexed.map((session) => [session.externalId, session]));
  const indexedFiles = new Set(indexed.filter((s) => s.filePath).map((s) => path.resolve(s.filePath)));
  let truncated = rollouts.truncated;

  for (const { filePath, archived } of rollouts.files) {
    const fileId = archiveFileId(filePath);
    const existing = fileId ? byId.get(fileId) : undefined;
    if (existing) {
      // The DB may still point to the former path after an archive move or profile copy.
      if (!indexedFiles.has(existing.filePath) || existing.archived === archived) {
        existing.filePath = filePath;
      }
      continue;
    }
    if (indexedFiles.has(filePath)) continue;
    try {
      const session = await scanRollout(root, filePath, archived);
      if (session && !byId.has(session.externalId)) byId.set(session.externalId, session);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") truncated = true;
    }
  }
  await applyCodexDesktopProjects(root, byId);
  return {
    sessions: Array.from(byId.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) || a.externalId.localeCompare(b.externalId)),
    truncated,
  };
}

async function indexedMessages(root: string, summary: ExternalSessionSummary) {
  return readCodexDatabase(path.join(root, HISTORY_DB), (db) => {
    const item = columns(db, "thread_items");
    const turn = columns(db, "thread_turns");
    const optional = ["created_at_ms", "started_at_ms", "completed_at_ms", "item_type"];
    const joinTurns = turn.has("thread_id") && turn.has("turn_id");
    const selectTurn = (name: string) => joinTurns && turn.has(name) ? `t.${name}` : "NULL";
    const statement = db.prepare(`
      SELECT i.turn_id, i.item_id, i.item_json, i.rollout_ordinal,
        ${optional.map((name) => item.has(name) ? `i.${name}` : `NULL AS ${name}`).join(", ")},
        ${selectTurn("started_at")} AS turn_started_at,
        ${selectTurn("completed_at")} AS turn_completed_at
      FROM thread_items i
      ${joinTurns ? "LEFT JOIN thread_turns t ON i.thread_id = t.thread_id AND i.turn_id = t.turn_id" : ""}
      WHERE i.thread_id = ?
      ORDER BY i.rollout_ordinal
    `);
    const messages: ImportedUiMessage[] = [];
    const ids = new Set<string>();
    let rows = 0;
    for (const row of statement.iterate(summary.externalId)) {
      const parsed = jsonObject(row.item_json);
      if (!parsed) continue;
      rows++;
      const sourceItemId = string(row.item_id ?? parsed.id);
      const itemId = sourceItemId ?? `codex-row-${row.rollout_ordinal}`;
      const id = ids.has(itemId) ? `${itemId}-${row.rollout_ordinal}` : itemId;
      const message = convertCodexItem(
        { ...parsed, type: parsed.type ?? row.item_type },
        {
          id,
          sourceItemId,
          turnId: string(row.turn_id),
          createdAt: itemTime(row.created_at_ms ?? row.started_at_ms ?? toMillis(row.turn_started_at), summary.createdAt),
        },
        false,
      );
      if (message) {
        ids.add(id);
        if (message.role === "tool") {
          message.toolCompletedAt = iso(row.completed_at_ms ?? toMillis(row.turn_completed_at));
          const startedAt = number(row.started_at_ms);
          const completedAt = number(row.completed_at_ms);
          if (message.toolDurationMs === undefined && startedAt !== undefined && completedAt !== undefined) {
            message.toolDurationMs = Math.max(0, completedAt - startedAt);
          }
        }
        messages.push(message);
      }
    }
    const hasProjection = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_history_projection_state'",
    ).get();
    const projection = hasProjection ? db.prepare(`
      SELECT next_rollout_ordinal FROM thread_history_projection_state WHERE thread_id = ?
    `).get(summary.externalId) : undefined;
    return { messages, rows, projectionEnd: number(projection?.next_rollout_ordinal) };
  });
}

export async function convertCodexHistory(summary: ExternalSessionSummary): Promise<ImportedSession> {
  const root = summary.codexSource?.root ?? codexHistoryRoot();
  const [indexed, filePath] = await Promise.all([
    indexedMessages(root, summary),
    sourceRollout(root, summary.filePath),
  ]);
  const hasIndex = Boolean(indexed?.rows);
  let rollout: Awaited<ReturnType<typeof readRollout>> | undefined;
  if (filePath) {
    try {
      rollout = await readRollout(filePath, summary, hasIndex, indexed?.projectionEnd);
    } catch {
      if (!hasIndex) throw new Error("Cannot read the Codex transcript");
    }
  }
  if (!hasIndex && !rollout) throw new Error("The Codex transcript is unavailable");

  const messages = indexed?.messages ?? [];
  const ids = new Set(messages.map((message) => message.id));
  for (const message of rollout?.messages ?? []) {
    if (!ids.has(message.id)) {
      ids.add(message.id);
      messages.push(message);
    }
  }
  for (const message of messages) {
    const raw = rollout?.userImages.get(message.id);
    if (!raw?.sourceImages) continue;
    const images = message.sourceImages ? [...message.sourceImages] : [];
    for (const image of raw.sourceImages) {
      if (!images.some((candidate) => JSON.stringify(candidate) === JSON.stringify(image))) images.push(image);
    }
    message.sourceImages = images;
  }
  return {
    session: {
      id: importedSessionId("codex", summary.externalId),
      title: summary.title,
      projectPath: summary.projectPath,
      modelId: null,
      providerId: null,
      mode: "agent",
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    },
    messages: enrichCodexMessages(messages, rollout?.turns ?? new Map(), {
      modelId: summary.model ?? undefined,
      providerId: summary.codexSource?.providerId,
      reasoningEffort: summary.codexSource?.reasoningEffort,
    }),
  };
}
