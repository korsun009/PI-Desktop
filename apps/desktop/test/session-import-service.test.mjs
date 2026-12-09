import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

register(new URL("helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionImportService } = await import(
  "../electron/main/importers/session-import-service.ts"
);

const make = (externalId, projectPath = null, archived = false) => ({
  source: "codex", externalId, title: externalId, projectPath, archived,
  model: null, createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z", messageCount: 1,
  filePath: "private/session.jsonl.zst", codexSource: { root: "private" },
});
const select = (externalId, targetProjectPath) => ({
  source: "codex", externalId,
  ...(targetProjectPath === undefined ? {} : { targetProjectPath }),
});

test("rejects unscanned selections, skips absent explicit folders, and continues the batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-import-batch-"));
  try {
    const existing = join(root, "dir");
    const missing = join(root, "missing");
    await mkdir(existing);
    const candidates = [
      make("broken"), make("override"), make("missing", null), make("archive", missing, true),
    ];
    const saved = [];
    const service = createSessionImportService({
      dataDir: root,
      scan: async () => ({ sessions: candidates, truncated: {} }),
      convert: async (candidate) => {
        if (candidate.externalId === "broken") throw new Error("private diagnostic");
        return { session: { id: candidate.externalId, projectPath: candidate.projectPath }, messages: [] };
      },
    });
    const listing = await service.scan();
    assert.equal(listing.sessions.find(({externalId}) => externalId === "archive").archived, true);
    assert.ok(listing.sessions.every((x) => !("filePath" in x) && !("codexSource" in x)));
    const write = async (item) => { saved.push(item.session); return true; };
    const result = await service.run([
      select("broken"), select("unknown"), select("missing", missing),
      select("override", existing), select("archive"),
    ], write);
    assert.equal(result.imported, 2);
    assert.equal(result.failed, 3);
    assert.deepEqual(result.entries.map((x) => x.code), [
      "IMPORT_FAILED", "INVALID_SELECTION", "PROJECT_PATH_UNAVAILABLE", undefined, "PROJECT_PATH_UNAVAILABLE",
    ]);
    assert.deepEqual(saved.map((x) => x.id), ["override", "archive"]);
    assert.equal(saved[1].projectPath, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
