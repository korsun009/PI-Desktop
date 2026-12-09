import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const conversationSettings = readFileSync(new URL("../src/features/settings/pages/ConversationSettings.tsx", import.meta.url), "utf8");
const loadSelection = () => import("../src/features/settings/imports/codex-chat-selection.ts");

const candidate = (externalId, props = {}) => ({
  source: "codex",
  externalId,
  title: externalId,
  projectPath: "X:\\Documents\\Tunyx-old",
  projectLabel: "Tunyx",
  model: null,
  createdAt: "2026-07-26T10:00:00.000Z",
  updatedAt: "2026-07-26T10:00:00.000Z",
  messageCount: null,
  ...props,
});
const candidates = [
  candidate("Active Tunyx chat"),
  candidate("Archived Tunyx chat", { archived: true }),
  candidate("Other workspace", { projectPath: null, projectLabel: "Another project" }),
  candidate("No workspace", { projectPath: null, projectLabel: null }),
  candidate("Claude chat", { source: "claude-code" }),
];

const groupIds = (groups) => groups.map((group) => group.items.map((row) => row.externalId));

test("Conversation settings exposes a chat import section after Input and links", () => {
  const entry = conversationSettings.indexOf("<CodexChatImportSection />");
  assert.ok(entry > conversationSettings.indexOf('<SettingsCard title={t("settings.chatInput")}>'));
});

test("Codex chat rows group by source project and filter by project or title with archive opt-in", async () => {
  const { groupCodexChats, visibleCodexChats } = await loadSelection();
  const groups = groupCodexChats(candidates, "No project");
  assert.deepEqual(groupIds(groups), [["Active Tunyx chat", "Archived Tunyx chat"], ["Other workspace"], ["No workspace"]]);
  assert.deepEqual(groups.map((group) => group.name), ["Tunyx", "Another project", "No project"]);
  assert.deepEqual(groupIds(visibleCodexChats(groups, "TUNYX-OLD", false)), [["Active Tunyx chat"]]);
  assert.deepEqual(groupIds(visibleCodexChats(groups, "archived", false)), []);
  assert.deepEqual(groupIds(visibleCodexChats(groups, "archived", true)), [["Archived Tunyx chat"]]);
});

test("Codex import sends only the selected real chat IDs and their group's override", async () => {
  const { groupCodexChats, selectedCodexChatRequests } = await loadSelection();
  const groups = groupCodexChats(candidates, "No project");
  const selected = new Set(["Active Tunyx chat", "Other workspace", "stale", "Claude chat"]);
  const destinations = { [groups[0].id]: "  X:\\Documents\\Tunyx  " };
  assert.deepEqual(selectedCodexChatRequests(groups, selected, destinations), [
    { source: "codex", externalId: "Active Tunyx chat", targetProjectPath: "X:\\Documents\\Tunyx" },
    { source: "codex", externalId: "Other workspace" },
  ]);
});
