import { afterEach, describe, expect, test } from "bun:test";
import { AkiflowHttpAdapter } from "@adapters/http/akiflow-api.ts";
import { ApiSchemaError, NetworkError } from "@core/errors/index.ts";
import type { AkiflowHttpPort } from "@core/ports/akiflow-http-port.ts";
import type { CacheMeta, CachePort, PendingEntry } from "@core/ports/cache-port.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { StoragePort } from "@core/ports/storage-port.ts";
import { AuthService } from "@core/services/auth-service.ts";
import { TaskCommandService } from "@core/services/task-command-service.ts";
import type {
  ApiResponse,
  Calendar,
  CalendarEvent,
  CreateTaskPayload,
  Credentials,
  Label,
  Tag,
  Task,
  TimeSlot,
  UpdateTaskPayload,
} from "@core/types.ts";

function createLogger(): LoggerPort {
  return {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function makeCredentials(): Credentials {
  return {
    accessToken: "access_xyz",
    refreshToken: "refresh_xyz",
    clientId: "client-1",
    expiresAt: Date.now() + 60 * 60 * 1000,
    savedAt: new Date().toISOString(),
    source: "manual",
  };
}

function createStorage(initial: Credentials | null): StoragePort {
  let current = initial;
  return {
    async saveCredentials(c) {
      current = c;
    },
    async loadCredentials() {
      return current;
    },
    async clearCredentials() {
      current = null;
    },
    getConfigDir() {
      return "/tmp/test";
    },
  };
}

function buildAuth(): AuthService {
  return new AuthService({
    storage: createStorage(makeCredentials()),
    browserReaders: [],
    refreshAccessToken: async () => ({
      token_type: "Bearer",
      expires_in: 3600,
      access_token: "r",
      refresh_token: "r",
    }),
    logger: createLogger(),
  });
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "echo",
    title: "echo",
    date: null,
    datetime: null,
    duration: null,
    done: false,
    listId: null,
    status: 0,
    recurrence: null,
    deleted_at: null,
    global_created_at: "2026-04-16T00:00:00.000Z",
    global_updated_at: "2026-04-16T00:00:00.000Z",
    description: null,
    priority: null,
    tags: [],
    labels: [],
    shared: false,
    source: null,
    parent_id: null,
    position: null,
    ...overrides,
  };
}

interface PatchCall {
  token: string;
  tasks: Array<CreateTaskPayload | UpdateTaskPayload>;
}

function createHttp(handler?: (call: PatchCall) => Promise<ApiResponse<Task[]>>): {
  port: AkiflowHttpPort;
  calls: PatchCall[];
} {
  const calls: PatchCall[] = [];
  const port: AkiflowHttpPort = {
    async getTasks() {
      return { success: true, message: null, data: [] as Task[] };
    },
    async patchTasks(token, tasks) {
      const call = { token, tasks };
      calls.push(call);
      if (handler) return handler(call);
      return {
        success: true,
        message: null,
        data: tasks.map((t) => makeTask({ id: t.id })),
      };
    },
    async getLabels() {
      return { success: true, message: null, data: [] as Label[] };
    },
    async getTags() {
      return { success: true, message: null, data: [] as Tag[] };
    },
    async getCalendars() {
      return { success: true, message: null, data: [] as Calendar[] };
    },
    async getEvents() {
      return { success: true, message: null, data: [] as CalendarEvent[] };
    },
    async getTimeSlots() {
      return { success: true, message: null, data: [] as TimeSlot[] };
    },
  };
  return { port, calls };
}

describe("TaskCommandService", () => {
  describe("createTask", () => {
    test("generates UUID and sends PATCH array body", async () => {
      // Given: a capturing http port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: createTask is called
      await service.createTask({ title: "hello world", date: "2026-04-16" });

      // Then: body is an array of one task with a UUID-shaped id
      expect(calls).toHaveLength(1);
      expect(Array.isArray(calls[0].tasks)).toBe(true);
      expect(calls[0].tasks).toHaveLength(1);
      const first = calls[0].tasks[0] as CreateTaskPayload;
      expect(first.title).toBe("hello world");
      expect(first.date).toBe("2026-04-16");
      expect(first.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(typeof first.global_created_at).toBe("string");
      expect(typeof first.global_updated_at).toBe("string");
    });

    test("creates as a subtask by sending parentId as data.super_task_id", async () => {
      // Given: a capturing http port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: createTask is called with a parent
      await service.createTask({ title: "child", parentId: "parent-1" });

      // Then: the parent link uses the stored wire field, not a top-level parent_id
      const first = calls[0].tasks[0] as CreateTaskPayload;
      expect(first.data).toEqual({ super_task_id: "parent-1" });
      expect("parent_id" in first).toBe(false);
    });

    test("sends description and links on the create payload", async () => {
      // Given: a capturing http port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: createTask is called with description and links
      await service.createTask({
        title: "review",
        description: "line 1\nline 2",
        links: ["https://example.com/a", "https://example.com/b"],
      });

      // Then: both fields are on the wire payload as given
      const first = calls[0].tasks[0] as CreateTaskPayload;
      expect(first.description).toBe("line 1\nline 2");
      expect(first.links).toEqual(["https://example.com/a", "https://example.com/b"]);
    });

    test("omits description and links when not given", async () => {
      // Given: a capturing http port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: createTask is called with a title only
      await service.createTask({ title: "plain" });

      // Then: neither key is present, so the server keeps its defaults
      const first = calls[0].tasks[0] as CreateTaskPayload;
      expect("description" in first).toBe(false);
      expect("links" in first).toBe(false);
    });

    test("retries on 5xx then succeeds", async () => {
      // Given: first call throws 503, second succeeds
      let attempts = 0;
      const { port } = createHttp(async ({ tasks }) => {
        attempts++;
        if (attempts === 1) throw new NetworkError("down", 503);
        return { success: true, message: null, data: tasks.map((t) => makeTask({ id: t.id })) };
      });
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: createTask
      const task = await service.createTask({ title: "retry me" });

      // Then: succeeded after a retry
      expect(attempts).toBe(2);
      expect(task.id).toMatch(/^[0-9a-f-]{36}$/i);
    });

    test("empty response data → ApiSchemaError", async () => {
      // Given: server returns empty data array
      const { port } = createHttp(async () => ({ success: true, message: null, data: [] }));
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When/Then: rejects with ApiSchemaError
      await expect(service.createTask({ title: "x" })).rejects.toBeInstanceOf(ApiSchemaError);
    });
  });

  describe("updateTask", () => {
    test("sends id and updated fields only", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update title only
      await service.updateTask("id-1", { title: "new title" });

      // Then: payload contains id + title + global_updated_at
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.id).toBe("id-1");
      expect(payload.title).toBe("new title");
      expect(payload).not.toHaveProperty("date");
      expect(typeof payload.global_updated_at).toBe("string");
    });

    // updateTask must map duration/projectId onto duration/listId the same
    // way createTask does (see the "createTask" describe block above).
    test("maps duration and projectId onto duration and listId on the payload", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update duration + projectId
      await service.updateTask("id-1", { duration: 30, projectId: "proj-1" });

      // Then: payload mirrors createTask's duration -> duration, projectId -> listId mapping
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.duration).toBe(30);
      expect(payload.listId).toBe("proj-1");
    });

    test("maps tags onto tags_ids on the payload (live-probed: real field name)", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update tags
      await service.updateTask("id-1", { tags: ["tag-a", "tag-b"] });

      // Then: payload.tags_ids carries the full replacement array
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.tags_ids).toEqual(["tag-a", "tag-b"]);
    });

    test("maps deadline onto due_date on the payload (live-probed: real, independent field)", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update deadline, no date/datetime touched
      await service.updateTask("id-1", { deadline: "2026-05-01" });

      // Then: payload.due_date is set, date/datetime are not present
      const payload2 = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload2.due_date).toBe("2026-05-01");
      expect(payload2).not.toHaveProperty("date");
      expect(payload2).not.toHaveProperty("datetime");
    });

    test("maps links straight onto the payload as a full replacement array (live-probed: real field name)", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update links
      await service.updateTask("id-1", { links: ["https://example.com/a", "https://example.com/b"] });

      // Then: payload.links carries the full replacement array
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.links).toEqual(["https://example.com/a", "https://example.com/b"]);
    });

    test("clears duration and projectId when passed null", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update with explicit nulls
      await service.updateTask("id-1", { duration: null, projectId: null });

      // Then: explicit nulls must pass through and clear the field, matching
      // how unscheduleTask clears date/datetime
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.duration).toBeNull();
      expect(payload.listId).toBeNull();
    });

    // updateTask must map description/priority onto the payload the same way
    // duration/projectId are mapped (see the tests above).
    test("maps description and priority onto the payload", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update description + priority
      await service.updateTask("id-1", { description: "some notes", priority: 2 });

      // Then: payload carries description and priority through unchanged
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.description).toBe("some notes");
      expect(payload.priority).toBe(2);
    });

    test("clears description and priority when passed null", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update with explicit nulls
      await service.updateTask("id-1", { description: null, priority: null });

      // Then: explicit nulls must pass through and clear the field, matching
      // how duration/projectId clearing works above
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.description).toBeNull();
      expect(payload.priority).toBeNull();
    });

    // updateTask must map parentId/position onto the payload the same way
    // description/priority are mapped (see the tests above).
    test("maps parentId and position onto the payload", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update parentId + position
      await service.updateTask("id-1", { parentId: "parent-1", position: 3 });

      // Then: the parent goes into data.super_task_id (the field Akiflow actually stores);
      // a top-level parent_id is accepted with 200 but silently dropped by the server
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.data).toEqual({ super_task_id: "parent-1" });
      expect("parent_id" in payload).toBe(false);
      expect(payload.position).toBe(3);
    });

    test("clears parentId and position when passed null", async () => {
      // Given: a port that echoes patch data
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: update with explicit nulls
      await service.updateTask("id-1", { parentId: null, position: null });

      // Then: explicit nulls must pass through and clear the field, matching
      // how description/priority clearing works above
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.data).toEqual({ super_task_id: null });
      expect("parent_id" in payload).toBe(false);
      expect(payload.position).toBeNull();
    });
  });

  describe("status sync with date changes", () => {
    async function payloadOf(run: (service: TaskCommandService) => Promise<unknown>): Promise<UpdateTaskPayload> {
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });
      await run(service);
      return calls[0].tasks[0] as UpdateTaskPayload;
    }

    test("createTask without a date → status 1 (Inbox)", async () => {
      // Given/When: a task created without a date
      const payload = await payloadOf((s) => s.createTask({ title: "undated" }));

      // Then: it is filed in the Inbox rather than left with a null status
      expect(payload.status).toBe(1);
    });

    test("createTask with a date → status 2 (Planned)", async () => {
      // Given/When: a task created with a date
      const payload = await payloadOf((s) => s.createTask({ title: "dated", date: "2026-10-01" }));

      // Then: it is filed as planned
      expect(payload.status).toBe(2);
    });

    test("scheduleTask → status 2 (Planned)", async () => {
      // Given/When: an inbox task is scheduled
      const payload = await payloadOf((s) => s.scheduleTask("id-1", "2026-10-01"));

      // Then: it leaves the Inbox
      expect(payload.status).toBe(2);
    });

    test("unscheduleTask → status 1 (Inbox)", async () => {
      // Given/When: a scheduled task is unscheduled
      const payload = await payloadOf((s) => s.unscheduleTask("id-1"));

      // Then: it returns to the Inbox
      expect(payload.status).toBe(1);
    });

    test("updateTask follows the date: null → 1, date → 2, untouched → omitted", async () => {
      // Given/When: updates clearing, setting, and not touching the date
      const cleared = await payloadOf((s) => s.updateTask("id-1", { date: null }));
      const set = await payloadOf((s) => s.updateTask("id-1", { date: "2026-10-01" }));
      const untouched = await payloadOf((s) => s.updateTask("id-1", { title: "t" }));

      // Then: status tracks the date only when the date changes
      expect(cleared.status).toBe(1);
      expect(set.status).toBe(2);
      expect(untouched.status).toBeUndefined();
    });
  });

  describe("completeTask", () => {
    test("sets done=true and leaves status untouched", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: completeTask
      await service.completeTask("id-1");

      // Then: payload has done=true and no status — status 1 means Inbox, so
      // sending it would move a planned task back to the Inbox
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.done).toBe(true);
      expect(payload.status).toBeUndefined();
      expect(payload.id).toBe("id-1");
    });
  });

  describe("uncompleteTask", () => {
    test("sets done=false and omits status (Akiflow rejects status:0/null as invalid)", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: uncompleteTask
      await service.uncompleteTask("id-1");

      // Then: payload has done=false and no status field — a live probe against the
      // real API confirmed status:0 fails validation ("The selected status is
      // invalid") and status:null fails too ("The status field must have a value"),
      // while omitting status entirely succeeds and clears done.
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.done).toBe(false);
      expect(payload.status).toBeUndefined();
      expect(payload.id).toBe("id-1");
    });
  });

  describe("shareTask / unshareTask", () => {
    test("shareTask sets shared=true", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: shareTask
      await service.shareTask("id-1");

      // Then: payload has shared=true
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.shared).toBe(true);
      expect(payload.id).toBe("id-1");
    });

    test("unshareTask sets shared=false", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: unshareTask
      await service.unshareTask("id-1");

      // Then: payload has shared=false
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.shared).toBe(false);
      expect(payload.id).toBe("id-1");
    });
  });

  describe("scheduleTask / unscheduleTask", () => {
    test("scheduleTask with time sets date + datetime", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: scheduleTask with date + time
      await service.scheduleTask("id-1", "2026-04-16", "10:30");

      // Then: payload includes both
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.date).toBe("2026-04-16");
      expect(payload.datetime).toBe("2026-04-16T10:30:00");
    });

    test("scheduleTask without time sets date and null datetime", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: scheduleTask with only date
      await service.scheduleTask("id-1", "2026-04-16");

      // Then: datetime is null
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.date).toBe("2026-04-16");
      expect(payload.datetime).toBeNull();
    });

    test("unscheduleTask clears date and datetime", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: unscheduleTask
      await service.unscheduleTask("id-1");

      // Then: both cleared to null
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.date).toBeNull();
      expect(payload.datetime).toBeNull();
    });
  });

  describe("deleteTask", () => {
    test("sets deleted_at to an ISO timestamp", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: deleteTask
      await service.deleteTask("id-1");

      // Then: deleted_at is a string timestamp
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.id).toBe("id-1");
      expect(typeof payload.deleted_at).toBe("string");
      expect(payload.deleted_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  describe("restoreTask", () => {
    test("sets deleted_at to null", async () => {
      // Given: a capturing port
      const { port, calls } = createHttp();
      const service = new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() });

      // When: restoreTask
      await service.restoreTask("id-1");

      // Then: deleted_at is null
      const payload = calls[0].tasks[0] as UpdateTaskPayload;
      expect(payload.id).toBe("id-1");
      expect(payload.deleted_at).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Cache integration — write methods must merge the server response into
  // the read cache so subsequent TaskQueryService.listTasks sees the write
  // immediately (read-your-writes consistency within the same process).
  // -------------------------------------------------------------------------

  describe("cache integration (read-your-writes)", () => {
    interface CacheStub extends CachePort {
      upsertCalls: Task[];
    }

    function createCacheStub(overrides: Partial<Pick<CachePort, "upsertTask">> = {}): CacheStub {
      const upsertCalls: Task[] = [];
      const stub: CacheStub = {
        upsertCalls,
        async upsertTask(task) {
          upsertCalls.push(task);
          if (overrides.upsertTask) await overrides.upsertTask(task);
        },
        async getTasks() {
          return [];
        },
        async setTasks() {},
        async removeTask() {},
        async getMeta(): Promise<CacheMeta | null> {
          return null;
        },
        async setMeta() {},
        async saveShortIdMap() {},
        async resolveShortId() {
          return null;
        },
        async enqueuePending() {},
        async getPending(): Promise<PendingEntry[]> {
          return [];
        },
        async removePending() {},
        async clearAll() {},
        getCacheDir() {
          return "/tmp/test-cache";
        },
      };
      return stub;
    }

    test("createTask upserts the returned task into the cache", async () => {
      // Given: http echoes the payload back as the created task
      const { port } = createHttp(async ({ tasks }) => ({
        success: true,
        message: null,
        data: tasks.map((t) => makeTask({ id: t.id, title: (t as CreateTaskPayload).title })),
      }));
      const cache = createCacheStub();
      const service = new TaskCommandService({
        auth: buildAuth(),
        http: port,
        logger: createLogger(),
        cache,
      });

      // When: createTask succeeds
      const task = await service.createTask({ title: "write-through" });

      // Then: cache.upsertTask was called exactly once with the server-returned task
      expect(cache.upsertCalls).toHaveLength(1);
      expect(cache.upsertCalls[0]).toBe(task);
      expect(cache.upsertCalls[0].title).toBe("write-through");
    });

    test("updateTask, completeTask, uncompleteTask, scheduleTask, unscheduleTask, deleteTask, restoreTask all upsert", async () => {
      // Given: a shared cache stub across successive writes
      const { port } = createHttp();
      const cache = createCacheStub();
      const service = new TaskCommandService({
        auth: buildAuth(),
        http: port,
        logger: createLogger(),
        cache,
      });

      // When: one of each write method is invoked
      await service.updateTask("id-u", { title: "renamed" });
      await service.completeTask("id-c");
      await service.uncompleteTask("id-uc");
      await service.scheduleTask("id-s", "2026-04-20", "09:00");
      await service.unscheduleTask("id-us");
      await service.deleteTask("id-d");
      await service.restoreTask("id-r");

      // Then: cache.upsertTask fired once per write, in order, with matching ids
      expect(cache.upsertCalls.map((t) => t.id)).toEqual(["id-u", "id-c", "id-uc", "id-s", "id-us", "id-d", "id-r"]);
    });

    test("cache is optional — service works without a cache port (undefined)", async () => {
      // Given: no cache injected (production behavior for callers that opt out)
      const { port } = createHttp();
      const service = new TaskCommandService({
        auth: buildAuth(),
        http: port,
        logger: createLogger(),
      });

      // When / Then: write completes without throwing
      const task = await service.createTask({ title: "no-cache" });
      expect(task.id).toMatch(/^[0-9a-f-]{36}$/i);
    });

    test("cache.upsertTask throwing does not fail the write (logged then swallowed)", async () => {
      // Given: cache that fails on upsert
      const { port } = createHttp();
      const cache = createCacheStub({
        upsertTask: async () => {
          throw new Error("disk full");
        },
      });
      const service = new TaskCommandService({
        auth: buildAuth(),
        http: port,
        logger: createLogger(),
        cache,
      });

      // When: createTask — should not propagate the cache error
      const task = await service.createTask({ title: "cache-ignored" });

      // Then: server task still returned, and we still attempted the upsert
      expect(task.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(cache.upsertCalls).toHaveLength(1); // our stub records before the override throws
    });

    test("ApiSchemaError (empty response) short-circuits before touching cache", async () => {
      // Given: empty server response
      const { port } = createHttp(async () => ({ success: true, message: null, data: [] }));
      const cache = createCacheStub();
      const service = new TaskCommandService({
        auth: buildAuth(),
        http: port,
        logger: createLogger(),
        cache,
      });

      // When / Then: ApiSchemaError and cache was NOT touched
      await expect(service.createTask({ title: "x" })).rejects.toBeInstanceOf(ApiSchemaError);
      expect(cache.upsertCalls).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Non-idempotent writes under WRITE_RETRY_POLICY: a 5xx or dropped response
  // can follow a write the server already applied, so a replay must either
  // carry the same client id (upsert, no duplicate) or not happen at all.
  // -------------------------------------------------------------------------

  describe("retried creates keep one identity", () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    const writableCalendars = {
      success: true,
      message: null,
      data: [
        {
          id: "cal-rw",
          title: "Work",
          connector_id: "google",
          read_only: false,
          origin_id: "o-rw",
          akiflow_account_id: "a1",
          origin_account_id: "oa1",
        },
      ],
    };

    function failFirstWrite(writeMethod: string, writePath: string): Array<{ id: unknown }> {
      const writes: Array<{ id: unknown }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === "/v3/calendars") {
          return new Response(JSON.stringify(writableCalendars), { status: 200 });
        }
        if (method === writeMethod && url.pathname === writePath) {
          const sent = JSON.parse(String(init?.body))[0];
          writes.push({ id: sent.id });
          if (writes.length === 1) return new Response("upstream timeout", { status: 503 });
          return new Response(JSON.stringify({ success: true, message: null, data: [sent] }), { status: 200 });
        }
        throw new Error(`unexpected request in test: ${method} ${url.href}`);
      }) as typeof fetch;
      return writes;
    }

    function buildService(): TaskCommandService {
      return new TaskCommandService({
        auth: buildAuth(),
        http: new AkiflowHttpAdapter("c", createLogger()),
        logger: createLogger(),
      });
    }

    test("createEvent retried after a 503 re-sends the same event id", async () => {
      // Given: the first POST /v3/events fails with a retryable 503
      const writes = failFirstWrite("POST", "/v3/events");

      // When: the event is created
      await buildService().createEvent({
        calendarId: "cal-rw",
        title: "Sync",
        startDatetime: "2026-04-16T10:00:00Z",
        endDatetime: "2026-04-16T11:00:00Z",
      });

      // Then: both attempts carry one UUID, so the replay upserts instead of duplicating
      expect(writes).toHaveLength(2);
      expect(writes[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(writes[1]?.id).toBe(writes[0]?.id);
    });

    test("createTimeSlot retried after a 503 re-sends the same slot id", async () => {
      // Given: the first PATCH /v5/time_slots fails with a retryable 503
      const writes = failFirstWrite("PATCH", "/v5/time_slots");

      // When: the time slot is created
      await buildService().createTimeSlot({
        calendarId: "cal-rw",
        title: "Deep work",
        startDatetime: "2026-04-16T09:00:00Z",
        endDatetime: "2026-04-16T10:00:00Z",
      });

      // Then: both attempts carry one UUID
      expect(writes).toHaveLength(2);
      expect(writes[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(writes[1]?.id).toBe(writes[0]?.id);
    });
  });

  describe("createTaskFromActionItem does not replay a server-side create", () => {
    function actionItemService(failures: Error[]): { service: TaskCommandService; attempts: () => number } {
      let attempts = 0;
      const port: AkiflowHttpPort = {
        ...createHttp().port,
        async createTaskFromActionItem() {
          const failure = failures[attempts];
          attempts++;
          if (failure) throw failure;
          return { id: "task-1", title: "Write doc" };
        },
      } as AkiflowHttpPort;
      return {
        service: new TaskCommandService({ auth: buildAuth(), http: port, logger: createLogger() }),
        attempts: () => attempts,
      };
    }

    test("a 5xx is surfaced after one attempt (the task may already exist)", async () => {
      // Given: the server answers 503 after possibly creating the task
      const { service, attempts } = actionItemService([new NetworkError("down", 503)]);

      // When/Then: no replay
      await expect(service.createTaskFromActionItem("rec-1", "ai-1")).rejects.toBeInstanceOf(NetworkError);
      expect(attempts()).toBe(1);
    });

    test("a status-less network error is surfaced after one attempt (response lost)", async () => {
      // Given: the connection drops with no HTTP status
      const { service, attempts } = actionItemService([new NetworkError("fetch failed: socket hang up")]);

      // When/Then: no replay
      await expect(service.createTaskFromActionItem("rec-1", "ai-1")).rejects.toBeInstanceOf(NetworkError);
      expect(attempts()).toBe(1);
    });

    test("a 429 is still retried (rejected before the create ran)", async () => {
      // Given: the first attempt is rate-limited
      const { service, attempts } = actionItemService([new NetworkError("slow down", 429)]);

      // When: the task is created
      const created = await service.createTaskFromActionItem("rec-1", "ai-1");

      // Then: the second attempt succeeds
      expect(attempts()).toBe(2);
      expect(created.id).toBe("task-1");
    });
  });
});
