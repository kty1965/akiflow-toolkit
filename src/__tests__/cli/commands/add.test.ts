import { describe, expect, test } from "bun:test";
import {
  type AddCommandComponents,
  buildCreateInput,
  type CliWriter,
  collectRepeatedFlag,
  createAddCommand,
  formatCreated,
  parseDurationMs,
  resolveDate,
  type TaskCommandApi,
} from "@cli/commands/add.ts";
import { ValidationError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { CreateTaskInput } from "@core/services/task-command-service.ts";
import type { Task } from "@core/types.ts";
import { runCommand } from "citty";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    title: "sample",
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

function createFakeTaskCommand(overrides?: { createTask?: (input: CreateTaskInput) => Promise<Task> }): {
  service: TaskCommandApi;
  calls: { createTask: CreateTaskInput[] };
} {
  const calls = { createTask: [] as CreateTaskInput[] };
  const service: TaskCommandApi = {
    async createTask(input) {
      calls.createTask.push(input);
      return overrides?.createTask ? overrides.createTask(input) : makeTask({ title: input.title });
    },
  };
  return { service, calls };
}

function silentLogger(): LoggerPort {
  return { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

function capturingStream(): { stream: CliWriter; chunks: string[] } {
  const chunks: string[] = [];
  return {
    stream: {
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    },
    chunks,
  };
}

// ---------------------------------------------------------------------------
// parseDurationMs
// ---------------------------------------------------------------------------

describe("parseDurationMs", () => {
  test("1h -> 3_600_000 ms", () => {
    // Given: '1h' token. When: parsed. Then: 3_600_000 ms.
    expect(parseDurationMs("1h")).toBe(3_600_000);
  });

  test("30m -> 1_800_000 ms", () => {
    // Given: '30m'. When: parsed. Then: 30*60_000 ms.
    expect(parseDurationMs("30m")).toBe(1_800_000);
  });

  test("45s -> 45_000 ms", () => {
    // Given: '45s'. When: parsed. Then: 45_000 ms.
    expect(parseDurationMs("45s")).toBe(45_000);
  });

  test("invalid values raise ValidationError", () => {
    // Given: unparseable duration. When: parsing. Then: ValidationError is thrown.
    expect(() => parseDurationMs("abc")).toThrow(ValidationError);
  });
});

// ---------------------------------------------------------------------------
// resolveDate
// ---------------------------------------------------------------------------

describe("resolveDate", () => {
  const now = new Date("2026-04-16T10:00:00.000Z");

  test("--today resolves to today's ISO date", () => {
    // Given: --today flag. When: resolved. Then: current date string returned.
    const out = resolveDate({ today: true, tomorrow: false }, now);
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("--tomorrow advances by one day", () => {
    // Given: --tomorrow. When: resolved. Then: date increments by 1.
    const todayIso = resolveDate({ today: true, tomorrow: false }, now) ?? "";
    const tomorrowIso = resolveDate({ today: false, tomorrow: true }, now) ?? "";
    expect(tomorrowIso > todayIso).toBe(true);
  });

  test("--date YYYY-MM-DD passes through untouched", () => {
    // Given: explicit ISO date. When: resolved. Then: same string returned.
    expect(resolveDate({ today: false, tomorrow: false, date: "2026-05-01" }, now)).toBe("2026-05-01");
  });

  test("--date natural language parses via chrono-node", () => {
    // Given: natural-language date. When: resolved. Then: parsed to an ISO date string.
    const out = resolveDate({ today: false, tomorrow: false, date: "next monday" }, now);
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("--date gibberish raises ValidationError", () => {
    // Given: unparseable date. When: resolved. Then: ValidationError is thrown.
    expect(() => resolveDate({ today: false, tomorrow: false, date: "$$$" }, now)).toThrow(ValidationError);
  });

  test("--today + --tomorrow is rejected", () => {
    // Given: conflicting flags. When: resolved. Then: ValidationError.
    expect(() => resolveDate({ today: true, tomorrow: true }, now)).toThrow(ValidationError);
  });
});

// ---------------------------------------------------------------------------
// buildCreateInput
// ---------------------------------------------------------------------------

describe("buildCreateInput", () => {
  const now = new Date("2026-04-16T10:00:00.000Z");

  test("--at HH:MM combines with date into ISO datetime", () => {
    // Given: title with --today --at 14:00. When: built. Then: datetime is YYYY-MM-DDT14:00:00.
    const input = buildCreateInput("회의 준비", { today: true, tomorrow: false, at: "14:00" }, now);
    expect(input.datetime).toMatch(/T14:00:00$/);
    expect(input.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("--duration 1h sets 3_600_000 ms", () => {
    // Given: --today --duration 1h. When: built. Then: duration = 3_600_000.
    const input = buildCreateInput("task", { today: true, tomorrow: false, duration: "1h" }, now);
    expect(input.duration).toBe(3_600_000);
  });

  test("--project routes to listId on the create payload", () => {
    // Given: --project Work. When: built. Then: projectId is set.
    const input = buildCreateInput("task", { today: false, tomorrow: false, project: "Work" }, now);
    expect(input.projectId).toBe("Work");
  });

  test("--at without any date flag raises ValidationError", () => {
    // Given: --at but no date. When: built. Then: ValidationError is thrown.
    expect(() => buildCreateInput("task", { today: false, tomorrow: false, at: "14:00" }, now)).toThrow(
      ValidationError,
    );
  });

  test("invalid --at format raises ValidationError", () => {
    // Given: malformed time. When: built. Then: ValidationError.
    expect(() => buildCreateInput("task", { today: true, tomorrow: false, at: "25:99" }, now)).toThrow(ValidationError);
  });

  test("--description and --link pass through to the create input", () => {
    // Given: description and two links. When: built. Then: both are carried as given.
    const input = buildCreateInput(
      "task",
      { today: false, tomorrow: false, description: "notes", links: ["https://a.example", "https://b.example"] },
      now,
    );
    expect(input.description).toBe("notes");
    expect(input.links).toEqual(["https://a.example", "https://b.example"]);
  });

  test("blank description and empty links are left off the create input", () => {
    // Given: whitespace description, no links. When: built. Then: neither key is set.
    const input = buildCreateInput("task", { today: false, tomorrow: false, description: "  ", links: [] }, now);
    expect("description" in input).toBe(false);
    expect("links" in input).toBe(false);
  });

  test("a non-URL --link raises ValidationError", () => {
    // Given: a relative path as link. When: built. Then: ValidationError.
    expect(() => buildCreateInput("task", { today: false, tomorrow: false, links: ["not a url"] }, now)).toThrow(
      ValidationError,
    );
  });
});

// ---------------------------------------------------------------------------
// collectRepeatedFlag
// ---------------------------------------------------------------------------

describe("collectRepeatedFlag", () => {
  const cases: { name: string; give: string[]; want: string[] }[] = [
    {
      name: "space-separated repeats",
      give: ["t", "--link", "https://a", "--link", "https://b"],
      want: ["https://a", "https://b"],
    },
    { name: "equals form", give: ["t", "--link=https://a"], want: ["https://a"] },
    { name: "missing value before another flag", give: ["t", "--link", "--json"], want: [] },
    { name: "stops at -- terminator", give: ["t", "--", "--link", "https://a"], want: [] },
    { name: "ignores similarly named flags", give: ["t", "--links", "https://a"], want: [] },
  ];

  for (const c of cases) {
    test(c.name, () => {
      expect(collectRepeatedFlag(c.give, "link")).toEqual(c.want);
    });
  }
});

// ---------------------------------------------------------------------------
// createAddCommand (integration)
// ---------------------------------------------------------------------------

describe("createAddCommand", () => {
  test("passes parsed flags to taskCommand.createTask and prints a success message", async () => {
    // Given: a fake TaskCommand + capturing stdout
    const { service, calls } = createFakeTaskCommand({
      createTask: async (input) =>
        makeTask({
          title: input.title,
          date: input.date ?? null,
          datetime: input.datetime ?? null,
          duration: input.duration ?? null,
          listId: input.projectId ?? null,
        }),
    });
    const components: AddCommandComponents = { taskCommand: service, logger: silentLogger() };
    const { stream, chunks } = capturingStream();
    const cmd = createAddCommand(components, { stdout: stream, now: () => new Date("2026-04-16T10:00:00.000Z") });

    // When: running with --today --at 14:00 --duration 1h -p Work
    await cmd.run?.({
      rawArgs: ["회의 준비", "--today", "--at", "14:00", "--duration", "1h", "-p", "Work"],
      args: {
        _: ["회의 준비"],
        title: "회의 준비",
        today: true,
        tomorrow: false,
        at: "14:00",
        duration: "1h",
        project: "Work",
      },
      cmd,
    });

    // Then: createTask is invoked with correctly derived payload and stdout shows 'Created'
    expect(calls.createTask).toHaveLength(1);
    const payload = calls.createTask[0];
    expect(payload.title).toBe("회의 준비");
    expect(payload.duration).toBe(3_600_000);
    expect(payload.projectId).toBe("Work");
    expect(payload.datetime).toMatch(/T14:00:00$/);
    expect(chunks.join("")).toContain("Created");
  });

  test("parses repeated --link and --description from raw args", async () => {
    // Given: a fake TaskCommand
    const { service, calls } = createFakeTaskCommand();
    const { stream } = capturingStream();
    const cmd = createAddCommand({ taskCommand: service, logger: silentLogger() }, { stdout: stream });

    // When: citty parses raw args with two --link flags
    await runCommand(cmd, {
      rawArgs: ["review", "--description", "body", "--link", "https://a.example", "--link=https://b.example"],
    });

    // Then: both links survive (citty alone would keep only the last one)
    expect(calls.createTask[0].description).toBe("body");
    expect(calls.createTask[0].links).toEqual(["https://a.example", "https://b.example"]);
  });

  test("--description - reads the description from stdin", async () => {
    // Given: injected stdin content
    const { service, calls } = createFakeTaskCommand();
    const { stream } = capturingStream();
    const cmd = createAddCommand(
      { taskCommand: service, logger: silentLogger() },
      { stdout: stream, readStdin: async () => "from\nstdin" },
    );

    // When: --description - is given
    await runCommand(cmd, { rawArgs: ["review", "--description", "-"] });

    // Then: the stdin text becomes the description
    expect(calls.createTask[0].description).toBe("from\nstdin");
  });

  test("--json prints the created task as JSON with the full id", async () => {
    // Given: a fake TaskCommand returning a known task
    const { service } = createFakeTaskCommand();
    const { stream, chunks } = capturingStream();
    const cmd = createAddCommand({ taskCommand: service, logger: silentLogger() }, { stdout: stream });

    // When: --json is given
    await runCommand(cmd, { rawArgs: ["review", "--json"] });

    // Then: stdout is parseable JSON carrying the full UUID, with no text summary mixed in
    const parsed = JSON.parse(chunks.join(""));
    expect(parsed.id).toBe("11111111-2222-3333-4444-555555555555");
    expect(parsed.title).toBe("review");
  });
});

describe("formatCreated — control sequences in server text", () => {
  test("carries no ESC or CR byte from the title the server echoes back", () => {
    // Given: a created task whose returned title and datetime embed OSC 52, BEL, CSI and a bare CR
    const task = makeTask({ title: "Note\x1b]52;c;AAAA\x07\rSpoof", datetime: "2026-04-16T09:00\x1b[2K" });

    // When: echoed after creation
    const bytes = Buffer.from(formatCreated(task), "utf8");

    // Then: no control byte reaches the terminal
    expect(bytes.includes(0x1b)).toBe(false);
    expect(bytes.includes(0x0d)).toBe(false);
    expect(bytes.includes(0x07)).toBe(false);
  });
});
