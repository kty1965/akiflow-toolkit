import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MeetingBrief, Recording } from "@core/types.ts";
import {
  CREATE_TASK_FROM_ACTION_ITEM_TOOL_NAME,
  GET_MEETING_BRIEF_TOOL_NAME,
  GET_RECORDING_TOOL_NAME,
  type MeetingToolsDeps,
  registerMeetingTools,
} from "@mcp/tools/meetings.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

function buildRecording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: "rec-1",
    title: "Planning meeting",
    startTime: "2026-04-20T09:00:00Z",
    endTime: "2026-04-20T09:30:00Z",
    summary: null,
    actionItems: [],
    transcript: [],
    ...overrides,
  };
}

function buildBrief(overrides: Partial<MeetingBrief> = {}): MeetingBrief {
  return { id: "brief-1", originEventId: null, createdAt: null, data: null, ...overrides };
}

interface Calls {
  getRecording: string[];
  getMeetingBrief: string[];
  createTaskFromActionItem: Array<[string, string]>;
}

function buildDeps(): { deps: MeetingToolsDeps; calls: Calls } {
  const calls: Calls = { getRecording: [], getMeetingBrief: [], createTaskFromActionItem: [] };
  const deps: MeetingToolsDeps = {
    taskQuery: {
      getRecordings: async () => [],
      getRecording: async (id) => {
        calls.getRecording.push(id);
        return buildRecording({ id });
      },
      getMeetingBriefs: async () => [],
      getMeetingBrief: async (id) => {
        calls.getMeetingBrief.push(id);
        return buildBrief({ id });
      },
    },
    taskCommand: {
      createTaskFromActionItem: async (recordingId, actionItemId) => {
        calls.createTaskFromActionItem.push([recordingId, actionItemId]);
        return { id: "task-1", title: "Write doc" };
      },
    },
  };
  return { deps, calls };
}

async function connectClient(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const UUID = "3f2b8c1e-9d4a-4e7b-8c6f-1a2b3c4d5e6f";

describe("mcp/tools/meetings", () => {
  let server: McpServer;
  let client: Client | null;

  beforeEach(() => {
    server = new McpServer({ name: "test", version: "0.0.0" });
    client = null;
  });

  afterEach(async () => {
    if (client) await client.close();
    await server.close();
  });

  describe("id arguments are opaque ids, not URL fragments", () => {
    test.each([
      "..",
      ".",
      "a/../../b",
      "rec-1?per_page=1",
      "rec-1#x",
      "a\\b",
      "%2e%2e",
    ])("get_recording rejects %p before reaching the service", async (id) => {
      // Given: meeting tools wired to a recording stub
      const { deps, calls } = buildDeps();
      registerMeetingTools(server, deps);
      client = await connectClient(server);

      // When: the model passes a path-shaped id
      const result = await client.callTool({ name: GET_RECORDING_TOOL_NAME, arguments: { id } });

      // Then: zod rejects it and no request is attempted
      expect(result.isError).toBe(true);
      expect(calls.getRecording).toEqual([]);
    });

    test("get_meeting_brief rejects '..' before reaching the service", async () => {
      // Given: meeting tools wired to a brief stub
      const { deps, calls } = buildDeps();
      registerMeetingTools(server, deps);
      client = await connectClient(server);

      // When: the model passes a dot segment as the brief id
      const result = await client.callTool({ name: GET_MEETING_BRIEF_TOOL_NAME, arguments: { id: ".." } });

      // Then: zod rejects it and no request is attempted
      expect(result.isError).toBe(true);
      expect(calls.getMeetingBrief).toEqual([]);
    });

    test.each([
      { recording_id: "..", action_item_id: "ai-1" },
      { recording_id: "rec-1", action_item_id: ".." },
      { recording_id: "rec-1", action_item_id: "../../../probe" },
      { recording_id: "rec-1", action_item_id: "a%2F.." },
      { recording_id: "rec-1", action_item_id: "a?b" },
      { recording_id: "rec-1", action_item_id: "a b" },
    ])("create_task_from_action_item rejects %p before reaching the service", async (args) => {
      // Given: meeting tools wired to an action-item stub
      const { deps, calls } = buildDeps();
      registerMeetingTools(server, deps);
      client = await connectClient(server);

      // When: either id is path-shaped
      const result = await client.callTool({ name: CREATE_TASK_FROM_ACTION_ITEM_TOOL_NAME, arguments: args });

      // Then: zod rejects it and no task is created
      expect(result.isError).toBe(true);
      expect(calls.createTaskFromActionItem).toEqual([]);
    });

    test("accepts UUID and slug-style ids unchanged", async () => {
      // Given: meeting tools wired to stubs
      const { deps, calls } = buildDeps();
      registerMeetingTools(server, deps);
      client = await connectClient(server);

      // When: real-looking ids are passed to every id-taking tool
      const recording = await client.callTool({ name: GET_RECORDING_TOOL_NAME, arguments: { id: UUID } });
      const brief = await client.callTool({ name: GET_MEETING_BRIEF_TOOL_NAME, arguments: { id: "brief-1" } });
      const created = await client.callTool({
        name: CREATE_TASK_FROM_ACTION_ITEM_TOOL_NAME,
        arguments: { recording_id: UUID, action_item_id: "ai_1.v2:3" },
      });

      // Then: each reaches the service as given
      expect(recording.isError).toBeFalsy();
      expect(brief.isError).toBeFalsy();
      expect(created.isError).toBeFalsy();
      expect(calls.getRecording).toEqual([UUID]);
      expect(calls.getMeetingBrief).toEqual(["brief-1"]);
      expect(calls.createTaskFromActionItem).toEqual([[UUID, "ai_1.v2:3"]]);
    });
  });
});
