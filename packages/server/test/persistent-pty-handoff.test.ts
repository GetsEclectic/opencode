import { describe, expect } from "bun:test"
import { ServerHandoff } from "@opencode/core/codemode/handoff-signal"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Cause, Deferred, Duration, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "../../core/test/lib/effect"
import { makePersistentPtyHandoff } from "../src/handlers/persistent-pty-handoff"

const handoff = { directory: "/tmp/pty", instanceID: "instance", ticket: "next", expiresAt: Date.now() + 120_000 }

const make = (
  pty: () => Effect.Effect<typeof handoff | null, PersistentPty.UnavailableError>,
  signal: ServerHandoff.Interface,
  options: {
    readonly timeout?: Duration.Input | null
    readonly prepare?: () => Effect.Effect<unknown>
    readonly discard?: () => Effect.Effect<void>
    readonly ttl?: Duration.Input
  } = {},
) =>
  makePersistentPtyHandoff({
    pty: { handoff: pty },
    handoff: signal,
    ...options,
  })

describe("persistent PTY handoff endpoint", () => {
  it.effect("marks a handoff in flight and runs its Code Mode hook even when no daemon answers", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const order: string[] = []
      const endpoint = yield* make(() => Effect.sync(() => void order.push("pty")).pipe(Effect.as(null)), signal, {
        prepare: () =>
          Effect.sync(() => {
            order.push("prepare")
            expect(signal.active()).toBe(true)
          }),
      })

      expect(yield* endpoint.handoff).toEqual({ handoff: null })
      expect(order).toEqual(["prepare", "pty"])
      expect(signal.active()).toBe(true)
    }),
  )

  it.effect("clears the signal and allows a retry when the daemon handoff fails", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const failure = new PersistentPty.UnavailableError({ message: "daemon gone" })
      let calls = 0
      const endpoint = yield* make(() => {
        calls += 1
        return calls === 1 ? Effect.fail(failure) : Effect.succeed(handoff)
      }, signal)

      expect(Exit.isFailure(yield* Effect.exit(endpoint.handoff))).toBe(true)
      expect(signal.active()).toBe(false)
      expect(yield* endpoint.handoff).toEqual({ handoff })
      expect(calls).toBe(2)
      expect(signal.active()).toBe(true)
    }),
  )

  it.effect("clears the signal before it discards the scripts a failed handoff saved", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const order: string[] = []
      const activeWhileDiscarding: boolean[] = []
      const endpoint = yield* make(
        () => Effect.fail(new PersistentPty.UnavailableError({ message: "daemon gone" })),
        signal,
        {
          prepare: () => Effect.sync(() => void order.push("prepare")),
          discard: () =>
            Effect.sync(() => {
              order.push("discard")
              activeWhileDiscarding.push(signal.active())
            }),
        },
      )

      expect(Exit.isFailure(yield* Effect.exit(endpoint.handoff))).toBe(true)
      expect(order).toEqual(["prepare", "discard"])
      // The signal is cleared first, so a run released by the discard settles as failed work rather than staying
      // unsettled as if the next server were still taking it over.
      expect(activeWhileDiscarding).toEqual([false])
      expect(signal.active()).toBe(false)
    }),
  )

  it.effect("keeps the scripts a successful handoff saved", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      let discarded = false
      const endpoint = yield* make(() => Effect.succeed(handoff), signal, {
        prepare: () => Effect.void,
        discard: () => Effect.sync(() => void (discarded = true)),
      })

      expect(yield* endpoint.handoff).toEqual({ handoff })
      expect(discarded).toBe(false)
      expect(signal.active()).toBe(true)
    }),
  )

  it.live("caps the daemon handoff and clears the signal when it takes too long", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const endpoint = yield* make(() => Effect.never, signal, { timeout: Duration.millis(10) })
      const exit = yield* Effect.exit(endpoint.handoff)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("handoff preparation timed out")
      expect(signal.active()).toBe(false)
    }),
  )

  it.live("leaves a slow daemon handoff uncapped when no Code Mode work needs the budget", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const slow = () => Effect.sleep(Duration.millis(20)).pipe(Effect.as(handoff))
      const capped = yield* make(slow, signal, { timeout: Duration.millis(5) })
      expect(Exit.isFailure(yield* Effect.exit(capped.handoff))).toBe(true)
      expect(signal.active()).toBe(false)

      const uncapped = yield* make(slow, signal, { timeout: null })
      expect(yield* uncapped.handoff).toEqual({ handoff })
      expect(signal.active()).toBe(true)
    }),
  )

  it.live("leaves a slow daemon handoff uncapped when Code Mode prepared no scripts", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const slow = () => Effect.sleep(Duration.millis(20)).pipe(Effect.as(handoff))
      const uncapped = yield* make(slow, signal, { prepare: () => Effect.succeed(false) })
      expect(yield* uncapped.handoff).toEqual({ handoff })
      expect(signal.active()).toBe(true)

      // A hook that reports nothing is treated the same as no hook.
      const silent = yield* make(slow, signal, { prepare: () => Effect.void })
      expect(yield* silent.handoff).toEqual({ handoff })
    }),
  )

  it.live("caps the daemon handoff by default when Code Mode prepared scripts", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const endpoint = yield* make(() => Effect.never, signal, { prepare: () => Effect.succeed(true) })
      const exit = yield* Effect.exit(endpoint.handoff)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("handoff preparation timed out")
      expect(signal.active()).toBe(false)
    }),
  )

  it.effect("single-flights concurrent requests", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const endpoint = yield* make(
        () =>
          Effect.sync(() => void (calls += 1)).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.as(handoff),
          ),
        signal,
      )

      const first = yield* Effect.forkChild(endpoint.handoff)
      yield* Deferred.await(started)
      const second = yield* Effect.forkChild(endpoint.handoff)
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(first)).toEqual({ handoff })
      expect(yield* Fiber.join(second)).toEqual({ handoff })
      expect(calls).toBe(1)
      expect(signal.active()).toBe(true)
    }),
  )

  it.effect("shutdown clears the signal before cancelling the scripts a handoff saved when the client falls back", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const activeWhileDiscarding: boolean[] = []
      const endpoint = yield* make(() => Effect.succeed(handoff), signal, {
        prepare: () => Effect.void,
        discard: () => Effect.sync(() => void activeWhileDiscarding.push(signal.active())),
      })

      expect(yield* endpoint.handoff).toEqual({ handoff })
      yield* endpoint.shutdown
      expect(activeWhileDiscarding).toEqual([false])
      expect(signal.active()).toBe(false)
    }),
  )

  it.effect("shutdown clears the signal and a later request prepares a new handoff", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      let calls = 0
      const endpoint = yield* make(
        () =>
          Effect.sync(() => {
            calls += 1
            return handoff
          }),
        signal,
      )

      expect(yield* endpoint.handoff).toEqual({ handoff })
      expect(signal.active()).toBe(true)
      yield* endpoint.shutdown
      expect(signal.active()).toBe(false)

      expect(yield* endpoint.handoff).toEqual({ handoff })
      expect(calls).toBe(2)
      expect(signal.active()).toBe(true)
    }),
  )

  it.effect("discards the saved scripts and clears the signal once a successful handoff lapses unused", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10), now: () => 0 })
      let discarded = 0
      const endpoint = yield* make(() => Effect.succeed(handoff), signal, {
        prepare: () => Effect.succeed(true),
        discard: () => Effect.sync(() => void (discarded += 1)),
        ttl: Duration.seconds(10),
      })

      expect(yield* endpoint.handoff).toEqual({ handoff })
      yield* TestClock.adjust(Duration.seconds(9))
      expect(discarded).toBe(0)
      expect(signal.active()).toBe(true)
      // The client that asked for the handoff never restarted this server: the saved scripts are released.
      yield* TestClock.adjust(Duration.seconds(2))
      expect(discarded).toBe(1)
      expect(signal.active()).toBe(false)
    }),
  )

  it.effect("a lapsed handoff's expiry leaves a newer handoff alone", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(100), now: () => 0 })
      let discarded = 0
      const endpoint = yield* make(() => Effect.succeed(handoff), signal, {
        discard: () => Effect.sync(() => void (discarded += 1)),
        ttl: Duration.seconds(10),
      })

      expect(yield* endpoint.handoff).toEqual({ handoff })
      yield* endpoint.shutdown
      expect(discarded).toBe(1)
      yield* TestClock.adjust(Duration.seconds(5))
      expect(yield* endpoint.handoff).toEqual({ handoff })
      // The first handoff's lapse finds a newer one in flight and does nothing.
      yield* TestClock.adjust(Duration.seconds(6))
      expect(discarded).toBe(1)
      expect(signal.active()).toBe(true)
      // The newer handoff's own lapse releases its scripts.
      yield* TestClock.adjust(Duration.seconds(5))
      expect(discarded).toBe(2)
      expect(signal.active()).toBe(false)
    }),
  )

  it.effect("a shutdown during the snapshot save waits for it and then discards what it saved", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const saving = yield* Deferred.make<void>()
      const written = yield* Deferred.make<void>()
      // The scripts saved so far, as Code Mode's registry of saved runs would hold them.
      let saved = 0
      let ptyCalls = 0
      const endpoint = yield* make(() => Effect.sync(() => void (ptyCalls += 1)).pipe(Effect.as(handoff)), signal, {
        // Uninterruptible like a snapshot write: it registers its saved run when the write ends.
        prepare: () =>
          Effect.uninterruptible(
            Deferred.succeed(saving, undefined).pipe(
              Effect.andThen(Deferred.await(written)),
              Effect.andThen(Effect.sync(() => void (saved += 1))),
              Effect.as(true),
            ),
          ),
        discard: () => Effect.sync(() => void (saved = 0)),
      })

      const request = yield* Effect.forkChild(Effect.exit(endpoint.handoff))
      yield* Deferred.await(saving)
      const shutdown = yield* Effect.forkChild(endpoint.shutdown)
      yield* Effect.yieldNow
      yield* Deferred.succeed(written, undefined)
      yield* Fiber.join(shutdown)
      // The save that was in flight when the client fell back is discarded, not left saved for a server that never comes.
      expect(saved).toBe(0)
      expect(signal.active()).toBe(false)
      // Whichever way the request ended, the shutdown came after it and leaves nothing behind.
      yield* Fiber.join(request)
      expect(saved).toBe(0)
      expect(signal.active()).toBe(false)
      expect(ptyCalls).toBeLessThanOrEqual(1)
    }),
  )

  it.effect("a handoff a shutdown reset while it waited on the daemon fails instead of answering", () =>
    Effect.gen(function* () {
      const signal = yield* ServerHandoff.make({ ttl: Duration.seconds(10) })
      const asked = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      let discarded = 0
      const endpoint = yield* make(
        () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer)), Effect.as(handoff)),
        signal,
        { timeout: null, discard: () => Effect.sync(() => void (discarded += 1)) },
      )

      const request = yield* Effect.forkChild(Effect.exit(endpoint.handoff))
      yield* Deferred.await(asked)
      yield* endpoint.shutdown
      expect(discarded).toBe(1)
      yield* Deferred.succeed(answer, undefined)
      const exit = yield* Fiber.join(request)
      // The client already fell back, so no ticket goes out for a handoff whose scripts were discarded.
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("handoff was reset")
      expect(signal.active()).toBe(false)
      // Its own failure finds the handoff already reset and discards nothing twice.
      expect(discarded).toBe(1)
      // Nor does its lapse arm: a later expiry has nothing to reset.
      yield* TestClock.adjust(ServerHandoff.TTL)
      expect(discarded).toBe(1)
    }),
  )
})
