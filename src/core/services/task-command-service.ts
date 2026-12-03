// ---------------------------------------------------------------------------
// TaskCommandService — CQRS Write side (ADR-0010)
// All write operations funnel through PATCH /v5/tasks (H1 UPSERT pattern).
// Retries follow ADR-0014; 401 handled by AuthService.withAuth.
// ---------------------------------------------------------------------------

import { ApiSchemaError, NetworkError } from "../errors/index.ts";
import type { AkiflowHttpPort, CreatedTaskFromActionItem } from "../ports/akiflow-http-port.ts";
import type { CachePort } from "../ports/cache-port.ts";
import type { LoggerPort } from "../ports/logger-port.ts";
import {
  type CalendarEvent,
  type CreateEventInput,
  type CreateTaskPayload,
  type CreateTimeSlotInput,
  TASK_STATUS,
  type Task,
  type TimeSlot,
  type UpdateEventInput,
  type UpdateTaskPayload,
  type UpdateTimeSlotInput,
} from "../types.ts";
import { isRetryable } from "../utils/is-retryable.ts";
import { type RetryPolicy, withRetry } from "../utils/retry.ts";
import type { AuthService } from "./auth-service.ts";

const WRITE_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 5000,
  multiplier: 2,
  jitter: "full",
  retryable: isRetryable,
};

// A server-side create has no client id to dedupe on: after a 5xx or a lost
// response it may already have run, so only a 429 (refused up front) is replayed.
const SERVER_CREATE_RETRY_POLICY: RetryPolicy = {
  ...WRITE_RETRY_POLICY,
  retryable: (err) => err instanceof NetworkError && err.status === 429,
};

export interface CreateTaskInput {
  title: string;
  date?: string;
  datetime?: string;
  duration?: number;
  projectId?: string;
  deadline?: string;
  parentId?: string;
  description?: string;
  links?: string[];
}

export interface UpdateTaskInput {
  title?: string;
  date?: string | null;
  datetime?: string | null;
  duration?: number | null;
  projectId?: string | null;
  recurrence?: string | null;
  description?: string | null;
  priority?: number | null;
  parentId?: string | null;
  position?: number | null;
  tags?: string[];
  deadline?: string | null;
  links?: string[];
}

export interface TaskCommandServiceDeps {
  auth: AuthService;
  http: AkiflowHttpPort;
  logger: LoggerPort;
  /**
   * Optional read-side cache. When provided, write operations merge the
   * server response into the cache so subsequent `TaskQueryService.listTasks`
   * sees the write immediately (read-your-writes consistency within a process).
   */
  cache?: CachePort;
}

export class TaskCommandService {
  constructor(private readonly deps: TaskCommandServiceDeps) {}

  async createTask(input: CreateTaskInput): Promise<Task> {
    const now = new Date().toISOString();
    const payload: CreateTaskPayload = {
      id: crypto.randomUUID(),
      title: input.title,
      status: input.date || input.datetime ? TASK_STATUS.PLANNED : TASK_STATUS.INBOX,
      global_created_at: now,
      global_updated_at: now,
    };
    if (input.date !== undefined) payload.date = input.date;
    if (input.datetime !== undefined) payload.datetime = input.datetime;
    if (input.duration !== undefined) payload.duration = input.duration;
    if (input.projectId !== undefined) payload.listId = input.projectId;
    if (input.deadline !== undefined) payload.due_date = input.deadline;
    if (input.parentId !== undefined) payload.data = { super_task_id: input.parentId };
    if (input.description !== undefined) payload.description = input.description;
    if (input.links !== undefined) payload.links = input.links;

    return this.patchSingle(payload, "createTask");
  }

  async updateTask(id: string, patch: UpdateTaskInput): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
    };
    if (patch.title !== undefined) payload.title = patch.title;
    if (patch.date !== undefined) {
      payload.date = patch.date;
      payload.status = patch.date === null ? TASK_STATUS.INBOX : TASK_STATUS.PLANNED;
    }
    if (patch.datetime !== undefined) payload.datetime = patch.datetime;
    if (patch.duration !== undefined) payload.duration = patch.duration;
    if (patch.projectId !== undefined) payload.listId = patch.projectId;
    if (patch.recurrence !== undefined) payload.recurrence = patch.recurrence;
    if (patch.description !== undefined) payload.description = patch.description;
    if (patch.priority !== undefined) payload.priority = patch.priority;
    if (patch.parentId !== undefined) payload.data = { super_task_id: patch.parentId };
    if (patch.position !== undefined) payload.position = patch.position;
    if (patch.tags !== undefined) payload.tags_ids = patch.tags;
    if (patch.deadline !== undefined) payload.due_date = patch.deadline;
    if (patch.links !== undefined) payload.links = patch.links;

    return this.patchSingle(payload, "updateTask");
  }

  async completeTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      done: true,
    };
    return this.patchSingle(payload, "completeTask");
  }

  async uncompleteTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      done: false,
    };
    return this.patchSingle(payload, "uncompleteTask");
  }

  async shareTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      shared: true,
    };
    return this.patchSingle(payload, "shareTask");
  }

  async unshareTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      shared: false,
    };
    return this.patchSingle(payload, "unshareTask");
  }

  async scheduleTask(id: string, date: string, time?: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      date,
      datetime: time ? `${date}T${time}:00` : null,
      status: TASK_STATUS.PLANNED,
    };
    return this.patchSingle(payload, "scheduleTask");
  }

  async unscheduleTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      date: null,
      datetime: null,
      status: TASK_STATUS.INBOX,
    };
    return this.patchSingle(payload, "unscheduleTask");
  }

  async deleteTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      deleted_at: new Date().toISOString(),
    };
    return this.patchSingle(payload, "deleteTask");
  }

  async restoreTask(id: string): Promise<Task> {
    const payload: UpdateTaskPayload = {
      id,
      global_updated_at: new Date().toISOString(),
      deleted_at: null,
    };
    return this.patchSingle(payload, "restoreTask");
  }

  async createEvent(input: CreateEventInput): Promise<CalendarEvent> {
    const withId = { ...input, id: input.id ?? crypto.randomUUID() };
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.createEvent(token, withId)),
      WRITE_RETRY_POLICY,
    );
    const event = res.data[0];
    if (!event) {
      throw new ApiSchemaError("createEvent: empty response");
    }
    return event;
  }

  async updateEvent(input: UpdateEventInput): Promise<CalendarEvent> {
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.updateEvent(token, input)),
      WRITE_RETRY_POLICY,
    );
    const event = res.data[0];
    if (!event) {
      throw new ApiSchemaError("updateEvent: empty response");
    }
    return event;
  }

  async deleteEvent(calendarId: string, eventId: string): Promise<CalendarEvent> {
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.deleteEvent(token, calendarId, eventId)),
      WRITE_RETRY_POLICY,
    );
    const event = res.data[0];
    if (!event) {
      throw new ApiSchemaError("deleteEvent: empty response");
    }
    return event;
  }

  async createTaskFromActionItem(recordingId: string, actionItemId: string): Promise<CreatedTaskFromActionItem> {
    return withRetry(
      () =>
        this.deps.auth.withAuth((token) => this.deps.http.createTaskFromActionItem(token, recordingId, actionItemId)),
      SERVER_CREATE_RETRY_POLICY,
    );
  }

  async createTimeSlot(input: CreateTimeSlotInput): Promise<TimeSlot> {
    const withId = { ...input, id: input.id ?? crypto.randomUUID() };
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.createTimeSlot(token, withId)),
      WRITE_RETRY_POLICY,
    );
    const slot = res.data[0];
    if (!slot) {
      throw new ApiSchemaError("createTimeSlot: empty response");
    }
    return slot;
  }

  async updateTimeSlot(input: UpdateTimeSlotInput): Promise<TimeSlot> {
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.updateTimeSlot(token, input)),
      WRITE_RETRY_POLICY,
    );
    const slot = res.data[0];
    if (!slot) {
      throw new ApiSchemaError("updateTimeSlot: empty response");
    }
    return slot;
  }

  async deleteTimeSlot(timeSlotId: string): Promise<TimeSlot> {
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.deleteTimeSlot(token, timeSlotId)),
      WRITE_RETRY_POLICY,
    );
    const slot = res.data[0];
    if (!slot) {
      throw new ApiSchemaError("deleteTimeSlot: empty response");
    }
    return slot;
  }

  private async patchSingle(payload: CreateTaskPayload | UpdateTaskPayload, label: string): Promise<Task> {
    const res = await withRetry(
      () => this.deps.auth.withAuth((token) => this.deps.http.patchTasks(token, [payload])),
      WRITE_RETRY_POLICY,
    );
    const task = res.data[0];
    if (!task) {
      throw new ApiSchemaError(`${label}: empty response`);
    }
    // Merge into read cache so the next `listTasks` sees the write immediately.
    // Deletions (soft-delete via deleted_at) are written as a task update too;
    // TaskQueryService.applyFilters excludes deleted_at !== null.
    if (this.deps.cache) {
      try {
        await this.deps.cache.upsertTask(task);
      } catch (err) {
        this.deps.logger.debug(`${label}: cache upsert failed`, { err: String(err) });
      }
    }
    return task;
  }
}
