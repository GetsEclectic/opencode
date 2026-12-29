import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { childSpawnArgs, daemonSpawnArgs, makeDaemonTransport } from "../src/persistent-pty/daemon"
import { frame, listen, pong, temporaryDirectory, terminal, writeRegistration } from "./fixture/persistent-pty-daemon"
import { it } from "./lib/effect"

it.live("rediscovers a same-protocol daemon after its registration rotates", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let token = "old-token"
    let instance = "old-instance"
    let creates = 0
    yield* listen(socketPath, (_socket, request, receivedToken) => {
      if (receivedToken !== token) return { type: "error", message: "authentication failed" }
      if (request.op === "ping") return { ...pong, instance_id: instance }
      if (request.op === "create") creates++
      return request.op === "list" ? { type: "processes", processes: [] } : { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    yield* daemon.request({ op: "list" })

    token = "new-token"
    instance = "new-instance"
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))

    const running = yield* daemon.requestIfRunning({ op: "list" })
    expect(running).toEqual({ type: "processes", processes: [] })

    token = "newest-token"
    instance = "newest-instance"
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))
    yield* daemon.request({ op: "create" }, true)
    expect(creates).toBe(1)
  }),
)

it.live("rediscovers a rotated registration when acquiring a subscription", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let token = "old-token"
    let instance = "old-instance"
    let subscriptions = 0
    yield* listen(socketPath, (_socket, request, receivedToken) => {
      if (receivedToken !== token) return { type: "error", message: "authentication failed" }
      if (request.op === "ping") return { ...pong, instance_id: instance }
      if (request.op !== "subscribe") return { type: "processes", processes: [] }
      subscriptions++
      return {
        type: "attached",
        process: terminal(1),
        role: "observer",
        generation: 1,
        requested_offset: 0,
        available_offset: 0,
        end_offset: 0,
        truncated: false,
        replay_base64: "",
      }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    yield* daemon.request({ op: "list" })

    token = "new-token"
    instance = "new-instance"
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))

    const attachment = yield* daemon.subscribe(1, {
      cursor: 0,
      attachmentID: "attachment",
      role: "observer",
      onEvent: () => {},
      onEnd: () => {},
    })
    expect(attachment.terminal.id).toBe(1)
    expect(subscriptions).toBe(1)
    attachment.detach()
  }),
)

it.live("waits on its own connection until the process exits", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const waiting: net.Socket[] = []
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "wait" && request.id === 1) {
        waiting.push(socket)
        return undefined
      }
      return { type: "error", message: "terminal 2 not found" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const missing = yield* Effect.flip(daemon.wait(2))
    expect(missing).toMatchObject({ kind: "request", message: "terminal 2 not found" })

    const fiber = yield* daemon.wait(1).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* poll(() => waiting.length === 1)
    waiting[0].end(
      frame({ type: "exited", exit_code: null, signal: "SIGTERM", final_offset: 3, output_lines: 1, exited_at: 7 }),
    )
    expect(yield* Fiber.join(fiber)).toEqual({
      type: "exited",
      exit_code: null,
      signal: "SIGTERM",
      final_offset: 3,
      output_lines: 1,
      exited_at: 7,
    })
  }),
)

it.live("closes the wait connection when the wait is interrupted", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const waiting: net.Socket[] = []
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      waiting.push(socket)
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const fiber = yield* daemon.wait(1).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* poll(() => waiting.length === 1)
    const closed = new Promise<void>((resolve) => waiting[0].once("close", () => resolve()))
    yield* Fiber.interrupt(fiber)
    yield* Effect.promise(() => closed)
  }),
)

it.live("reports a daemon that goes away during a wait as unreachable", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      socket.destroy()
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    expect((yield* Effect.flip(daemon.wait(1))).kind).toBe("connect")
  }),
)

it.live("retries a start-required request when connection fails before dispatch", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const firstSocket = path.join(directory, "first.sock")
    const secondSocket = path.join(directory, "second.sock")
    const first = yield* listen(firstSocket, (_socket, request) => {
      if (request.op === "ping") return pong
      return { type: "processes", processes: [] }
    })
    yield* Effect.promise(() => writeRegistration(directory, firstSocket))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    yield* daemon.request({ op: "list" })
    yield* Effect.promise(first.close)

    let creates = 0
    yield* listen(secondSocket, (_socket, request) => {
      if (request.op === "ping") return pong
      creates++
      return { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, secondSocket))
    yield* daemon.request({ op: "create" }, true)
    expect(creates).toBe(1)
  }),
)

it.live("does not replay a dispatched mutating request when its response is lost", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let creates = 0
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      creates++
      socket.destroy()
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    const error = yield* Effect.flip(daemon.request({ op: "create" }, true))

    expect(error.kind).toBe("response")
    expect(creates).toBe(1)
  }),
)

it.live("rejects incompatible daemons without replacing or killing them", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const existing = yield* Effect.acquireRelease(
      Effect.sync(() => spawn("sleep", ["30"])),
      (child) =>
        Effect.promise(async () => {
          if (child.exitCode !== null || child.signalCode !== null) return
          const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
          child.kill("SIGKILL")
          await exited
        }),
    )
    if (existing.pid === undefined) throw new Error("Expected fixture process PID")
    yield* Effect.promise(() =>
      writeFile(
        path.join(directory, "service.json"),
        JSON.stringify({
          instance_id: "old",
          pid: existing.pid,
          protocol: 7,
          socket: "/unused",
          token: "old",
          features: [],
        }),
      ),
    )
    const daemon = yield* makeDaemonTransport(root, "daemon", () => Promise.resolve("/missing/opencode-pty"))

    const optional = yield* Effect.flip(daemon.requestIfRunning({ op: "list" }))
    expect(optional).toMatchObject({
      kind: "protocol",
      message: "opencode-pty protocol mismatch: daemon=7, client=9",
      pid: existing.pid,
    })

    const starting = yield* Effect.flip(daemon.request({ op: "create" }, true))
    expect(starting).toEqual(optional)
    expect(existing.exitCode).toBeNull()
    expect(existing.signalCode).toBeNull()
    expect(process.kill(existing.pid, 0)).toBeTrue()
  }),
)

it.live("starts fresh instead of failing when an inherited registration is gone or expired", () =>
  Effect.gen(function* () {
    const base = yield* temporaryDirectory()
    const legacy = path.join(base, "legacy")
    yield* Effect.promise(() => mkdir(legacy))
    for (const expiresAt of [Date.now() + 60_000, Date.now() - 1]) {
      const daemon = yield* makeDaemonTransport(path.join(base, "root"), "fresh", undefined, {
        directory: legacy,
        instanceID: "test",
        ticket: "ticket",
        expiresAt,
      })
      expect(yield* daemon.handoff).toBeNull()
      expect(yield* daemon.requestIfRunning({ op: "list" })).toBeUndefined()
    }
  }),
)

it.live("stops a discovered inherited daemon when adoption fails", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let shutdowns = 0
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "shutdown") shutdowns++
      return { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    yield* makeDaemonTransport(root, "fresh", undefined, {
      directory,
      instanceID: "replaced",
      ticket: "ticket",
      expiresAt: Date.now() + 60_000,
    })
    expect(shutdowns).toBe(1)
  }),
)

function poll(ready: () => boolean) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 200 && !ready(); attempt++) yield* Effect.sleep(10)
    expect(ready()).toBeTrue()
  })
}

function temporaryRuntime() {
  return Effect.gen(function* () {
    const root = yield* temporaryDirectory()
    const directory = path.join(root, "daemon")
    yield* Effect.promise(() => mkdir(directory))
    return { root, directory }
  })
}

if (process.platform !== "win32")
  it.live("gives up at once on a daemon binary that speaks another protocol, and never starts it again", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory()
      const runtime = path.join(root, "runtime")
      const spawns = path.join(root, "spawns")
      const binary = path.join(root, "old-opencode-pty")
      // Registers like an older release would, then idles.
      yield* Effect.promise(() =>
        writeFile(
          binary,
          [
            "#!/bin/sh",
            `echo spawn >> ${JSON.stringify(spawns)}`,
            'mkdir -p "$3/$5"',
            `printf '{"instance_id":"old","pid":%s,"protocol":7,"socket":"none","token":"t","features":[]}' $$ > "$3/$5/service.json"`,
            "exec sleep 30",
          ].join("\n"),
          { mode: 0o755 },
        ),
      )
      const daemon = yield* makeDaemonTransport(runtime, "daemon", () => Promise.resolve(binary))
      const started = Date.now()
      const first = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(first.kind).toBe("protocol")
      const second = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(second.kind).toBe("protocol")
      // Well under the 5 s spawn timeout: the daemon was not waited on again.
      expect(Date.now() - started).toBeLessThan(4_000)
      const count = yield* Effect.promise(() => Bun.file(spawns).text())
      expect(count.trim().split("\n")).toHaveLength(1)
    }),
  )

it.live("builds systemd-run scope args only on linux when OPENCODE_PTY_SYSTEMD_SCOPE=1", () =>
  Effect.sync(() => {
    expect(
      daemonSpawnArgs("/usr/bin/opencode-pty", "/run/pty", "my id/1", { platform: "linux", systemdScope: true }),
    ).toEqual({
      command: "systemd-run",
      args: [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--unit",
        "opencode-pty-my-id-1",
        "--description",
        "OpenCode persistent PTY daemon",
        "--",
        "/usr/bin/opencode-pty",
        "daemon",
        "--runtime-dir",
        "/run/pty",
        "--name",
        "my id/1",
      ],
      scoped: true,
    })

    expect(
      daemonSpawnArgs("/usr/bin/opencode-pty", "/run/pty", "daemon", { platform: "linux", systemdScope: false }),
    ).toEqual({
      command: "/usr/bin/opencode-pty",
      args: ["daemon", "--runtime-dir", "/run/pty", "--name", "daemon"],
      scoped: false,
    })

    expect(
      daemonSpawnArgs("/usr/bin/opencode-pty", "/run/pty", "daemon", { platform: "darwin", systemdScope: true }),
    ).toEqual({
      command: "/usr/bin/opencode-pty",
      args: ["daemon", "--runtime-dir", "/run/pty", "--name", "daemon"],
      scoped: false,
    })
  }),
)

it.live("builds systemd-run scope args for child processes only on linux with a valid slice", () =>
  Effect.gen(function* () {
    const inputArgs = ["-c", "echo hi"]
    const passthrough = childSpawnArgs("/bin/sh", inputArgs, { platform: "linux", slice: "" })
    expect(passthrough).toEqual({ program: "/bin/sh", args: ["-c", "echo hi"], scoped: false })
    expect(passthrough.args).not.toBe(inputArgs)

    expect(
      childSpawnArgs("/bin/sh", inputArgs, {
        platform: "linux",
        slice: "opencode-shells.slice",
        memoryMax: "8G",
      }),
    ).toEqual({
      program: "systemd-run",
      args: [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--slice",
        "opencode-shells.slice",
        "--property=OOMPolicy=continue",
        "--property=MemoryMax=8G",
        "--",
        "/bin/sh",
        "-c",
        "echo hi",
      ],
      scoped: true,
    })

    for (const memoryMax of [undefined, "", "   ", "8GiB", "-1G", "abc", "8G;id"]) {
      expect(
        childSpawnArgs("/bin/sh", ["-c", "true"], {
          platform: "linux",
          slice: "opencode-shells.slice",
          memoryMax,
        }),
      ).toEqual({
        program: "systemd-run",
        args: [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--slice",
          "opencode-shells.slice",
          "--property=OOMPolicy=continue",
          "--",
          "/bin/sh",
          "-c",
          "true",
        ],
        scoped: true,
      })
    }

    for (const memoryMax of ["512M", "1024", "infinity", "INFINITY", "2T", "64K", "1P"]) {
      expect(
        childSpawnArgs("/bin/sh", [], {
          platform: "linux",
          slice: "opencode-shells.slice",
          memoryMax,
        }).args,
      ).toContain(`--property=MemoryMax=${memoryMax}`)
    }

    for (const slice of ["   ", "opencode-shells", "opencode-shells.service", "../evil.slice", "bad slice.slice"]) {
      expect(childSpawnArgs("/bin/sh", ["-c", "true"], { platform: "linux", slice })).toEqual({
        program: "/bin/sh",
        args: ["-c", "true"],
        scoped: false,
      })
    }

    expect(
      childSpawnArgs("/bin/sh", ["-c", "true"], {
        platform: "darwin",
        slice: "opencode-shells.slice",
        memoryMax: "8G",
      }),
    ).toEqual({
      program: "/bin/sh",
      args: ["-c", "true"],
      scoped: false,
    })

    expect(
      childSpawnArgs("/bin/sh", ["-c", "true"], {
        platform: "win32",
        slice: "opencode-shells.slice",
        memoryMax: "8G",
      }),
    ).toEqual({
      program: "/bin/sh",
      args: ["-c", "true"],
      scoped: false,
    })

    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const prevSlice = process.env.OPENCODE_PTY_CHILD_SLICE
        const prevMemoryMax = process.env.OPENCODE_PTY_CHILD_MEMORY_MAX
        delete process.env.OPENCODE_PTY_CHILD_SLICE
        delete process.env.OPENCODE_PTY_CHILD_MEMORY_MAX
        return { prevSlice, prevMemoryMax }
      }),
      () =>
        Effect.sync(() => {
          expect(childSpawnArgs("/bin/sh", ["-c", "true"], { platform: "linux" })).toEqual({
            program: "/bin/sh",
            args: ["-c", "true"],
            scoped: false,
          })

          process.env.OPENCODE_PTY_CHILD_SLICE = "  opencode-shells.slice  "
          process.env.OPENCODE_PTY_CHILD_MEMORY_MAX = " 4G "
          expect(childSpawnArgs("/bin/sh", ["-c", "true"], { platform: "linux" })).toEqual({
            program: "systemd-run",
            args: [
              "--user",
              "--scope",
              "--quiet",
              "--collect",
              "--slice",
              "opencode-shells.slice",
              "--property=OOMPolicy=continue",
              "--property=MemoryMax=4G",
              "--",
              "/bin/sh",
              "-c",
              "true",
            ],
            scoped: true,
          })

          expect(childSpawnArgs("/bin/sh", ["-c", "true"], { platform: "linux", slice: "" })).toEqual({
            program: "/bin/sh",
            args: ["-c", "true"],
            scoped: false,
          })
        }),
      ({ prevSlice, prevMemoryMax }) =>
        Effect.sync(() => {
          if (prevSlice === undefined) delete process.env.OPENCODE_PTY_CHILD_SLICE
          else process.env.OPENCODE_PTY_CHILD_SLICE = prevSlice
          if (prevMemoryMax === undefined) delete process.env.OPENCODE_PTY_CHILD_MEMORY_MAX
          else process.env.OPENCODE_PTY_CHILD_MEMORY_MAX = prevMemoryMax
        }),
    )
  }),
)

if (process.platform === "linux") {
  const withScopeEnv = (pathValue: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const prevScope = process.env.OPENCODE_PTY_SYSTEMD_SCOPE
        const prevPath = process.env.PATH
        process.env.OPENCODE_PTY_SYSTEMD_SCOPE = "1"
        process.env.PATH = pathValue
        return { prevScope, prevPath }
      }),
      ({ prevScope, prevPath }) =>
        Effect.sync(() => {
          if (prevScope === undefined) delete process.env.OPENCODE_PTY_SYSTEMD_SCOPE
          else process.env.OPENCODE_PTY_SYSTEMD_SCOPE = prevScope
          if (prevPath === undefined) delete process.env.PATH
          else process.env.PATH = prevPath
        }),
    )

  const writeFakeDaemonBinary = (binaryPath: string, socketPath: string, recordPath: string) =>
    writeFile(
      binaryPath,
      [
        `#!${process.execPath}`,
        `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"`,
        `import path from "node:path"`,
        `const args = process.argv.slice(2)`,
        `appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(args) + "\\n")`,
        `const dir = path.join(args[2], args[4])`,
        `mkdirSync(dir, { recursive: true })`,
        `writeFileSync(path.join(dir, "service.json"), JSON.stringify({ instance_id: "test", pid: ${process.pid}, protocol: 9, socket: ${JSON.stringify(socketPath)}, token: "test", features: [] }))`,
        `setTimeout(() => process.exit(0), 5000)`,
      ].join("\n"),
      { mode: 0o755 },
    )

  it.live("launches opencode-pty through systemd-run --user --scope when OPENCODE_PTY_SYSTEMD_SCOPE=1", () =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory()
      const binDir = path.join(base, "bin")
      const runtime = path.join(base, "runtime")
      const socketPath = path.join(base, "daemon.sock")
      const fakeDaemonBin = path.join(base, "fake-opencode-pty")
      const systemdArgsLog = path.join(base, "systemd-args.json")
      const daemonArgsLog = path.join(base, "daemon-args.log")
      yield* Effect.promise(() => mkdir(binDir))
      yield* listen(socketPath, (_socket, request) => {
        if (request.op === "ping") return pong
        return { type: "processes", processes: [] }
      })
      yield* Effect.promise(() => writeFakeDaemonBinary(fakeDaemonBin, socketPath, daemonArgsLog))
      yield* Effect.promise(() =>
        writeFile(
          path.join(binDir, "systemd-run"),
          [
            `#!${process.execPath}`,
            `import { writeFileSync } from "node:fs"`,
            `import { spawnSync } from "node:child_process"`,
            `const args = process.argv.slice(2)`,
            `writeFileSync(${JSON.stringify(systemdArgsLog)}, JSON.stringify(args))`,
            `const sep = args.indexOf("--")`,
            `const result = spawnSync(args[sep + 1], args.slice(sep + 2), { stdio: "ignore" })`,
            `process.exit(result.status ?? 1)`,
          ].join("\n"),
          { mode: 0o755 },
        ),
      )

      yield* withScopeEnv(`${binDir}:${process.env.PATH ?? ""}`)
      const daemon = yield* makeDaemonTransport(runtime, "daemon", () => Promise.resolve(fakeDaemonBin))
      expect(yield* daemon.request({ op: "list" }, true)).toEqual({ type: "processes", processes: [] })

      const captured = JSON.parse(yield* Effect.promise(() => Bun.file(systemdArgsLog).text()))
      expect(captured).toEqual([
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--unit",
        "opencode-pty-daemon",
        "--description",
        "OpenCode persistent PTY daemon",
        "--",
        fakeDaemonBin,
        "daemon",
        "--runtime-dir",
        runtime,
        "--name",
        "daemon",
      ])
    }),
  )

  it.live("falls back to direct spawn when systemd-run exits non-zero or is missing", () =>
    Effect.gen(function* () {
      for (const mode of ["exit-nonzero", "missing"] as const) {
        const base = yield* temporaryDirectory()
        const binDir = path.join(base, "bin")
        const runtime = path.join(base, "runtime")
        const socketPath = path.join(base, "daemon.sock")
        const fakeDaemonBin = path.join(base, "fake-opencode-pty")
        const daemonArgsLog = path.join(base, "daemon-args.log")
        yield* Effect.promise(() => mkdir(binDir))
        yield* listen(socketPath, (_socket, request) => {
          if (request.op === "ping") return pong
          return { type: "processes", processes: [] }
        })
        yield* Effect.promise(() => writeFakeDaemonBinary(fakeDaemonBin, socketPath, daemonArgsLog))
        if (mode === "exit-nonzero") {
          yield* Effect.promise(() =>
            writeFile(path.join(binDir, "systemd-run"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }),
          )
        }

        yield* withScopeEnv(binDir)
        const daemon = yield* makeDaemonTransport(runtime, "daemon", () => Promise.resolve(fakeDaemonBin))
        expect(yield* daemon.request({ op: "list" }, true)).toEqual({ type: "processes", processes: [] })

        const lines = (yield* Effect.promise(() => Bun.file(daemonArgsLog).text())).trim().split("\n")
        expect(lines).toHaveLength(1)
        expect(JSON.parse(lines[0])).toEqual(["daemon", "--runtime-dir", runtime, "--name", "daemon"])
      }
    }),
  )

  it.live("does not fall back to direct spawn on a protocol mismatch under systemd-run", () =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory()
      const binDir = path.join(base, "bin")
      const runtime = path.join(base, "runtime")
      const spawns = path.join(base, "spawns")
      const binary = path.join(base, "old-opencode-pty")
      yield* Effect.promise(() => mkdir(binDir))
      yield* Effect.promise(() =>
        writeFile(
          binary,
          [
            "#!/bin/sh",
            `echo spawn >> ${JSON.stringify(spawns)}`,
            'mkdir -p "$3/$5"',
            `printf '{"instance_id":"old","pid":%s,"protocol":7,"socket":"none","token":"t","features":[]}' $$ > "$3/$5/service.json"`,
            "exec sleep 30",
          ].join("\n"),
          { mode: 0o755 },
        ),
      )
      yield* Effect.promise(() =>
        writeFile(
          path.join(binDir, "systemd-run"),
          ["#!/bin/sh", 'while [ "$1" != "--" ]; do shift; done', "shift", 'exec "$@"'].join("\n"),
          { mode: 0o755 },
        ),
      )

      yield* withScopeEnv(`${binDir}:${process.env.PATH ?? ""}`)
      const daemon = yield* makeDaemonTransport(runtime, "daemon", () => Promise.resolve(binary))
      const error = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(error.kind).toBe("protocol")
      const count = yield* Effect.promise(() => Bun.file(spawns).text())
      expect(count.trim().split("\n")).toHaveLength(1)
    }),
  )
}
